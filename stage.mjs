import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile, copyFile, readdir, realpath} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const [installation, pack, output, resourceRoot, publicUrl] = process.argv.slice(2);
assert(resourceRoot && [6, 7].includes(process.argv.length), 'Expected package, pack, empty output, data root and optional website');
const audience = publicUrl === undefined ? 'internal' : 'public';

function directory(value) {
  const online = audience === 'public';
  const url = new URL(value, online ? undefined : 'http://127.0.0.1/');
  assert(online ? url.protocol === 'https:' && url.href === value :
    url.protocol === 'http:' && url.hostname === '127.0.0.1', 'Invalid deployment origin');
  assert(!url.username && !url.password && !url.search && !url.hash && url.pathname.endsWith('/'),
    'Expected a directory without credentials, query or fragment');
}
const offline = resourceRoot === '../data/';
if (!offline) directory(resourceRoot);
if (audience === 'public') directory(publicUrl);

const source = dirname(fileURLToPath(import.meta.url));
const runtime = await realpath(installation);
const manifest = await readFile(join(pack, 'manifest.json'));
const {version: programVersion, name} = JSON.parse(await readFile(join(runtime, 'package.json')));
assert.equal(name, '@elden-ring-path/program');
const {digest, openEdition} = await import(pathToFileURL(join(runtime, 'dist/release/index.js')));
const pin = {manifest: {sha256: await digest(manifest), size: manifest.length}, programVersion, audience};
const edition = await openEdition(key => readFile(join(pack, key)), pin);
assert(JSON.parse(manifest).resources.catalog, 'Missing catalog');
if (audience === 'public') assert.equal(JSON.parse(manifest).projection, 'player');
const dest = resolve(output);
assert(dest !== source && dest !== runtime && dest !== await realpath(pack));
await mkdir(dest, {recursive: true});
assert.equal((await readdir(dest)).length, 0, 'Use an empty web directory');

async function copy(base, path, to = path) {
  const file = join(base, path);
  assert.equal(await realpath(file), file);
  await mkdir(dirname(join(dest, to)), {recursive: true});
  await copyFile(file, join(dest, to));
}

// Bind the page to its installed reader even if a cache serves a different launch file.
// 即使缓存返回另一版启动文件，网页也必须认得随它安装的读取器。
const page = await readFile(join(source, 'index.html'), 'utf8');
assert.match(programVersion, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
assert.equal(page.split('@program@').length, 2, 'Missing or duplicated program binding');
await writeFile(join(dest, 'index.html'), page.replace('@program@', programVersion));
await copy(source, 'LICENSE');
for (const alias of ['workbench.html', 'research.html']) await copy(source, 'player/retired.html', alias);
for (const folder of ['player', 'dist']) {
  const base = folder === 'player' ? source : runtime;
  for (const path of await readdir(join(base, folder), {recursive: true})) {
    const artwork = folder === 'player' && (path === join('map', 'places.webp') ||
      /^map[\\/]detail[\\/]m(?:00|01|10)-\d-\d\.webp$/.test(path));
    if (!artwork && !/\.(?:css|js)$/.test(path)) continue;
    if (folder === 'dist' && path.split(/[\\/]/)[0] === 'history') continue;
    const relative = join(folder, path);
    await copy(base, relative, folder === 'player' ? relative : join('core', relative));
  }
}
if (audience === 'public' && !offline) await writeFile(join(dest, '.nojekyll'), '');
await writeFile(join(dest, 'launch.json'), JSON.stringify({root: resourceRoot, pin, publicUrl}));
console.log(JSON.stringify(edition.version));
