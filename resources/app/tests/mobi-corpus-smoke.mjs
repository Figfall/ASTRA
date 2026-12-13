import fs from 'node:fs';
import path from 'node:path';
import { readMobiSource } from '../renderer/mobi-document.mjs';

const argumentsList = process.argv.slice(2);
const limitArgument = argumentsList.find(value => value.startsWith('--limit='));
const reportArgument = argumentsList.find(value => value.startsWith('--report='));
const limit = Math.max(0, Number(limitArgument?.slice(8) || 250));
const reportPath = reportArgument ? path.resolve(reportArgument.slice(9)) : '';
const roots = argumentsList.filter(value => !value.startsWith('--'));
if (!roots.length) {
  console.error('请指定待测目录，例如 node tests/mobi-corpus-smoke.mjs ./samples');
  process.exit(2);
}

function collect(directory, output) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(filename, output);
    else if (entry.isFile() && /\.(?:mobi|azw3)$/iu.test(entry.name)) output.push(filename);
  }
}

const files = [];
for (const root of roots) collect(root, files);
files.sort((left, right) => left.localeCompare(right, 'zh-CN'));
const selected = limit > 1 && files.length > limit
  ? Array.from({ length: limit }, (_, index) => files[Math.floor(index * (files.length - 1) / (limit - 1))])
  : files;
const categories = { ok: 0, huffCdic: 0, drm: 0, invalid: 0, empty: 0, other: 0 };
const failures = [];
const started = Date.now();
let totalCharacters = 0;
for (let index = 0; index < selected.length; index++) {
  const file = selected[index];
  try {
    const book = readMobiSource(fs.readFileSync(file));
    if (!book.source.trim()) {
      categories.empty++;
      failures.push({ file, category: 'empty' });
    } else {
      categories.ok++;
      totalCharacters += book.source.length;
    }
  } catch (error) {
    const category = /HUFF\/CDIC/u.test(error.message) ? 'huffCdic'
      : /DRM/u.test(error.message) ? 'drm'
        : /没有可读取的正文/u.test(error.message) ? 'empty'
          : /有效|完整|无效|损坏|不支持|压缩数据/u.test(error.message) ? 'invalid' : 'other';
    categories[category]++;
    failures.push({ file, category, error: error.message });
  }
  if ((index + 1) % 100 === 0 || index + 1 === selected.length) {
    console.log(`PROGRESS ${index + 1}/${selected.length} OK ${categories.ok} FAIL ${selected.length - index - 1 < 0 ? 0 : index + 1 - categories.ok}`);
  }
}
const summary = {
  roots, discovered: files.length, sampled: selected.length, categories, totalCharacters,
  durationMs: Date.now() - started,
  successPercent: selected.length ? Number((categories.ok * 100 / selected.length).toFixed(2)) : 0,
  failures: failures.slice(0, 200),
};
if (reportPath) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2));
}
console.log('SUMMARY ' + JSON.stringify({ ...summary, failures: failures.length }));
if (failures.length) {
  console.log('FAILURE_SAMPLES');
  for (const failure of failures.slice(0, 12)) console.log(JSON.stringify(failure));
}
