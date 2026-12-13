const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { legacyFingerprint, localBookPath, pathKey } = require('./legacy-files.cjs');
const { supportedName, supportedDocumentMessage } = require('./supported-documents.cjs');
const { mapWithConcurrency } = require('../renderer/async-map.mjs');
const { linkedFileChunk } = require('../renderer/pdf-range.mjs');

const idPattern = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u;
const legacyIdentity = /^[a-f0-9]{32}$/u;
const deferredStates = ['missing', 'changed', 'unverified'];
const windows = process.platform === 'win32';
const sourceMessages = {
  missing: '找不到原文件。请重新定位。',
  changed: '原文件已变更。请选择要打开的版本。',
  unavailable: '暂时无法读取原文件。',
  unknown: '找不到这条原文件记录。',
  unverified: '请重新定位原文件。',
};

class SourceProblem extends Error {
  constructor(state, message = sourceMessages[state]) {
    super(message);
    this.state = state;
  }
}

function selectedPath(value) {
  if (typeof value !== 'string' || !value || /[\u0000-\u001f]/u.test(value)) {
    throw new SourceProblem('unavailable', supportedDocumentMessage);
  }
  let result = value;
  if (windows) {
    result = result.replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\(?=[A-Z]:\\)/iu, '');
    if (!/^(?:[A-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/])/iu.test(result) ||
      /^[\\/]{2}[.?][\\/]/u.test(result) || result.replace(/^[A-Z]:/iu, '').includes(':') ||
      /^(?:CON(?:IN\$|OUT\$)?|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])[ .]/iu.test(path.basename(result))) {
      throw new SourceProblem('unavailable', '原文件路径无效。');
    }
  }
  if (!path.isAbsolute(result) || !supportedName.test(path.basename(result))) {
    throw new SourceProblem('unavailable', supportedDocumentMessage);
  }
  return path.normalize(result);
}

function metadata(stat) {
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new SourceProblem('unavailable', '原文件大小超出读取范围。');
  return {
    size: Number(stat.size), device: String(stat.dev), inode: String(stat.ino),
    modified: String(stat.mtimeNs), changed: String(stat.ctimeNs),
  };
}

function sameObject(left, right) {
  return left.inode !== '0' && left.device === right.device && left.inode === right.inode;
}

function sameVersion(left, right) {
  return left.size === right.size && left.device === right.device && left.inode === right.inode &&
    left.modified === right.modified && left.changed === right.changed;
}

function publicEntry({ id, name, size }) {
  return { id, name, size };
}

function sourceProblem(error) {
  if (error instanceof SourceProblem) return error;
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return new SourceProblem('missing');
  if (error?.code === 'ELOOP') return new SourceProblem('changed');
  return new SourceProblem('unavailable');
}

async function verifyPath(filename, expected) {
  const selected = selectedPath(filename);
  const canonical = selectedPath(await fs.realpath(selected));
  if (expected && canonical !== expected.path) throw new SourceProblem('changed');
  const stat = await fs.lstat(canonical, { bigint: true });
  if (!stat.isFile()) throw new SourceProblem(expected ? 'changed' : 'unavailable',
    expected ? sourceMessages.changed : supportedDocumentMessage);
  const current = metadata(stat);
  if (expected && !sameVersion(current, expected)) throw new SourceProblem('changed');
  return { canonical, current };
}

async function openSource(filename, expected) {
  const { canonical, current } = await verifyPath(filename, expected);
  const safeRead = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(canonical, safeRead);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !sameVersion(metadata(stat), current)) throw new SourceProblem('changed');
    return { handle, canonical, current };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function confirmUnchanged(handle, root) {
  if (!sameVersion(metadata(await handle.stat({ bigint: true })), root)) throw new SourceProblem('changed');
}

async function digestFile(handle, current) {
  const hash = createHash('sha256');
  const capacity = Math.min(current.size, 1024 * 1024);
  let buffer = Buffer.allocUnsafe(capacity);
  let spare = current.size > capacity ? Buffer.allocUnsafe(capacity) : null;
  let offset = 0;
  let next = current.size ? handle.read(buffer, 0, capacity, 0) : null;
  while (next) {
    const { bytesRead } = await next;
    if (!bytesRead) throw new SourceProblem('changed');
    offset += bytesRead;
    const remaining = current.size - offset;
    const filled = buffer;
    // The next read can fill a separate buffer while SHA-256 consumes this block.
    if (remaining && spare) {
      buffer = spare;
      spare = filled;
      next = handle.read(buffer, 0, Math.min(capacity, remaining), offset);
    } else {
      next = null;
    }
    hash.update(filled.subarray(0, bytesRead));
    if (!next && remaining) next = handle.read(buffer, 0, remaining, offset);
  }
  await confirmUnchanged(handle, current);
  return hash.digest('hex');
}

function validatedRecord(entry) {
  if (!entry || typeof entry.id !== 'string' || !idPattern.test(entry.id) ||
    typeof entry.path !== 'string' ||
    !Number.isSafeInteger(entry.size) || entry.size < 0 ||
    (entry.legacyFingerprint != null && (typeof entry.legacyFingerprint !== 'string' || !legacyIdentity.test(entry.legacyFingerprint)))) {
    throw new Error('Invalid source registry record');
  }
  if (entry.legacyPlaceholder === true) {
    if (!deferredStates.includes(entry.legacyState) || entry.size !== 0 || !isLegacyReference(entry.path) ||
      entry.name !== path.win32.basename(entry.path)) throw new Error('Invalid legacy source placeholder');
  } else if (selectedPath(entry.path) !== entry.path || entry.name !== path.basename(entry.path) ||
    typeof entry.digest !== 'string' || !/^[a-f\d]{64}$/u.test(entry.digest) ||
    !['device', 'inode', 'modified', 'changed'].every(key => typeof entry[key] === 'string' && /^-?\d+$/u.test(entry[key]))) {
    throw new Error('Invalid source registry file identity');
  }
  return entry;
}

function isLegacyReference(value) {
  return typeof value === 'string' && value.length <= 32_767 && !/[\u0000-\u001f]/u.test(value) &&
    supportedName.test(path.win32.basename(value));
}

async function loadRegistry(filename) {
  let stat;
  try {
    stat = await fs.lstat(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return { records: new Map(), paths: new Map() };
    throw new SourceProblem('unavailable', '无法读取原文件记录。');
  }
  try {
    if (!stat.isFile()) throw new Error('Source registry is not a regular file');
    const parsed = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (parsed.version !== 1 || !Array.isArray(parsed.sources)) throw new Error('Invalid source registry');
    const sources = new Map();
    const paths = new Map();
    for (const raw of parsed.sources) {
      const entry = validatedRecord(raw);
      const key = pathKey(entry.path);
      if (sources.has(entry.id) || paths.has(key)) throw new Error('Duplicate source registry record');
      sources.set(entry.id, entry);
      paths.set(key, entry);
    }
    return { records: sources, paths };
  } catch {
    throw new SourceProblem('unavailable', '无法读取原文件记录，现有记录已保留。');
  }
}

async function writeRegistry(filename, records) {
  const directory = path.dirname(filename);
  const temporary = path.join(directory, `.sources-${randomUUID()}.tmp`);
  let handle;
  let ownTemporary = false;
  try {
    await fs.mkdir(directory, { recursive: true });
    handle = await fs.open(temporary, 'wx', 0o600);
    ownTemporary = true;
    await handle.writeFile(JSON.stringify({ version: 1, sources: [...records.values()] }), 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, filename);
    ownTemporary = false;
  } catch {
    throw new SourceProblem('unavailable', '无法保存原文件记录，现有记录已保留。');
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (ownTemporary) await fs.unlink(temporary).catch(() => {});
  }
}

/** Bind only trusted reader IPC. The preload registration entry must take a native-backed File. */
function registerSources(ipc, { userData }) {
  if (typeof userData !== 'string' || !path.isAbsolute(userData)) throw new TypeError('Expected an absolute application profile path');
  const filename = path.join(userData, 'sources.json');
  let state;
  let pending = Promise.resolve();

  function sources() {
    // Share a pending load, but allow the next request to retry a failed one.
    // A read error must never be interpreted as an empty registry.
    state ??= loadRegistry(filename).catch(error => {
      state = undefined;
      throw error;
    });
    return state;
  }

  async function saveEntry(registry, entry, previous) {
    const { records, paths, staged } = registry;
    const key = pathKey(entry.path);
    const oldKey = previous && pathKey(previous.path);
    // Only a batch owns private maps. A single registration still waits for
    // the atomic replace before touching the public path index.
    const next = (staged ? records : new Map(records)).set(entry.id, entry);
    if (!staged) await writeRegistry(filename, next);
    if (oldKey && oldKey !== key) paths.delete(oldKey);
    paths.set(key, entry);
    if (staged) registry.dirty = true;
    else state = Promise.resolve({ records: next, paths });
  }

  async function registerSelected(filenameSelected, previousId, expectedFingerprint, batch) {
    const registry = batch ?? await sources();
    const { records, paths } = registry;
    const previous = previousId == null ? null : records.get(previousId);
    if (previousId != null && !previous) throw new SourceProblem('unknown');
    let opened;
    try {
      opened = await openSource(filenameSelected);
      const { handle, canonical, current } = opened;
      const pathMatch = paths.get(pathKey(canonical));
      const related = [];
      if (!pathMatch) {
        for (const entry of records.values()) {
          if (sameObject(entry, current) && entry.size === current.size) related.push(entry);
        }
      }
      let objectMatch = related.find(entry => sameVersion(entry, current));
      let digest;
      if (!objectMatch && related.length) {
        // Changes to link count may change ctime. Use identical bytes to disambiguate inode reuse.
        digest = await digestFile(handle, current);
        objectMatch = related.find(entry => entry.digest === digest);
      }
      const duplicate = pathMatch ?? objectMatch;
      if (previous && duplicate && previous.id !== duplicate.id) {
        throw new SourceProblem('unavailable', '这个原文件已登记在另一条书架记录中。');
      }
      const existing = previous ?? duplicate;
      let retainedPath = canonical;
      if (!previous && objectMatch && !pathMatch) {
        const former = await verifyPath(objectMatch.path).catch(() => null);
        if (former?.canonical === objectMatch.path && sameVersion(former.current, current)) retainedPath = former.canonical;
      }
      const priorFingerprint = expectedFingerprint ?? (existing?.legacyPlaceholder ? existing.legacyFingerprint : null);
      if (priorFingerprint && await legacyFingerprint(handle, existing?.path ?? retainedPath, current.size, current.modified) !== priorFingerprint) {
        throw new SourceProblem('changed', '所选文件的旧版指纹与原记录不同。');
      }
      if (existing && retainedPath === existing.path && sameVersion(existing, current)) return publicEntry(existing);
      digest ??= await digestFile(handle, current);
      if (previous && !previous.legacyPlaceholder && previous.digest !== digest) throw new SourceProblem('changed', '所选文件的内容与原记录不同。');
      const fingerprint = await legacyFingerprint(handle, retainedPath, current.size, current.modified);
      await confirmUnchanged(handle, current);
      await verifyPath(retainedPath, { ...current, path: retainedPath });
      const entry = { id: existing?.id ?? randomUUID(), name: path.basename(retainedPath), path: retainedPath, digest,
        ...current, legacyFingerprint: fingerprint };
      await saveEntry(registry, entry, existing);
      return publicEntry(entry);
    } catch (error) {
      throw sourceProblem(error);
    } finally {
      await opened?.handle.close().catch(() => {});
    }
  }

  function register(file, previousId) {
    const task = pending.then(() => registerSelected(file, previousId));
    pending = task.catch(() => {});
    return task;
  }

  async function registerBatchSelected(files) {
    let original;
    try { original = await sources(); }
    catch (error) { return files.map(() => ({ error: sourceProblem(error).message })); }
    // Records are replaced, never mutated. Each file sees earlier successes
    // in this batch (including aliases), while readers keep the old snapshot.
    const batch = { records: new Map(original.records), paths: new Map(original.paths), staged: true, dirty: false };
    const results = [];
    for (const file of files) {
      try {
        if (file == null) throw new SourceProblem('unavailable', '请选择本机文件。');
        results.push({ entry: await registerSelected(file, undefined, undefined, batch) });
      } catch (error) {
        results.push({ error: sourceProblem(error).message });
      }
    }
    if (!batch.dirty) return results;
    try { await writeRegistry(filename, batch.records); }
    catch (error) {
      const message = sourceProblem(error).message;
      // Never expose an ID or revised version that failed to commit.
      return results.map(result => result.entry &&
        original.records.get(result.entry.id) !== batch.records.get(result.entry.id) ? { error: message } : result);
    }
    state = Promise.resolve({ records: batch.records, paths: batch.paths });
    return results.map(result => result.entry ? { entry: publicEntry(batch.records.get(result.entry.id)) } : result);
  }

  async function registerBatch(files) {
    if (!Array.isArray(files) || files.length > 16) throw new SourceProblem('unavailable', '单批最多登记 16 个原文件。');
    if (!files.length) return [];
    const input = Array.from(files);
    const task = pending.then(() => registerBatchSelected(input));
    pending = task.catch(() => {});
    return task;
  }

  async function registerLegacySelected(value, { state: legacyState = 'unverified', expectedFingerprint } = {}) {
    if (!isLegacyReference(value)) throw new SourceProblem('unverified');
    const original = localBookPath(value);
    const reference = original ?? value;
    const fingerprint = original && typeof expectedFingerprint === 'string' && legacyIdentity.test(expectedFingerprint)
      ? expectedFingerprint : null;
    const registry = await sources();
    const previous = registry.paths.get(pathKey(reference));
    if (previous && !previous.legacyPlaceholder) return publicEntry(previous);
    if (legacyState === 'available' && fingerprint) {
      try {
        return await registerSelected(original, previous?.id, previous?.legacyFingerprint ?? fingerprint);
      } catch (error) {
        if (!['missing', 'changed', 'unavailable'].includes(error.state)) throw error;
        legacyState = error.state;
      }
    }
    if (!deferredStates.includes(legacyState)) legacyState = 'unverified';
    if (previous && previous.legacyState === legacyState && (previous.legacyFingerprint || !fingerprint)) return publicEntry(previous);
    const entry = { id: previous?.id ?? randomUUID(), path: reference, name: path.win32.basename(reference), size: 0,
      legacyPlaceholder: true, legacyState, legacyFingerprint: previous?.legacyFingerprint ?? fingerprint };
    await saveEntry(registry, entry, previous);
    return publicEntry(entry);
  }

  function registerLegacy(file, options) {
    const task = pending.then(() => registerLegacySelected(file, options));
    pending = task.catch(() => {});
    return task;
  }

  async function status(id, options) {
    if (typeof id !== 'string' || !idPattern.test(id)) return { state: 'unknown' };
    return entryStatus((await sources()).records.get(id), options);
  }

  async function entryStatus(entry, options) {
    if (!entry) return { state: 'unknown' };
    if (entry.legacyPlaceholder) return { ...publicEntry(entry), state: entry.legacyState };
    let status = 'available';
    try { await verifyPath(entry.path, entry); }
    catch (error) { status = sourceProblem(error).state; }
    const result = { ...publicEntry(entry), state: status };
    if (status === 'available' && options?.revision === true) result.revision = entry.digest;
    return result;
  }

  async function statuses(ids) {
    if (!Array.isArray(ids) || ids.length > 256) throw new SourceProblem('unavailable', '原文件状态请求超出范围。');
    // Keep one snapshot for the whole shelf batch, including failed reads.
    // Retrying once per row could reload the same bad file 256 times.
    if (!ids.length) return [];
    const registry = await sources().catch(() => null);
    return mapWithConcurrency(ids, async id => {
      if (typeof id !== 'string' || !idPattern.test(id)) return 'unknown';
      if (!registry) return undefined;
      return (await entryStatus(registry.records.get(id))).state;
    });
  }

  // Backup metadata needs the original path even when the source is currently missing.
  async function resolveRegisteredPath(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) return null;
    return (await sources()).records.get(id)?.path ?? null;
  }

  async function resolveLegacySource(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) return null;
    const entry = (await sources()).records.get(id);
    if (!entry) return null;
    const { state: statusValue } = await status(id);
    let fingerprint = entry.legacyFingerprint ?? null;
    if (!fingerprint && statusValue === 'available' && localBookPath(entry.path)) {
      let opened;
      try {
        opened = await openSource(entry.path, entry);
        fingerprint = await legacyFingerprint(opened.handle, entry.path, entry.size, entry.modified);
        await confirmUnchanged(opened.handle, entry);
      } catch {
        fingerprint = null;
      } finally {
        await opened?.handle.close().catch(() => {});
      }
    }
    return { path: entry.path, state: statusValue, legacyFingerprint: fingerprint };
  }

  async function read(input) {
    const { id, offset, length, revision } = input ?? {};
    if (typeof id !== 'string' || !idPattern.test(id)) throw new SourceProblem('unknown');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > linkedFileChunk) {
      throw new SourceProblem('unavailable', '请求的原文件读取范围无效。');
    }
    const entry = (await sources()).records.get(id);
    if (!entry) throw new SourceProblem('unknown');
    if (entry.legacyPlaceholder) throw new SourceProblem(entry.legacyState);
    if (revision !== undefined && revision !== entry.digest) throw new SourceProblem('changed');
    let opened;
    try {
      opened = await openSource(entry.path, entry);
      const count = Math.max(0, Math.min(length, entry.size - offset));
      // Transfer the dedicated buffer only after every byte and the file version are verified.
      const bytes = new Uint8Array(Buffer.allocUnsafeSlow(count).buffer);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await opened.handle.read(bytes, total, bytes.length - total, offset + total);
        if (!bytesRead) throw new SourceProblem('changed');
        total += bytesRead;
      }
      await confirmUnchanged(opened.handle, entry);
      return bytes;
    } catch (error) {
      throw sourceProblem(error);
    } finally {
      await opened?.handle.close().catch(() => {});
    }
  }

  ipc.handle('astra:source-register', (_event, filename, previousId) => register(filename, previousId));
  ipc.handle('astra:source-register-batch', (_event, files) => registerBatch(files));
  ipc.handle('astra:source-status', (_event, id, options) => status(id, options));
  ipc.handle('astra:source-statuses', (_event, ids) => statuses(ids));
  ipc.handle('astra:source-read', (_event, input) => read(input));
  return { register, registerBatch, registerLegacy, status, read, resolveRegisteredPath, resolveLegacySource };
}

module.exports = { registerSources };
