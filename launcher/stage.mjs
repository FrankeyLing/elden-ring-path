/**
 * Copy a reviewed player edition verbatim. The player needs only the bundled scripts and Windows.
 * 原样复制已核对的玩家资料。玩家电脑只运行随包脚本。
 */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile, lstat, mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {join, relative, resolve, isAbsolute, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const [web, data, inventory, expected, output] = process.argv.slice(2);
assert(process.argv.length === 7, 'Expected WEB PACK INVENTORY INVENTORY_SHA256 NEW_OUTPUT');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const raw = await readFile(inventory);
assert.equal(hash(raw), expected, 'Untrusted inventory');
const roots = {atlas: resolve(web), data: resolve(data)};
const destination = resolve(output);
const included = new Set();
const entries = [];
for (const root of Object.values(roots)) {
  assert.equal(await realpath(root), root);
  const path = relative(root, destination);
  assert(path.startsWith('..' + sep) || isAbsolute(path), 'Output cannot be inside either input');
}
for (const line of raw.toString('utf8').trimEnd().split(/\r?\n/)) {
  const {path, group, bytes, sha256, matched} = JSON.parse(line);
  assert(typeof group === 'string' && typeof path === 'string');
  const area = group === 'web' ? 'atlas' : 'data';
  const key = area + '/' + path;
  assert(matched === true && Number.isSafeInteger(bytes) && bytes > 0 && /^[a-f0-9]{64}$/.test(sha256), key);
  if (area === 'atlas') {
    assert(path === 'player/map/places.webp' ||
      /^player\/map\/detail\/m(?:00|01|10)-\d-\d\.webp$/.test(path) ||
      /^(?:(?:index|research|workbench)\.html|LICENSE|launch\.json|(?:player|core\/dist)\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:js|css))$/.test(path), key);
  } else {
    assert(group === 'manifest' ? path === 'manifest.json' : path === 'objects/' + sha256 + '.bin', key);
  }
  assert(!included.has(key), 'Repeated file ' + key);
  included.add(key);
  const source = join(roots[area], path);
  const stat = await lstat(source);
  assert(stat.isFile() && stat.size === bytes && await realpath(source) === source, key);
  entries.push({key, source, sha256});
}
for (const key of ['atlas/index.html', 'atlas/launch.json', 'atlas/LICENSE', 'data/manifest.json'])
  assert(included.has(key), key);

const launch = JSON.parse(await readFile(join(web, 'launch.json')));
const manifest = await readFile(join(data, 'manifest.json'));
const edition = JSON.parse(manifest);
assert.equal(launch.root, '../data/');
assert(['internal', 'public'].includes(launch.pin.audience), 'Unknown distribution scope');
assert.equal(edition.projection, 'player');
assert.equal(launch.pin.programVersion, edition.programVersion);
assert.equal(launch.pin.audience, edition.audience);
assert.deepEqual(launch.pin.manifest, {size: manifest.length, sha256: hash(manifest)});
await mkdir(destination);
const lines = [];
for (const {key, source, sha256} of entries) {
  const target = join(destination, key);
  await mkdir(join(target, '..'), {recursive: true});
  await copyFile(source, target);
  assert.equal(hash(await readFile(target)), sha256, key);
  lines.push(sha256 + ' ' + key);
}

// An interrupted copy has no start command. Windows PowerShell 5.1 needs a Unicode signature.
// 复制中断时不会产生启动入口。Windows PowerShell 5.1 需要字节顺序标记来识别中文。
const list = lines.sort().join('\n') + '\n';
const filename = name => fileURLToPath(new URL(name, import.meta.url));
const script = await readFile(filename('serve.ps1'), 'utf8');
const command = await readFile(filename('启动地图.bat'), 'utf8');
assert.equal(command.split('LIST_SHA256').length, 2);
await writeFile(join(destination, 'files.txt'), list);
const guide = await readFile(filename('使用说明.txt'), 'utf8');
const notice = edition.audience === 'internal' ? '\n本包仅供内部试装，请勿转发。\n' : '';
await writeFile(join(destination, '使用说明.txt'), guide + notice);
await writeFile(join(destination, 'serve.ps1'), '\uFEFF' + script.replace(/^\uFEFF/, ''));
await writeFile(join(destination, '启动地图.bat'), command.replace('LIST_SHA256', hash(list)).replace(/\r?\n/g, '\r\n'));
console.log(JSON.stringify({files: lines.length, list: hash(list), manifest: hash(manifest),
  version: launch.pin.programVersion, audience: launch.pin.audience}));
