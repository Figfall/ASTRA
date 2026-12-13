import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpeechTransport, makePlayback, sentences } from '../renderer/playback.mjs';

test('朗读分句保留引号、缩写、空白和 UTF-16 偏移', () => {
  const examples = [
    ['  Dr.\tÉva met J. Jones.\r\nA different line.\u00a0 ', [
      { text: 'Dr. Éva met J. Jones.', start: 2, end: 23 },
      { text: 'A different line.', start: 25, end: 42 },
    ]],
    ['  “第一句。 ‘内部先结束。’第二句。”\r\n「日文。『内层。』もう一文。」 🐈 Next!  ', [
      { text: '“第一句。 ‘内部先结束。’ 第二句。”', start: 2, end: 21 },
      { text: '「日文。『内层。』 もう一文。」', start: 23, end: 38 },
      { text: '🐈 Next!', start: 39, end: 47 },
    ]],
    ['I said. "\nTwo words." Then ready.\n  She said "Well. Next." Onwards.', [
      { text: 'I said.', start: 0, end: 7 },
      { text: '"Two words."', start: 8, end: 21 },
      { text: 'Then ready.', start: 22, end: 33 },
      { text: 'She said "Well.', start: 36, end: 51 },
      { text: 'Next."Onwards.', start: 52, end: 67 },
    ]],
    ['Their title is Prof. Lina left. An embedded title is FakeProf. Nothing merges. A suffix is KProf. Nothing merges.', [
      { text: 'Their title is Prof. Lina left.', start: 0, end: 31 },
      { text: 'An embedded title is FakeProf.', start: 32, end: 62 },
      { text: 'Nothing merges.', start: 63, end: 78 },
      { text: 'A suffix is KProf.', start: 79, end: 97 },
      { text: 'Nothing merges.', start: 98, end: 113 },
    ]],
  ];
  for (const [source, expected] of examples) assert.deepEqual(sentences(source), expected);
});

test('朗读分句合并长引文后继续下一句', () => {
  const quotation = '“Open quotation. ' + 'Another sentence with a few words. '.repeat(2500) + 'Close it here.”';
  const continuation = 'Then continue.';
  const ranges = sentences(quotation + ' ' + continuation);
  assert.deepEqual(ranges, [
    { text: quotation, start: 0, end: quotation.length },
    { text: continuation, start: quotation.length + 1, end: quotation.length + 1 + continuation.length },
  ]);
});

const immediate=()=>new Promise(resolve=>setImmediate(resolve));
const referenceOptions={engine:'local',voice:'local:zh-CN-reference',rate:2.25,volume:1,omitFurniture:true};
test('本机声线的试听和朗读用通用文案报告合成错误', async () => {
  const failures = [
    { voice: referenceOptions.voice, gender: 'female', message: '本地千问模型未返回有效音频。' },
    { voice: referenceOptions.voice, gender: 'female', message: '本地 Qwen Dylan 引擎不可用。' },
    { voice: referenceOptions.voice, gender: 'female', message: 'Error: 连接本机千问语音服务超时（127.0.0.1）。',
      friendly: '连接本机语音服务超时。请切换声线或稍后重试。' },
  ];
  for (const purpose of ['preview', 'reading']) {
    for (const { voice, gender, message, friendly } of failures) {
      const error = new Error(message);
      const transport = createSpeechTransport({
        localVoiceStatus: async () => ({ available: true, voices: [{ id: voice, locale: 'zh-CN', gender, available: true }] }),
        localVoiceSynthesize: async () => { throw error; },
      }, {}, { purpose });
      const reported = [];
      try {
        await transport.start('这是一句试听文字。', { ...referenceOptions, voice },
          () => assert.fail('Synthesis should have failed'), failure => reported.push(failure));
        assert.deepEqual(reported.map(failure => failure.message), [friendly ?? '本机语音合成失败，请重试。']);
        assert.equal(reported[0].cause, error);
      } finally {
        await transport.cancel();
      }
    }
  }
});

async function testEarlyLookahead(makePlayback){
  const calls=[];
  const starts=[];
  const queued=[];
  const first=Promise.withResolvers();
  const playback=makePlayback({
    getPage(page, options) {
      calls.push([page,options?.lookahead===true]);
      return page===1 ? '这是起始句。' : '下一页马上接上。';
    },
    pageCount:2,preferences:()=>referenceOptions,changed:()=>{},failed:error=>{throw error;},
    transport:{
      cancel:()=>{},ready:()=>false,
      prepare:(texts)=>queued.push(texts),
      start(text, options, complete) {
        starts.push({text, complete});
        return starts.length===1 ? first.promise : Promise.resolve();
      },
    },
  });
  const opening=playback.seek(1,0,{playing:true});
  await immediate();
  assert.deepEqual(calls,[[1,false],[2,true]],'next page text should be requested during first synthesis');
  assert.deepEqual(queued,[['下一页马上接上。']]);
  assert.equal(starts.length,1);
  assert.equal(playback.state.status,'loading');
  first.resolve();
  await opening;
  starts[0].complete();
  await immediate();
  assert.equal(starts[1].text,'下一页马上接上。');
  assert.deepEqual(calls,[[1,false],[2,true]],'the pre-read next page should never be read twice at handoff');
  playback.stop();
}
async function testMediaPreload(createSpeechTransport){
  const elements=[];
  const synthesized=[];
  class Audio {
    constructor(src) { this.src=src; this.playCount=0; elements.push(this); }
    play() { this.playCount++; return Promise.resolve(); }
    pause() {}
    removeAttribute(name) { assert.equal(name,'src'); this.src=undefined; }
  }
  const transport=createSpeechTransport({
    localVoiceStatus: async()=>({available:true,voices:[{id:referenceOptions.voice,locale:'zh-CN',gender:'female',available:true}]}),
    localVoiceSynthesize: async payload=>{
      synthesized.push(payload.text);
      return {mimeType:'audio/wav',audio:new Uint8Array(46),generationRate:1};
    },
  },{Audio});
  const error=cause=>{throw cause;};
  const second='第二句紧随其后。';
  const third='第三句也保持连续。';
  try {
    await transport.start('第一句马上播放。',referenceOptions,()=>{},error,{prime:true,successors:[second,third]});
    await immediate();
    assert.equal(elements.length,2,'exactly one additional successor may be preloaded');
    const prepared=elements.find(element=>element.playCount===0);
    assert.ok(prepared?.src);
    assert.equal(prepared.preload,'auto');
    await transport.start(second,referenceOptions,()=>{},error,{successors:[third]});
    assert.equal(prepared.playCount,1,'second clip should play through the already-preloaded media element');
    assert.equal(synthesized.filter(item=>item===second).length,1);
  }finally { await transport.cancel(); }
  assert.ok(elements.every(element=>!element.src),'all blob URLs should be detached on cancel');
}

test('朗读错误保留原句并在新操作时清除，迟到错误不会恢复旧状态', async () => {
  const attempts = [];
  const reports = [];
  const audioError = new Error('测试语音合成失败');
  const readError = new Error('测试取文失败');
  const playback = makePlayback({
    pageCount: 3,
    getPage(page) {
      if (page === 3) throw readError;
      return '第一句话用来确认前面的内容。第二句话是需要重新朗读的内容。';
    },
    preferences: () => ({ engine: 'sapi', voice: '', rate: 1, volume: 1 }),
    changed: () => {},
    failed: error => reports.push(error),
    transport: {
      cancel() {},
      start(text, options, done, fail) { attempts.push({ text, fail }); },
    },
  });

  try {
    await playback.seek(2, 1, { playing: true });
    attempts[0].fail(audioError);
    assert.equal(playback.state.status, 'idle');
    assert.equal(playback.state.failure, audioError);
    assert.equal(playback.state.page, 2);
    assert.equal(playback.state.sentence, 1);

    await playback.seek(playback.state.page, playback.state.sentence, { playing: true, explicit: true });
    assert.equal(attempts[1].text, attempts[0].text);
    assert.equal(playback.state.status, 'playing');
    assert.equal(playback.state.failure, undefined);
    attempts[0].fail(audioError);
    assert.equal(playback.state.failure, undefined);

    attempts[1].fail(audioError);
    assert.equal(playback.state.failure, audioError);
    playback.stop();
    assert.equal(playback.state.failure, undefined);
    await playback.seek(3, 0, { playing: false });
    assert.equal(playback.state.failure, undefined);
    assert.deepEqual(reports, [audioError, audioError, readError]);

    await playback.seek(3, 0, { playing: true });
    assert.equal(playback.state.failure, readError);
    playback.restore({ page: 1, sentence: 0 });
    assert.equal(playback.state.failure, undefined);
  } finally {
    playback.stop();
  }
});

test('自动翻页遇到脚注时继续朗读正文并保留原句位置', async () => {
  const pages = new Map([
    [7, '上一页到这里结束。'],
    [8, '她沿着旧路继续往前走。¹\n下一句也要原样保留。\n\n脚注：\n[1] 这条脚注只供查阅。'],
    [9, '末页从这里开始。'],
  ]);
  const starts = [];
  const failures = [];
  const reads = [];
  const playback = makePlayback({
    pageCount: 9,
    getPage(page, { lookahead }) {
      reads.push({ page, lookahead });
      return { text: pages.get(page) };
    },
    preferences: () => referenceOptions,
    changed() {},
    failed: error => failures.push(error),
    transport: {
      cancel() {},
      ready: () => true,
      start(text, _options, done) { starts.push({ text, done }); },
    },
  });

  try {
    await playback.seek(7, 0, { playing: true });
    const expected = [
      [7, 0, '上一页到这里结束。'],
      [8, 0, '她沿着旧路继续往前走。'],
      [8, 2, '下一句也要原样保留。'],
      [9, 0, '末页从这里开始。'],
    ];
    for (const [index, [page, sentence, text]] of expected.entries()) {
      assert.equal(failures.length, 0, failures[0]?.stack);
      assert.deepEqual([playback.state.status, playback.state.page, playback.state.sentence], ['playing', page, sentence]);
      assert.equal(starts[index]?.text, text);
      starts[index].done();
      await immediate();
    }
    assert.equal(starts.length, expected.length);
    assert.ok(reads.some(read => read.page === 8 && read.lookahead));
    assert.equal(playback.state.finished, true);
    assert.equal(playback.state.failure, undefined);
  } finally {
    playback.stop();
  }
});

test('正文清理和标点归一化后的页面可按原始句子位置续读', async t => {
  const body = ['正文第一行从这里开始。', '正文第二行也要完整保留。', '正文第三行保持原样。', '正文第四行紧随其后。'];
  const header = '页眉只供索引';
  const folio = '108';
  const rows = [
    { text: header, x: 0.30, y: 0.039, width: 0.19, height: 0.015 },
    { text: folio, x: 0.75, y: 0.040, width: 0.045, height: 0.017 },
    ...body.map((text, index) => ({ text, x: 0.19, y: 0.17 + index * 0.029, width: 0.61, height: 0.02 })),
  ];
  const cases = [
    {
      name: 'OCR 页眉和页码',
      layout: { text: [header, folio, ...body].join('\n'), spatial: { rows } },
      requested: 0,
      expected: [[2, body[0]], [3, body[1]]],
    },
    {
      name: '正文内排除范围',
      layout: { text: '正文开头（不朗读）接着读完。下一句继续。', speechExclusions: [{ start: 4, end: 9 }] },
      requested: 0,
      expected: [[0, '正文开头接着读完。'], [1, '下一句继续。']],
    },
    {
      name: '英文头衔和姓名缩写',
      layout: { text: 'Dr. Smith waited. J. R. Jones left.' },
      requested: 0,
      expected: [[0, 'Dr. Smith waited.'], [1, 'J. R. Jones left.']],
    },
    {
      name: '连续引语与人物对白',
      layout: { text: '“请继续读！”她说道。下一句也要读。' },
      requested: 1,
      expected: [[0, '“请继续读！”她说道。'], [2, '下一句也要读。']],
    },
  ];
  for (const { name, layout, requested, expected } of cases) {
    await t.test(name, async () => {
      const starts = [];
      const failures = [];
      const playback = makePlayback({
        pageCount: 8,
        getPage: () => layout,
        preferences: () => referenceOptions,
        changed() {},
        failed: error => failures.push(error),
        transport: {
          cancel() {},
          start(text, _options, done) { starts.push({ text, done }); },
        },
      });

      try {
        playback.restore({ page: 8, sentence: requested });
        await playback.seek(playback.state.page, playback.state.sentence, { playing: true, explicit: true });
        for (const [index, [sentence, text]] of expected.entries()) {
          assert.equal(failures.length, 0, failures[0]?.stack);
          assert.deepEqual([playback.state.status, playback.state.page, playback.state.sentence], ['playing', 8, sentence]);
          assert.equal(starts[index]?.text, text);
          if (index < expected.length - 1) {
            starts[index].done();
            await immediate();
          }
        }
      } finally {
        playback.stop();
      }
    });
  }
});

test('起播合成期间预读下一页并在翻页时复用', () => testEarlyLookahead(makePlayback));
test('本地参考声线复用预载的下一段并清理余下音频', () => testMediaPreload(createSpeechTransport));

async function testStreaming(createSpeechTransport) {
  const elements = [];
  const pending = new Map();
  const calls = [];
  const cancelled = [];
  class Audio {
    constructor(src) {
      this.src = src;
      this.readyState = 3;
      this.playCount = 0;
      elements.push(this);
    }
    play() { this.playCount++; return Promise.resolve(); }
    pause() {}
    removeAttribute() { this.src = undefined; }
  }
  const transport = createSpeechTransport({
    localVoiceStatus: async () => ({
      available: true, voices: [{ id: referenceOptions.voice, locale: 'zh-CN', gender: 'female', available: true }],
    }),
    localVoiceStreamOpen: async ({ requestId, text }) => {
      calls.push(['open', text]);
      if (text === '普通音频备用。') return null;
      pending.set(text, { id: requestId, result: Promise.withResolvers() });
      return { url: 'astra-audio://reading/' + requestId };
    },
    localVoiceStreamWait: id => [...pending.values()].find(item => item.id === id).result.promise,
    localVoiceSynthesize: async ({ text }) => {
      calls.push(['wav', text]);
      return { audio: new Uint8Array(46), mimeType: 'audio/wav', generationRate: 1 };
    },
    localVoiceCancel: async id => {
      cancelled.push(id);
      [...pending.values()].find(item => item.id === id)?.result.resolve({ cancelled: true });
    },
  }, { Audio });
  const error = cause => { throw cause; };
  const first = '先播放还在生成的第一段。';
  const next = '下一段在上一段播完前接着合成。';
  let complete;
  try {
    await transport.start(first, referenceOptions, () => { complete = true; }, error, { prime: true, successors: [next] });
    assert.deepEqual(calls, [['open', first]]);
    assert.equal(elements[0].playCount, 1);
    assert.equal(elements[0].preservesPitch, true);
    assert.equal(elements[0].playbackRate, 2.25);
    assert.match(elements[0].src, /^astra-audio:/u);

    pending.get(first).result.resolve({ timing: { streamed: true } });
    await immediate();
    assert.deepEqual(calls, [['open', first], ['open', next]]);
    assert.equal(elements.length, 2);
    assert.equal(elements[1].playCount, 0);
    const preparedSource = elements[1].src;
    transport.prepare(['重新排序的备用句子。', next], referenceOptions);
    assert.equal(elements[1].src, preparedSource);
    transport.prepare([next], referenceOptions);

    elements[0].onended();
    assert.equal(complete, true);
    await transport.start(next, referenceOptions, () => {}, error);
    assert.equal(elements[1].playCount, 1);
    await transport.cancel();
    assert.ok(cancelled.includes(pending.get(next).id));
    assert.ok(elements.every(element => !element.src));

    await transport.start('普通音频备用。', referenceOptions, () => {}, error);
    assert.deepEqual(calls.slice(-2), [['open', '普通音频备用。'], ['wav', '普通音频备用。']]);
    assert.match(elements.at(-1).src, /^blob:/u);
    await transport.warmClip('从声线界面预热。', referenceOptions);
    assert.deepEqual(calls.at(-1), ['wav', '从声线界面预热。']);
  } finally { await transport.cancel(); }
}

async function testReferencePassages(makePlayback) {
  const starts = [];
  const captions = [];
  const playback = makePlayback({
    getPage: () => '这是一句原文。\n\n第二句话仍然连贯。\n\n第三句也属于这段正文。\n\n第一章 新的标题。\n\n后面才是新一节正文。',
    pageCount: 1,
    preferences: () => referenceOptions,
    changed: state => captions.push(state.sentence),
    failed: error => { throw error; },
    transport: {
      cancel() {},
      ready: () => true,
      canStreamReference: () => true,
      start(text, options, complete, error, settings) {
        starts.push({ text, complete, settings });
        return Promise.resolve();
      },
    },
  });
  await playback.seek(1, 0, { playing: true });
  assert.equal(starts[0].text, '这是一句原文。 第二句话仍然连贯。 第三句也属于这段正文。');
  const { sentenceCues } = starts[0].settings;
  assert.equal(sentenceCues.length, 2);
  assert.ok(sentenceCues[0].fraction < sentenceCues[1].fraction);
  sentenceCues[0].advance();
  assert.equal(playback.state.sentence, 1);
  sentenceCues[1].advance();
  assert.equal(playback.state.sentence, 2);
  starts[0].complete();
  await immediate();
  assert.equal(starts[1].text, '第一章 新的标题。');
  assert.equal(playback.state.sentence, 3);
  playback.stop();
}

async function testUnheardStreamFallback(createSpeechTransport) {
  const media = [];
  const calls = [];
  const errors = [];
  class Audio {
    constructor(src) {
      this.src = src;
      this.currentTime = 0;
      media.push(this);
    }
    play() {
      calls.push(['play', new URL(this.src).protocol]);
      if (this.src.startsWith('astra-audio:') && calls.filter(call => call[0] === 'stream').length === 1) {
        this.onerror?.();
        return Promise.reject(new Error('stream cannot be decoded'));
      }
      return Promise.resolve();
    }
    removeAttribute() { this.src = undefined; }
    pause() {}
  }
  const transport = createSpeechTransport({
    localVoiceStatus: async () => ({
      available: true, referenceStreaming: true,
      voices: [{ id: referenceOptions.voice, locale: 'zh-CN', gender: 'female', available: true }],
    }),
    localVoiceStreamOpen: async ({requestId}) => {
      calls.push(['stream',requestId]);
      return {url:'astra-audio://reader/'+requestId};
    },
    localVoiceStreamWait: async () => ({}),
    localVoiceSynthesize: async ({text}) => {
      calls.push(['wav',text]);
      return {audio:new Uint8Array(46),mimeType:'audio/wav',generationRate:1};
    },
    localVoiceCancel: async () => true,
  }, {Audio});
  try {
    await transport.start('这段的流在开播前失败。', referenceOptions, () => {}, error => errors.push(error));
    assert.equal(errors.length, 0);
    assert.equal(calls.filter(call => call[0] === 'wav').length, 1);
    assert.deepEqual(calls.filter(call=>call[0]==='play').map(call=>call[1]),['astra-audio:','blob:']);

    await transport.start('已经开始朗读的段落。', referenceOptions, () => {}, error => errors.push(error));
    media.at(-1).currentTime = 0.2;
    media.at(-1).onerror();
    assert.equal(errors.length, 1);
    assert.equal(calls.filter(call => call[0] === 'wav').length, 1, 'audio already heard cannot be repeated');
  } finally {
    await transport.cancel();
  }
}

test('流式音频在当前声线合成结束时预载下一段', () => testStreaming(createSpeechTransport));
test('流式短句合并后逐句更新阅读位置并保留标题', () => testReferencePassages(makePlayback));
test('流式音频只在尚未出声时回退普通音频', () => testUnheardStreamFallback(createSpeechTransport));

test('切换声音立即复用同一原文的预合成音频，冷句依旧正常使用流', async () => {
  const events = [];
  const audio = [];
  class Audio {
    constructor(src) { this.src = src; this.readyState = 3; audio.push(this); }
    play() { events.push(['play', this]); return Promise.resolve(); }
    pause() { events.push(['pause', this]); }
    removeAttribute() { this.src = ''; }
  }
  const transport = createSpeechTransport({
    localVoiceStatus: async () => ({
      available: true, referenceStreaming: true,
      voices: [{ id: referenceOptions.voice, locale: 'zh-CN', gender: 'female', available: true }],
    }),
    localVoiceSynthesize: async () => assert.fail('A warmed stream must not synthesize twice'),
    localVoiceStreamOpen: async ({ text, requestId, prepareStream }) => {
      events.push(['stream', text, prepareStream]);
      return { url: 'astra-audio://reader/' + requestId };
    },
    localVoiceStreamWait: async () => ({ audio: new Uint8Array(46), mimeType: 'audio/wav' }),
    localVoiceCancel: async () => true,
  }, { Audio });
  const warmed = '这段先在声音面板准备。';
  const cold = '这是一段从未读过的文字。';
  const unexpected = cause => { throw cause; };
  try {
    await transport.warmClip(warmed, referenceOptions);
    assert.equal(transport.ready(warmed, referenceOptions, { prime: true }), true);
    assert.equal(transport.ready(cold, referenceOptions, { prime: true }), false);
    assert.equal(audio.length, 2);
    const [temporary, first] = audio;
    await transport.start(warmed, referenceOptions, () => {}, unexpected, { explicit: true, prime: true });
    assert.deepEqual(events, [['stream', warmed, true], ['pause', temporary], ['play', first]]);
    await transport.start(cold, referenceOptions, () => {}, unexpected, { explicit: true, prime: true });
    assert.equal(events[3][0], 'pause');
    assert.deepEqual(events[4], ['stream', cold, undefined]);
    assert.match(events[5][1].src, /^astra-audio:/u);
  } finally {
    transport.discardWarmClip?.();
    await transport.cancel();
  }
});

test('尚在准备的声线直接开始同一个音频流，当前段无需等完整音频返回', async () => {
  const opened = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const events = [];
  class Audio {
    constructor(src) { this.src = src; }
    play() { events.push(['play', this.src]); return Promise.resolve(); }
    pause() {}
    removeAttribute() {}
  }
  const transport = createSpeechTransport({
    localVoiceStatus: async () => ({
      available: true, referenceStreaming: true,
      voices: [{ id: referenceOptions.voice, locale: 'zh-CN', gender: 'female', available: true }],
    }),
    localVoiceSynthesize: async () => assert.fail('Voice switch must reuse the already open stream'),
    localVoiceStreamOpen: ({ text, prepareStream, requestId }) => {
      events.push(['open', text, prepareStream]);
      return opened.promise.then(() => ({ url: 'astra-audio://reader/' + requestId }));
    },
    localVoiceStreamWait: () => finished.promise,
    localVoiceCancel: async () => true,
  }, { Audio });
  const text = '准备过程中切换，必须播放这一句。';
  const preparing = transport.warmClip(text, referenceOptions);
  try {
    await immediate();
    const starting = transport.start(text, referenceOptions, () => {}, error => { throw error; }, { explicit: true, prime: true });
    opened.resolve();
    await starting;
    assert.deepEqual(events[0], ['open', text, true]);
    assert.equal(events.length, 2);
    assert.equal(events[1][0], 'play');
    assert.match(events[1][1], /^astra-audio:/u);
    finished.resolve({ audio: new Uint8Array(46), mimeType: 'audio/wav' });
    assert.equal((await preparing).bytes.byteLength, 46);
    assert.equal(events.length, 2);
  } finally {
    opened.resolve();
    finished.resolve();
    transport.discardWarmClip();
    await transport.cancel();
  }
});

test('跳回已朗读文本立即播放原音频，冷文本仍等待旧任务取消', async () => {
  const last = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  const calls = [];
  const played = [];
  const voice = referenceOptions.voice;
  const options = { ...referenceOptions, voice };
  const cold = '这是首次打开的句子。';
  const cached = '这是刚刚朗读过的句子。';
  class Audio {
    constructor(src) { this.src = src; }
    play() { played.push(this.src); return Promise.resolve(); }
    pause() {}
    removeAttribute() { this.src = ''; }
  }
  const transport = createSpeechTransport({
    localVoiceStatus: async () => ({
      available: true, referenceStreaming: true,
      voices: [{ id: voice, locale: 'zh-CN', gender: 'female', available: true }],
    }),
    localVoiceCachedStream: async ({ text, voice: selected }) => {
      calls.push(['cache', text, selected]);
      if (text === cached) return { audio: new Uint8Array(46), mimeType: 'audio/wav' };
    },
    localVoiceSynthesize: async () => assert.fail('Always use the stream or its exact waveform'),
    localVoiceStreamOpen: async ({ text, requestId }) => {
      calls.push(['stream', text]);
      return { url: 'astra-audio://reader/' + requestId };
    },
    localVoiceStreamWait: () => last.promise,
    localVoiceCancel: () => stopping.promise,
  }, { Audio });
  const unexpected = cause => { throw cause; };
  try {
    await transport.start('正在合成的长句。', options, () => {}, unexpected);
    const replay = transport.start(cached, options, () => {}, unexpected, { explicit: true });
    await immediate();
    assert.deepEqual(calls.slice(0, 2), [['stream', '正在合成的长句。'], ['cache', cached, voice]]);
    assert.match(played[1], /^blob:/u, 'the cache may play while native cancellation is still pending');
    await replay;

    const uncached = transport.start(cold, options, () => {}, unexpected, { explicit: true });
    await immediate();
    assert.deepEqual(calls.at(-1), ['cache', cold, voice]);
    assert.equal(played.length, 2);
    stopping.resolve(true);
    last.resolve({});
    await uncached;
    assert.deepEqual(calls.at(-1), ['stream', cold]);
    assert.match(played[2], /^astra-audio:/u);
  } finally {
    stopping.resolve(true);
    last.resolve({});
    await transport.cancel();
  }
});

test('快速翻阅期间推迟空闲预热，停留和首次进书的等待不增加',async()=>{
 const {narrationPrewarmDelay}=await import('../renderer/playback.mjs');
 for (const k of ['reference','zhixia','chenzhou','yuanshan']){
   const voice='local:zh-CN-'+k;
   assert.equal(narrationPrewarmDelay(voice),50);
   assert.equal(narrationPrewarmDelay(voice,800),50);
   assert(narrationPrewarmDelay(voice,240)>400);
 }
});

function printedPage(rows) {
  let text = '';
  const blocks = rows.map(([value, left, top, right, size = 10, type = 'paragraph']) => {
    if (text) text += '\n\n';
    const start = text.length;
    text += value;
    const bounds = [left, top - size, right, top];
    return { start, end: text.length, type, text: value, direction: 'ltr', bounds,
      lines: [{ text: value, bounds, direction: 'ltr' }] };
  });
  return { text, blocks };
}

async function readFrom(layout, requested, expected) {
  const starts = [];
  const playback = makePlayback({
    pageCount: 1, getPage: () => layout, preferences: () => referenceOptions, changed() {},
    failed(error) { throw error; },
    transport: { cancel() {}, start(text, _options, done) { starts.push({ text, done }); } },
  });
  const copy = structuredClone(layout);
  try {
    await playback.seek(1, requested, { playing: true, explicit: true });
    for (const [i, [index, text, through]] of expected.entries()) {
      assert.equal(starts[i]?.text, text);
      assert.equal(playback.state.sentence, index);
      if (through !== undefined) assert.equal(playback.spokenThrough(1, index), through);
      starts[i].done();
      await immediate();
    }
    assert.deepEqual(layout, copy);
    assert.equal(starts.length, expected.length);
    assert.ok(playback.state.finished);
  } finally { playback.stop(); }
}

test('一行写满后接短行，同一个词只合成一次，第二行起播也从完整语句开始', async () => {
  const layout = printedPage([['天色将晚，归鸟从旅人头顶上飞掠', 20, 200, 210],
    ['过，消失在远方。', 4, 185, 93], ['他微微一笑。', 20, 170, 95]]);
  const expected = [[0, '天色将晚，归鸟从旅人头顶上飞掠过，消失在远方。', 1], [2, '他微微一笑。']];
  await readFrom(layout, 0, expected);
  await readFrom(layout, 1, expected);
});

test('跨行首字下沉只还原到朗读开头，保留正文、原句号与后续位置', async () => {
  const layout = printedPage([['天我们在路边又见到了徐霞', 65, 200, 210],
    ['那', 23, 200, 43, 20, 'heading'], ['客，他正认真地俯身打', 55, 188, 205],
    ['量着一块石头。后来他走了。', 4, 176, 205]]);
  await readFrom(layout, 2, [[0, '那天我们在路边又见到了徐霞客，他正认真地俯身打量着一块石头。', 3], [4, '后来他走了。']]);
});

test('中文硬折行和引号内跨行去掉换行，不合并诗行、空行、缩进或英文', async () => {
  await readFrom({ text: '天空慢慢暗了下来，街道两旁的银\r\n杏树也渐渐模糊。' },
    0, [[0, '天空慢慢暗了下来，街道两旁的银杏树也渐渐模糊。', 1]]);
  await readFrom({ text: '她轻声问：“你有没有见过一只橘\n黄色的猫？”' }, 0,
    [[0, '她轻声问：“你有没有见过一只橘黄色的猫？”']]);
  await readFrom({ text: '海上生明月\n天涯共此时\n\n长长的目录行也可能刚好以汉字结束\n　　另一段从这里开始。\nGood night.' },
    0, [[0, '海上生明月'], [1, '天涯共此时'], [2, '长长的目录行也可能刚好以汉字结束'], [3, '另一段从这里开始。'], [4, 'Good night.']]);
});

test('保留标题、脚注和跨栏边界，不根据单字误判下沉首字', async () => {
  const layout = printedPage([['这里是一行没有使用标点的长句', 4, 210, 210],
    ['序', 85, 180, 105, 20, 'heading'], ['一段新文字接在这里另起一行', 10, 150, 205],
    ['这是右栏。', 220, 135, 310], ['注释另起。', 4, 120, 85, 10, 'footnote']]);
  await readFrom(layout, 0, layout.blocks.map((block, i) => [i, block.text]));
});


test('PDF 中的下沉首字高亮定位到原始独立句，保持相邻文字可定位', async () => {
  const { positionedRows } = await import('../renderer/positioned-page.mjs');
  const { sentences } = await import('../renderer/playback.mjs');
  const text = '年山下的田野里盛开着一片\n\n那\n\n花海。';
  const items = [{ text: '那', x: .1, y: .12, height: .08, width: .08 }, { text: ' ' },
    { text: text.split('\n')[0], x: .26, y: .12, height: .04 }, { text: '花海。', x: .24, y: .163, height: .04 }];
  assert.deepEqual(positionedRows({ items }, text, sentences(text)).map(row => row.runs[0].sentence),
    [1, undefined, 0, 2]);
  items[0].y = .01;
  assert.equal(positionedRows({ items }, text, sentences(text))[0].runs[0].sentence, undefined);
});

test('窄栏短行按中文词界确认跨行，忽略行末空格但保留真正的段落、空行和章名', async () => {
  await readFrom({ text: '那群鸟儿掠  \r\n过了树梢。' }, 1, [[0, '那群鸟儿掠过了树梢。', 1]]);
  await readFrom({ text: '他们都是移\n民家庭。\n\n第一章\n我在这里。\n\n那群鸟儿掠\n\n过了树梢。' }, 0,
    [[0, '他们都是移民家庭。', 1], [2, '第一章'], [3, '我在这里。'], [4, '那群鸟儿掠'], [5, '过了树梢。']]);
});

test('上一句、下一句以连读后的整句为单位，末页末句不循环播放', async () => {
  const starts = [];
  const layout = printedPage([['天色将晚，归鸟从旅人头顶上飞掠', 20, 200, 210],
    ['过，消失在远方。', 4, 185, 93], ['那群鸟儿也从我的头顶轻轻飞掠', 20, 170, 210],
    ['过，逐渐远去。', 4, 155, 100]]);
  const player = makePlayback({
    pageCount: 2, getPage: () => layout, preferences: () => referenceOptions, changed() {},
    failed(error) { throw error; },
    transport: { cancel() {}, start(text) { starts.push(text); } },
  });
  try {
    await player.stepSentence(1);
    assert.equal(player.state.sentence, 2);
    assert.deepEqual(starts, []);
    await player.seek(1, 0, { playing: true });
    await player.stepSentence(1);
    assert.equal(player.state.sentence, 2);
    await player.stepSentence(-1);
    assert.equal(player.state.sentence, 0);
    assert.deepEqual(starts, [layout.blocks[0].text + layout.blocks[1].text,
      layout.blocks[2].text + layout.blocks[3].text, layout.blocks[0].text + layout.blocks[1].text]);
    await player.stepSentence(1);
    await player.stepSentence(1);
    assert.equal(player.state.page, 2);
    assert.equal(player.state.sentence, 0);
    await player.stepSentence(1);
    await player.stepSentence(1);
    assert.equal(player.state.sentence, 2);
    assert.equal(starts.length, 6);
  } finally { player.stop(); }
});

test('另一栏的右边缘不会阻断左栏的连读，换栏本身保持独立', async () => {
  const page = printedPage([['这时走在路边的旅人看见空中的飞', 10, 200, 155],
    ['鸟一起划过天际。', 10, 185, 100], ['下一栏另起。', 185, 200, 325]]);
  await readFrom(page, 1, [[0, '这时走在路边的旅人看见空中的飞鸟一起划过天际。', 1], [2, '下一栏另起。']]);
});