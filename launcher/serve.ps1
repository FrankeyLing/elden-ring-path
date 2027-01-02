# Serve the reviewed files on one stable local origin. No player data is written here.
# 固定本机访问地址，仅提供已核对的静态文件。此进程不写入玩家进度。
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ListDigest, [switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$port = 48620
$authority = "127.0.0.1:$port"
$address = "http://$authority/atlas/"
$files = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
$list = [IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'files.txt'))
$algorithm = [Security.Cryptography.SHA256]::Create()
try { $hex = [BitConverter]::ToString($algorithm.ComputeHash($list)).Replace('-', '') }
finally { $algorithm.Dispose() }
if ($hex -ne $ListDigest) { throw '文件清单已损坏，请重新解压到空目录。' }
foreach ($line in [Text.Encoding]::ASCII.GetString($list).TrimEnd().Split([char]10)) {
    if ($line -cnotmatch '^([a-f0-9]{64}) (atlas/player/map/(?:places|detail/m(?:00|01|10)-\d-\d)\.webp|(?:atlas|data)/(?:[A-Za-z0-9_-]+/)*(?:LICENSE|[A-Za-z0-9_-]+\.(?:html|css|js|bin|json)))$') {
        throw '文件清单有误，请重新解压到空目录。'
    }
    $name = $Matches[2]
    $files.Add('/' + $name, @{ Path = [IO.Path]::Combine($PSScriptRoot, $name); Digest = $Matches[1] })
}
$files.Add('/atlas/', $files['/atlas/index.html'])

# Each socket serves one request. Browser preconnections must not hold up another tab.
# 每个连接只处理一次请求。浏览器预先打开的连接不会阻塞其他标签页。
$handler = {
    param($Client, $Authority, $Files)
    $ErrorActionPreference = 'Stop'
    $origin = 'http://' + $Authority
    $encoding = [Text.Encoding]::ASCII
    $stream = $Client.GetStream()
    $stream.ReadTimeout = 2500
    $stream.WriteTimeout = 5000
    $source = $null

    function Send-ResponseHeader([string]$Status, [string]$Type = 'text/plain', [long]$Length = 0) {
        $lines = @(
            "HTTP/1.1 $Status"
            "Content-Type: $Type"
            "Content-Length: $Length"
            'Connection: close'
            'Cache-Control: no-store'
            'X-Content-Type-Options: nosniff'
            'Cross-Origin-Resource-Policy: same-origin'
            'Referrer-Policy: same-origin'
            "Content-Security-Policy: default-src 'self'; base-uri 'none'; frame-ancestors 'self'; object-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; form-action 'self'"
        )
        $raw = $encoding.GetBytes(($lines -join "`r`n") + "`r`n`r`n")
        $stream.Write($raw, 0, $raw.Length)
    }

    try {
        $buffer = [byte[]]::new(16384)
        $size = 0
        $clock = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($size -eq $buffer.Length -or $clock.ElapsedMilliseconds -ge 2500) {
                Send-ResponseHeader '431 Request Header Fields Too Large'
                return
            }
            $count = $stream.Read($buffer, $size, $buffer.Length - $size)
            if ($count -eq 0) { return }
            $size += $count
            $text = $encoding.GetString($buffer, 0, $size)
        } until ($text.Contains("`r`n`r`n"))

        $rows = $text.Substring(0, $text.IndexOf("`r`n`r`n")).Split([string[]]@("`r`n"), [StringSplitOptions]::None)
        if ($rows[0] -cnotmatch '^(GET|HEAD) (/[^? ]*)(?:\?[^ ]*)? HTTP/1\.[01]$') {
            Send-ResponseHeader '405 Method Not Allowed'
            return
        }
        $method = $Matches[1]
        $target = $Matches[2]
        $headers = @{}
        for ($i = 1; $i -lt $rows.Length; $i++) {
            if ($rows[$i] -notmatch '^([a-z0-9_-]+):[ \t]*([^\r\n]*)$' -or $headers.ContainsKey($Matches[1])) {
                Send-ResponseHeader '400 Bad Request'
                return
            }
            $headers[$Matches[1]] = $Matches[2]
        }
        if ($headers['Host'] -cne $Authority -or
            ($headers.ContainsKey('Origin') -and $headers['Origin'] -cne $origin) -or
            ($headers.ContainsKey('Referer') -and !$headers['Referer'].StartsWith($origin + '/', [StringComparison]::Ordinal)) -or
            ($headers.ContainsKey('Sec-Fetch-Site') -and $headers['Sec-Fetch-Site'] -notin @('same-origin', 'none')) -or
            $headers.ContainsKey('Transfer-Encoding') -or
            ($headers.ContainsKey('Content-Length') -and $headers['Content-Length'] -ne '0')) {
            Send-ResponseHeader '403 Forbidden'
            return
        }

        # Never convert a request into a filesystem path. Check the same handle that is sent.
        # 请求路径只用于查表，校验和发送使用同一个文件句柄。
        if (!$Files.ContainsKey($target)) {
            Send-ResponseHeader '404 Not Found'
            return
        }
        $entry = $Files[$target]
        try {
            $source = [IO.File]::OpenRead($entry.Path)
            $algorithm = [Security.Cryptography.SHA256]::Create()
            try { $hex = [BitConverter]::ToString($algorithm.ComputeHash($source)).Replace('-', '') }
            finally { $algorithm.Dispose() }
            if ($hex -ne $entry.Digest) { throw 'Changed file' }
            $source.Position = 0
        } catch {
            Send-ResponseHeader '503 Service Unavailable'
            return
        }
        $type = switch ([IO.Path]::GetExtension($entry.Path)) {
            '.js'   { 'text/javascript; charset=utf-8' }
            '.html' { 'text/html; charset=utf-8' }
            '.css'  { 'text/css; charset=utf-8' }
            '.webp' { 'image/webp' }
            '.json' { 'application/json' }
            '.bin'  { 'application/octet-stream' }
            default { 'text/plain; charset=utf-8' }
        }
        Send-ResponseHeader '200 OK' $type $source.Length
        if ($method -eq 'GET') { $source.CopyTo($stream) }
    } catch [IO.IOException] {
        # The browser may cancel a request when the player changes destinations.
        # 玩家切换目标时，浏览器可能取消正在读取的请求。
    } finally {
        if ($source) { $source.Dispose() }
        $Client.Dispose()
    }
}

$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
$listener.ExclusiveAddressUse = $true
try {
    $listener.Start(32)
} catch {
    Write-Output "PORT_BUSY $authority"
    Write-Output '地图无法使用原地址。若已有地图窗口，请回到原窗口继续，或先在原窗口导出周目备份。'
    Write-Output '如有其他程序占用此端口，请等原地址可用后重试。更换浏览器时可在「本周目」导入备份。'
    exit 2
}
$pool = [RunspaceFactory]::CreateRunspacePool(1, 8)
$jobs = [Collections.Generic.List[object]]::new()
try {
    $pool.Open()
    Write-Output "READY $address"
    Write-Output '请保留此窗口。结束使用时可按 Ctrl+C 退出。再次打开地图时请使用原来的浏览器和用户配置。'
    if (!$NoBrowser) { Start-Process -FilePath $address }
    $accept = $listener.AcceptTcpClientAsync()
    while ($true) {
        for ($i = $jobs.Count - 1; $i -ge 0; $i--) {
            $job = $jobs[$i]
            if (!$job.Token.IsCompleted) { continue }
            try { $null = $job.Pipe.EndInvoke($job.Token) }
            catch { Write-Warning $_.Exception.Message }
            finally {
                $job.Pipe.Dispose()
                $job.Client.Dispose()
                $jobs.RemoveAt($i)
            }
        }
        if (!$accept.Wait(200)) { continue }
        $client = $accept.Result
        $accept = $listener.AcceptTcpClientAsync()
        if ($jobs.Count -ge 16) { $client.Dispose(); continue }
        $pipe = [PowerShell]::Create()
        $pipe.RunspacePool = $pool
        $null = $pipe.AddScript($handler.ToString()).AddArgument($client).AddArgument($authority).AddArgument($files)
        $jobs.Add(@{ Pipe = $pipe; Client = $client; Token = $pipe.BeginInvoke() })
    }
} finally {
    $listener.Stop()
    foreach ($job in $jobs) { $job.Client.Dispose(); $job.Pipe.Dispose() }
    $pool.Dispose()
}
