'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

// Standard Azure Speech and Azure China regional endpoints.
const chinaRegions = new Set(['chinaeast2', 'chinanorth2', 'chinanorth3']);
const regions = [
  'australiaeast', 'brazilsouth', 'canadacentral', 'canadaeast', 'centralindia',
  'centralus', 'eastasia', 'eastus', 'eastus2', 'francecentral', 'germanywestcentral',
  'italynorth', 'japaneast', 'japanwest', 'koreacentral', 'northcentralus', 'northeurope',
  'norwayeast', 'qatarcentral', 'southafricanorth', 'southcentralus', 'southeastasia',
  'swedencentral', 'switzerlandnorth', 'switzerlandwest', 'uaenorth', 'uksouth',
  'ukwest', 'westcentralus', 'westeurope', 'westus', 'westus2', 'westus3', ...chinaRegions,
];
const voicePattern = /^([a-z]{2,3}(?:-[A-Za-z]{2,8}){1,3})-[A-Za-z0-9]+Neural$/;
const retiredVoices = new Set(['zh-cn-xiaoxiaoneural', 'zh-cn-yunxineural']);
const requestIdPattern = /^[A-Za-z0-9-]{1,64}$/;
const keyPattern = /^[A-Za-z0-9]{16,128}$/;
const maxTextUnits = 5000;
const maxResponseBytes = 6 * 1024 * 1024;
const maxVoiceSegments = 48;
const maxCachedEntries = 32;
const maxCachedBytes = 12 * 1024 * 1024;
const maxRetries = 2;
const maxRetryWaitMs = 2000;
const temporaryStatuses = new Set([408, 429, 500, 502, 503, 504]);
const temporaryNetworkCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

class AzureVoiceError extends Error {}

function validVoice(value) {
  return typeof value === 'string' && value.length < 128 && voicePattern.test(value);
}

function availableVoice(value) {
  return validVoice(value) && !retiredVoices.has(value.toLowerCase());
}

function escapeXml(value) {
  return value.replace(/[<>&"']/g, character => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  })[character]);
}

function renderSsml(text, voice, segments) {
  const language = voicePattern.exec(voice)[1];
  if (segments === undefined) segments = [{ text, voice }];
  if (!Array.isArray(segments) || !segments.length || segments.length > maxVoiceSegments) {
    throw new AzureVoiceError('Azure 混读片段无效。');
  }
  let offset = 0;
  const elements = Array.from(segments, segment => {
    const content = segment?.text;
    if (typeof content !== 'string' || !content.length || !availableVoice(segment.voice) || !text.startsWith(content, offset) ||
        (offset > 0 && /[\ud800-\udbff]$/.test(text[offset - 1]) && /^[\udc00-\udfff]/.test(content))) {
      throw new AzureVoiceError('Azure 混读片段无效。');
    }
    offset += content.length;
    const validText = content.toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
    return '<voice name="' + segment.voice + '">' + escapeXml(validText) + '</voice>';
  });
  if (offset !== text.length) throw new AzureVoiceError('Azure 混读片段与原文不符。');
  return '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="' + language +
    '">' + elements.join('') + '</speak>';
}

function responseError(status) {
  if (status === 401 || status === 403) return 'Azure 语音鉴权失败，请核对密钥和区域。';
  if (status === 429) return 'Azure 语音服务已达到访问限制或配额。';
  if (status === 400 || status === 404) return 'Azure 语音服务无法使用该区域或声线，请检查配置。';
  return 'Azure 语音服务返回错误（HTTP ' + status + '）。';
}

function retryAfter(headers) {
  const value = headers.get('retry-after')?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 0;
}

async function readAudio(response) {
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'audio/mpeg' && mediaType !== 'audio/mp3') {
    await response.body?.cancel();
    throw new AzureVoiceError('Azure 语音服务未返回 MP3 音频。');
  }
  if (!response.body || Number(response.headers.get('content-length')) > maxResponseBytes) {
    await response.body?.cancel();
    throw new AzureVoiceError('Azure 返回的音频体积超出限制。');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) throw new AzureVoiceError('Azure 返回的音频体积超出限制。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!bytes) throw new AzureVoiceError('Azure 返回了空音频。');
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}

async function requestAudio(request, url, options, retries) {
  let waitedForQuota = false;
  for (let attempt = 0; ; attempt++) {
    options.signal.throwIfAborted();
    const backoff = 180 * 2 ** attempt;
    let response;
    try {
      response = await request(url, options);
      if (response.ok) return await readAudio(response);
    } catch (error) {
      const code = error?.cause?.code || error?.code;
      if (options.signal.aborted || attempt >= retries || !temporaryNetworkCodes.has(code)) throw error;
      await wait(backoff, undefined, { signal: options.signal });
      continue;
    }
    await response.body?.cancel().catch(() => {});
    const limited = response.status === 429;
    const cooldown = Math.max(limited ? 600 : backoff, retryAfter(response.headers));
    if (attempt >= retries || !temporaryStatuses.has(response.status) || cooldown > maxRetryWaitMs || (limited && waitedForQuota)) {
      throw new AzureVoiceError(responseError(response.status));
    }
    if (limited) waitedForQuota = true;
    await wait(cooldown, undefined, { signal: options.signal });
  }
}

function createAzureVoice({
  safeStorage, settingsFile, io = fs, request = globalThis.fetch, timeoutMs = 25000,
}) {
  const asynchronousStorage = typeof safeStorage?.isAsyncEncryptionAvailable === 'function' &&
    typeof safeStorage.encryptStringAsync === 'function' && typeof safeStorage.decryptStringAsync === 'function';
  const jobs = new Map();
  const audioCache = new Map();
  let cachedBytes = 0;
  let revision = 0;
  let closed = false;

  async function storageAvailable() {
    if (!safeStorage) return false;
    try {
      if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') return false;
      return !!(asynchronousStorage ? await safeStorage.isAsyncEncryptionAvailable() :
        safeStorage.isEncryptionAvailable?.());
    } catch {
      return false;
    }
  }

  function readOptions() {
    try {
      const raw = io.readFileSync(settingsFile, 'utf8');
      if (raw.length > 8192) return null;
      const config = JSON.parse(raw);
      return config?.version === 1 && regions.includes(config.region) && (config.voice === '' || validVoice(config.voice)) &&
          typeof config.encrypted === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(config.encrypted)
        ? config : null;
    } catch {
      return null;
    }
  }

  function writeOptions(config) {
    const temporary = settingsFile + '.' + randomUUID() + '.new';
    try {
      io.writeFileSync(temporary, JSON.stringify(config), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      io.renameSync(temporary, settingsFile);
    } finally {
      try { io.rmSync(temporary, { force: true }); } catch {}
    }
  }

  async function status() {
    const available = !closed && await storageAvailable();
    const options = available ? readOptions() : null;
    return {
      available, enabled: !!options, region: options?.region ?? '', voice: options?.voice ?? '',
      regions: [...regions],
    };
  }

  function cancel(requestId) {
    const job = jobs.get(requestId);
    if (!job) return false;
    jobs.delete(requestId);
    job.controller.abort(new AzureVoiceError('Azure 朗读已取消。'));
    return true;
  }

  function cancelAll() {
    for (const requestId of jobs.keys()) cancel(requestId);
  }

  function clearCache() {
    audioCache.clear();
    cachedBytes = 0;
  }

  function getCachedAudio(id) {
    const audio = audioCache.get(id);
    if (!audio) return;
    audioCache.delete(id);
    audioCache.set(id, audio);
    return audio.slice(0);
  }

  function rememberAudio(id, audio) {
    const previous = audioCache.get(id);
    if (previous) {
      cachedBytes -= previous.byteLength;
      audioCache.delete(id);
    }
    audioCache.set(id, audio.slice(0));
    cachedBytes += audio.byteLength;
    while (audioCache.size > maxCachedEntries || cachedBytes > maxCachedBytes) {
      const oldest = audioCache.keys().next().value;
      cachedBytes -= audioCache.get(oldest).byteLength;
      audioCache.delete(oldest);
    }
  }

  async function configure(input) {
    if (closed) throw new AzureVoiceError('Azure 语音服务已关闭。');
    if (input?.enabled === false) {
      revision += 1;
      cancelAll();
      clearCache();
      try {
        io.rmSync(settingsFile, { force: true });
      } catch {
        throw new AzureVoiceError('无法删除 Azure 语音配置。');
      }
      return status();
    }
    if (input?.enabled !== true) throw new AzureVoiceError('请明确启用 Azure 语音。');
    const region = typeof input.region === 'string' ? input.region.trim().toLowerCase() : '';
    const previousVoice = readOptions()?.voice;
    const voice = input.voice == null ? (availableVoice(previousVoice) ? previousVoice : '') :
      (typeof input.voice === 'string' ? input.voice.trim() : input.voice);
    const key = typeof input.key === 'string' && input.key.length < 256 ? input.key.trim() : '';
    if (!regions.includes(region)) throw new AzureVoiceError('请选择受支持的 Azure 公共区域。');
    if (voice !== '' && !availableVoice(voice)) throw new AzureVoiceError('请输入可用的 Azure Neural 声线名称。');
    if (!keyPattern.test(key)) throw new AzureVoiceError('请输入有效的 Azure 语音资源密钥。');
    const change = ++revision;
    if (!await storageAvailable()) throw new AzureVoiceError('当前系统无法安全存储 Azure 密钥。');
    try {
      const encrypted = asynchronousStorage ? await safeStorage.encryptStringAsync(key) : safeStorage.encryptString(key);
      if (change !== revision || closed) throw new AzureVoiceError('Azure 语音配置更新已取消。');
      writeOptions({ version: 1, region, voice, encrypted: encrypted.toString('base64') });
      cancelAll();
      clearCache();
    } catch (error) {
      if (error instanceof AzureVoiceError) throw error;
      throw new AzureVoiceError('无法安全保存 Azure 语音配置。');
    }
    return status();
  }

  async function synthesize(input) {
    const { requestId, text, purpose = 'reading' } = input ?? {};
    if (closed) throw new AzureVoiceError('Azure 语音服务已关闭。');
    if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) {
      throw new AzureVoiceError('Azure 语音请求编号无效。');
    }
    if (typeof text !== 'string' || !text.trim()) throw new AzureVoiceError('没有可朗读的文字。');
    if (text.length > maxTextUnits) throw new AzureVoiceError('这段文字过长，无法一次朗读。');
    if (purpose !== 'reading' && purpose !== 'preview') throw new AzureVoiceError('Azure 语音请求用途无效。');
    if (jobs.has(requestId) || [...jobs.values()].some(job => job.purpose === purpose)) {
      throw new AzureVoiceError('已有 Azure 语音任务在进行。');
    }
    const options = readOptions();
    if (!options) throw new AzureVoiceError('尚未启用 Azure 语音。');
    const voice = input.voice ?? options.voice;
    if (!availableVoice(voice)) throw new AzureVoiceError('请选择可用的 Azure 朗读声线。');
    const body = renderSsml(text, voice, input.segments);
    const cacheId = createHash('sha256').update(options.region + '\0' + options.encrypted + '\0').update(body).digest('hex');

    const controller = new AbortController();
    const job = { controller, purpose };
    jobs.set(requestId, job);
    const timeout = setTimeout(() => controller.abort(new AzureVoiceError('Azure 语音服务响应超时。')), timeoutMs);
    timeout.unref?.();
    try {
      if (!await storageAvailable()) throw new AzureVoiceError('当前系统无法安全读取 Azure 密钥。');
      controller.signal.throwIfAborted();
      const cached = getCachedAudio(cacheId);
      if (cached) return cached;
      let key;
      try {
        const bytes = Buffer.from(options.encrypted, 'base64');
        key = asynchronousStorage ? (await safeStorage.decryptStringAsync(bytes)).result :
          safeStorage.decryptString(bytes);
      } catch {
        throw new AzureVoiceError('无法读取 Azure 语音密钥，请重新保存配置。');
      }
      if (typeof key !== 'string' || !keyPattern.test(key)) {
        throw new AzureVoiceError('Azure 语音密钥无效，请重新保存配置。');
      }
      controller.signal.throwIfAborted();
      const host = chinaRegions.has(options.region) ? '.tts.speech.azure.cn' : '.tts.speech.microsoft.com';
      const url = 'https://' + options.region + host + '/cognitiveservices/v1';
      const audio = await requestAudio(request, url, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': key,
          'Content-Type': 'application/ssml+xml; charset=utf-8',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
          'User-Agent': 'ASTRA-Nova',
        },
        body,
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      }, maxRetries);
      controller.signal.throwIfAborted();
      rememberAudio(cacheId, audio);
      return audio;
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof AzureVoiceError) throw error;
      throw new AzureVoiceError('无法连接 Azure 语音服务。');
    } finally {
      clearTimeout(timeout);
      if (jobs.get(requestId) === job) jobs.delete(requestId);
    }
  }

  function close() {
    closed = true;
    revision += 1;
    cancelAll();
    clearCache();
  }

  return { status, configure, synthesize, cancel, close };
}

function registerAzureVoice(ipc, options) {
  const service = createAzureVoice(options);
  ipc.handle('nova:azure-status', () => service.status());
  ipc.handle('nova:azure-configure', (_event, input) => service.configure(input));
  ipc.handle('nova:azure-synthesize', (_event, input) => service.synthesize(input));
  ipc.handle('nova:azure-cancel', (_event, requestId) => service.cancel(requestId));
  return service;
}

module.exports = { createAzureVoice, registerAzureVoice };
