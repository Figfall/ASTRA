import test from 'node:test';
import assert from 'node:assert/strict';
import { translationParagraphs, translateParagraphs, withTranslationTarget, TRANSLATION_VERSION } from '../renderer/translation.mjs';
import { codePointOffset } from '../renderer/reader-position.mjs';

test('中英混排只标记英文短语，并保留原文位置', () => {
  const source = '这里的欲望是作为内在的违反律令的欲望（desire qua inherent transgression）。\n\n圣保罗与（Sovereign Good）的概念。';
  const values = translationParagraphs(source);
  assert.equal(values.length, 2);
  assert.deepEqual(values.map(value => value.text), ['（desire qua inherent transgression）', '（Sovereign Good）']);
  assert.deepEqual(values.map(value => value.requestText), ['desire qua inherent transgression', 'Sovereign Good']);
  assert.ok(values.every(value => value.inline));
  for (const value of values) assert.equal(source.slice(value.start, value.end), value.text);
});

test('纯英文按段落翻译，中文正文不翻译', () => {
  const source = 'Finally assumes the Kantian form of identifying the universal.\n\nWe pass to the higher stage of the Spiritual.\n\n这是没有英文的中文段落。';
  const values = translationParagraphs(source);
  assert.equal(values.length, 2);
  assert.ok(values.every(value => !value.inline));
  assert.equal(source.slice(values[0].start, values[0].end).trim(), 'Finally assumes the Kantian form of identifying the universal.');
  assert.equal(translationParagraphs('这是没有英文的中文段落。').length, 0);
});

test('混排翻译请求不包含中文，结果保留 inline 标记', async () => {
  const source = '自由主义者（libertarians）与美丽的灵魂（Beautiful Souls）。';
  const requests = [];
  const contexts = [];
  const result = await translateParagraphs(source, async ({ text, context }) => {
    requests.push(text);
    contexts.push(context);
    return { text: `译：${text}` };
  });
  assert.deepEqual(requests, ['libertarians', 'Beautiful Souls']);
  assert.deepEqual(contexts, ['自由主义者', '自由主义者（libertarians）与美丽的灵魂']);
  assert.equal(result.failures.length, 0);
  assert.deepEqual(result.values.map(value => value.inline), [true, true]);
  assert.deepEqual(result.values.map(value => source.slice(value.start, value.end)), ['（libertarians）', '（Beautiful Souls）']);
});

test('整段长英文按句子边界拆分，每段不超过模型输入预算', async () => {
  const sentence = 'Reasonableness then finally assumes the Kantian form of identifying the universal with the formally universalizable. ';
  const source = sentence.repeat(30).trim();
  const requests = [];
  const result = await translateParagraphs(source, async ({ text }) => {
    requests.push(text);
    return { text: '译文。' };
  });
  assert.ok(requests.length > 1);
  assert.ok(requests.every(text => Array.from(text).length <= 800));
  assert.ok(requests.every(text => !text.startsWith(' ')));
  assert.equal(result.failures.length, 0);
  assert.equal(result.values.length, 1);
  assert.equal(result.values[0].inline, false);
});

test('读书位置和翻译分段保留补充字符及独立代理字符', async () => {
  const sample = 'A𠀋\uD800Z\uDC00';
  assert.deepEqual([0, 1, 2, 3, 4, 5, 100].map(count => codePointOffset(sample, count)), [0, 1, 3, 4, 5, 6, 6]);
  assert.equal(codePointOffset(sample, 2, 3), 5);

  const end = '字𠀋字𠀋\uD800甲\uDC00文  结尾。';
  const source = '字𠀋'.repeat(320) + end;
  const requests = [];
  await translateParagraphs(source, async ({ text }) => {
    requests.push(text);
    return { text: 'done' };
  }, () => true, undefined, 'en');
  assert.deepEqual(requests, ['字𠀋'.repeat(160), '字𠀋'.repeat(160), end]);
});

test('引用标记不会触发无意义翻译', () => {
  assert.equal(translationParagraphs('这一段引用了文献（E-69）。').length, 0);
});


test('英文、德文、法文、日文和韩文整段均进入翻译', () => {
  const samples = [
    'Freedom is the recognition of necessity.',
    'Die Freiheit ist die Einsicht in die Notwendigkeit.',
    'La liberté est la connaissance de la nécessité.',
    '自由とは必然性の認識である。',
    '자유는 필연성에 대한 인식이다.',
  ];
  for (const source of samples) {
    const values = translationParagraphs(source);
    assert.equal(values.length, 1, source);
    assert.equal(values[0].inline, false, source);
    assert.equal(values[0].text, source);
  }
});

test('德文和法文特殊字符在混排中保持完整', () => {
  const source = '德语自由（Freiheit）与法语自由（liberté）以及德语介词（über）都应完整翻译。';
  const values = translationParagraphs(source);
  assert.deepEqual(values.map(value => value.requestText), ['Freiheit', 'liberté', 'über']);
  assert.ok(values.every(value => value.inline));
  for (const value of values) assert.equal(source.slice(value.start, value.end), value.text);
});

test('中文里的日文和韩文括号短语分别翻译', () => {
  const source = '日文（日本語です）与韩文（한국어입니다）可以使用小字翻译。';
  const values = translationParagraphs(source);
  assert.deepEqual(values.map(value => value.requestText), ['日本語です', '한국어입니다']);
  assert.ok(values.every(value => value.inline));
  for (const value of values) assert.equal(source.slice(value.start, value.end), value.text);
});

test('日文或韩文整篇不会被误判成中文混排', () => {
  for (const source of ['これは日本語（にほんご）です。', '이것은 한국어(한국어)입니다.']) {
    const values = translationParagraphs(source);
    assert.equal(values.length, 1, source);
    assert.equal(values[0].inline, false, source);
    assert.equal(values[0].text, source);
  }
});

test('西班牙文和俄文等主流语言也可整段翻译', () => {
  for (const source of ['La libertad es el reconocimiento de la necesidad.', 'Свобода есть осознание необходимости.']) {
    const values = translationParagraphs(source);
    assert.equal(values.length, 1, source);
    assert.equal(values[0].inline, false, source);
  }
});


test('日文、韩文和俄文向模型传递可靠的源语言提示', async () => {
  const hints = [];
  for (const source of ['太陽は東から昇ります。', '태양은 동쪽에서 뜹니다.', 'Солнце встаёт на востоке.']) {
    await translateParagraphs(source, async ({ sourceLanguage }) => {
      hints.push(sourceLanguage);
      return { text: '太阳从东方升起。' };
    });
  }
  assert.deepEqual(hints, ['ja', 'ko', 'ru']);
});


test('切换到非中文后选择中文整段，不重复翻译英文段落', () => {
  const source = '太阳从东方升起。\n\nThe sun rises in the east.\n\n中文与 English 混排时整段翻译。';
  for (const target of ['en', 'de', 'fr', 'ja', 'ko', 'es', 'ru']) {
    const values = translationParagraphs(source, target);
    assert.equal(values.length, 2, target);
    assert.ok(values.every(value => !value.inline), target);
    assert.equal(values[0].text, '太阳从东方升起。', target);
    assert.equal(values[1].text, '中文与 English 混排时整段翻译。', target);
  }
});

test('中文翻译请求携带目标语言和中文源语言', async () => {
  const requests = [];
  const result = await translateParagraphs('太阳从东方升起。', async input => {
    requests.push(input);
    return { text: 'The sun rises in the east.' };
  }, () => true, undefined, 'en');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].targetLanguage, 'en');
  assert.equal(requests[0].sourceLanguage, 'zh');
  assert.equal(result.targetLanguage, 'en');
});

test('不同目标语言的缓存互不混用，同语言缓存可以复用', async () => {
  const source = '太阳从东方升起。';
  const english = await translateParagraphs(source, async () => ({ text: 'The sun rises in the east.' }), () => true, undefined, 'en');
  let reusedCalls = 0;
  const reused = await translateParagraphs(source, async () => { reusedCalls++; return { text: 'unused' }; }, () => true, english, 'en');
  assert.equal(reusedCalls, 0);
  assert.equal(reused.values[0].text, 'The sun rises in the east.');
  let germanCalls = 0;
  await translateParagraphs(source, async () => { germanCalls++; return { text: 'Die Sonne geht im Osten auf.' }; }, () => true, english, 'de');
  assert.equal(germanCalls, 1);
});


test('真实书籍截图中的括号英文短语全部识别', () => {
  const source = '纯真与亵渎性堕落（blasphemous corruption）之间，作为一味自行其是的冷漠机制（indifferent mechanism）的自然之观念，自由深渊隐在的秩序（Order of Being）中没有任何存有论的保证（ontological guarantee）。重返古老美好的禁律年代（times of prohibition），难怪康德是自由哲学家（philosopher of freedom）：每种界限（limitation/constraint）都是彻底自我设定的。';
  const values = translationParagraphs(source);
  assert.deepEqual(values.map(value => value.requestText), [
    'blasphemous corruption', 'indifferent mechanism', 'Order of Being', 'ontological guarantee',
    'times of prohibition', 'philosopher of freedom', 'limitation/constraint',
  ]);
  assert.ok(values.every(value => value.inline));
  for (const value of values) assert.equal(source.slice(value.start, value.end), value.text);
});


test('两字中文短页也可以生成目标语言译文', async () => {
  const values = translationParagraphs('工作', 'en');
  assert.equal(values.length, 1);
  assert.equal(values[0].text, '工作');
  const result = await translateParagraphs('工作', async ({ targetLanguage, sourceLanguage }) => {
    assert.equal(targetLanguage, 'en');
    assert.equal(sourceLanguage, 'zh');
    return { text: 'work' };
  }, () => true, undefined, 'en');
  assert.equal(result.values[0].text, 'work');
});


test('罗马序号、图书分类号和 ISBN 不生成无意义翻译', () => {
  const source = 'III. ①\n\nIV. ①I512.655\n\nISBN: 9787536094420';
  assert.equal(translationParagraphs(source).length, 0);
});


test('网址、水印、带空格的 ISBN/CIP、罗马序号和计量单位无需翻译', () => {
  const source = 'wscgraphic.com\n\nI S B N:9787547743126\n\nC I P\n\nIV .① I313.45\n\nmm 1/16\n\nhttp://shop34896900.taobao.com';
  assert.equal(translationParagraphs(source).length, 0);
});


test('罗马数字开头的章节标题仍可翻译', () => {
  const values = translationParagraphs('II. ①白色……', 'en');
  assert.equal(values.length, 1);
  assert.equal(values[0].text, 'II. ①白色……');
});


test('出版社名称、账号水印和连字符分类号不重复翻译', () => {
  const source = '(Cheers Publishing)\n\ngross520\n\nmtsmapple\n\nIV. ①B848.4-49';
  assert.equal(translationParagraphs(source).length, 0);
});


test('单字母章节标记和账号缩写不生成翻译', () => {
  assert.equal(translationParagraphs('A\n\nwydyy').length, 0);
});


test('缩写和 InDesign 文件标识不生成翻译', () => {
  assert.equal(translationParagraphs('ZmJ\n\nindd').length, 0);
});


test('产品名、版本号和短缩写不生成冗余翻译', () => {
  const source = 'ASTRA Unity\n\nASTRA 1817\n\nC C\n\ntf\n\ncuC\n\nDLCi';
  assert.equal(translationParagraphs(source).length, 0);
});


test('无版本号的旧整页缓存会失效并重新翻译', async () => {
  const source = '太阳从东方升起。';
  const previous = await translateParagraphs(source, async () => ({ text: 'The sun rises in the east.' }), () => true, undefined, 'en');
  delete previous.version;
  let calls = 0;
  const result = await translateParagraphs(source, async () => { calls++; return { text: 'The sun rises in the east.' }; }, () => true, previous, 'en');
  assert.equal(calls, 1);
  assert.equal(result.version, TRANSLATION_VERSION);
});

test('同源文本保留多语言缓存，源文本变化后清理过期缓存', async () => {
  const english = await translateParagraphs('太阳从东方升起。', async () => ({ text: 'The sun rises in the east.' }), () => true, undefined, 'en');
  const book = { translations: { 1: english } };
  const german = { ...english, targetLanguage: 'de', values: [{ start: 0, end: 1, text: 'Die Sonne.' }] };
  const merged = withTranslationTarget(book, 1, german, 'de');
  assert.ok(merged.targets.en);
  assert.ok(merged.targets.de);
  const changed = withTranslationTarget({ translations: { 1: merged } }, 1,
    { ...english, fingerprint: 'different-source' }, 'en');
  assert.deepEqual(Object.keys(changed.targets), ['en']);
});

test('超长英文段落全部按预算切分且没有失败', async () => {
  const source = 'Careful reading reveals connections between ideas that initially appear unrelated. '.repeat(120).trim();
  const requests = [];
  const result = await translateParagraphs(source, async ({ text }) => {
    requests.push(text);
    return { text: '译文。' };
  });
  assert.ok(requests.length > 30);
  assert.ok(requests.every(text => Array.from(text).length <= 320));
  assert.equal(result.failures.length, 0);
  assert.equal(result.values.length, 1);
});

test('长段落失败后只重试尚未成功的小段', async () => {
  const source = 'Reasonableness requires patience, careful observation, and a willingness to reconsider assumptions. '.repeat(30).trim();
  let total = 0;
  await translateParagraphs(source, async () => {
    total++;
    return { text: '预检。' };
  });
  let firstCalls = 0;
  const first = await translateParagraphs(source, async () => {
    firstCalls++;
    if (firstCalls === 4) throw new Error('模拟中断');
    return { text: '译文。' };
  });
  assert.equal(first.failures.length, 1);
  assert.equal(first.failures[0].parts.length, 3);
  let retryCalls = 0;
  const resumed = await translateParagraphs(source, async () => {
    retryCalls++;
    return { text: '译文。' };
  }, () => true, first);
  assert.equal(retryCalls, total - 3);
  assert.equal(resumed.failures.length, 0);
  assert.equal(resumed.values.length, 1);
});

test('中文夹杂的页码和扫描标记不进入翻译，保留真正的外文', () => {
  const source = '第 86 页，扫描标记 P D F 86、No. 86、bO 888，术语（Welt）和（the meaning of freedom）。\n\nPDF\nOCR\np. 86\n\nFreedom.\n\nPDF readers can learn from this example.';
  const result = translationParagraphs(source);
  assert.deepEqual(result.map(item => item.requestText || item.text), [
    'Welt', 'the meaning of freedom', 'Freedom.', 'PDF readers can learn from this example.',
  ]);
});

test('拆段遇到纯数字和空白时只翻译正文，保留完整数字', async () => {
  const number = '4567890'.repeat(48);
  const source = 'The book contains the following reference number.'.padEnd(321, ' ') + number;
  const requests = [];
  const result = await translateParagraphs(source, async ({ text }) => {
    requests.push(text);
    return { text: '本书包含以下参考编号。' };
  });
  assert.deepEqual(requests, ['The book contains the following reference number.']);
  assert.equal(result.values[0].text, '本书包含以下参考编号。 ' + number);
  assert.deepEqual(result.failures, []);
});

test('翻译预检计算真实请求并扣除完整和部分缓存', async () => {
  const { inspectTranslationPage, textFingerprint } = await import('../renderer/translation.mjs');
  assert.equal(typeof inspectTranslationPage, 'function');
  const source = 'The sun is near. '.repeat(20).trim() + '\n\nLa liberté est une responsabilité.\n\nPDF';
  const hash = await textFingerprint(source);
  const first = await inspectTranslationPage(source, 'zh-CN', undefined, hash);
  assert.equal(first.requiredCount, 3);
  assert.equal(first.pendingCount, 3);
  assert.equal(first.fingerprint, hash);

  let calls = 0;
  const interrupted = await translateParagraphs(source, async () => {
    calls += 1;
    if (calls === 2) throw new Error('模拟中断');
    return { text: '译文。' };
  });
  const partial = await inspectTranslationPage(source, 'zh-CN', interrupted, hash);
  assert.equal(partial.requiredCount, 3);
  assert.equal(partial.pendingCount, 1);

  const completed = await translateParagraphs(source, async () => ({ text: '续译。' }), () => true, interrupted);
  const cached = await inspectTranslationPage(source, 'zh-CN', completed, hash);
  assert.equal(cached.pendingCount, 0);
  assert.equal((await inspectTranslationPage(source, 'zh-CN', {...completed, fingerprint: 'other'}, hash)).pendingCount, 3);
});

test('旧英文直译空结果的单页重新翻译已缓存片段', async () => {
  const { inspectTranslationPage } = await import('../renderer/translation.mjs');
  const source = '中文引文（Excellente amie①）和（Ces interminables mots russes!②）。';
  const first = await translateParagraphs(source, async ({ text }) => {
    if (text.startsWith('Ces')) throw new Error("Error invoking remote method 'nova:translate-local': Error: 本地模型 en-zh 没有返回可用译文。");
    return { text: '先前误译' };
  });
  const { routingRevision, ...legacy } = first;
  const plan = await inspectTranslationPage(source, 'zh-CN', legacy);
  assert.equal(plan.requiredCount, 2);
  assert.equal(plan.pendingCount, 2);

  const retried = [];
  const result = await translateParagraphs(source, async ({ text }) => {
    retried.push(text);
    return { text: text.startsWith('Ces') ? '俄国话没完没了！' : '好朋友' };
  }, () => true, legacy);
  assert.equal(retried.length, 2);
  assert.deepEqual(result.values.map(value => value.text), ['好朋友', '俄国话没完没了！']);
  assert.equal(result.failures.length, 0);
});

test('其他旧缓存以及已标记的单页重试继续保留成功片段', async () => {
  const { inspectTranslationPage } = await import('../renderer/translation.mjs');
  const source = 'The sun is near.\n\nThe rain falls.';
  const complete = await translateParagraphs(source, async () => ({ text: '旧版已有译文' }));
  const { routingRevision: completeRevision, ...legacyComplete } = complete;
  assert.equal((await inspectTranslationPage(source, 'zh-CN', legacyComplete)).pendingCount, 0);

  const otherFailure = await translateParagraphs(source, async ({ text }) => {
    if (text.includes('rain')) throw new Error('本地模型 fr-en 没有返回可用译文。');
    return { text: '旧版已有译文' };
  });
  const { routingRevision: otherRevision, ...legacyOtherFailure } = otherFailure;
  assert.equal((await inspectTranslationPage(source, 'zh-CN', legacyOtherFailure)).pendingCount, 1);

  const modern = await translateParagraphs(source, async ({ text }) => {
    if (text.includes('rain')) throw new Error('本地模型 en-zh 没有返回可用译文。');
    return { text: '新版已有译文' };
  });
  assert.ok(Number.isSafeInteger(modern.routingRevision));
  assert.equal((await inspectTranslationPage(source, 'zh-CN', modern)).pendingCount, 1);
  const retried = [];
  const result = await translateParagraphs(source, async ({ text }) => {
    retried.push(text);
    return { text: '重试译文' };
  }, () => true, modern);
  assert.deepEqual(retried, ['The rain falls.']);
  assert.deepEqual(result.values.map(value => value.text), ['新版已有译文', '重试译文']);
});

test('Press 开头的指令、出版社与产品名所在的完整正文仍逐段翻译', async () => {
  const { inspectTranslationPage } = await import('../renderer/translation.mjs');
  const source = [
    'Press Enter to open the next page.',
    'Oxford University Press published this book in 2021.',
    'Publishing a new book takes time.',
    'The East India Company opened two offices in Asia.',
    'ASTRA saves your notes on this computer.',
    'Oxford University Press\nThis edition was printed in 2015.',
  ];
  const text = source.join('\n\n');
  assert.deepEqual(translationParagraphs(text).map(p => p.text), source);
  const plan = await inspectTranslationPage(text, 'zh-CN');
  assert.equal(plan.pendingCount, source.length);
  const chinese = ['ASTRA 可以离线阅读 12 本电子书。', '我曾在 Oxford University Press 工作。'];
  assert.deepEqual(translationParagraphs(chinese.join('\n\n'), 'en').map(p => p.text), chinese);
});

test('独立出版社署名和产品版本仍然跳过', () => {
  const labels = ['Oxford University Press', '(Cheers Publishing)', 'Penguin Books Ltd.', 'John Wiley & Sons, Inc.',
    'The East India Company', 'Springer Verlag', 'ASTRA', 'ASTRA Unity', 'ASTRA 2.15.0', 'ASTRA v2.15.0'];
  assert.deepEqual(translationParagraphs(labels.join('\n\n')), []);
});

test('旧版误判整页完成时只补译遗漏正文，重试保留已有译文', async () => {
  const { inspectTranslationPage, translationNeedsRefresh, translationCovers } = await import('../renderer/translation.mjs');
  const source = 'The sun is near.\n\nPress Enter to save.';
  const initial = await translateParagraphs(source, async () => ({ text: '旧译文' }));
  const saved = { ...initial, routingRevision: 1, values: initial.values.slice(0, 1) };
  assert.equal(translationNeedsRefresh(saved, source, 'zh-CN'), true);
  assert.equal((await inspectTranslationPage(source, 'zh-CN', saved)).pendingCount, 1);
  const calls = [];
  const failed = await translateParagraphs(source, async ({ text }) => {
    calls.push(text); throw Error('中断');
  }, () => true, saved);
  assert.equal(translationCovers(saved, [...failed.values, ...failed.failures]), false);
  assert.equal(failed.values[0].text, '旧译文');
  const completed = await translateParagraphs(source, async ({ text }) => {
    calls.push(text); return { text: '按回车保存。' };
  }, () => true, failed);
  assert.deepEqual(calls, ['Press Enter to save.', 'Press Enter to save.']);
  assert.deepEqual(completed.values.map(v => v.text), ['旧译文', '按回车保存。']);
  assert.equal(translationNeedsRefresh(completed, source, 'zh-CN'), false);
  assert.equal(translationNeedsRefresh({ ...completed, routingRevision: 1 }, source, 'zh-CN'), false);
  assert.equal(translationCovers(completed, [...failed.values, ...failed.failures]), true);
});


test('中译英完整保留夹在正文里的英文机构名、缩写和阿拉伯数字', async () => {
  const source = '我在 British Museum 拍了 3 张照片。\n\n请保存 EPUB 和 PDF 文件。';
  const sent = [];
  const page = await translateParagraphs(source, async ({text}) => {
    sent.push(text);
    return { text: text.includes('3') ? 'I took 3 pictures at ABC.' : 'Save ABC and XYZ files.' };
  }, () => true, undefined, 'en');
  assert.deepEqual(sent, ['我在 ABC 拍了 3 张照片。','请保存 ABC 和 XYZ 文件。']);
  assert.deepEqual(page.values.map(v => v.text), ['I took 3 pictures at British Museum.', 'Save EPUB and PDF files.']);
  const cached = await translateParagraphs(source, () => { throw Error('unexpected'); }, () => true, page, 'en');
  assert.deepEqual(cached.values, page.values);
});

test('标记丢失、重复、变形和数字丢失时按原文重试，已有标记或网址保持原样', async () => {
  const source = '今天去 New York 见 3 位朋友。';
  for (const text of ['Today 3 friends.', 'ABC ABC 3 friends.', 'ABCD 3 friends.', 'Today in ABC.']) {
    const calls = [];
    const result = await translateParagraphs(source, async p => { calls.push(p.text); return { text:calls.length === 1 ? text : 'original' }; }, () => true, undefined, 'en');
    assert.equal(calls.length, 2);
    assert.equal(calls[1], source);
    assert.equal(result.values[0].text, 'original');
  }
  for (const text of ['请看 ABC 和 PDF。', '请到 https://test.org/PDF 查看。', '请查看 Read Me Now 文件。', '请打开 X12。']) {
    const seen = [];
    await translateParagraphs(text, async p => { seen.push(p.text);return {text:'译文'}; }, () => true, undefined, 'de');
    assert.deepEqual(seen,[text]);
  }
});

test('专名保护保留取消语义，取消后不重试', async () => {
  let calls = 0;
  const value = await translateParagraphs('请打开 PDF 文件。', async () => { calls++; return {text:'missing'}; }, () => !calls, undefined, 'en');
  assert.equal(value,null);
  assert.equal(calls,1);
});

test('专名恢复核对数字的个数及小数部分',async()=>{
 for(const invalid of ['ABC costs 5.5 and 5.','ABC costs 5.5 and 5.5 and 3.','ABC costs 5.5.']){
  const input='试用 PDF 需 5.5 元，再买一份需 5.5 元。';
  let n=0;
  const out=await translateParagraphs(input,async()=>({text:++n===1?invalid:'original'}),()=>true,undefined,'en');
  assert.equal(n,2);assert.equal(out.values[0].text,'original');
 }
});
test('汉字数词转阿拉伯数字时仍能恢复英文机构名',async()=>{
 const source='过去十年，我一直在 Oxford University Press 工作。';
 let count=0;
 const out=await translateParagraphs(source,async()=>{count++;return {text:'I worked at ABC for 10 years.'}},()=>true,undefined,'en');
 assert.equal(count,1);
 assert.equal(out.values[0].text,'I worked at Oxford University Press for 10 years.');
});