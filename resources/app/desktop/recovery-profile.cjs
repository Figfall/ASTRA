const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const markerName = '.astra-profile.json';
const runtimeName = '.astra';
const tokenPattern = /^[a-f0-9-]{36}$/u;

function flagValue(argv, flag) {
  const exact = argv.indexOf(flag);
  if (exact !== -1) return argv[exact + 1] || '';
  return argv.find(value => value.startsWith(flag + '='))?.slice(flag.length + 1);
}

function openRecoveredProfile(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('请选择绝对路径的恢复数据目录。');
  const root = path.resolve(value);
  const canonical = fs.realpathSync.native(root);
  if (path.relative(root, canonical) !== '' || fs.lstatSync(root).isSymbolicLink()) throw new Error('恢复目录不能通过目录链接打开。');
  const markerFile = path.join(canonical, markerName);
  const markerStat = fs.lstatSync(markerFile);
  if (!markerStat.isFile() || markerStat.nlink !== 1 || markerStat.isSymbolicLink() || markerStat.size > 16 * 1024 * 1024) throw new Error('恢复目录标记无效。');
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  if (marker.version !== 1 || !['tingye', 'legacy-directory', 'nova'].includes(marker.importedFrom)) {
    throw new Error('目录不是有效的 ASTRA 恢复结果。');
  }
  const runtime = path.join(canonical, runtimeName);
  try { fs.mkdirSync(runtime, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const runtimeStat = fs.lstatSync(runtime);
  if (!runtimeStat.isDirectory() || runtimeStat.isSymbolicLink() || path.relative(runtime, fs.realpathSync.native(runtime))) {
    throw new Error('恢复应用数据目录无效。');
  }
  return { root: canonical, runtime, marker };
}

function handoffPath(profile, token) {
  if (!tokenPattern.test(token ?? '')) return null;
  return path.join(profile.runtime, 'arrival-' + token);
}

function signalRecoveryReady(profile, token) {
  const arrival = profile && handoffPath(profile, token);
  if (arrival) fs.writeFileSync(arrival, token, { flag: 'wx', mode: 0o600 });
}

function signalRecoveryProgress(profile, token, position) {
  const arrival = profile && handoffPath(profile, token);
  if (arrival) fs.writeFileSync(arrival + '-progress', String(position), { flag: 'w', mode: 0o600 });
}

function signalRecoveryFailure(profile, token) {
  const arrival = profile && handoffPath(profile, token);
  if (arrival) fs.writeFileSync(arrival, 'failed', { flag: 'wx', mode: 0o600 });
}

async function launchRecovery(executable, target, { timeout = 90000 } = {}) {
  const profile = openRecoveredProfile(target);
  const token = randomUUID();
  const arrival = handoffPath(profile, token);
  const child = spawn(executable, ['--data-dir', profile.root, '--astra-handoff', token], {
    cwd: path.dirname(executable), stdio: 'ignore',
    // This is a GUI executable: Windows must not force its first window hidden.
    windowsHide: false,
    // The recovered profile must outlive the outgoing app's process group.
    detached: true,
  });
  let finished = false;
  child.on('exit', () => { finished = true; });
  child.on('error', () => { finished = true; });
  let deadline = performance.now() + timeout;
  let lastProgress;
  try {
    while (!finished && performance.now() < deadline) {
      try {
        const receipt = await fs.promises.readFile(arrival, 'utf8');
        if (receipt === token) {
          child.unref();
          return;
        }
        if (receipt === 'failed') throw new Error('恢复后的书架初始化失败，当前窗口仍可使用。');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      try {
        const progress = await fs.promises.readFile(arrival + '-progress', 'utf8');
        if (progress !== lastProgress) {
          lastProgress = progress;
          deadline = performance.now() + timeout;
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await delay(100);
    }
    throw new Error('未能打开新的数据目录，当前窗口仍可使用。');
  } catch (error) {
    if (!finished) child.kill();
    throw error;
  } finally {
    await Promise.all([arrival, arrival + '-progress'].map(file => fs.promises.unlink(file).catch(() => {})));
  }
}

module.exports = {
  flagValue, markerName, runtimeName, tokenPattern, launchRecovery, openRecoveredProfile,
  signalRecoveryFailure, signalRecoveryProgress, signalRecoveryReady,
};
