const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { flagValue, markerName, openRecoveredProfile, runtimeName, tokenPattern } = require('./recovery-profile.cjs');

function realDirectory(directory, info = fs.lstatSync(directory)) {
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(directory, fs.realpathSync.native(directory))) {
    throw new Error('ASTRA 数据目录无效或包含目录链接：' + directory);
  }
}

function makeDirectory(directory) {
  const missing = [];
  let parent = directory;
  let info = fs.lstatSync(parent, { throwIfNoEntry: false });
  while (!info) {
    const ancestor = path.dirname(parent);
    if (ancestor === parent) throw new Error('ASTRA 数据目录不可用：' + directory);
    missing.push(parent);
    parent = ancestor;
    info = fs.lstatSync(parent, { throwIfNoEntry: false });
  }
  realDirectory(parent, info);
  for (const entry of missing.reverse()) {
    try { fs.mkdirSync(entry, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    realDirectory(entry);
  }
  return directory;
}

function checkRuntime(runtime) {
  const directories = [runtime];
  for (const directory of directories) {
    for (const name of fs.readdirSync(directory)) {
      const filename = path.join(directory, name);
      const info = fs.lstatSync(filename);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        realDirectory(filename, info);
        directories.push(filename);
      } else if (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink()) {
        throw new Error('ASTRA 数据包含无效文件或链接：' + filename);
      }
    }
  }
}

function explicitDirectory(value, name, cwd) {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) {
    throw new Error(name + ' 需要一个有效的数据目录。');
  }
  if (value === '~') return os.homedir();
  if (/^~[\\/]/u.test(value)) return path.resolve(os.homedir(), value.slice(2));
  return path.resolve(cwd, value);
}

function openStartupProfile({ argv, env, cwd, appDir }) {
  const explicit = flagValue(argv, '--data-dir');
  const handoff = flagValue(argv, '--astra-handoff');
  if (handoff !== undefined && (!tokenPattern.test(handoff) || explicit === undefined)) {
    throw new Error('恢复交接需要有效的交接令牌和 --data-dir。');
  }

  let selected;
  if (explicit !== undefined) selected = explicitDirectory(explicit, '--data-dir', cwd);
  else {
    const flag = path.join(appDir, 'portable.flag');
    const info = fs.lstatSync(flag, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink() || path.relative(flag, fs.realpathSync.native(flag)))) {
      throw new Error('portable.flag 无效或包含链接。');
    }
    if (info || argv.includes('--portable')) selected = path.join(appDir, 'data');
    else if (env.ASTRA_DATA_DIR !== undefined) selected = explicitDirectory(env.ASTRA_DATA_DIR, 'ASTRA_DATA_DIR', cwd);
    else return null;
  }

  if (handoff !== undefined) realDirectory(selected);
  const root = makeDirectory(selected);
  if (fs.lstatSync(path.join(root, markerName), { throwIfNoEntry: false })) {
    const recovered = openRecoveredProfile(root);
    checkRuntime(recovered.runtime);
    return { root, runtime: recovered.runtime, recovered };
  }
  if (handoff !== undefined) throw new Error('指定的数据目录缺少恢复标记。');
  const runtime = path.basename(root).toLowerCase() === runtimeName ? root : makeDirectory(path.join(root, runtimeName));
  checkRuntime(runtime);
  return { root, runtime };
}

module.exports = { openStartupProfile };
