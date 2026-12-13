/**
 * Restore PDF.js and Noto Sans SC from their upstream, release-pinned sources.
 * Node >= 22 and tar. Node 24: set NODE_USE_ENV_PROXY=1 and HTTPS_PROXY as needed.
 * Offline: put pdfjs-dist-6.5.438.tgz and NotoSansSC-VF.ttf in ASTRA_ASSET_DIR.
 * Optional byte-for-byte font rebuild: pip install fonttools==4.55.0 uharfbuzz==0.42.0
 * and run node scripts/fetch-assets.mjs --exact-font with that Python on PATH.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const renderer = fileURLToPath(new URL('../resources/app/renderer/', import.meta.url));
const font = join(renderer, 'fonts', 'NotoSansSC-Variable.ttf');
const pdf = join(renderer, 'vendor', 'pdfjs');
const fontAsset = {
  name: 'NotoSansSC-VF.ttf',
  url: 'https://raw.githubusercontent.com/notofonts/noto-cjk/165c01b46ea533872e002e0785ff17e44f6d97d8/Sans/Variable/TTF/Subset/NotoSansSC-VF.ttf',
  hash: 'd68bafcb48a2707749396aa12bbbd833cb70401f3a9a689fd2902c7e0d295964',
};
const pdfAsset = {
  name: 'pdfjs-dist-6.5.438.tgz',
  url: 'https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz',
  hash: '7461aefcd27c4ef0dd76f9ca5760f09466eb6b3f934432670c12132e7b3d6faa',
};
const releaseFont = '763146584cf0710223441356b4395e279021b0806c196614377a7a0174ae074a';
const releasePdf = '5ce6e7451b2a043993f67bf165a31fec104a8b75d9558d86db7ab1c9b4a34910';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function load(asset) {
  let bytes;
  if (process.env.ASTRA_ASSET_DIR) {
    bytes = await readFile(join(process.env.ASTRA_ASSET_DIR, asset.name));
  } else {
    console.log('Downloading', asset.url);
    const response = await fetch(asset.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw Error('HTTP ' + response.status + ' for ' + asset.url);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (sha(bytes) !== asset.hash) throw Error('SHA-256 mismatch for ' + asset.name);
  return bytes;
}

function run(command, args, input) {
  const result = spawnSync(command, args, { input, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(command + ' failed: ' + result.stderr.toString());
  return result.stdout;
}

// Preserve the same OFL font outlines. The portable release repacked the
// shaping tables and stamped the following original build metadata.
const rebuild = String.raw`
import sys, io
from fontTools.ttLib import TTFont, newTable
font = TTFont(io.BytesIO(sys.stdin.buffer.read()), recalcTimestamp=False)
font.cfg['fontTools.ttLib.tables.otBase:USE_HARFBUZZ_REPACKER'] = True
del font['DSIG']
font['head'].fontRevision = 2.04
font['head'].modified = 0xe35c15ab
font['gasp'] = newTable('gasp')
font['gasp'].gaspRange = {65535: 10}
for table in ['GPOS', 'GSUB']:
    font[table]  # Trigger lazy decompilation before HarfBuzz repacks it.
for record in [(1, 0, 0), (3, 1, 1033)]:
    font['name'].setName('Version 2.04;241114210130;non-release', 5, *record)
font['name'].setName(font['name'].getName(0, 3, 1, 1033).toUnicode(), 0, 1, 0, 0)
out = io.BytesIO()
font.save(out)
sys.stdout.buffer.write(out.getvalue())
`;

async function restoreFont() {
  const exact = process.argv.includes('--exact-font');
  const previous = await readFile(font).catch(missing);
  const hash = previous && sha(previous);
  if (hash === releaseFont || (!exact && hash === fontAsset.hash)) return;
  if (hash && hash !== fontAsset.hash) throw Error('Unexpected local font. Move it aside before restoring: ' + font);
  const source = previous ?? await load(fontAsset);
  const data = exact ? run(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-B', '-c', rebuild], source) : source;
  if (exact && sha(data) !== releaseFont) throw Error('Unexpected font output. Check fontTools and uharfbuzz versions.');
  await mkdir(join(renderer, 'fonts'), { recursive: true });
  await writeFile(font, data, { flag: previous ? 'w' : 'wx' });
}

function missing(error) {
  if (error.code !== 'ENOENT') throw error;
}

async function hashPdf(folder) {
  const names = [];
  async function collect(relative) {
    for (const entry of await readdir(join(folder, relative), { withFileTypes: true })) {
      const key = relative + entry.name;
      if (entry.isDirectory()) await collect(key + '/');
      else if (entry.isFile()) names.push(key);
      else throw Error('Unexpected entry in ' + folder + ': ' + key);
    }
  }
  await collect('');
  const digest = createHash('sha256');
  for (const key of names.sort()) {
    digest.update(sha(await readFile(join(folder, key))) + '  ' + key + '\n');
  }
  return digest.digest('hex');
}

async function restorePdf() {
  const hash = await hashPdf(pdf).catch(missing);
  if (hash === releasePdf) return;
  if (hash) throw Error('Unexpected local PDF.js files. Move the folder aside before restoring: ' + pdf);
  const archive = await load(pdfAsset);
  await mkdir(join(renderer, 'vendor'), { recursive: true });
  const tmp = await mkdtemp(pdf + '.tmp-');
  try {
    run('tar', ['-xzf', '-', '-C', tmp, '--strip-components', '1',
      'package/LICENSE', 'package/build/pdf.mjs', 'package/build/pdf.worker.mjs',
      'package/cmaps', 'package/standard_fonts', 'package/wasm'], archive);
    if (await hashPdf(tmp) !== releasePdf) throw Error('Extracted PDF.js files failed SHA-256 validation.');
    await rename(tmp, pdf);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

await restorePdf();
await restoreFont();
console.log('Verified PDF.js 6.5.438 and Noto Sans SC.');
