'use strict';

const { hash } = require('node:crypto');

const CACHE_VERSION = 'tingye-reader-2.0.5-rapidocr-1.4.4';
const CORRECTION_MEMBER = /^pagecache\/([0-9a-f]{32})\/([0-9a-f]{24})\.correction\.json$/;
const TOC_MEMBER = /^bookindex\/([0-9a-f]{32})\/manual\.json$/;
const FINGERPRINT = /^[0-9a-f]{32}$/;
const LAYOUTS = ['auto', 'single', 'double'];
const ENGINES = ['rapid', 'windows'];
const MAX_PAGES_TO_RESOLVE = 25000;
const DEFAULT_PAGE_RANGE = 8192;
const MAX_OUTLINE = 10000;
const MAX_TEXT_UNITS = 4000000;
const MAX_HISTORY = 12;
const READER_THEMES = ['e-ink', 'warm', 'ink', 'parchment', 'night', 'black', 'translucent'];

function legacyTransparency(value) {
  if (Number.isFinite(value)) return Math.max(0, Math.min(100, Math.trunc(value)));
}

function exportLegacyAppearance(settings) {
  const old = {};
  const legacyWhite = settings.theme === 'light';
  const theme = legacyWhite ? 0 : READER_THEMES.indexOf(settings.theme);
  const transparency = legacyTransparency(settings.paperTransparency);
  if (theme >= 0) old.theme = theme;
  if (legacyWhite) old.astra_legacy_white = true;
  if (transparency !== undefined) old.paper_transparency = transparency;
  // ASTRA 2.9.2 uses these markers to distinguish current themes and navigation preferences from old indexes.
  if (theme >= 0 || transparency !== undefined) old.reader_paper_version = 1;
  if (theme >= 0 || typeof settings.readerNavigation === 'boolean') old.reader_layout_version = 2;
  return old;
}

function importLegacyAppearance(settings) {
  const { theme, paper_transparency: transparency } = settings;
  const result = {};
  const legacyWhite = theme === 0 && (settings.astra_legacy_white === true || settings.reader_paper_version !== 1);
  const mappedTheme = legacyWhite ? 'light' : Number.isInteger(theme) ? READER_THEMES[theme] : theme === 'dark' ? 'night' : theme;
  if (mappedTheme === 'light' || READER_THEMES.includes(mappedTheme)) result.theme = mappedTheme;
  const amount = legacyTransparency(transparency);
  if (amount !== undefined) result.paperTransparency = amount;
  return result;
}

function isLegacyMetadataMember(name) {
  return typeof name === 'string' && (CORRECTION_MEMBER.test(name) || TOC_MEMBER.test(name));
}

function pathKey(value) {
  return typeof value === 'string' && value.length <= 32768 ? value.toLowerCase() : '';
}

function indexBookPaths(manifest, state) {
  const statePaths = new Set((state?.books || []).map(book => pathKey(book?.path)).filter(Boolean));
  const matches = new Map();
  const bookIdentities = new Map();
  const ambiguousPaths = new Set();
  for (const book of manifest?.books || []) {
    const key = pathKey(book?.path);
    const id = book?.fingerprint_at_backup;
    if (!key || !statePaths.has(key) ||
        typeof id !== 'string' || !FINGERPRINT.test(id)) continue;
    if (bookIdentities.has(key) && bookIdentities.get(key) !== id) ambiguousPaths.add(key);
    bookIdentities.set(key, id);
    if (matches.has(id) && matches.get(id) !== key) {
      matches.set(id, null);
    } else if (!matches.has(id)) {
      matches.set(id, key);
    }
  }
  for (const [id, key] of matches) {
    if (ambiguousPaths.has(key)) matches.delete(id);
  }
  return matches;
}

function finiteTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function validText(value) {
  return typeof value === 'string' && value.length <= MAX_TEXT_UNITS;
}

function readCorrection(document) {
  if (!validText(document?.text) ||
      (document.active !== undefined && typeof document.active !== 'boolean') ||
      (document.history !== undefined && (!Array.isArray(document.history) ||
        document.history.some(item => !validText(item?.text))))) return null;
  const history = (document.history || []).slice(-MAX_HISTORY).reverse().map(item => item.text);
  return { text: document.text, active: document.active !== false, savedAt: finiteTimestamp(document.saved_at), history };
}

function readOutline(document, fingerprint) {
  if (document?.version !== 1 || document.fingerprint !== fingerprint ||
      !Array.isArray(document.entries) || document.entries.length > MAX_OUTLINE) return null;
  const roots = [];
  const parents = [];
  for (const [index, item] of document.entries.entries()) {
    if (!item || typeof item !== 'object' || (Array.isArray(item) && item.length !== 3)) return null;
    const [level, title, page] = Array.isArray(item) ? item : [item.level, item.title, item.page];
    if (typeof title !== 'string' || !title.trim() || title.length > 4096 ||
        !Number.isSafeInteger(page) || page < 1 ||
        !Number.isSafeInteger(level) || level < 1 || level > 6) return null;
    const node = { id: fingerprint + '-' + (index + 1), title, page, children: [] };
    while (parents.length && parents.at(-1).level >= level) parents.pop();
    const destination = parents.at(-1)?.node.children || roots;
    destination.push(node);
    parents.push({ level, node });
  }
  return roots;
}

function highestKnownPage(state, outlines) {
  let maximum = DEFAULT_PAGE_RANGE;
  function include(value) {
    if (Number.isSafeInteger(value) && value > maximum) {
      maximum = Math.min(value, MAX_PAGES_TO_RESOLVE);
    }
  }
  for (const book of state?.books || []) {
    include(book?.pages);
    include(book?.page_count);
    if (Number.isSafeInteger(book?.page)) include(book.page + 1);
  }
  for (const bookmark of state?.bookmarks || []) {
    if (Number.isSafeInteger(bookmark?.page)) include(bookmark.page + 1);
  }
  function includeOutline(nodes) {
    for (const node of nodes) {
      include(node.page);
      includeOutline(node.children);
    }
  }
  for (const outline of outlines.values()) includeOutline(outline.manualOutline);
  return maximum;
}

function resolvePages(keys, state, outlines) {
  const matched = new Map();
  if (!keys.size) return matched;
  const settings = state?.settings || {};
  const preferred = LAYOUTS[settings.layout] || (LAYOUTS.includes(settings.layout) ? settings.layout : 'auto');
  const trimPreferred = settings.trim_margins === true;
  const enginePreferred = ENGINES.includes(settings.ocr_engine) ? settings.ocr_engine : 'rapid';
  const suffixes = [];
  for (const trim of [false, true]) {
    for (const layout of LAYOUTS) {
      for (const engine of ENGINES) {
        suffixes.push({
          data: ', ' + [trim, layout, engine].map(value => JSON.stringify(value)).join(', ') + ']',
          preferred: trim === trimPreferred && layout === preferred && engine === enginePreferred,
        });
      }
    }
  }
  const limit = highestKnownPage(state, outlines);
  // These filenames use the legacy cache protocol: zero-based page and
  // comma-space JSON separators. Match known inputs rather than guessing locations.
  const prefix = '["' + CACHE_VERSION + '", ';
  for (let page = 1; page <= limit && matched.size < keys.size; page++) {
    const body = prefix + (page - 1);
    for (const { data, preferred } of suffixes) {
      const key = hash('sha256', body + data, 'hex').slice(0, 24);
      if (keys.has(key)) matched.set(key, { page, preferred });
    }
  }
  return matched;
}

function mergeCorrections(candidates) {
  candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred) || b.savedAt - a.savedAt);
  const [current, ...others] = candidates;
  const prior = new Set(current.history);
  for (const candidate of others) {
    prior.add(candidate.text);
    for (const history of candidate.history) prior.add(history);
  }
  prior.delete(current.text);
  return { text: current.text, active: current.active, savedAt: current.savedAt, history: [...prior].slice(0, MAX_HISTORY) };
}

function collectLegacyMetadata(manifest, state, checkedEntries) {
  const archiveMembers = checkedEntries instanceof Map ? checkedEntries : Object.entries(checkedEntries || {});
  const bookPaths = indexBookPaths(manifest, state);
  const keys = new Set();
  const accepted = [];
  const byPath = new Map();
  let skippedCorrections = 0;
  let skippedOutlines = 0;
  for (const [name, document] of archiveMembers) {
    const toc = TOC_MEMBER.exec(name);
    if (toc) {
      const destination = bookPaths.get(toc[1]);
      const manualOutline = destination && readOutline(document, toc[1]);
      if (manualOutline) byPath.set(destination, { manualOutline });
      else skippedOutlines++;
      continue;
    }
    const match = CORRECTION_MEMBER.exec(name);
    if (!match) continue;
    const [, fingerprint, variant] = match;
    const destination = bookPaths.get(fingerprint);
    const correction = destination && readCorrection(document);
    if (!correction) {
      skippedCorrections++;
      continue;
    }
    keys.add(variant);
    accepted.push({ destination, variant, correction });
  }
  const positions = resolvePages(keys, state, byPath);
  const correctionGroups = new Map();
  for (const { destination, variant, correction } of accepted) {
    const position = positions.get(variant);
    if (!position) {
      skippedCorrections++;
      continue;
    }
    if (!correctionGroups.has(destination)) correctionGroups.set(destination, new Map());
    const byPage = correctionGroups.get(destination);
    if (!byPage.has(position.page)) byPage.set(position.page, []);
    byPage.get(position.page).push({ ...correction, preferred: position.preferred });
  }
  for (const [source, byPage] of correctionGroups) {
    const corrections = Object.fromEntries([...byPage].map(([page, candidates]) => [page, mergeCorrections(candidates)]));
    byPath.set(source, { ...byPath.get(source), corrections });
  }
  const warnings = [];
  if (skippedCorrections) warnings.push('有 ' + skippedCorrections + ' 条旧版校对记录无法匹配原书及页码。');
  if (skippedOutlines) warnings.push('有 ' + skippedOutlines + ' 份旧版手工目录无法匹配原书或格式不兼容。');
  return { byPath, warnings };
}

module.exports = { collectLegacyMetadata, isLegacyMetadataMember, exportLegacyAppearance, importLegacyAppearance };
