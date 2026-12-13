const { app, clipboard, dialog, ipcMain, powerSaveBlocker, protocol, safeStorage, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { registerServices } = require('./services.cjs');
const { registerAzureVoice } = require('./azure-voice.cjs');
const { checkRecoveryTarget, inspectBackup, inspectLegacyDirectory, restoreReadingData, writeBackupFromLegacyDirectory } = require('./user-backup.cjs');
const { writeLegacyBackup } = require('./legacy-backup-export.cjs');
const { flagValue, launchRecovery, signalRecoveryFailure, signalRecoveryProgress, signalRecoveryReady } = require('./recovery-profile.cjs');
const { openStartupProfile } = require('./startup-profile.cjs');
const { registerSources } = require('./sources.cjs');
const { supportedName } = require('./supported-documents.cjs');
const { registerSapiVoice } = require('./sapi-voice.cjs');
const { makeRapidProvider } = require('./rapid-provider.cjs');
const { makeLocalVoice } = require('./local-voice.cjs');
const { makeSpeechStreams, speechScheme } = require('./speech-streams.cjs');
const { registerPlaybackPower } = require('./playback-power.cjs');
const { createReadingWindow, setReadingWindowChrome } = require('./window-frame.cjs');
const { extractWordDocument } = require('./word-document.cjs');
const { registerArchiveSources } = require('./archive-sources.cjs');
const { registerRarArchiveSources } = require('./rar-archive-sources.cjs');

// Match the reference renderer's grayscale text on Windows.
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-lcd-text');

protocol.registerSchemesAsPrivileged([{ scheme: speechScheme, privileges: { standard: true, secure: true, stream: true } }]);

const renderer = path.join(__dirname, '../renderer/index.html');
let main;
let local;
let voice;
let sapi;
let sapiPreview;
let sources;
let playbackPower;
let recoveredProfile;
const handoffToken = flagValue(process.argv, '--astra-handoff');
const launchQueue = [];
const ownLaunch = { files: process.argv.filter(value => !value.startsWith('-') && supportedName.test(value)), directory: process.cwd() };
const rapidRoot = path.join(process.resourcesPath, 'rapid-runtime');
const bundledRapidPackages = path.join(rapidRoot, 'packages');
const rapid = makeRapidProvider(process.env.ASTRA_RAPID_PYTHON || process.env.ASTRA_RAPID_PACKAGES
  ? { python: process.env.ASTRA_RAPID_PYTHON, packages: process.env.ASTRA_RAPID_PACKAGES }
  : { python: path.join(rapidRoot, 'python', 'python.exe'), packages: bundledRapidPackages,
    directml: fs.existsSync(path.join(bundledRapidPackages, 'onnxruntime', 'capi', 'DirectML.dll'))
      ? bundledRapidPackages : path.join(rapidRoot, 'directml') });
const localVoice = makeLocalVoice({
  root: process.env.ASTRA_LOCAL_VOICE_BUNDLE || path.join(process.resourcesPath, 'local-voice-runtime'),
});

const speechStreams = makeSpeechStreams(localVoice);

const fromReader = {
  handle(name, execution) {
    ipcMain.handle(name, (event, ...parameters) => {
      const contents = main?.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
        throw new Error('请求不属于本地阅读窗口');
      }
      return execution(event, ...parameters);
    });
  },
};

const localProviders = {
  handle(name, callback) {
    fromReader.handle(name, async (event, ...args) => {
      if (name === 'nova:local-status' || name === 'nova:local-select-bundle') {
        const [existing, preferred] = await Promise.all([callback(event, ...args), rapid.status()]);
        return preferred.available ? { ...existing, rapidOcr: preferred } : existing;
      }
      const request = args[0];
      if (name === 'nova:ocr-image' && ['rapid', 'rapid-primary', 'rapid-legacy'].includes(request?.engine)) {
        const preferred = await rapid.status();
        if (preferred.available && (request.engine === 'rapid' || preferred.variants.includes(request.engine))) {
          return rapid.recognize(request);
        }
      }
      return callback(event, ...args);
    });
  },
};

function modelPreference() {
  return path.join(app.getPath('userData'), 'models.json');
}
function readModelDirectory() {
  try {
    const { directory } = JSON.parse(fs.readFileSync(modelPreference(), 'utf8'));
    return typeof directory === 'string' && path.isAbsolute(directory) ? directory : undefined;
  } catch {
    return undefined;
  }
}
function saveModelDirectory(directory) {
  const filename = modelPreference();
  fs.writeFileSync(filename + '.pending', JSON.stringify({ directory }), { encoding: 'utf8' });
  fs.renameSync(filename + '.pending', filename);
}

function windowState() {
  return { maximized: main.isMaximized(), fullscreen: main.isFullScreen() };
}
function bindWindow() {
  fromReader.handle('astra:window-state', () => windowState());
  fromReader.handle('astra:window-chrome', (_event, surface) => setReadingWindowChrome(main, surface));
  fromReader.handle('astra:save-text', async (_event, name, text) => {
    const { exportText } = require('./text-output.cjs');
    return exportText({ name, text, directory: path.dirname(process.execPath),
      choose: options => dialog.showSaveDialog(main, options) });
  });
  fromReader.handle('astra:copy-text', (_event, text) => {
    if (typeof text !== 'string' || !text.length || text.length > 2_000_000) throw new Error('无法复制这段文字');
    clipboard.writeText(text);
  });
  fromReader.handle('astra:window', (_event, action) => {
    if (action === 'fullscreen') main.setFullScreen(!main.isFullScreen());
    else if (action === 'maximize') main.isMaximized() ? main.unmaximize() : main.maximize();
    else if (action === 'minimize') main.minimize();
    else if (action === 'close') main.close();
    else throw new Error('窗口操作无效');
    return main ? windowState() : null;
  });
}

function notifyLaunch() {
  if (launchQueue.length && main && !main.isDestroyed()) main.webContents.send('astra:documents-pending');
}

async function queueLaunchFiles(argumentsList, directory) {
  for (const argument of argumentsList) {
    if (argument.startsWith('-') || !supportedName.test(argument)) continue;
    try {
      const source = await sources.register(path.resolve(directory, argument));
      if (!launchQueue.some(item => item.id === source.id)) launchQueue.push(source);
    } catch {
      // A stale OS file association can supply a path that no longer exists.
    }
  }
  notifyLaunch();
}

function bindBackups() {
  let candidate;
  let restored;
  let alternate;
  let outputChoice;
  let backupJob;
  let startupReady = false;
  const currentDirectory = recoveredProfile?.root ?? app.getPath('userData');
  async function chooseDirectory(title) {
    const selection = await dialog.showOpenDialog(main, { title, properties: ['openDirectory'] });
    return selection.canceled ? null : selection.filePaths[0];
  }
  function selection(token) {
    if (!candidate || candidate.token !== token) throw new Error('请重新选择备份并校验预览。');
    return candidate;
  }
  async function backupWork(work) {
    if (backupJob) throw new Error('已有备份或恢复任务正在运行。');
    const controller = new AbortController();
    backupJob = controller;
    try { return await work(controller.signal); }
    finally { if (backupJob === controller) backupJob = undefined; }
  }
  fromReader.handle('astra:backup-cancel', () => { backupJob?.abort(new DOMException('任务已取消。', 'AbortError')); });
  fromReader.handle('astra:backup-directory', () => currentDirectory);
  fromReader.handle('astra:backup-source', async () => {
    const directory = await chooseDirectory('选择用于创建备份的旧数据目录');
    if (!directory) return null;
    if (path.relative(currentDirectory, directory) === '') return { token: null, path: currentDirectory };
    const snapshot = await backupWork(signal => inspectLegacyDirectory(directory, { signal }));
    alternate = { token: randomUUID(), snapshot };
    return { token: alternate.token, path: directory };
  });
  fromReader.handle('astra:backup-output', async () => {
    const output = await dialog.showSaveDialog(main, {
      title: '保存阅读备份', defaultPath: path.join(path.dirname(process.execPath), 'ASTRA-阅读备份-' + new Date().toISOString().slice(0, 10) + '.tingyebackup'),
      filters: [{ name: 'ASTRA 阅读备份', extensions: ['tingyebackup'] }],
    });
    if (output.canceled) return null;
    outputChoice = { token: randomUUID(), path: output.filePath };
    return outputChoice;
  });
  fromReader.handle('astra:backup-export', async (_event, payload, outputToken, sourceToken) => {
    if (sourceToken && alternate?.token !== sourceToken) throw new Error('备份来源已失效，请重新选择。');
    if (!outputChoice || outputChoice.token !== outputToken) throw new Error('请选择备份文件路径。');
    const { path: filename } = outputChoice;
    const snapshot = sourceToken ? alternate.snapshot : null;
    const saved = await backupWork(signal => snapshot
      ? writeBackupFromLegacyDirectory(filename, snapshot, { signal })
      : writeLegacyBackup(filename, payload, { resolveSource: sources.resolveLegacySource, signal }));
    outputChoice = undefined;
    return { path: filename, ...saved };
  });
  fromReader.handle('astra:recovery-source', async (_event, kind) => {
    let filename;
    if (kind === 'directory') filename = await chooseDirectory('选择要迁移的旧数据目录');
    else if (kind === 'archive') {
      const input = await dialog.showOpenDialog(main, {
        title: '选择要恢复的备份包', properties: ['openFile'],
        filters: [{ name: 'ASTRA 阅读备份', extensions: ['tingyebackup', 'novabackup'] }],
      });
      if (!input.canceled) filename = input.filePaths[0];
    } else throw new Error('恢复来源无效。');
    if (!filename) return null;
    candidate = { token: randomUUID(), filename, kind };
    return { token: candidate.token, path: filename };
  });
  fromReader.handle('astra:recovery-preview', async (_event, token) => {
    const chosen = selection(token);
    const snapshot = await backupWork(signal => chosen.kind === 'directory'
      ? inspectLegacyDirectory(chosen.filename, { signal }) : inspectBackup(chosen.filename, { signal, includeBookData: false }));
    selection(token);
    chosen.snapshot = snapshot;
    return {
      format: snapshot.format, version: snapshot.version, archiveSha256: snapshot.archiveSha256,
      summary: snapshot.summary, warnings: snapshot.warnings,
      notes: (snapshot.legacyBooks || []).filter(book => book.sourceState !== 'available').slice(0, 40)
        .map(book => ({ title: book.title, sourceState: book.sourceState })),
    };
  });
  fromReader.handle('astra:recovery-target', async (_event, token, createNew) => {
    const chosen = selection(token);
    let target;
    if (createNew) {
      const output = await dialog.showSaveDialog(main, {
        title: '指定要新建的恢复数据目录', defaultPath: 'ASTRA-恢复数据', buttonLabel: '使用此目录',
      });
      if (!output.canceled) target = output.filePath;
    } else target = await chooseDirectory('选择空的恢复目标目录');
    if (!target) return null;
    selection(token);
    chosen.target = target;
    chosen.targetChecked = false;
    return { path: target };
  });
  fromReader.handle('astra:recovery-check', async (_event, token) => {
    const chosen = selection(token);
    if (!chosen.snapshot || !chosen.target) throw new Error('请先预览备份并选择恢复目标。');
    const checked = await checkRecoveryTarget(chosen.snapshot, chosen.target, { activeDirectory: currentDirectory });
    selection(token);
    chosen.targetChecked = true;
    return checked;
  });
  fromReader.handle('astra:recovery-commit', async (_event, token) => {
    const chosen = selection(token);
    if (!chosen.snapshot) throw new Error('请先完成备份校验。');
    if (chosen.snapshot.format === 'nova') {
      // The previous candidate backup format already carries book bytes for the current library.
      const verified = await backupWork(signal => inspectBackup(chosen.filename, { signal }));
      if (verified.archiveSha256 !== chosen.snapshot.archiveSha256) throw new Error('备份在预览后发生变化，请重新校验。');
      return { books: verified.books, settings: verified.settings, format: 'nova' };
    }
    if (!chosen.targetChecked) throw new Error('请选择并检查目标目录。');
    const result = await backupWork(signal => restoreReadingData(chosen.snapshot, chosen.target,
      { activeDirectory: currentDirectory, profileMarker: true, signal }));
    restored = { token: randomUUID(), directory: result.directory };
    candidate = undefined;
    return { ...result, token: restored.token };
  });
  fromReader.handle('astra:recovery-open', async (_event, token) => {
    if (!restored || restored.token !== token) throw new Error('恢复目录已失效。');
    await launchRecovery(process.execPath, restored.directory);
    setImmediate(() => app.quit());
    return true;
  });
  fromReader.handle('astra:recovery-startup', async () => {
    if (!recoveredProfile) return null;
    signalRecoveryProgress(recoveredProfile, handoffToken, 0);
    const snapshot = await inspectLegacyDirectory(recoveredProfile.root);
    const books = [];
    for (const book of snapshot.legacyBooks) {
      const { path: originalPath, ...record } = book;
      const source = await sources.registerLegacy(originalPath, { state: book.sourceState, expectedFingerprint: book.fingerprint });
      books.push({ ...record, source: source.id });
      signalRecoveryProgress(recoveredProfile, handoffToken, books.length);
    }
    return { books, settings: snapshot.settings, archiveSha256: snapshot.archiveSha256 };
  });
  fromReader.handle('astra:recovery-ready', () => {
    if (!startupReady && recoveredProfile) {
      // Show the recovered window before the outgoing app is allowed to quit.
      main.show();
      startupReady = true;
      signalRecoveryReady(recoveredProfile, handoffToken);
    }
  });
  fromReader.handle('astra:recovery-failed', () => {
    if (!startupReady) signalRecoveryFailure(recoveredProfile, handoffToken);
  });
}

function openWindow() {
  const window = createReadingWindow({ preload: path.join(__dirname, 'preload.cjs'), devTools: !app.isPackaged });
  main = window;
  playbackPower.attach(window.webContents);
  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    window.on(event, () => {
      if (main === window && !window.isDestroyed()) window.webContents.send('astra:window-changed', windowState());
    });
  }
  window.removeMenu();
  if (!handoffToken || !recoveredProfile) window.once('ready-to-show', () => window.show());
  window.on('closed', () => { if (main === window) main = undefined; });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  return window.loadFile(renderer);
}

try {
  const profile = openStartupProfile({
    argv: process.argv, env: process.env, cwd: process.cwd(), appDir: path.dirname(process.execPath),
  });
  if (profile) {
    recoveredProfile = profile.recovered;
    app.setPath('userData', profile.runtime);
    app.setPath('sessionData', profile.runtime);
    // Direct launches and model subprocesses should also use the portable temp location.
    const scratch = 'D:\\CodexOutputs\\Temp';
    if (process.platform === 'win32' && fs.existsSync(scratch)) {
      const info = fs.lstatSync(scratch);
      if (info.isDirectory() && !info.isSymbolicLink() && !path.relative(scratch, fs.realpathSync.native(scratch))) {
        process.env.TMP = process.env.TEMP = process.env.TMPDIR = scratch;
        app.setPath('temp', scratch);
      }
    }
    process.env.PYTHONDONTWRITEBYTECODE = '1';
  }
} catch (error) {
  if (!handoffToken) dialog.showErrorBox('ASTRA 无法打开数据目录', error.message);
  app.exit(1);
  process.exit(1);
}
if (!app.requestSingleInstanceLock(ownLaunch)) app.quit();
else {
  app.on('second-instance', (_event, argv, directory, payload) => {
    if (main?.isMinimized()) main.restore();
    main?.focus();
    if (sources) {
      const files = Array.isArray(payload?.files) ? payload.files : argv;
      const origin = typeof payload?.directory === 'string' && path.isAbsolute(payload.directory) ? payload.directory : directory;
      void queueLaunchFiles(files.filter(value => typeof value === 'string'), origin);
    }
  });
  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_web, _permission, respond) => respond(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.protocol.handle(speechScheme, request => speechStreams.serve(request));
    bindWindow();
    bindBackups();
    playbackPower = registerPlaybackPower(fromReader, powerSaveBlocker);
    sources = registerSources(fromReader, { userData: app.getPath('userData') });
    fromReader.handle('astra:archive-register', async (_event, filename) => {
      const register = /\.rar$/iu.test(filename) ? registerRarArchiveSources : registerArchiveSources;
      return register(filename, { ...sources, userData: app.getPath('userData') });
    });
    fromReader.handle('astra:archive-register-launch', async (_event, id) => {
      const filename = await sources.resolveRegisteredPath(id);
      if (!filename) throw new Error('找不到 ZIP／RAR 合集原文件。');
      const register = /\.rar$/iu.test(filename) ? registerRarArchiveSources : registerArchiveSources;
      return register(filename, { ...sources, userData: app.getPath('userData') });
    });
    fromReader.handle('astra:take-launch-files', () => launchQueue.splice(0));
    fromReader.handle('astra:word-document', async (_event, bytes) => extractWordDocument(bytes));
    fromReader.handle('astra:local-voice-status', localVoice.status);
    fromReader.handle('astra:local-voice-warmup', (_event, voiceId) => localVoice.warmup(voiceId));
    fromReader.handle('astra:local-voice-synthesize', (_event, input) => localVoice.synthesize(input));
    fromReader.handle('astra:local-voice-cached-stream', (_event, input) => localVoice.cachedReadingWave(input));
    fromReader.handle('astra:local-voice-stream-open', (event, input) => speechStreams.open(event.sender.id, input));
    fromReader.handle('astra:local-voice-stream-wait', (event, id) => speechStreams.wait(event.sender.id, id));
    fromReader.handle('astra:local-voice-stream-read', (event, id) => speechStreams.read(event.sender.id, id));
    fromReader.handle('astra:local-voice-cancel', (event, id) => speechStreams.cancel(event.sender.id, id) || localVoice.cancel(id));
    sapi = registerSapiVoice(fromReader);
    sapiPreview = registerSapiVoice({
      handle: (channel, handler) => fromReader.handle(channel.replace('astra:sapi-', 'astra:sapi-preview-'), handler),
    });
    local = registerServices(localProviders, {
      dialog, getWindow: () => main, getBundleRoot: readModelDirectory, setBundleRoot: saveModelDirectory,
    });
    voice = registerAzureVoice(fromReader, { safeStorage, settingsFile: path.join(app.getPath('userData'), 'azure-voice.json') });
    await queueLaunchFiles(ownLaunch.files, ownLaunch.directory);
    await openWindow();
  }).catch(error => {
    console.error('ASTRA 无法启动', error);
    dialog.showErrorBox('ASTRA 无法启动', error.message);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    playbackPower?.dispose();
    speechStreams.close();
    local?.close(); voice?.close(); sapi?.dispose(); sapiPreview?.dispose(); rapid.close(); localVoice.close();
  });
}
