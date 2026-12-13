// Build browser-ready ES modules from the locked npm packages without running
// third-party installation scripts. Run from a checkout, after npm ci --ignore-scripts.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../resources/app/', import.meta.url));
const vendor = join(app, 'renderer', 'vendor');
const modules = join(app, 'node_modules');
const lock = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8')).packages;
const outputs = new Map();

function dependency(name) {
  const root = join(modules, name);
  const manifest = join(root, 'package.json');
  const version = lock['node_modules/' + name]?.version;
  if (!existsSync(manifest) || !version || JSON.parse(readFileSync(manifest, 'utf8')).version !== version) {
    throw new Error('Missing or outdated ' + name + '. Run npm ci --ignore-scripts in resources/app first.');
  }
  return root;
}

function copy(source, destination) {
  outputs.set(destination, readFileSync(source));
}

// Chromium requires explicit extensions for relative ESM specifiers. Resolve
// only files present in the package, including stems such as unrar.singleton.
function browserTree(source, destination) {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const file = join(source, entry.name);
    const target = destination + '/' + entry.name;
    if (entry.isDirectory()) browserTree(file, target);
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.wasm')) copy(file, target);
    if (!entry.name.endsWith('.js')) continue;
    let code = readFileSync(file, 'utf8').replace(
      /(\bfrom\s*['"])(\.\.?\/[^'"]+)(?=['"])/g,
      (original, prefix, specifier) => existsSync(join(source, specifier + '.js')) ? original + '.js' : original,
    );
    if (target === 'djvu/DjVuPage.js') {
      code = code.replace("from 'pngjs/browser'", "from '../pngjs.mjs'");
    }
    outputs.set(target, code);
  }
}

const djvu = dependency('djvujs-dist');
const unrar = dependency('node-unrar-js');
const extract = dependency('@chm-md/extract');
const shared = dependency('@chm-md/shared');
const png = dependency('pngjs');
const moduleType = JSON.stringify({ type: 'module' }, null, 2) + '\n';

browserTree(join(djvu, 'library', 'src'), 'djvu');
for (const notice of ['LICENSE.md', 'GNU_GPL_v2', 'THE_UNLICENSE']) {
  copy(join(djvu, notice), 'djvu/' + notice);
}
outputs.set('djvu/NOTICE.txt', [
  'DjVu.js library/src from djvujs-dist (GNU GPL version 2).',
  'https://github.com/RussCoder/djvujs',
  'ASTRA changes (2026-12-13): add .js to relative module paths and use',
  'the local pngjs browser adapter in DjVuPage.js. See LICENSE.md for credits.',
  '',
].join('\n'));

browserTree(join(unrar, 'esm'), 'unrar');
outputs.set('unrar/package.json', moduleType);
copy(join(unrar, 'LICENSE.md'), 'unrar/LICENSE.md');
outputs.set('unrar/NOTICE.txt', [
  'node-unrar-js from https://github.com/YuJianrong/node-unrar.js',
  'The JavaScript wrapper uses the MIT license. The bundled unrar.wasm',
  'contains the UnRAR decompressor. ASTRA adds .js to relative module paths.',
  '',
].join('\n'));

const toc = readFileSync(join(extract, 'dist', 'binary-toc.js'), 'utf8');
if (!toc.includes('"@chm-md/shared"')) throw new Error('Unexpected CHM import. Check the @chm-md/extract version.');
outputs.set('chm/binary-toc.js', toc.replace('"@chm-md/shared"', '"./paths.js"'));
copy(join(shared, 'dist', 'paths.js'), 'chm/paths.js');
outputs.set('chm/package.json', moduleType);
copy(join(extract, 'LICENSE'), 'chm/LICENSE-extract');
copy(join(shared, 'LICENSE'), 'chm/LICENSE-shared');
copy(join(dependency('chmlib-ts'), 'COPYING'), 'chm/COPYING-chmlib-ts');
outputs.set('chm/NOTICE.txt', [
  'binary-toc.js and paths.js from @chm-md/extract and @chm-md/shared (LGPL-2.1-only).',
  'https://github.com/josh-hemphill/chm-markdown-transpiler',
  'ASTRA change (2026-12-13): import normalizeChmPath from ./paths.js in binary-toc.js.',
  'The reader also imports chmlib-ts directly from node_modules (LGPL-2.1).',
  '',
].join('\n'));

copy(join(png, 'browser.js'), 'pngjs-browser.js');
copy(join(png, 'LICENSE'), 'pngjs.LICENSE');

// Read and validate all inputs before touching the generated files.
for (const [name, content] of outputs) {
  const path = join(vendor, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
console.log('Prepared ' + outputs.size + ' renderer files for DjVu, RAR, CHM and PNG.');
