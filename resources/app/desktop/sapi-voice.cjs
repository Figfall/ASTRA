const { spawn } = require('node:child_process');
const path = require('node:path');

const actions = ['list', 'speak', 'status', 'pause', 'resume', 'stop'];
const states = new Set(['idle', 'playing', 'paused', 'completed', 'stopped']);
const workerErrors = new Set([
  'sapi-unavailable', 'no-audio-output', 'voice-not-found', 'native-speech-error', 'stale-utterance',
]);
const voiceIdPattern = /^sapi:[a-zA-Z0-9_-]{1,96}$/;
const maxTextLength = 20_000;
const maxFrameLength = 65_536;

function failure(code, diagnostics = {}) {
  return { ok: false, state: 'error', code, ...diagnostics };
}

function playbackInput(input) {
  if (!input || typeof input !== 'object' || typeof input.text !== 'string'
      || !input.text.trim() || input.text.length > maxTextLength || input.text.includes('\u0000')) return null;
  const { text, voiceId, rate = 1, volume = 1 } = input;
  if (voiceId !== undefined && (typeof voiceId !== 'string' || !voiceIdPattern.test(voiceId))) return null;
  if (!Number.isFinite(rate) || rate < 0.25 || rate > 4
      || !Number.isFinite(volume) || volume < 0 || volume > 1) return null;
  return { text, voiceId, rate, volume };
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function responseFor(action, message) {
  if (message.ok === false && workerErrors.has(message.code)) {
    const diagnostics = {};
    if (Number.isInteger(message.hresult) && message.hresult < 0 && message.hresult >= -0x80000000) {
      diagnostics.hresult = message.hresult;
    }
    if (positiveInteger(message.utteranceId)) diagnostics.utteranceId = message.utteranceId;
    return failure(message.code, diagnostics);
  }
  if (message.ok !== true) return failure('worker-protocol-error');
  if (action === 'list') {
    if (!Array.isArray(message.voices) || message.voices.length > 128
        || !Number.isInteger(message.audioOutputs) || message.audioOutputs < 0) {
      return failure('worker-protocol-error');
    }
    const voices = message.voices.filter(voice => voice && typeof voice.id === 'string'
      && voiceIdPattern.test(voice.id) && typeof voice.name === 'string' && voice.name)
      .map(({ id, name, locale, gender }) => ({
        id,
        name: name.slice(0, 160),
        locale: typeof locale === 'string' && /^[a-zA-Z0-9-]{1,32}$/.test(locale) ? locale : '',
        gender: ['female', 'male', 'neutral'].includes(gender) ? gender : '',
      }));
    return { ok: true, voices, audioOutputs: message.audioOutputs };
  }
  if (!states.has(message.state)) return failure('worker-protocol-error');
  const reply = { ok: true, state: message.state };
  if (positiveInteger(message.utteranceId)) reply.utteranceId = message.utteranceId;
  for (const key of ['offset', 'length']) {
    if (Number.isInteger(message[key]) && message[key] >= 0 && message[key] <= maxTextLength) reply[key] = message[key];
  }
  return reply;
}

function registerSapiVoice(ipc, {
  platform = process.platform,
  spawnProcess = spawn,
  timeoutMs = 8_000,
} = {}) {
  let session;
  let lastRequestId = 0;
  let interruptedSpeech;
  let disposed = false;

  function end(current, code, terminate = false) {
    if (session !== current) return;
    session = undefined;
    if (current.utteranceId) {
      interruptedSpeech = failure(code, { utteranceId: current.utteranceId });
    }
    for (const { timer, resolve } of current.pending.values()) {
      clearTimeout(timer);
      resolve(interruptedSpeech || failure(code));
    }
    current.pending.clear();
    if (terminate) current.child.kill();
  }

  function receive(current, chunk) {
    if (current !== session) return;
    current.buffer += chunk;
    let newline;
    while ((newline = current.buffer.indexOf('\n')) >= 0) {
      if (newline > maxFrameLength) return end(current, 'worker-protocol-error', true);
      const line = current.buffer.slice(0, newline);
      current.buffer = current.buffer.slice(newline + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return end(current, 'worker-protocol-error', true);
      }
      const request = current.pending.get(message?.requestId);
      if (!request) continue;
      const reply = responseFor(request.action, message);
      const invalidStart = request.action === 'speak' && reply.ok
        && (reply.utteranceId !== message.requestId || !['playing', 'completed'].includes(reply.state));
      const invalidControl = request.utteranceId !== undefined && reply.ok
        && reply.utteranceId !== request.utteranceId;
      const invalidStatus = request.action === 'status' && current.utteranceId && reply.ok
        && reply.utteranceId !== current.utteranceId;
      if (reply.code === 'worker-protocol-error' || invalidStart || invalidControl || invalidStatus) {
        return end(current, 'worker-protocol-error', true);
      }
      current.pending.delete(message.requestId);
      clearTimeout(request.timer);
      if (request.action === 'speak' && reply.ok) {
        current.utteranceId = reply.state === 'playing' ? reply.utteranceId : undefined;
      } else if (reply.utteranceId === current.utteranceId
          && (reply.state === 'completed' || reply.state === 'stopped')) {
        current.utteranceId = undefined;
      }
      request.resolve(reply);
      if (request.action === 'stop' && !reply.ok && reply.code !== 'stale-utterance') {
        return end(current, reply.code, true);
      }
      if (reply.code === 'native-speech-error') return end(current, reply.code, true);
    }
    if (current.buffer.length > maxFrameLength) end(current, 'worker-protocol-error', true);
  }

  function start() {
    const executable = path.win32.join(
      process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
    );
    const child = spawnProcess(executable, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, 'sapi-worker.ps1'),
    ], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
    const current = { child, buffer: '', pending: new Map() };
    session = current;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => receive(current, chunk));
    child.stdout.on('error', () => end(current, 'worker-unavailable', true));
    child.stdin.on('error', () => end(current, 'worker-unavailable', true));
    child.on('error', () => end(current, 'worker-unavailable', true));
    child.on('close', () => end(current, 'worker-unavailable'));
    return current;
  }

  async function request(action, payload) {
    if (disposed) return failure('disposed');
    if (platform !== 'win32') return failure('unsupported-platform');

    let input;
    if (action === 'speak') {
      input = playbackInput(payload);
      if (!input) return failure('invalid-input');
      interruptedSpeech = undefined;
    } else if (action === 'pause' || action === 'resume' || action === 'stop') {
      if (!positiveInteger(payload)) return failure('invalid-input');
      input = { utteranceId: payload };
    }
    if (action === 'status' && interruptedSpeech) return interruptedSpeech;
    if (!session && action !== 'list' && action !== 'speak') return { ok: true, state: 'idle' };

    let current;
    try {
      current = session || start();
    } catch {
      return failure('worker-unavailable');
    }
    if (current.pending.size >= 32) return failure('worker-busy');
    const requestId = ++lastRequestId;
    return new Promise(resolve => {
      const timer = setTimeout(() => end(current, 'worker-timeout', true), timeoutMs);
      current.pending.set(requestId, { action, utteranceId: input?.utteranceId, resolve, timer });
      const frame = JSON.stringify({ requestId, action, input }) + '\n';
      current.child.stdin.write(frame, 'utf8', error => {
        if (error) end(current, 'worker-unavailable', true);
      });
    });
  }

  for (const action of actions) {
    ipc.handle(`astra:sapi-${action}`, (_event, payload) => request(action, payload));
  }
  return {
    dispose() {
      disposed = true;
      if (session) end(session, 'disposed', true);
    },
  };
}

module.exports = { registerSapiVoice };
