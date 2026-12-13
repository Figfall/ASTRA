const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter, once } = require('node:events');
const { startQwenWorker, qwenVoiceId } = require('../desktop/local-voice-qwen.cjs');
const { makeLocalVoice } = require('../desktop/local-voice.cjs');

function harness(t, { timeout = false } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'astra-voice-test-'));
  const installation = { root, executable: path.join(root, 'fixture.exe'), model: root };
  const child = new EventEmitter();
  const sibling = path.join(root, 'astra-qwen-existing');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'server.json'), 'existing');
  child.kill = () => { child.killed = true; };
  let config, directory;
  function spawnProcess(executable, args, options) {
    assert.equal(executable, installation.executable);
    assert.equal(options.cwd, root);
    config = JSON.parse(fs.readFileSync(args[1], 'utf8'));
    directory = path.dirname(args[1]);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(options.env.TEMP, directory);
    return child;
  }
  async function request() {
    if (timeout) throw Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' });
    const data = config.models.map(model => ({ ...model, configured: true, loaded: true }));
    return { ok: true, body: [Buffer.from(JSON.stringify({ data }))] };
  }
  const options = { spawnProcess, request, temporaryRoot: root, startupTimeout: 120 };
  t.after(() => {
    child.emit('close', 0);
    assert.equal(fs.readFileSync(path.join(sibling, 'server.json'), 'utf8'), 'existing');
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { child, installation, options, configDir: () => directory };
}

test('closing the narrator removes its private config synchronously before native close', async t => {
  const { child, installation, options, configDir } = harness(t);
  const worker = startQwenWorker(installation, options);
  const message = once(worker, 'message');
  worker.send({ requestId: 'start', warmup: 'qwen' });
  assert.equal((await message)[0].warmed, true);
  assert.ok(fs.existsSync(path.join(configDir(), 'server.json')));
  worker.kill();
  assert.ok(child.killed);
  assert.equal(fs.existsSync(configDir()), false);
  worker.kill();
  child.emit('close', 0);
  await worker.stopped;
});

test('a replacement directory at the old config path is preserved', async t => {
  const { child, installation, options, configDir } = harness(t);
  const worker = startQwenWorker(installation, options);
  const message = once(worker, 'message');
  worker.send({ requestId: 'start', warmup: 'qwen' });
  await message;
  const dir = configDir();
  fs.renameSync(dir, dir + '-old');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'server.json'), 'unrelated');
  worker.kill();
  child.emit('close', 0);
  assert.equal(fs.readFileSync(path.join(dir, 'server.json'), 'utf8'), 'unrelated');
});

test('loopback failure reports connection timeout, and shutdown never blames a missing model', async t => {
  const { installation, options, configDir } = harness(t, { timeout: true });
  const voice = makeLocalVoice({ root: installation.root, qwenInstallation: installation,
    cloneInstallation: null, forkQwen: item => startQwenWorker(item, options) });
  const sample = { voice: qwenVoiceId, purpose: 'reading', text: '测试文段。', requestId: 'test' };
  try {
    await assert.rejects(voice.synthesize(sample), /连接本机千问语音服务超时/u);
    assert.equal(fs.existsSync(configDir()), false);
  } finally { voice.close(); }
  await assert.rejects(voice.synthesize(sample), /服务已关闭/u);
});

test('离线普通话保留信件编号、年份、百分数和全角数字，原文及其他声线不变', () => {
  const { prepareLocalVoiceText } = require('../desktop/local-voice-text.cjs');
  const speak = text => prepareLocalVoiceText(text, 'zipvoice');
  assert.equal(speak('清晨第109封来信抵达。'), '清晨第一百零九封来信抵达。');
  assert.equal(speak('那是2026年12月13日。'), '那是二零二六年十二月十三日。');
  assert.equal(speak('水位下降了１２．５０％。'), '水位下降了百分之十二点五零。');
  assert.equal(speak('编号005，第1010页，共10012册。'), '编号零零五，第一千零一十页，共一万零一十二册。');
  assert.equal(speak('读到2026页，20.03 %。'), '读到二千零二十六页，百分之二十点零三。');
  assert.equal(speak('Chapter 12'), 'Chapter 12');
  assert.equal(prepareLocalVoiceText('第15页', 'kokoro'), '第15页');
});
test('时间根据上下文读时分，千分符不会切断金额，比分和列举不误处理', () => {
  const {prepareLocalVoiceText}=require('../desktop/local-voice-text.cjs');
  const speak = text => prepareLocalVoiceText(text,'zipvoice');
  assert.equal(speak('列车将在08:05到站。'),'列车将在八点零五分到站。');
  assert.equal(speak('下午3：20，我们在车站见。'),'下午三点二十分，我们在车站见。');
  assert.equal(speak('上午10:00分开门。'),'上午十点零分开门。');
  assert.equal(speak('上午10:00开门。'),'上午十点整开门。');
  assert.equal(speak('花了12,350.50元。'),'花了一万二千三百五十点五零元。');
  assert.equal(speak('藏书1,002,008册。'),'藏书一百万二千零八册。');
  for(const text of ['比分3:20','比例为12:30','时间25:30无效','上午10:10:12']) assert.doesNotMatch(speak(text),/点/);
  assert.equal(speak('选1,2,3项。'),'选一,二,三项。');
});
test('寒暖温度和负数保留符号、单位，区间与编号不误读为负数',()=>{
 const {prepareLocalVoiceText}=require('../desktop/local-voice-text.cjs');
 const s=text=>prepareLocalVoiceText(text,'zipvoice');
 assert.equal(s('山顶气温降至−3.5°C。'),'山顶气温降至零下三点五摄氏度。');
 assert.equal(s('清晨只有-12℃。'),'清晨只有零下十二摄氏度。');
 assert.equal(s('水温３０ ℃，室温75 °F。'),'水温三十摄氏度，室温七十五华氏度。');
 assert.equal(s('增长率为－2.8%，-4米。'),'增长率为负百分之二点八，负四米。');
 assert.equal(s('温度15-20°C，A-123型号。'),'温度十五-二十摄氏度，A-一百二十三型号。');
 assert.equal(s('2026-12-13，零下-3℃。'),'二千零二十六-十二-十三，零下三摄氏度。');
 assert.equal(s('At -3°C.'),'At -3°C.');
});
test('有日期语境才展开年月日，核对闰年、分隔符和版本号',()=>{
 const {prepareLocalVoiceText}=require('../desktop/local-voice-text.cjs');
 const s=t=>prepareLocalVoiceText(t,'zipvoice');
 assert.equal(s('信上写着2026-12-13。'),'信上写着二零二六年十二月十三日。');
 assert.equal(s('她在2024/02/29到站。'),'她在二零二四年二月二十九日到站。');
 assert.equal(s('新版发行于2025.03.08。'),'新版发行于二零二五年三月八日。');
 assert.equal(s('日期：２０２１-３-４日。'),'日期：二零二一年三月四日。');
 for(const text of ['版本2026.12.13','日期是2025-02-29','编号2021-09-01','发行于2020.12.11.1','在2021-03/01','在2021-04-31','在2021-00-08'])
   assert.doesNotMatch(s(text),/年/);
});