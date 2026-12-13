import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const app = fs.readFileSync(new URL('../renderer/app.mjs', import.meta.url), 'utf8');
const translation = fs.readFileSync(new URL('../renderer/reader-translation.mjs', import.meta.url), 'utf8');
const views = fs.readFileSync(new URL('../renderer/views.mjs', import.meta.url), 'utf8');

test('翻译开关和已有译文不会禁用 OCR 同版布局', () => {
  const beginning = app.indexOf('  if (dimensions && layout.spatial) {');
  const end = app.indexOf('  function appendInline', beginning);
  assert.ok(beginning >= 0 && end > beginning, '同版分支必须只取决于页面尺寸和空间模型');
  const branch = app.slice(beginning, end);
  assert.doesNotMatch(branch, /preferences\.translate|translation\?\.values/u);
  assert.match(branch, /makeTextSheet\(document, layout\.spatial/u);
  assert.match(branch, /hidden: true, 'aria-hidden': 'true'/u);
  assert.match(branch, /'data-translation-end': target\.end/u);
});

test('同版页译文通过独立查看层打开，不插入可见正文', () => {
  assert.match(translation, /context\.record = record/u);
  assert.match(translation, /api\.showTranslations\(active\.source, active\.record, event\?\.currentTarget\)/u);
  assert.match(translation, /classList\.contains\('positioned-reading-page'\)/u);
  assert.match(views, /id: 'reader-translation-view'/u);
  assert.match(views, /onclick: action\.viewTranslation/u);
});
