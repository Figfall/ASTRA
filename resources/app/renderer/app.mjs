import { createNotebook } from './notebook.mjs';
import { createLibrarySearch } from './library-search.mjs';
import { createFolderImport } from './folder-import.mjs';
import { openTextExport } from './text-export.mjs';
import { jumpTarget, cleanShelfFields } from './library-workspace.mjs';
import { openLibrary, newBook, recoveredBook } from './library.mjs';
import { bookDisplayTitle } from './book-title.mjs';
import { readDocumentCover } from './cover.mjs';
import { normalizeShelfSearch, shelfKeyAction, shelfDestination } from './shelf-search.mjs';
import { withShelfSourceStates } from './shelf-sources.mjs';
import { openDocument } from './document.mjs';
import { assertSupportedDocumentName, documentFormat } from './document-formats.mjs';
import { viewportBounds } from './layout.mjs';
import { createSpeechTransport, makePlayback, narrationPrewarmDelay, sentences } from './playback.mjs';
import { shelfView, visibleShelfBooks, readerView, listeningCaption, paintPlaybackProgress, setButtonGlyph, node, bookReadingPosition,
  canPauseWholeTranslation, updateBookTranslationStatus, updateReaderWholeTranslationStatus,
  refreshBookCoverDisplay, refreshShelfPosition, updateShelfImportReport, updateShelfResults, watchShelfScrollEdges, shelfViewport } from './views.mjs';
import { makeDialogs } from './dialogs.mjs';
import { carryOcrCorrectionHistory, ocrMarginSpeechRanges, ocrNarrationRanges, ocrReadingLayout, ocrReadingText } from './ocr-review.mjs';
import { textFingerprint, translateParagraphs, translationParagraphs, withTranslationTarget, TRANSLATION_VERSION,
  inspectTranslationPage, translationNeedsRefresh, translationCovers } from './translation.mjs';
import { correctionAnchor, resolveCorrectionAnchor, revisePageCorrection } from './correction-flow.mjs';
import { migrateRetiredVoice, preferredMandarinNarrator, voiceSelectionLabel, localReferenceVoice, isLocalNarrator } from './voice-catalog.mjs';
import { installReaderPanels, supportedPaper } from './reader-panels.mjs';
import { searchMatchRange } from './search-excerpt.mjs';
import { applyPdfPaper, defaultPaperTransparency, eInkPaper, eInkTexture, paperTransparency, translucentPaper } from './reader-paper.mjs';
import { captureReflowAnchor, createContinuousText, restoreReflowAnchor } from './continuous-text.mjs';
import { makeReaderTranslation } from './reader-translation.mjs';
import { openPageSearchCache } from './page-search-cache.mjs';
import { recognizeBookPages } from './book-recognition.mjs';
import { createAutomaticReading, ocrLayoutVersion, savedReviewedText as reviewedPageText } from './automatic-reading.mjs';
import { suspectFootnoteOpening } from './ocr-acquisition.mjs';
import { chooseFastRecognition } from './scan-profile.mjs';
import { linkedFileChunk, readPdfRange } from './pdf-range.mjs';
import { readingLayout, selectVerifiedText } from './reader-text-quality.mjs';
import { correctScannedHeadings, makeTextSheet, placeTextSheet, positionedPlainText, positionedSentenceAt,
  positionedSentenceOffsets, prepareReadingFont, restorePhysicalLines } from './positioned-page.mjs';
import { fillOrderedOcrGaps, ocrPagePositions, reconcilePositionedOcr } from './ocr-page-positions.mjs';
import { createProgressScale } from './reading-progress.mjs';
import { documentShortcutPage, isPageFocusShortcut } from './keyboard-navigation.mjs';
import { sameMenuSelection, appendUniqueBookmark, chapterTextAnchor, codePointOffset, createBookmarkWriter, indexedChapterEntries, validPage } from './reader-position.mjs';
import { createLatestTask } from './latest-task.mjs';
import { createSettingsWriter } from './settings-writer.mjs';
import { createWholeTranslationQueue, wholeTranslationProgress } from './whole-translation.mjs';
import { createWholeTranslationReader } from './whole-translation-reader.mjs';
import { openWholeTranslationSourceCache, wholeTranslationSourceVariant } from './whole-translation-source-cache.mjs';
import { drawStraightenedPage } from './image-page-deskew.mjs';
import { createOcrDispatcher, ocrPriority } from './ocr-dispatcher.mjs';
import { importProgress, importSummary, nextFrame, sourceMap } from './import-utils.mjs';
import { createComparisonScrollSync, readerPointerWithin, revealComparisonContentAfterLayout } from './comparison-scroll.mjs';
import { mountLiquidGlassOptics } from './liquid-glass-optics.mjs';

const application = document.getElementById('application');
const picker = document.getElementById('open-books');
const bridge = window.astraDesktop;
const captionOverlay = navigator.windowControlsOverlay;
function syncCaptionOverlay() {
  application.classList.toggle('has-native-caption', Boolean(captionOverlay?.visible));
}
captionOverlay?.addEventListener('geometrychange', syncCaptionOverlay);
syncCaptionOverlay();
const defaults = {
  view: 'text', theme: 'light', typeSize: 20, lineHeight: 1.75, zoom: 0, continuous: true,
  paperTransparency: defaultPaperTransparency,
  rate: 1, volume: .9, voice: '', engine: 'sapi', mixedReading: true, orientation: 'auto',
  detector: 'rapid', scanLayout: 'auto', omitFurniture: true, translate: true, translationTarget: 'zh-CN', translationAutoEnableVersion: 1,
  librarySort: 'recent', listeningMs: 0, readerNavigation: true, follow: true,
};
const state = {
  shelfFilter: { group: 'all', format: 'all', page: 1 },
  books: [], term: '', screen: 'shelf', message: null, active: null, page: 1,
  chosen: 0, history: [], view: 'text', search: null, outline: [],
  windowMaximized: false, fullscreen: false,
};
let preferences = { ...defaults };
let database;
let opened;
let playback;
let painted;
let continuousText;
const renderedText = new WeakMap();
const preparedNarrationLayouts = new WeakMap();
let openGeneration = 0;
let openingBook;
let openingBookId;
let importBusy = 0;
let importReport;
let renderGeneration = 0;
let renderCancellation;
let edgeTime = 0;
let lastWheelDirection = 0;
let wheelTravel = 0;
let zoomTime = 0;
let resizeTimer;
let refitPending = false;
let pdfPaperTimer;
let audioFollow = false;
let progressPreview;
let progressRevision = 0;
let storedPosition;
let listeningSince;
let listeningTimer;
let narrationPrewarmTimer;
let prewarmAt = -Infinity;
let legacyOcrTimer;
let legacyOcrJob;
let legacyOcrPresentation;
const attemptedLegacyOcr = new WeakSet();
const pendingScans = new Map();
const positionedComparisons = new WeakMap();
let comparisonAhead;
let standaloneFitWidth;
let pageVerificationTimer;
let pageVerificationWork = Promise.resolve();
const pendingTranslation = new Map();
let foregroundRecognition;
let readerPanels;
let readerViewport;
let reflowViewport;
let reflowSnapshotFrame;
let originalHorizontalLocation;
let readerIndex;
let lastCaptionSurface;
const voice = createSpeechTransport(bridge);
const ocrDispatcher = bridge?.recognize && createOcrDispatcher(bridge.recognize, {
  deferGpuScan: () => playback?.state.status === 'loading' && preferences.engine === 'local' &&
    isLocalNarrator(preferences.voice),
});
function recognizeWithPriority(priority) {
  return (input, { signal } = {}) => ocrDispatcher.submit(input, { signal, priority });
}
const comparisonScroll = createComparisonScrollSync(application);
const reflowResizeObserver = new ResizeObserver(entries => {
  // The scrollbar gutters vary with font, platform and zoom. Share the actual page viewport.
  for (const { target, contentRect } of entries) {
    if (contentRect.width > 0) target.closest('.reader-root')?.style.setProperty('--astra-a-text-viewport', contentRect.width + 'px');
    if (contentRect.height > 0) syncPageHeight(target, contentRect.height);
  }
  readerPanels?.syncSearchResultsHeight();
  for (const { target } of entries) restoreReflowAfterResize(target);
});
application.addEventListener('scroll', event => {
  const surface = event.target;
  if (surface.id !== 'reading-stage' || surface.hasAttribute('aria-busy')) return;
  if (state.view === 'text') queueReflowSnapshot(surface);
  else if (!resizeTimer) rememberOriginalHorizontalPosition(surface);
}, { capture: true, passive: true });
mountLiquidGlassOptics(document, [
  '.shelf-root > .reader-footer',
  '.reader-root:not([data-theme="e-ink"]) :is(.reader-tools, .reader-footer, #reader-navigation, #reader-appearance, .playback-popover, .reader-tool-popover, .reader-find-results)',
  '#popup[open]',
  '.shelf-root :is(.playback-popover,.shelf-notice), .reader-root .sentence-menu',
].join(', '));
const shelfSearchTask = createLatestTask(renderShelfSearchResults, { delay: 38 });
const appearanceWriter = createSettingsWriter(() => database.saveSetting('appearance', preferences), {
  onError: error => message(errorText(error)),
});

function errorText(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
}
let shelfNoticeTimer, readerNoticeTimer;
function message(text, transient = false, opening = false) {
  const status = document.getElementById('reader-message') || document.getElementById('shelf-status');
  if (status) {
    status.textContent = text;
    if (status.id === 'reader-message') {
      clearTimeout(readerNoticeTimer);
      if (transient) readerNoticeTimer = setTimeout(() => {
        if (status.isConnected && status.textContent === text) status.textContent = '';
      }, 2200);
    } else if (status.id === 'shelf-status') {
      clearTimeout(shelfNoticeTimer);
      status.toggleAttribute('data-opening', opening);
      status.classList.toggle('shelf-status-visible', Boolean(text) && text !== availableVoiceStatus());
      // Keep failures and progress visible. Only a successful import can time out.
      if (transient) shelfNoticeTimer = setTimeout(() => status.classList.remove('shelf-status-visible'), 4500);
    }
  }
}
function availableVoiceStatus() {
  return voice.localAvailable() ? '本机合成语音已就绪' : voice.audioAvailable() ? '本机语音已就绪' : '未检测到本机语音';
}

function saveListeningTime() {
  if (listeningSince === undefined) return;
  const now = performance.now();
  preferences.listeningMs = (Number.isFinite(preferences.listeningMs) ? Math.max(0, preferences.listeningMs) : 0) +
    Math.max(0, now - listeningSince);
  listeningSince = now;
  const label = document.getElementById('shelf-listening-time');
  if (label) label.textContent = listeningCaption(preferences.listeningMs);
  return database.saveSetting('appearance', preferences).catch(error => message(errorText(error)));
}

function trackListening(playing) {
  if (playing === (listeningSince !== undefined)) return;
  void bridge?.setPlaybackAwake?.(playing)?.catch(() => {});
  if (playing) {
    listeningSince = performance.now();
    listeningTimer = setInterval(saveListeningTime, 10000);
  } else {
    void saveListeningTime();
    listeningSince = undefined;
    clearInterval(listeningTimer);
  }
}

function showWindowState(value) {
  if (!value) return;
  state.windowMaximized = value.maximized;
  state.fullscreen = Boolean(value.fullscreen);
  application.classList.toggle('is-fullscreen', state.fullscreen);
  readerPanels?.sync();
  const control = document.getElementById('window-maximize');
  if (!control) return;
  const label = value.maximized ? '还原' : '最大化';
  control.setAttribute('aria-label', label);
  control.title = label;
  setButtonGlyph(control, value.maximized ? 'copy' : 'square');
}

async function windowAction(action) {
  try {
    if (action === 'close') await saveListeningTime();
    if (action === 'fullscreen' && !state.fullscreen && state.active && state.screen === 'shelf') await showReader(true);
    showWindowState(await bridge.windowAction(action));
  } catch (error) { message(errorText(error)); }
}

function updateCaptionSurface(surface) {
  if (surface === 'reader' && preferences.theme === eInkPaper) surface = 'reader-e-ink';
  if (lastCaptionSurface === surface) return;
  lastCaptionSurface = surface;
  void bridge?.windowChrome?.(surface).catch(error => {
    if (lastCaptionSurface === surface) lastCaptionSurface = undefined;
    message(errorText(error));
  });
}

let stopShelfScrollEdges;

const importReportActions = {
  open: (report, anchor) => dialogs.importFailures(report, anchor),
  dismiss: () => {
    displayImportReport(undefined);
    document.getElementById('shelf-import-button')?.focus({ preventScroll: true });
  },
};

function displayImportReport(report) {
  importReport = report;
  const panel = document.getElementById('shelf-import-report');
  if (panel) updateShelfImportReport(panel, report, importReportActions);
}

function announceImportResult(summary, failures, kind) {
  const result = kind === 'relink' ? '个候选文件未通过校验。' : '个文件未导入。';
  const report = failures.length ? {
    summary: `${summary}${failures.length} ${result}`, failures, kind,
  } : undefined;
  displayImportReport(report);
  message(report && state.screen === 'shelf' ? '' : report?.summary ?? summary, !report && kind === 'import');
}

function shelfActions() {
  return {
    read: id => void openBook(id), listen: id => void continueListening(id),
    wholeTranslationAhead: id => wholeTranslation.waitingAhead(id),
    bookProgress: (id, anchor) => {
      const book = state.books.find(item => String(item.id) === id);
      if (!book) return;
      dialogs.bookProgress(book, bookReadingPosition(book),
        wholeTranslationProgress(book, wholeTranslation.waitingAhead(book.id)), anchor);
    },
    folder: () => folderImport.open(),
    notes: () => notebook.open(),
    librarySearch: () => librarySearch.open(state.term || undefined),
    filter: state.shelfFilter,
    filterBy: values => {
      Object.assign(state.shelfFilter, { page: 1 }, values);
      shelfSearchTask.cancel();
      renderShelfSearchResults({ resetScroll: true });
    },
    showAll: () => { resetShelfFilters(); clearShelfSearch(); },
    search: term => {
      state.shelfFilter.page = 1;
      state.term = term;
      shelfSearchTask.schedule();
    },
    clearSearch: clearShelfSearch,
    searchKey(event) {
      const field = event.currentTarget;
      const shelf = field.closest('.shelf-root');
      if (!shelf || field.hasAttribute('data-composing') || !shelfKeyAction(event, field.value)) return;
      // A quick Enter can precede the debounced render of the final keystroke.
      shelfSearchTask.cancel();
      if (normalizeShelfSearch(field.value) !== shelfRenderedQuery) {
        state.term = field.value;
        renderShelfSearchResults({ shelf, resetScroll: true });
      }
      const result = shelf.querySelector('.catalog-results');
      const first = result.querySelector('.book-card');
      if (!first) return;
      const title = first.querySelector('.title-button:enabled');
      event.preventDefault();
      if (title && shelfKeyAction(event, field.value, Number(result.dataset.total)) === 'open') title.click();
      else (title || first.querySelector('.source-recovery,button:enabled:not([tabindex="-1"])'))?.focus();
    },
    sort: value => {
      if (value === preferences.librarySort) return;
      state.shelfFilter.page = 1;
      updateSettings({ librarySort: value });
      shelfSearchTask.cancel();
      renderShelfSearchResults({ resetScroll: true });
    },
    window: bridge ? windowAction : undefined, maximized: state.windowMaximized,
    import: () => picker.click(), settings: () => dialogs.settings(),
    bookMenu: (book, anchor) => dialogs.bookMenu(book, anchor), relink: bridge ? chooseBookSource : undefined,
    systemStatus: availableVoiceStatus(), player: readerActions, preferences, importReport, importReportActions,
  };
}

let shelfRenderedQuery = '';
let unfilteredShelfTop = 0;
let filteredShelfTop = 0;

function shelfScrollForQuery(scrollport, query) {
  const top = shelfViewport(scrollport)?.scrollTop;
  // The reader replaces the shelf DOM. Keep the filtered position separate so
  // clearing the query still returns to the unfiltered browsing position.
  if (top !== undefined) {
    if (shelfRenderedQuery) filteredShelfTop = top;
    else unfilteredShelfTop = top;
  }
  if (!query) return unfilteredShelfTop;
  return query === shelfRenderedQuery ? filteredShelfTop : 0;
}

// The scroll event for a restored position arrives after the shelf has
// mounted. Only user movement should make the glass more transparent.
const restoredShelfOffsets = new WeakMap();
function restoreShelfPosition(list, top) {
  const port = shelfViewport(list);
  port.scrollTop = top;
  restoredShelfOffsets.set(list, port.scrollTop);
  list.removeAttribute('data-scroll-active');

  // Lazy thumbnails normally wait for IntersectionObserver. Start the
  // visible rows before the first shelf paint, without decoding a whole library.
  const cards = list.querySelector('.book-grid')?.children;
  if (!cards?.length) return;
  const bounds = port.getBoundingClientRect();
  let first = 0, last = cards.length;
  while (first < last) {
    const mid = Math.floor((first + last) / 2);
    if (cards[mid].getBoundingClientRect().bottom <= bounds.top) first = mid + 1;
    else last = mid;
  }
  for (let i = first; i < cards.length; i++) {
    if (cards[i].getBoundingClientRect().top >= bounds.bottom) break;
    const image = cards[i].querySelector('img.book-cover');
    if (!image) continue;
    image.decoding = 'sync';
    image.loading = 'eager';
  }
}

const shelfMotion = window.matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)');
// Grid jackets, centred search cards and the dock have different anchors.
// Follow the printed image, including its real aspect ratio inside the slot.
function jacketBox(image, ratio) {
  const { x, y, width, height } = image.getBoundingClientRect();
  const w = Math.min(width, height * ratio);
  const h = w / ratio;
  const [px, py] = getComputedStyle(image).objectPosition.split(' ').map(parseFloat);
  return { left: x + (width - w) * px / 100, top: y + (height - h) * py / 100, width: w, height: h };
}

function visibleJacket(image, box) {
  const list = image.closest('.catalog-scroll');
  const area = (list || image.closest('.reading-stage'))?.getBoundingClientRect();
  // The lower part of the grid is a preview behind the glass. Never pull
  // a partly obscured cover through the transport buttons.
  const edge = list && application.querySelector('.reader-footer')?.getBoundingClientRect().top;
  return box.width > 0 && box.height > 0 && box.top >= Math.max(0, area?.top ?? 0) - 1 &&
    box.top + box.height <= Math.min(innerHeight, edge ?? innerHeight, area?.bottom ?? innerHeight) + 1;
}

let jacketMotion;
let readerFromPlayer = false;
function takeJacket(fromShelf, viaPlayer) {
  jacketMotion?.();
  if (!shelfMotion.matches || preferences.theme === eInkPaper || !state.active?.cover ||
      state.view !== 'text' || opened?.format !== 'epub' || state.fullscreen) return;
  const id = CSS.escape(String(state.active.id));
  const dock = '.player-cover-button[data-player-book-id="' + id + '"] img.small-cover';
  const resume = '.shelf-resume[data-resume-book-id="' + id + '"] img.resume-cover';
  const card = '.book-card[data-book-id="' + id + '"] img.book-cover';
  let image;
  if (!fromShelf) {
    image = readerTextPage(state.page)?.querySelector(':scope.epub-cover-page .reader-illustration img');
  } else if (viaPlayer) {
    image = application.querySelector(dock);
  } else {
    const banner = application.querySelector(resume);
    const thumbnail = application.querySelector(card);
    image = banner?.closest('.shelf-resume')?.matches(':focus-within, :hover') &&
      !thumbnail?.closest('.book-card')?.matches(':hover') ? banner : thumbnail;
  }
  if (!image?.naturalWidth || !image.complete) return;
  const ratio = image.naturalWidth / image.naturalHeight;
  const box = jacketBox(image, ratio);
  if (!visibleJacket(image, box)) return;
  // Filtered shelves have no resume banner. Select only the matching ID,
  // even when the user's recent reading order changes during the refresh.
  const destination = viaPlayer ? dock : shelfRenderedQuery ? card : resume;
  return { box, ratio, src: image.currentSrc, destination, fromShelf, viaPlayer };
}

function placeJacket(origin, surface) {
  if (!origin || !surface.isConnected || !shelfMotion.matches || preferences.theme === eInkPaper) return;
  const { box, ratio, src, destination, fromShelf, viaPlayer } = origin;
  const target = fromShelf
    ? readerTextPage(state.page)?.querySelector(':scope.epub-cover-page .reader-illustration img')
    : surface.querySelector(destination);
  if (!target || target.closest('[hidden]')) return;
  const figure = fromShelf && target.parentElement;
  if (fromShelf) {
    // The first ResizeObserver report may arrive a frame after page paint.
    syncPageHeight(surface, surface.clientHeight);
    const size = Number(target.getAttribute('width')) / Number(target.getAttribute('height'));
    if (!(size > 0) || Math.abs(size / ratio - 1) > .025) return;
    for (const a of figure.getAnimations()) if (a.animationName === 'astra-cover-settle') a.cancel();
  }
  const end = jacketBox(target, ratio);
  const clip = surface.getBoundingClientRect();
  if (!visibleJacket(target, end) || end.top < clip.top - 1 || end.top + end.height > clip.bottom + 1) return;

  // Keep this transient image outside both scrollports. Neither pagination
  // nor focus depends on it. The native art underneath stays selectable.
  const art = fromShelf ? target.src : src;
  const full = fromShelf ? end : box;
  const layer = node('img', { class: 'astra-moving-jacket', alt: '', 'aria-hidden': 'true', src: art, draggable: 'false' });
  layer.style.width = full.width + 'px';
  layer.style.height = full.height + 'px';
  const pose = r => 'translate(' + r.left + 'px,' + r.top + 'px) scale(' + r.width / full.width + ')';
  document.body.append(layer);
  const motion = layer.animate([{ transform: pose(box) }, { transform: pose(end) }], {
    duration: viaPlayer ? 355 : fromShelf ? 395 : 310,
    easing: viaPlayer ? 'cubic-bezier(.27,.44,.22,1)' : 'cubic-bezier(.25,.55,.22,1)', fill: 'both',
  });
  // The catalog can be rebuilt once while the cover is in flight.
  // Bind to the replacement before paint without restarting the animation.
  let hidden = figure || target;
  hidden.classList.add('astra-jacket-target');
  const refresh = !fromShelf && new MutationObserver(() => {
    const next = surface.querySelector(destination);
    if (!next || next.closest('[hidden]')) return finish();
    const actual = jacketBox(next, ratio);
    if (!visibleJacket(next, actual) || Math.abs(actual.left - end.left) > 1 ||
        Math.abs(actual.top - end.top) > 1 || Math.abs(actual.width - end.width) > 1) return finish();
    hidden = next;
    hidden.classList.add('astra-jacket-target');
  });
  if (refresh) refresh.observe(surface, { childList: true });
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  function finish() {
    if (jacketMotion !== finish) return;
    jacketMotion = undefined;
    controller.abort();
    if (refresh) refresh.disconnect();
    hidden.classList.remove('astra-jacket-target');
    layer.remove();
    motion.cancel();
  }
  jacketMotion = finish;
  // Start the clock after layout, image decode and the first paint. Otherwise
  // a large EPUB outline can consume the beginning of the motion.
  motion.pause();
  motion.currentTime = 0;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (jacketMotion !== finish) return;
    if (!layer.naturalWidth || (fromShelf && !figure.isConnected)) finish();
    else motion.play();
  }));
  motion.finished.then(finish, finish);
  for (const event of ['pointerdown', 'wheel', 'keydown', 'resize', 'pagehide']) window.addEventListener(event, finish, options);
  shelfMotion.addEventListener('change', finish, options);
  document.addEventListener('visibilitychange', finish, options);
}

function animateShelfResults(shelf, priorOrder) {
  const grid = shelf.querySelector('.catalog-results > *');
  if (!grid || !shelfMotion.matches) return;
  const easing = 'cubic-bezier(.2,.76,.29,1)';
  if (!priorOrder || !grid.matches('.book-grid')) {
    grid.animate([{ opacity: .72, translate: '0 3px' }, { opacity: 1, translate: '0 0' }], { duration: 145, easing });
    return;
  }
  // Use only a small directional movement. Cards never fly across other hit areas.
  const viewport = shelf.querySelector('.catalog').getBoundingClientRect();
  for (let i = 0; i < Math.min(32, grid.children.length); i++) {
    const card = grid.children[i];
    if (card.getBoundingClientRect().top >= viewport.bottom) break;
    const previous = priorOrder.get(card.dataset.bookId);
    if (previous === i) continue;
    const dy = previous < i ? -6 : 6;
    card.animate([{ opacity: .58, translate: '0 ' + dy + 'px' }, { opacity: 1, translate: '0 0' }],
      { duration: 175, easing, delay: Math.min(i * 6, 48), fill: 'backwards' });
  }
}

function renderShelfSearchResults({ shelf = application.querySelector('.shelf-root'), resetScroll = false } = {}) {
  if (state.screen !== 'shelf' || !shelf) return;
  const field = shelf.querySelector('#library-search');
  if (field?.hasAttribute('data-composing')) return;
  const focused = document.activeElement;
  const priorControl = shelf.contains(focused);
  const card = focused?.closest('.book-card');
  const control = card && (focused.matches('.title-button') ? '.title-button' :
    focused.matches('.book-progress-link') ? '.book-progress-link' :
      focused.matches('[data-glyph="ellipsis"]') ? '[data-glyph="ellipsis"]' : null);
  const scrollport = shelf.querySelector('.catalog-scroll');
  const query = normalizeShelfSearch(state.term);
  const changed = query !== shelfRenderedQuery;
  const priorOrder = resetScroll && !changed && shelfMotion.matches
    ? new Map(Array.from(shelf.querySelectorAll('.book-card'), (card, index) => [card.dataset.bookId, index])) : null;
  if (resetScroll) filteredShelfTop = unfilteredShelfTop = 0;
  const top = resetScroll ? 0 : shelfScrollForQuery(scrollport, query);
  updateShelfResults(shelf, state.books, state.term, shelfActions());
  shelfRenderedQuery = query;
  restoreShelfPosition(scrollport, top);
  if (priorControl && (!focused.isConnected || focused.closest('[hidden]'))) {
    const restored = control && shelf.querySelector('.book-card[data-book-id="' + CSS.escape(card.dataset.bookId) + '"] ' + control);
    if (restored && !restored.disabled) restored.focus({ preventScroll: true });
    else field?.focus({ preventScroll: true });
  }
  watchShelfCovers(shelf);
  if (changed || resetScroll) animateShelfResults(shelf, priorOrder);
}

function resetShelfFilters() {
  Object.assign(state.shelfFilter, { group: 'all', format: 'all', page: 1 });
}
function clearShelfSearch() {
  state.shelfFilter.page = 1;
  shelfSearchTask.cancel();
  state.term = '';
  const field = document.getElementById('library-search');
  if (field) field.value = '';
  renderShelfSearchResults();
  field?.focus({ preventScroll: true });
}

function renderShelf() {
  const enteringShelf = application.firstElementChild?.matches('.reader-root');
  clearPositionedHighlights();
  shelfSearchTask.cancel();
  const existing = application.querySelector('.shelf-root');
  const field = existing?.querySelector('#library-search');
  if (field?.matches('[data-composing]')) {
    renderShelfSearchResults({ shelf: existing });
    return;
  }
  const focused = document.activeElement;
  const focusId = existing?.contains(focused) && focused.id;
  const selection = field && focused === field ? [field.selectionStart, field.selectionEnd, field.selectionDirection] : null;
  const query = normalizeShelfSearch(state.term);
  const top = shelfScrollForQuery(existing?.querySelector('.catalog-scroll'), query);
  stopShelfScrollEdges?.();
  updateCaptionSurface('shelf');
  application.replaceChildren(shelfView(state.books, state.term, state.message, shelfActions(), state.active));
  if (enteringShelf) application.firstElementChild.classList.add('astra-a-enter-shelf');
  const scrollport = application.querySelector('.catalog-scroll');
  shelfRenderedQuery = query;
  restoreShelfPosition(scrollport, top);
  stopShelfScrollEdges = watchShelfScrollEdges(scrollport);
  let fadeScroll;
  scrollport.addEventListener('scroll', () => {
    const restored = restoredShelfOffsets.get(scrollport);
    restoredShelfOffsets.delete(scrollport);
    if (scrollport.scrollTop === restored) return;
    scrollport.setAttribute('data-scroll-active', '');
    clearTimeout(fadeScroll);
    fadeScroll = setTimeout(() => scrollport.removeAttribute('data-scroll-active'), 720);
  }, { passive: true });
  watchShelfCovers(scrollport.closest('.shelf-root'));
  if (playback) playerChanged(playback.state);
  if (['library-search', 'library-sort', 'shelf-import-report-details'].includes(focusId)) {
    const control = document.getElementById(focusId);
    control?.focus({ preventScroll: true });
    if (selection && control && control.value === field.value) control.setSelectionRange(...selection);
  }
}
async function loadShelf() {
  return withShelfSourceStates(await database.list(), bridge);
}
function applyShelf(books) {
  state.books = books;
  if (state.screen === 'shelf') renderShelf();
}
async function refresh() { applyShelf(await loadShelf()); }
function refreshPdfPaper(frame = painted?.canvas.isConnected ? painted : undefined) {
  clearTimeout(pdfPaperTimer);
  pdfPaperTimer = undefined;
  if (frame) applyPdfPaper(frame, preferences.theme, paperTransparency(preferences.paperTransparency));
}

function updateSettings(values, { persist = true } = {}) {
  if (Object.hasOwn(values, 'theme')) values = { ...values, theme: supportedPaper(values.theme) };
  const reflow = ['typeSize', 'lineHeight'].some(key => key in values && values[key] !== preferences[key]);
  const translationTargetChanged = Object.hasOwn(values, 'translationTarget') && values.translationTarget !== preferences.translationTarget;
  const removeTranslations = values.translate === false || translationTargetChanged;
  const wholeBookChanged = ['detector', 'scanLayout', 'orientation', 'omitFurniture']
    .some(key => key in values && values[key] !== preferences[key]);
  const surface = (reflow || removeTranslations) && state.screen === 'reader' && state.view === 'text'
    ? document.getElementById('reading-stage') : null;
  const singleArticle = surface && !continuousText && !surface.hasAttribute('aria-busy')
    ? readerTextPage(state.page) : null;
  const searchHit = surface && visibleReaderMatch(surface);
  const anchor = surface && (continuousText?.captureAnchor() ?? captureReflowAnchor(surface, singleArticle, { pinEdges: true }));
  const narrationChanged = ['engine', 'voice', 'mixedReading', 'mixedLanguage', 'pronunciationRules', 'detector', 'scanLayout', 'orientation', 'omitFurniture']
    .some(key => Object.hasOwn(values, key) && values[key] !== preferences[key]);
  const restartNarration = narrationChanged && playback && ['playing', 'loading', 'paused'].includes(playback.state.status);
  if (narrationChanged) cancelNarrationPrewarm();
  if ((preferences.translate && values.translate === false) || translationTargetChanged) cancelReaderTranslations();
  if (['detector', 'scanLayout'].some(key => key in values && values[key] !== preferences[key])) {
    cancelLegacyOcrRefresh();
    legacyOcrPresentation = undefined;
    cancelRecognition();
    stopComparisonWork();
    for (const scan of pendingScans.values()) scan.controller.abort();
    pendingScans.clear();
  }
  if (translationTargetChanged || ['detector', 'scanLayout', 'orientation', 'omitFurniture', 'continuous']
    .some(key => key in values && values[key] !== preferences[key])) closeContinuousText();
  preferences = { ...preferences, ...values };
  if (translationTargetChanged && state.active?.translationJob) {
    void wholeTranslation.enqueue(state.active.id, { restart: true, targetLanguage: preferences.translationTarget || 'zh-CN' })
      .catch(error => message(errorText(error)));
  }
  if (restartNarration) {
    const current = playback.state;
    audioFollow = true;
    // Apply a new voice at the current sentence instead of waiting for the old
    // recording to finish. seek() publishes the target position synchronously.
    void playback.seek(current.page, current.sentence, { playing: current.status !== 'paused', explicit: true })
      .catch(error => message(errorText(error)));
  } else if (narrationChanged && state.screen === 'reader') warmNarrationModel();
  if (narrationChanged) scheduleNarrationPrewarm();
  if (wholeBookChanged && readerIndex) {
    const index = readerIndex;
    index.generation++;
    index.controller?.abort();
    index.completed.clear();
    index.failed.clear();
    index.entries = [];
    const doc = opened;
    const options = recognitionOptions();
    const store = automaticReading.get(doc);
    const verification = verificationOptions();
    void Promise.all([store?.load(options), verification && store?.load(verification)]).then(() => {
      if (opened === doc && readerIndex === index) {
        readerPanels?.refreshBookSearch();
        scheduleLegacyOcrRefresh();
      }
    });
    if (index.status !== 'paused') {
      index.status = 'idle';
      void preReadBook().catch(error => message(errorText(error)));
    }
    readerPanels?.showIndex();
  }
  if (Object.hasOwn(values, 'rate')) voice.setRate(preferences.rate);
  if (Object.hasOwn(values, 'volume')) voice.setVolume(preferences.volume);
  if (persist) appearanceWriter.schedule();
  syncVoiceLabel();
  if (state.screen === 'reader') {
    const root = application.querySelector('.reader-root');
    if (root) {
      root.dataset.theme = preferences.theme;
      updateCaptionSurface('reader');
      root.style.setProperty('--reading-size', preferences.typeSize + 'px');
      root.style.setProperty('--reading-line', preferences.lineHeight);
      root.style.setProperty('--paper-opacity', (100 - paperTransparency(preferences.paperTransparency)) / 100);
      if (preferences.theme === eInkPaper && !root.style.getPropertyValue('--e-ink-texture')) {
        root.style.setProperty('--e-ink-texture', eInkTexture(document));
      }
      readerPanels?.sync();
      if (removeTranslations) {
        for (const article of root.querySelectorAll('.reflow-text')) {
          const reading = renderedText.get(article);
          if (reading) reading.translation = null;
          for (const part of article.querySelectorAll('.translation')) part.remove();
        }
      }
      if (searchHit && restoreReaderMatch(surface, searchHit)) {
        rememberReflowViewport(surface, { refresh: true });
      } else if (anchor) {
        const restored = continuousText ? continuousText.restoreAnchor(anchor)
          : restoreReflowAnchor(surface, singleArticle ?? readerTextPage(anchor.page), anchor);
        rememberReflowViewport(surface, { refresh: true, anchor: restored ? anchor : undefined });
      }
      if (Object.hasOwn(values, 'theme') || Object.hasOwn(values, 'paperTransparency')) {
        if (persist) refreshPdfPaper();
        // Recolor very large rasters once on committing the slider so dragging stays responsive.
        else if (pdfPaperTimer === undefined && painted && painted.canvas.width * painted.canvas.height <= 4_000_000) {
          pdfPaperTimer = setTimeout(refreshPdfPaper, 45);
        }
      }
    }
  }
}
async function editBook(update) {
  const id = state.active?.id;
  if (!id) return;
  if (state.active.protected) {
    const changes = typeof update === 'function' ? update(state.active) : update;
    state.active = { ...state.active, ...changes };
    return state.active;
  }
  const value = await database.edit(id, update);
  if (state.active?.id === id && value) {
    state.active = { reviewedPages: state.active.reviewedPages, ...value };
  }
  return value;
}

function recognitionChanged() {
  document.dispatchEvent(new Event('astra-recognition-change'));
  if (foregroundRecognition) cancelLegacyOcrRefresh();
  else scheduleLegacyOcrRefresh();
}

function cancelRecognition() {
  if (!foregroundRecognition) return;
  const current = foregroundRecognition;
  foregroundRecognition = undefined;
  current.abort(new DOMException('识别已取消。', 'AbortError'));
  recognitionChanged();
}

async function revisePage(page, bookId, update) {
  const doc = opened;
  if (!doc || bookId !== state.active?.id) throw new Error('文档已切换。');
  const previousText = await textAt(page);
  if (doc !== opened || bookId !== state.active?.id) throw new Error('文档已切换。');
  const selected = state.page === page ? correctionAnchor(previousText, state.chosen) : null;
  const player = playback;
  const active = player.state;
  const listening = active.page === page ? correctionAnchor(previousText, active.sentence) : null;
  await editBook(update);
  void librarySearch.invalidate(bookId);
  if (doc !== opened) return;
  const nextText = await textAt(page);
  if (doc !== opened) return;
  if (listening && playback === player) {
    await player.seek(page, resolveCorrectionAnchor(nextText, listening), { playing: false });
  }
  if (state.page === page && doc === opened) {
    if (selected) state.chosen = resolveCorrectionAnchor(nextText, selected);
    await paintPage({ locate: true });
  } else if (doc === opened && continuousText && state.view === 'text') {
    // A proofread neighbour can already be attached or loading in the continuous viewport.
    // Invalidate those pages together, keeping the reader anchored to its original sentence.
    const location = { view: state.view, page: state.page, anchor: continuousText.captureAnchor() };
    closeContinuousText();
    await paintPage({ location });
  }
}

const preparedSearchLayouts = new WeakMap();
const openedSourceRevisions = new WeakMap();
const persistentSearchSessions = new WeakMap();
const automaticReading = new WeakMap();
let pageSearchCache;

function getPageSearchCache() {
  return pageSearchCache ??= openPageSearchCache().catch(() => null);
}

async function embeddedRevision(bytes) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  } catch { return undefined; }
}

function sourceRevision(receipt) {
  return typeof receipt?.revision === 'string' && /^[a-f\d]{64}$/u.test(receipt.revision) ? receipt.revision : undefined;
}

async function purgePageSearch(bookId) {
  await librarySearch.remove(bookId);
  if (openingBookId === bookId) openGeneration++;
  if (opened && state.active?.id === bookId) {
    preparedSearchLayouts.delete(opened);
    persistentSearchSessions.delete(opened);
    automaticReading.delete(opened);
  }
  const cache = await getPageSearchCache();
  await cache?.purge(bookId).catch(() => {});
}

async function prepareSearchSession(book, doc, revision, bytes) {
  const cache = await getPageSearchCache();
  if (!cache) return null;
  if (book.protected || doc.protectedByPassword) {
    await cache.purge(book.id).catch(() => {});
    return null;
  }
  if (!revision && !book.source && bytes) revision = await embeddedRevision(bytes);
  if (!revision) return null;
  const variant = searchLayoutVariant(preferences);
  await cache.purge(book.id, revision).catch(() => {});
  const rows = await cache.load(book.id, revision, variant, doc.pageCount).catch(() => []);
  return { cache, bookId: book.id, revision, variant, rows };
}

function addCachedSearchRows(doc, variant, rows) {
  const prepared = preparedSearchLayouts.get(doc);
  const pages = prepared?.variant === variant ? prepared.pages : new Map();
  for (const { page, layout } of rows) {
    if (!pages.has(page)) pages.set(page, { layout });
  }
  preparedSearchLayouts.set(doc, { variant, pages });
}

function recognitionOptions(options = preferences, fastMode = readerIndex?.fastMode) {
  return fastMode && options.detector !== 'windows' ? { ...options, detector: 'windows' } : options;
}

function verificationOptions(book = state.active, fastMode = readerIndex?.fastMode) {
  if (fastMode && book?.fastIndex !== true && preferences.detector !== 'windows') return { ...preferences, verification: true };
}

function pageReading(book, page, doc, options, verification) {
  const manual = reviewedPageText(book, page);
  if (manual !== undefined) return { text: manual, pass: 'reviewed' };
  const store = automaticReading.get(doc);
  const verified = verification && store?.get(page, verification);
  if (verified?.trim()) return { text: verified, pass: 'verified', legacy: Boolean(store?.legacy(page, verification)),
    speechExclusions: store?.speechExclusions(page, verification, verified) };
  const text = store?.get(page, options);
  return { text, pass: verification ? 'preview' : undefined, needsVerification: verification && verified === undefined,
    legacy: Boolean(store?.legacy(page, options)), speechExclusions: store?.speechExclusions(page, options, text) };
}

function savedReadingText(book, page, doc = opened, options = recognitionOptions()) {
  return pageReading(book, page, doc, options, verificationOptions(book)).text;
}

function searchLayoutVariant(options) {
  return `native-v2/${options.orientation}/${options.omitFurniture}`;
}

function cachedSearchLayout(page) {
  const cached = preparedSearchLayouts.get(opened);
  const base = cached?.variant === searchLayoutVariant(preferences) ? cached.pages.get(page)?.layout : undefined;
  const text = savedReadingText(state.active, page);
  return text === undefined ? base : { ...base, text };
}

function cachedSearchPages() {
  const prepared = preparedSearchLayouts.get(opened);
  const pages = new Set(prepared?.variant === searchLayoutVariant(preferences) ? prepared.pages.keys() : []);
  for (const page of automaticReading.get(opened)?.pages(recognitionOptions()) ?? []) pages.add(page);
  const verification = verificationOptions();
  if (verification) for (const page of automaticReading.get(opened)?.pages(verification) ?? []) pages.add(page);
  for (const records of [state.active?.corrections, state.active?.reviewedPages]) {
    for (const key of Object.keys(records || {})) {
      const page = Number(key);
      if (Number.isSafeInteger(page) && page >= 1 && page <= opened?.pageCount) pages.add(page);
    }
  }
  return [...pages].sort((left, right) => left - right);
}

function rememberSearchLayout(doc, options, page, layout) {
  const variant = searchLayoutVariant(options);
  if (opened !== doc || variant !== searchLayoutVariant(preferences)) return;
  const cached = preparedSearchLayouts.get(doc);
  const replace = cached?.variant !== variant;
  const pages = replace ? new Map() : cached.pages;
  const review = savedReadingText(state.active, page);
  const previous = pages.get(page);
  if (previous && previous.layout.text === layout.text && previous.layout.excluded === layout.excluded &&
    previous.layout.needsImageOcr === layout.needsImageOcr && previous.review === review) return;
  pages.set(page, { layout: { text: layout.text, excluded: layout.excluded, needsImageOcr: layout.needsImageOcr }, review });
  if (replace) preparedSearchLayouts.set(doc, { variant, pages });
  readerPanels?.refreshBookSearch(replace ? undefined : page);
  const session = persistentSearchSessions.get(doc);
  if (!session || state.active?.protected) return;
  const { cache, bookId, revision } = session;
  if (replace) {
    void cache.load(bookId, revision, variant, doc.pageCount).then(rows => {
      if (opened !== doc || persistentSearchSessions.get(doc) !== session || variant !== searchLayoutVariant(preferences)) return;
      addCachedSearchRows(doc, variant, rows);
      readerPanels?.refreshBookSearch();
    }).catch(() => {});
  }
  if (!previous || previous.layout.text !== layout.text || previous.layout.excluded !== layout.excluded ||
    previous.layout.needsImageOcr !== layout.needsImageOcr) {
    void cache.save(bookId, revision, variant, page, layout).catch(() => {});
  }
}

function readingScanKey(book, page, options) {
  return [book.id, page, options.detector, options.scanLayout, Boolean(options.verification)].join(':');
}

function recognizeReadingPage(doc, book, page, base, options, localStatus = bridge?.localStatus, refresh,
  priority = ocrPriority.current) {
  const requestedPriority = () => typeof priority === 'function' ? priority() : priority;
  const key = readingScanKey(book, page, options);
  const current = pendingScans.get(key);
  if (current) {
    current.priority = Math.min(current.priority, requestedPriority());
    ocrDispatcher?.wake();
    return current.promise;
  }
  const store = automaticReading.get(doc);
  const controller = new AbortController();
  const signal = refresh ? AbortSignal.any([controller.signal, refresh.signal]) : controller.signal;
  const supplementalImageOcr = Boolean(base.text.trim() && base.needsImageOcr);
  const pending = { controller, page, supplementalImageOcr, priority: requestedPriority() };
  pending.promise = doc.recognize(page, {
    recognize: recognizeWithPriority(() => Math.min(pending.priority, requestedPriority())), localStatus, layout: options.scanLayout, signal,
    supplementalImageOcr, reading: true, verification: options.verification,
  }, options.detector, 'auto').then(result => {
    signal.throwIfAborted();
    const { text: recognized, speechExclusions: margins } = ocrReadingLayout(result.review);
    if (options.verification && result.usedEngine !== options.detector) throw new Error('所选复核引擎暂不可用。');
    const preview = store?.get(page, recognitionOptions()) ?? base.text;
    const verified = options.verification ? selectVerifiedText(preview, recognized) : undefined;
    const text = options.verification ? verified ?? preview : recognized || base.text;
    if (opened === doc && store && automaticReading.get(doc) === store) {
      const model = text === recognized ? ocrPagePositions(result.review) : undefined;
      const positioned = Boolean(model?.rows.length);
      if (refresh && (state.screen !== 'reader' || store.legacy(page, options) !== refresh.legacy ||
          reviewedPageText(state.active, page) !== undefined || !positioned || result.usedEngine !== options.detector ||
          !selectVerifiedText(refresh.legacy.text, text))) return refresh.legacy.text;
      const speechExclusions = text === recognized ? ocrNarrationRanges(text, model, margins) : undefined;
      if (!options.verification || verified !== undefined) {
        const ocrEngine = text === recognized ? result.usedEngine : undefined;
        void store.remember([{ page, text, speechExclusions, positioned, ocrEngine,
          ocrSupplemental: supplementalImageOcr, legacy: refresh?.legacy }], options)
          .then(written => written && librarySearch.invalidate(book.id)).catch(() => {});
      }
      refresh?.complete({ text, model, speechExclusions });
      rememberSearchLayout(doc, options, page, base);
      if (text.trim()) continuousText?.textAvailable(page);
    }
    return text;
  }).finally(() => {
    if (pendingScans.get(key) === pending) pendingScans.delete(key);
  });
  pendingScans.set(key, pending);
  return pending.promise;
}

function cancelLegacyOcrRefresh() {
  clearTimeout(legacyOcrTimer);
  legacyOcrTimer = undefined;
  legacyOcrJob?.controller.abort();
}

function nextLegacyOcrPage(store) {
  const options = [verificationOptions(), recognitionOptions()].filter(Boolean);
  function candidate(page, settings) {
    const legacy = store.legacy(page, settings);
    return legacy && !attemptedLegacyOcr.has(legacy) && reviewedPageText(state.active, page) === undefined
      ? { page, options: settings, legacy } : undefined;
  }
  for (const settings of options) {
    const current = candidate(state.page, settings);
    if (current) return current;
  }
  for (const settings of options) {
    for (const page of store.legacyPages(settings)) {
      const pending = candidate(page, settings);
      if (pending) return pending;
    }
  }
}

function scheduleLegacyOcrRefresh() {
  if (legacyOcrTimer !== undefined || legacyOcrJob || state.screen !== 'reader' || !opened?.recognize || !bridge?.recognize) return;
  const doc = opened;
  const store = automaticReading.get(doc);
  if (!store || !nextLegacyOcrPage(store)) return;
  legacyOcrTimer = setTimeout(() => {
    legacyOcrTimer = undefined;
    if (opened !== doc || state.screen !== 'reader') return;
    if (openingBook || foregroundRecognition || pendingScans.size || playback?.state.status === 'loading' ||
        document.getElementById('reading-stage')?.hasAttribute('aria-busy')) {
      scheduleLegacyOcrRefresh();
      return;
    }
    const candidate = nextLegacyOcrPage(store);
    if (!candidate) return;
    const { page, options, legacy } = candidate;
    const controller = new AbortController();
    const { signal } = controller;
    const job = { controller };
    legacyOcrJob = job;
    void (async () => {
      try {
        if (await doc.imagePageKind?.(page, { signal })) return;
        const base = await doc.layout(page, options);
        signal.throwIfAborted();
        if (opened !== doc || state.screen !== 'reader' || store.legacy(page, options) !== legacy ||
            reviewedPageText(state.active, page) !== undefined) return;
        await recognizeReadingPage(doc, state.active, page, base, options, bridge.localStatus, {
          signal, legacy, complete: result => onLegacyOcrRefreshed(doc, page, options, base, result),
        }, ocrPriority.index);
      } catch { /* A later session can retry. The cached page remains readable. */ }
      finally {
        if (!signal.aborted) attemptedLegacyOcr.add(legacy);
        if (legacyOcrJob === job) legacyOcrJob = undefined;
        scheduleLegacyOcrRefresh();
      }
    })();
  }, 260);
}

function onLegacyOcrRefreshed(doc, page, options, base, result) {
  if (doc !== opened || state.page !== page || state.screen !== 'reader') return;
  if (options.detector === preferences.detector && options.scanLayout === preferences.scanLayout) {
    const pages = positionedComparisons.get(doc) ?? new Map();
    const key = `${comparisonVariant()}/${page}`;
    pages.set(key, { signal: new AbortController().signal, promise: Promise.resolve(result), result });
    if (pages.size > 12) pages.delete(pages.keys().next().value);
    positionedComparisons.set(doc, pages);
  }
  const reading = pageReading(state.active, page, doc, recognitionOptions(), verificationOptions());
  if (reading.legacy || reading.text !== result.text) return;
  const layout = readingLayout(base, result.text, reading.pass);
  layout.speechExclusions = [...(layout.speechExclusions ?? []), ...(reading.speechExclusions ?? [])];
  const laidOut = keepsPageLayout(state.view) && options.detector === preferences.detector;
  if (laidOut) layout.spatial = result.model;
  legacyOcrPresentation = { doc, page, view: state.view, layout };
  renderRefreshedLegacyPage();
}

async function readLayout(page, { scan = false, verify = false, recognitionPriority = ocrPriority.current } = {}) {
  const doc = opened;
  const book = state.active;
  if (!doc || !book) throw new Error('尚未打开书籍。');
  const options = recognitionOptions();
  const verification = verificationOptions(book);
  const base = await doc.layout(page, options);
  rememberSearchLayout(doc, options, page, base);
  const currentReading = () => pageReading(opened === doc ? state.active : book, page, doc, options, verification);
  const current = () => opened === doc && options.detector === recognitionOptions().detector && options.scanLayout === preferences.scanLayout;
  let result = currentReading();
  if (scan && result.text === undefined && current() && (!base.text.trim() || base.needsImageOcr) &&
      doc.recognize && bridge?.recognize && !foregroundRecognition) {
    try {
      await recognizeReadingPage(doc, book, page, base, options, undefined, undefined, recognitionPriority);
      result = currentReading();
    } catch { return { ...base, recognitionFailed: true }; }
  }
  if (verify && result.text !== undefined && !result.legacy && result.needsVerification && current() && !foregroundRecognition) {
    try {
      await recognizeReadingPage(doc, book, page, base, verification, undefined, undefined, recognitionPriority);
      result = currentReading();
    } catch { /* Read the already available text if verification cannot finish. */ }
  }
  if (result.text !== undefined) {
    const layout = readingLayout(base, result.text, result.pass);
    if (result.legacy) layout.legacyOcr = true;
    if (result.speechExclusions?.length) layout.speechExclusions = [...(layout.speechExclusions ?? []), ...result.speechExclusions];
    return layout;
  }
  return base;
}

function comparisonVariant(detector = preferences.detector, scanLayout = preferences.scanLayout) {
  return `ocr-positioned-v5/${detector}/${scanLayout}`;
}

function keepsPageLayout(view) {
  return view === 'compare' || view === 'layout';
}

function imageOnlyLayout(page) {
  return { pageNumber: page, text: '', blocks: [], spans: [], excluded: [], needsImageOcr: false };
}

async function compareLayout(doc, page, layout, speculativeSignal) {
  speculativeSignal?.throwIfAborted();
  if (layout.legacyOcr) return layout;
  const book = state.active;
  const { detector: selected, scanLayout } = preferences;
  const review = book?.reviewedPages?.[page];
  const edited = book?.corrections?.[page];
  const corrected = edited?.active !== false && typeof edited?.text === 'string';
  const native = await doc.pagePositions?.(page).catch(() => null);
  speculativeSignal?.throwIfAborted();
  if (doc !== opened || book?.id !== state.active?.id || selected !== preferences.detector || scanLayout !== preferences.scanLayout ||
      !keepsPageLayout(state.view) || (state.page !== page && (!speculativeSignal || comparisonAhead?.page !== page))) return layout;
  let model = review && ocrPagePositions(review);
  let text = layout.text;
  if (!model && (layout.needsImageOcr || !native?.items.length) && doc.recognize && bridge?.recognize) {
    const variant = comparisonVariant(selected, scanLayout);
    const key = `${variant}/${page}`;
    const pages = positionedComparisons.get(doc) ?? new Map();
    positionedComparisons.set(doc, pages);
    let entry = pages.get(key);
    if (!entry || entry.signal.aborted) {
      const session = persistentSearchSessions.get(doc);
      const controller = new AbortController();
      const signal = speculativeSignal ? AbortSignal.any([controller.signal, speculativeSignal]) : controller.signal;
      const requestId = `positioned:${book.id}:${key}`;
      const options = { recognize: recognizeWithPriority(speculativeSignal ? ocrPriority.index : ocrPriority.current),
        localStatus: bridge.localStatus, layout: scanLayout,
        reading: true, verification: true, signal,
        supplementalImageOcr: Boolean(native?.items.length && layout.needsImageOcr) };
      const pending = (async () => {
        const saved = await session?.cache.loadPage(session.bookId, session.revision, variant, page).catch(() => null);
        signal.throwIfAborted();
        if (saved?.text) {
          try {
            const stored = JSON.parse(saved.text);
            if (stored.model?.rows?.length && typeof stored.text === 'string' &&
                (stored.ocrLayoutVersion >= ocrLayoutVersion || !stored.model.rows.some(row => suspectFootnoteOpening(row.text)))) return stored;
          } catch { /* Repeat OCR when a stored page model is unusable. */ }
        }
        let primary;
        try { primary = await doc.recognize(page, options, selected, 'auto'); }
        catch (error) {
          signal.throwIfAborted();
          if (selected !== 'rapid' && selected !== 'windows') throw error;
          primary = await doc.recognize(page, options, selected === 'windows' ? 'rapid' : 'windows', 'auto');
        }
        let physical = ocrPagePositions(primary.review);
        let source = ocrReadingText(primary.review);
        if (physical && /^rapid(?:-|$)/u.test(primary.usedEngine)) {
          const status = await (bridge.localStatus?.() ?? Promise.resolve(null)).catch(() => null);
          if (status?.windowsOcr?.available && physical.rows.some((row, index, rows) => /[（(]\s*[a-z]{3}/iu.test(row.text) ||
              (index > 0 && row.y - rows[index - 1].y > Math.max(row.height, rows[index - 1].height) * 2.6))) {
            try {
              const alternate = await doc.recognize(page, { ...options, verification: false }, 'windows', 'auto');
              const alternatePositions = ocrPagePositions(alternate.review);
              const combined = fillOrderedOcrGaps(physical, alternatePositions);
              const reconciled = reconcilePositionedOcr(combined.model, alternatePositions, restorePhysicalLines(source, combined.restored));
              physical = reconciled.model;
              source = reconciled.text;
            } catch { /* A secondary engine is optional evidence. */ }
          }
        }
        signal.throwIfAborted();
        if (!physical) return null;
        const outline = opened === doc && state.outline.length ? state.outline : await doc.outline().catch(() => []);
        const result = { ...correctScannedHeadings(physical, source, outline, page), ocrLayoutVersion };
        if (opened === doc && !primary.usedEngine.startsWith('windows') && primary.usedEngine === selected) {
          const verification = verificationOptions(book);
          if (verification?.detector === selected) {
            const speechExclusions = ocrNarrationRanges(result.text, result.model);
            void automaticReading.get(doc)?.remember([{ page, text: result.text, speechExclusions,
              positioned: Boolean(result.model?.rows.length) }], verification);
          }
        }
        if (opened === doc && primary.usedEngine === selected && session) {
          void session.cache.save(session.bookId, session.revision, variant, page, { text: JSON.stringify(result) }).catch(() => {});
        }
        return result;
      })().catch(error => {
        if (pages.get(key)?.promise === pending) pages.delete(key);
        throw error;
      }).finally(() => {
        if (pendingScans.get(requestId)?.promise === pending) pendingScans.delete(requestId);
      });
      pendingScans.set(requestId, { comparison: doc, controller, page, promise: pending });
      entry = { signal, promise: pending };
      pages.set(key, entry);
      if (pages.size > 12) pages.delete(pages.keys().next().value);
    }
    try {
      const result = await entry.promise;
      entry.result = result;
      if (result) ({ model, text } = result);
    } catch { /* Native positions or the available reading text can still be displayed. */ }
  }
  if (!model && native?.items.length) model = native;
  if (corrected && text !== edited.text && model) {
    model = { ...model, unplaced: [...(model.unplaced ?? []), edited.text] };
    text = edited.text;
  }
  return { ...readingLayout(layout, text, corrected ? 'reviewed' : undefined), spatial: model };
}

function stopComparisonWork(doc, page) {
  if (comparisonAhead && (comparisonAhead.doc !== doc || comparisonAhead.from !== page)) {
    clearTimeout(comparisonAhead.timer);
    if (comparisonAhead.doc !== doc || comparisonAhead.page !== page) comparisonAhead.controller.abort();
    comparisonAhead = undefined;
  }
  for (const scan of pendingScans.values()) {
    if (scan.comparison && (scan.comparison !== doc || (scan.page !== page && scan.page !== comparisonAhead?.page))) scan.controller.abort();
  }
}

function warmComparisonNeighbor(doc, from, direction) {
  const page = from + direction;
  if (!preferences.continuous || page < 1 || page > doc.pageCount || opened !== doc || state.page !== from || !keepsPageLayout(state.view) ||
      foregroundRecognition || comparisonAhead?.page === page) return;
  const controller = new AbortController();
  const job = { doc, from, page, controller };
  comparisonAhead = job;
  job.timer = setTimeout(async () => {
    if (comparisonAhead !== job || opened !== doc || state.page !== from || !keepsPageLayout(state.view) || foregroundRecognition) return;
    try {
      if (await doc.imagePageKind?.(page, { signal: controller.signal })) return;
      controller.signal.throwIfAborted();
      if (opened !== doc || comparisonAhead !== job) return;
      const base = await readLayout(page);
      controller.signal.throwIfAborted();
      if (opened === doc && keepsPageLayout(state.view)) await compareLayout(doc, page, base, controller.signal);
    } catch { /* The foreground can retry a speculative page that did not finish. */ }
  }, 120);
}

async function textAt(page) { return (await readLayout(page)).text; }

async function legacySentence(page, anchor, fallback = 0) {
  if (!anchor) return fallback;
  if (anchor.page !== page - 1) return fallback;
  if (!Number.isSafeInteger(anchor.char) || anchor.char < 0 || !/^[a-f0-9]{64}$/iu.test(anchor.text_digest ?? '')) return 0;
  if (await opened?.imagePageKind?.(page)) return 0;
  const text = await textAt(page);
  if ((await textFingerprint(text)).toLowerCase() !== anchor.text_digest.toLowerCase()) return 0;
  const offset = codePointOffset(text, anchor.char);
  const index = sentences(text).findIndex(sentence => sentence.end > offset);
  return index < 0 ? 0 : index;
}

function syncVoiceLabel() {
  const control = document.getElementById('voice-choice');
  const label = voiceSelectionLabel(preferences.voice, [...voice.voices(), ...voice.localVoices()]);
  if (!control) return;
  const caption = control.querySelector('[data-voice-label]');
  if (caption) caption.textContent = label || '选择朗读声音';
  else {
    for (const child of control.childNodes) if (child.nodeType === Node.TEXT_NODE) child.remove();
    control.append(node('span', { 'data-voice-label': true }, label || '选择朗读声音'));
  }
  control.title = label || '选择朗读声音';
}

const positionedHighlightNames = {
  speaking: 'astra-positioned-speaking',
  hit: 'astra-positioned-hit',
  match: 'astra-reader-match',
  overlap: 'astra-positioned-overlap',
};

function clearPositionedHighlights() {
  const registry = globalThis.CSS?.highlights;
  for (const name of Object.values(positionedHighlightNames)) registry?.delete(name);
}

function rangeForPositionedOffsets(element, offsets) {
  if (!offsets) return;
  const [start, end] = offsets;
  const text = element.firstChild;
  const range = element.ownerDocument.createRange();
  range.setStart(text, start);
  range.setEnd(text, end);
  return range;
}

function readerSentenceElement(article, index) {
  if (!article) return;
  if (!article.classList.contains('positioned-reading-page')) return article.querySelector(`[data-sentence="${index}"]`);
  return Array.from(article.querySelectorAll('[data-sentence]')).find(element =>
    Number(element.dataset.sentence) === index || positionedSentenceOffsets(element, index));
}

function revealReaderSentence(element, index) {
  if (!element) return;
  const range = rangeForPositionedOffsets(element, positionedSentenceOffsets(element, index));
  if (!range) {
    element.scrollIntoView({ block: 'center' });
    return;
  }
  const viewport = readerViewportAt(element.closest('.reading-stage'), element);
  const frame = viewport.getBoundingClientRect();
  const box = range.getBoundingClientRect();
  const left = frame.left + viewport.clientLeft;
  const right = left + viewport.clientWidth;
  const inlineShift = box.left < left ? box.left - left : Math.max(0, box.right - right);
  const blockShift = box.top + box.height / 2 - frame.top - viewport.clientTop - viewport.clientHeight / 2;
  viewport.scrollBy({ top: blockShift, left: inlineShift });
}

// Keep ranges on the original text nodes. Inline translations must never become part of a match.
function readerMatchRanges(article, hit) {
  if (!hit?.query || hit.excluded || article.classList.contains('positioned-reading-page')) return [];
  const reading = renderedText.get(article);
  const part = reading?.spoken[hit.sentence];
  if (!part) return [];
  // A phrase that crosses a sentence boundary is indexed against the entire page.
  const wholePage = hit.text === reading.text;
  if (!wholePage && hit.text !== part.text) return [];
  const origin = wholePage ? 0 : part.start;
  const text = wholePage ? reading.text : reading.text.slice(origin, part.end);
  const offsets = searchMatchRange(text, hit.query, hit.offset);
  if (!offsets) return [];
  const start = origin + offsets[0], end = origin + offsets[1];
  const matches = [];
  for (let i = hit.sentence; i < reading.spoken.length; i++) {
    const sentence = reading.spoken[i];
    if (sentence.start >= end) break;
    if (sentence.end <= start) continue;
    const el = readerSentenceElement(article, i);
    if (!el) return [];
    let at = sentence.start;
    for (const textNode of el.childNodes) {
      if (textNode.nodeType !== Node.TEXT_NODE) continue;
      const next = at + textNode.length;
      if (next > start && at < end) {
        const range = new Range();
        range.setStart(textNode, Math.max(0, start - at));
        range.setEnd(textNode, Math.min(textNode.length, end - at));
        matches.push(range);
      }
      at = next;
      if (at >= end) break;
    }
  }
  return matches;
}

function matchFrame(ranges) {
  const lines = [];
  for (const range of ranges) {
    for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0) lines.push(rect);
  }
  if (!lines.length) return;
  return { top: lines[0].top, firstBottom: lines[0].bottom, bottom: lines.at(-1).bottom };
}

function revealReaderMatch(surface, ranges) {
  const line = matchFrame(ranges);
  if (!line) return false;
  const top = surface.getBoundingClientRect().top + surface.clientTop;
  const height = surface.clientHeight;
  // Long matches start on a complete line even when the entire phrase cannot fit.
  const size = line.bottom - line.top;
  let inset = size <= height ? (height - size) / 2 : Math.min(8, Math.max(0, (height - line.firstBottom + line.top) / 2));
  if (height < 200 && inset > 0 && size <= height) {
    const first = ranges.values().next().value;
    const stride = parseFloat(getComputedStyle(first.startContainer.parentElement).lineHeight);
    // With room for an even number of lines, leave the extra complete line below the hit.
    if (stride > 0 && Math.floor((height - size + .25) / stride) % 2) inset = Math.max(0, inset - stride / 2);
  }
  surface.scrollTop += line.top - top - inset;
  return true;
}

// Carry a visible result through reflow, but give ordinary scrolling priority once the reader leaves it.
function visibleReaderMatch(surface) {
  const hit = state.search;
  if (!hit || hit.page !== state.page || audioFollow) return;
  const ranges = globalThis.CSS?.highlights?.get(positionedHighlightNames.match);
  if (!ranges?.size) return;
  const line = matchFrame(ranges);
  if (!line) return;
  const top = surface.getBoundingClientRect().top + surface.clientTop;
  if (line.top >= top - 1 && line.firstBottom <= top + surface.clientHeight + 1) return hit;
}

function restoreReaderMatch(surface, hit) {
  if (!hit || hit !== state.search || hit.page !== state.page || audioFollow || !window.getSelection()?.isCollapsed) return false;
  const ranges = globalThis.CSS?.highlights?.get(positionedHighlightNames.match);
  if (!ranges?.size || !revealReaderMatch(surface, ranges)) return false;
  continuousText?.holdViewport(hit.page);
  return true;
}

function syncSelection({ scroll = false, searchHit } = {}) {
  const body = document.querySelector('.reading-stage');
  if (!body) return;
  const position = playback?.state;
  const registry = globalThis.CSS?.highlights;
  const highlights = registry && typeof Highlight === 'function'
    ? { speaking: new Highlight(), hit: new Highlight(), match: new Highlight(), overlap: new Highlight() } : undefined;
  for (const article of body.querySelectorAll('.reflow-text')) {
    const page = Number(article.dataset.sourcePage);
    const spoken = position?.page === page && ['playing', 'paused', 'loading'].includes(position.status)
      ? position.sentence : undefined;
    const through = spoken === undefined ? undefined : playback.spokenThrough(page, spoken);
    const found = state.search?.page === page ? state.search.sentence : undefined;
    const ranges = highlights && found !== undefined ? readerMatchRanges(article, state.search) : [];
    for (const range of ranges) highlights.match.add(range);
    for (const element of article.querySelectorAll('[data-sentence]')) {
      const index = Number(element.dataset.sentence);
      const speaking = index >= spoken && index <= through;
      const spokenPart = positionedSentenceOffsets(element, speaking ? index : spoken, through);
      const foundPart = positionedSentenceOffsets(element, found);
      element.classList.toggle('current-sentence', (speaking || !!spokenPart) && !(highlights && spokenPart));
      element.classList.toggle('search-hit', !ranges.length && (found === index || !!foundPart) && !(highlights && foundPart));
      if (!highlights) continue;
      if (spokenPart && foundPart && spokenPart[0] === foundPart[0] && spokenPart[1] === foundPart[1]) {
        highlights.overlap.add(rangeForPositionedOffsets(element, spokenPart));
      } else {
        if (spokenPart) highlights.speaking.add(rangeForPositionedOffsets(element, spokenPart));
        if (foundPart) highlights.hit.add(rangeForPositionedOffsets(element, foundPart));
      }
    }
    const filtered = article.querySelector('.filtered-hit');
    const match = state.search?.page === page ? state.search.excluded?.text : undefined;
    if (!match) filtered?.remove();
    else if (!filtered) article.append(node('aside', { class: 'filtered-hit', 'aria-label': '匹配的被过滤原文' }, match));
    else if (filtered.textContent !== match) filtered.textContent = match;
  }
  for (const [type, name] of Object.entries(positionedHighlightNames)) {
    const highlight = highlights?.[type];
    if (highlight?.size) registry.set(name, highlight);
    else registry?.delete(name);
  }
  if (scroll) {
    const article = readerTextPage(state.page);
    const target = (state.search?.page === state.page && state.search.excluded ? article?.querySelector('.filtered-hit') : null)
      || readerSentenceElement(article, state.chosen);
    if (searchHit !== state.search || !searchHit || !highlights?.match.size || !target
      || !revealReaderMatch(readerViewportAt(body, target), highlights.match)) {
      revealReaderSentence(target, state.chosen);
    }
    if (target) continuousText?.holdViewport(state.page);
  }
}

function readerTextPage(page) {
  return document.querySelector(`.reading-stage .reflow-text[data-source-page="${page}"]`);
}

function displayedNarration(page) {
  const reading = renderedText.get(readerTextPage(page));
  const layout = reading?.layout ?? (painted?.page === page ? painted.layout : null);
  return layout?.readingPass !== 'preview' && layout?.text.trim() ? layout : undefined;
}

function withNarrationMargins(layout, model) {
  const margins = ocrMarginSpeechRanges(layout.text, model);
  if (!margins.length) return layout;
  const existing = layout.speechExclusions ?? [];
  const additions = ocrNarrationRanges(layout.text, model, margins).filter(({ start, end }) =>
    !existing.some(range => range.start <= start && range.end >= end));
  return additions.length ? { ...layout, speechExclusions: [...existing, ...additions] } : layout;
}

const narrationReads = new WeakMap();

function readNarrationPage(page, { lookahead = false } = {}) {
  const doc = opened;
  if (!doc) return Promise.reject(new Error('尚未打开书籍。'));
  const reads = narrationReads.get(doc) ?? new Map();
  narrationReads.set(doc, reads);
  const settings = preferences;
  const fastMode = readerIndex?.fastMode;
  const review = state.active?.reviewedPages?.[page];
  const edit = state.active?.corrections?.[page];
  const priority = lookahead ? ocrPriority.ahead : ocrPriority.playing;
  const previous = reads.get(page);
  if (previous?.settings === settings && previous.fastMode === fastMode && previous.review === review && previous.edit === edit) {
    previous.priority = Math.min(previous.priority, priority);
    ocrDispatcher?.wake();
    return previous.promise;
  }
  const reading = { priority, settings, fastMode, review, edit };
  reading.promise = loadNarrationPage(doc, page, () => reading.priority).finally(() => {
    if (reads.get(page) === reading) reads.delete(page);
  });
  reads.set(page, reading);
  return reading.promise;
}

async function loadNarrationPage(doc, page, recognitionPriority) {
  if (await doc.imagePageKind?.(page)) return imageOnlyLayout(page);
  if (doc !== opened) return imageOnlyLayout(page);
  const current = displayedNarration(page);
  if (current?.spatial) {
    const { text, spatial, speechExclusions, blocks } = current;
    const saved = preparedNarrationLayouts.get(current);
    if (saved?.text === text && saved.spatial === spatial && saved.speechExclusions === speechExclusions && saved.blocks === blocks) return saved.layout;
    const layout = withNarrationMargins(current, spatial);
    preparedNarrationLayouts.set(current, { text, spatial, speechExclusions, blocks, layout });
    return layout;
  }
  const layout = current ?? await readLayout(page, { scan: true, verify: true, recognitionPriority });
  if (!opened || doc !== opened || doc.kind !== 'pdf') return layout;
  const review = state.active?.reviewedPages?.[page];
  const variant = comparisonVariant();
  const probableScan = layout.needsImageOcr || Boolean(layout.readingPass);
  let model = review ? ocrPagePositions(review) : positionedComparisons.get(doc)?.get(`${variant}/${page}`)?.result?.model;
  if (!model && probableScan) {
    const session = persistentSearchSessions.get(doc);
    if (session) {
      const stored = await session.cache.loadPage(session.bookId, session.revision, variant, page).catch(() => null);
      try { if (stored?.text) model = JSON.parse(stored.text)?.model; } catch { /* Old or invalid layout cache. */ }
    }
  }
  return model ? withNarrationMargins({ ...layout, spatial: model }, model) : layout;
}

function cancelNarrationPrewarm() {
  clearTimeout(narrationPrewarmTimer);
  narrationPrewarmTimer = undefined;
  playback?.cancelPrewarm();
}

function warmNarrationModel() {
  if (preferences.engine === 'local' && preferences.voice) {
    void bridge?.localVoiceWarmup?.(preferences.voice)?.catch(() => {});
  }
}

function scheduleNarrationPrewarm() {
  clearTimeout(narrationPrewarmTimer);
  narrationPrewarmTimer = undefined;
  const controller = playback;
  const position = controller?.state;
  if (state.screen !== 'reader' || preferences.engine !== 'local' || position?.status !== 'idle' || position.finished || position.failure) return;
  const page = state.page;
  const layout = displayedNarration(page);
  if (!layout) return;
  const now = performance.now();
  const sincePrevious = now - prewarmAt;
  prewarmAt = now;
  const active = () => narrationPrewarmTimer === timer && playback === controller &&
    state.screen === 'reader' && state.page === page && displayedNarration(page) === layout;
  const timer = setTimeout(() => {
    if (!active()) return;
    void readNarrationPage(page).then(source => {
      if (!active()) return;
      narrationPrewarmTimer = undefined;
      const current = controller.state;
      controller.prewarm(page, current.page === page ? current.sentence : 0, source);
    }).catch(() => {});
  }, narrationPrewarmDelay(preferences.voice, sincePrevious));
  narrationPrewarmTimer = timer;
}

function textView(layout, translation, page, dimensions) {
  const value = layout.text;
  const spoken = sentences(value);
  const section = node('article', { class: 'reflow-text', 'data-source-page': page, 'data-reading-pass': layout.readingPass,
    'aria-label': '第 ' + page + ' 页正文' });
  renderedText.set(section, { page, text: value, spoken, translation, pass: layout.readingPass, layout });
  const targetLanguage = translation?.targetLanguage || preferences.translationTarget || 'zh-CN';
  const targets = translationParagraphs(value, targetLanguage);
  const inlineTargets = targets.filter(target => target.inline).map(({ end }) => ({
    end,
    // Keep a closing bracket or quote with its source phrase. Saved translation keys still use the original end.
    displayEnd: end + (value.slice(end).match(/^[?!？！？。…]*[)）\]】〉》」』”’]+/u)?.[0].length ?? 0),
  }));
  const blockTargets = targets.filter(target => !target.inline);
  const translated = new Map(Array.isArray(translation?.values) ? translation.values.map(detail => [Number(detail.end), detail.text]) : []);
  const pick = event => {
    if (window.getSelection()?.toString()) return;
    const element = event.currentTarget;
    const target = sentenceTarget(element, pointerSentenceOffset(element, event.clientX, event.clientY));
    if (target) pickSentence(target);
  };
  if (dimensions && layout.spatial) {
    section.classList.add('positioned-reading-page');
    section.style.setProperty('--source-page-width', `${dimensions.width}px`);
    section.append(makeTextSheet(document, layout.spatial, value, spoken, { ...dimensions, pick }));
    const annotations = node('div', { class: 'positioned-reading-annotations' });
    for (const text of layout.spatial.unplaced ?? []) annotations.append(node('p', {}, text));
    // Keep translation anchors out of the visual page. Translations must never
    // turn the measured OCR layout back into an ordinary reflowed article.
    const translationTargets = node('div', { hidden: true, 'aria-hidden': 'true' },
      targets.map(target => node('span', {
        'data-translation-end': target.end,
        ...(target.inline ? { 'data-translation-inline': 'true' } : {}),
      })));
    section.append(annotations, translationTargets);
    return section;
  }
  let inlineTargetIndex = 0;
  function appendInline(parent, source, beginning) {
    if (!source) return;
    let cursor = 0;
    // Place one note at the end of the source phrase, even if it crosses a spoken sentence boundary.
    while (inlineTargets[inlineTargetIndex]?.displayEnd <= beginning + source.length) {
      const target = inlineTargets[inlineTargetIndex++];
      const end = target.displayEnd - beginning;
      if (end <= 0) continue;
      if (end > cursor) parent.append(source.slice(cursor, end));
      const anchor = node('span', {
        class: 'translation-source', 'data-translation-end': target.end, 'data-translation-inline': 'true',
      });
      const text = translated.get(target.end);
      if (text) anchor.append(node('span', { class: 'translation translation-inline', lang: targetLanguage, 'aria-label': '短语翻译' }, text));
      parent.append(anchor);
      cursor = end;
    }
    if (cursor < source.length) parent.append(source.slice(cursor));
  }
  let targetIndex = 0;
  function insertTranslation(offset) {
    while (blockTargets[targetIndex]?.end <= offset) {
      const { end } = blockTargets[targetIndex++];
      const text = translated.get(end);
      section.append(node('span', { hidden: true, 'data-translation-end': end }));
      if (text) section.append(node('aside', { class: 'translation translation-block', lang: targetLanguage, 'aria-label': '本段翻译' }, text));
    }
  }
  function appendSpace(source, beginning) {
    let position = beginning;
    for (const part of source.split(/(\n[ \t\r\n]*)/)) {
      insertTranslation(position);
      if (part.startsWith('\n')) section.append(node('span', { class: 'paragraph-break' }, part));
      else appendInline(section, part, position);
      position += part.length;
    }
  }
  const documentAtRender = opened;
  const figures = layout.illustrations || [];
  let figureIndex = 0;
  function insertFigures(offset) {
    while (figures[figureIndex]?.offset <= offset) {
      const index = figureIndex++;
      const illustration = figures[index];
      const image = documentAtRender?.illustrationSource?.(illustration.source);
      if (!image?.src || !image.width || !image.height) continue;
      const cover = illustration.cover && !value.trim() && figures.length === 1;
      if (cover) {
        section.classList.add('epub-cover-page');
        section.setAttribute('aria-label', '第 ' + page + ' 页封面');
      }
      const picture = node('img', { src: image.src, width: image.width, height: image.height,
        alt: cover ? bookDisplayTitle(state.active) + ' 封面' : illustration.alt || illustration.caption || '原书插图',
        decoding: 'async', loading: cover && page === state.page ? 'eager' : 'lazy', draggable: 'false' });
      if (cover) {
        picture.addEventListener('error', () => {
          section.classList.remove('epub-cover-page');
          picture.parentElement?.replaceWith(node('p', { class: 'missing-text' }, '无法显示本页封面。可以翻页继续阅读。'));
        }, { once: true });
      }
      section.append(node('figure', { class: 'reader-illustration', 'data-illustration-index': index }, picture));
    }
  }

  const headings = state.view === 'text' ? new Map(
    indexedChapterEntries(value, page, true)
      .filter(entry => entry.title.length <= 52 && !/[。！？；!?;]/u.test(entry.title))
      .map(entry => [entry.location.offset, entry.title]),
  ) : null;
  const opening = state.view === 'text' && layout.epubOpening && value.startsWith(layout.epubOpening)
    ? layout.epubOpening : '';
  const chapterNumber = opening.match(/^第[一二三四五六七八九十百千零〇两0-9]{1,10}[回章节卷部篇]\s*\n/u);
  if (opening) section.setAttribute('data-epub-opening', chapterNumber ? 'numbered' : 'title');
  let offset = 0;
  spoken.forEach((part, index) => {
    appendSpace(value.slice(offset, part.start), offset);
    insertFigures(part.start);
    const text = value.slice(part.start, part.end);
    const inTitle = part.start < opening.length && part.end <= opening.length;
    const chapter = inTitle || headings?.get(part.start) === text.trim();
    const number = inTitle && chapterNumber && part.start < chapterNumber[0].length;
    const sentence = node('span', {
      class: number ? 'sentence epub-chapter-number' : chapter ? 'sentence reader-chapter-heading' : 'sentence',
      'data-sentence': index,
      onclick: pick,
    });
    appendInline(sentence, text, part.start);
    section.append(sentence);
    offset = part.end;
  });
  appendSpace(value.slice(offset), offset);
  insertFigures(value.length);
  insertTranslation(value.length);
  if (opening && opening === value.trim() && /^(?:扉页|書名頁|书名页|title page)$/iu.test(opening)
      && figures.length === 1 && section.querySelector('.reader-illustration')) section.classList.add('epub-title-leaf');
  if (!value.trim() && !section.querySelector('.reader-illustration')) section.append(node('p', { class: 'missing-text' }, layout.recognitionFailed
    ? '本页识别未完成。可从阅读工具重试，或切换到原页。'
    : '这一页没有可读正文。可从阅读工具重新识别本页。'));
  return section;
}

function sentenceTarget(element, offset) {
  const article = element?.closest('.reflow-text');
  const reading = renderedText.get(article);
  const index = element && (positionedSentenceAt(element, offset) ?? Number(element.dataset.sentence));
  const sentence = reading?.spoken[index];
  if (!sentence || !article.isConnected || (reading.page !== state.page &&
      document.getElementById('reading-stage')?.hasAttribute('aria-busy'))) return;
  return { article, page: reading.page, text: reading.text, index, start: sentence.start };
}

function pickSentence({ article, page, text, index, start }) {
  const doc = opened;
  const bookId = state.active?.id;
  if (page !== state.page) {
    audioFollow = false;
    setReaderPage(page, { sentence: index });
    markRenderedText(page, article);
    continuousText?.holdViewport(page);
  } else state.chosen = index;
  readerPanels?.syncOutlinePosition();
  syncSelection();
  syncBookProgress();
  void textFingerprint(text).then(digest => {
    if (opened !== doc || state.page !== page || state.active?.id !== bookId || state.chosen !== index) return;
    return editBook({ readerAnchor: { page: page - 1, char: Array.from(text.slice(0, start)).length, text_digest: digest } });
  }).catch(error => message(errorText(error)));
}

const readerSentenceSelector = '.reflow-text [data-sentence]';

function positionedOffset(element, container, offset) {
  if (!element?.classList.contains('positioned-text-run')) return;
  if (container === element.firstChild) return offset;
  if (container === element) return offset === 0 ? 0 : element.textContent.length;
}

function pointerSentenceOffset(element, x, y) {
  if (!element?.classList.contains('positioned-text-run')) return;
  const caret = document.caretPositionFromPoint?.(x, y);
  if (caret) return positionedOffset(element, caret.offsetNode, caret.offset);
  const range = document.caretRangeFromPoint?.(x, y);
  if (range) return positionedOffset(element, range.startContainer, range.startOffset);
}

function selectedReaderText(stage = document.getElementById('reading-stage')) {
  const selection = window.getSelection();
  if (!stage || !selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  const end = range.endContainer;
  const asElement = source => source.nodeType === Node.ELEMENT_NODE ? source : source.parentElement;
  if (![start, end].every(node => stage.contains(node) && asElement(node)?.closest('.reflow-text'))) return;
  const text = selection.toString();
  if (!text.trim()) return;
  const element = asElement(start)?.closest(readerSentenceSelector)
    ?? Array.from(stage.querySelectorAll(readerSentenceSelector)).find(sentence => range.intersectsNode(sentence));
  return { text, range, element, offset: positionedOffset(element, start, range.startOffset) };
}

// During PDF refitting, the right pane can already contain a live selection.
// Use its final geometry, and cancel on any intervening navigation or input.
function afterComparisonFit(event, stage, keyboard, selected, previousRects) {
  const page = state.page;
  const pane = selected?.element?.closest('.comparison-text-surface');
  if (state.view !== 'compare' || pane?.dataset.sourcePage !== String(page) ||
      stage.dataset.renderedPage !== String(page) || pane.hasAttribute('aria-busy')) return;
  event.preventDefault();
  const ticket = renderGeneration;
  const { startContainer, endContainer, startOffset, endOffset } = selected.range;
  const snapshot = { startContainer, endContainer, startOffset, endOffset };
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    observer.disconnect();
    clearTimeout(timer);
  };
  const observer = new MutationObserver(() => {
    if (stage.hasAttribute('aria-busy')) return;
    stop();
    if (!pane.isConnected || ticket !== renderGeneration || state.page !== page || state.view !== 'compare' ||
        document.querySelector('dialog[open]')) return;
    const current = selectedReaderText(stage);
    if (!sameMenuSelection(snapshot, current) || current.text !== selected.text) return;
    notebook.hideBar();
    sentenceMenu(event, stage, keyboard, previousRects);
  });
  const timer = setTimeout(stop, 2000);
  for (const name of ['pointerdown', 'keydown', 'contextmenu', 'wheel', 'blur']) {
    window.addEventListener(name, stop, { capture: true, signal: controller.signal });
  }
  observer.observe(stage, { attributes: true, attributeFilter: ['aria-busy'] });
}

function sentenceMenu(event, stage, keyboard = false, previousRects) {
  if (!playback) return;
  const selection = selectedReaderText(stage);
  const pointer = keyboard ? null : { x: event.clientX, y: event.clientY };
  const hit = pointer && (rect => rect.width > 0 && rect.height > 0
    && pointer.x >= rect.left - 1 && pointer.x <= rect.right + 1
    && pointer.y >= rect.top - 1 && pointer.y <= rect.bottom + 1);
  const selectionRects = selection ? Array.from(selection.range.getClientRects()) : [];
  const selectedRect = hit && selectionRects.find(hit);
  const selected = (selectedRect || keyboard || previousRects) ? selection : undefined;
  if (stage.hasAttribute('aria-busy')) {
    if (selected) afterComparisonFit(event, stage, keyboard, selected, selectionRects);
    return;
  }
  let element = selected?.element;
  let offset = selected?.offset;
  let rect = selectedRect || (previousRects ? selectionRects[0] : undefined);
  // Leave the old click area clear as well as the newly fitted lines.
  if (previousRects) selectionRects.push(...previousRects);
  if (!selected && pointer) {
    element = event.target.closest?.(readerSentenceSelector);
    offset = pointerSentenceOffset(element, pointer.x, pointer.y);
    rect = element && Array.from(element.getClientRects()).find(hit);
  }
  const viewport = readerViewportAt(stage, element || event.target);
  const bounds = viewport.getBoundingClientRect();
  if (keyboard) {
    const visible = (rects) => Array.from(rects).find(box => box.width > 0 && box.height > 0
      && box.left < bounds.right && box.right > bounds.left && box.top < bounds.bottom && box.bottom > bounds.top);
    if (selected) rect = visible(selectionRects);
    else {
      const article = readerTextPage(state.page);
      element = readerSentenceElement(article, state.chosen);
      const range = element && rangeForPositionedOffsets(element, positionedSentenceOffsets(element, state.chosen));
      rect = element && visible((range || element).getClientRects());
      if (!rect) {
        element = undefined;
        for (const sentence of article?.querySelectorAll('[data-sentence]') ?? []) {
          const box = visible(sentence.getClientRects());
          if (!box) continue;
          element = sentence;
          rect = box;
          break;
        }
      }
    }
  }
  const target = sentenceTarget(element, offset);
  if (!selected && !target) return;
  event.preventDefault();
  const point = pointer ?? { x: Math.max(bounds.left + 7, rect?.left ?? bounds.left), y: rect?.bottom ?? bounds.top + 7 };
  const readingArea = stage.getBoundingClientRect();
  const menuBounds = { left: readingArea.left, right: readingArea.right,
    top: Math.max(readingArea.top, bounds.top), bottom: Math.min(readingArea.bottom, bounds.bottom) };
  dialogs.sentenceMenu({ ...point, keyboard, rect, bounds: menuBounds, selectionRects: selected ? selectionRects : undefined },
    selected?.text ?? '', target && Object.freeze({ ...target, doc: opened, player: playback }));
}

function startHere(target) {
  if (target && (target.doc !== opened || target.player !== playback || state.screen !== 'reader')) return;
  const selection = target ? null : selectedReaderText();
  const selected = target ?? sentenceTarget(selection?.element, selection?.offset);
  if (selection?.element && !selected) return;
  if (selected?.article.isConnected) pickSentence(selected);
  audioFollow = true;
  return playback?.seek(selected?.page ?? state.page, selected?.index ?? state.chosen, { playing: true, explicit: true });
}

function cancelReaderTranslations() {
  for (const job of pendingTranslation.values()) job.controller.abort();
  pendingTranslation.clear();
}

async function requestTranslationChunk(input, signal, sourceBook = state.active) {
  signal.throwIfAborted();
  const requestId = crypto.randomUUID();
  const cancel = () => { void bridge.cancelTranslation?.(requestId)?.catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const documentTitle = !input.context && input.text.length <= 160 ? sourceBook?.fileName || sourceBook?.title : undefined;
    return await bridge.translate({ ...input, documentTitle, requestId });
  }
  finally { signal.removeEventListener('abort', cancel); }
}

function savedTranslation(book, page, hash, targetLanguage) {
  const current = book.translations?.[page];
  if (!current || current.version !== TRANSLATION_VERSION || current.fingerprint !== hash) return null;
  if ((current.targetLanguage || 'zh-CN') === targetLanguage) return current;
  const cached = current.targets?.[targetLanguage];
  return cached?.version === TRANSLATION_VERSION && cached?.fingerprint === hash ? cached : null;
}

function wholeTranslationOwnsPage(book, page, targetLanguage) {
  const progress = wholeTranslationProgress(book);
  if (progress?.targetLanguage !== targetLanguage || !canPauseWholeTranslation(progress)) return false;
  if (progress.phase === 'scan') return true;
  const pages = book.translationJob.scanPlan?.pages;
  return Array.isArray(pages) && pages.some((entry, index) => index >= progress.completed && entry?.page === page);
}

function pageTranslationUpdate(book, page, result, targetLanguage, { fromCachedParts = false } = {}) {
  const previous = (result.failures?.length || fromCachedParts) && savedTranslation(book, page, result.fingerprint, targetLanguage);
  if (previous && !previous.failures?.length && translationCovers(previous, [...result.values, ...result.failures])) {
    return { record: previous, changes: {} };
  }
  const translations = { ...book.translations, [page]: withTranslationTarget(book, page, result, targetLanguage) };
  return { record: result, changes: { translations } };
}

async function requestTranslation(page, source, { force = false } = {}) {
  if (!bridge || !source.trim()) return null;
  const documentAtStart = opened;
  const bookAtStart = state.active;
  const targetLanguage = preferences.translationTarget || 'zh-CN';
  const hash = await textFingerprint(source);
  if (opened !== documentAtStart || state.active?.id !== bookAtStart.id || state.page !== page || state.screen !== 'reader') return null;
  const key = [bookAtStart.id, page, hash, targetLanguage].join(':');
  const saved = savedTranslation(bookAtStart, page, hash, targetLanguage);
  const refresh = translationNeedsRefresh(saved, source, targetLanguage);
  if (!force && saved && !refresh) {
    if ((bookAtStart.translations?.[page]?.targetLanguage || 'zh-CN') !== targetLanguage) {
      await editBook(book => ({ translations: { ...book.translations, [page]: withTranslationTarget(book, page, saved, targetLanguage) } }));
    }
    return saved;
  }
  if (!force && wholeTranslationOwnsPage(state.active, page, targetLanguage)) return null;
  if (pendingTranslation.get(key)?.doc !== documentAtStart) {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && opened === documentAtStart && preferences.translationTarget === targetLanguage &&
      state.active?.id === bookAtStart.id && state.page === page &&
      (force || (preferences.translate && !wholeTranslationOwnsPage(state.active, page, targetLanguage)));
    const previous = saved?.failures?.length || refresh ? saved : undefined;
    const request = translateParagraphs(source, input => requestTranslationChunk(input, controller.signal), current, previous, targetLanguage).then(async result => {
      if (!result || !current()) return result;
      let stored = result;
      await editBook(book => {
        if (!current()) return {};
        const update = pageTranslationUpdate(book, page, result, targetLanguage);
        stored = update.record;
        return update.changes;
      });
      return stored;
    }).catch(error => {
      if (!controller.signal.aborted) throw error;
      return null;
    }).finally(() => {
      if (pendingTranslation.get(key)?.promise === request) pendingTranslation.delete(key);
    });
    pendingTranslation.set(key, { doc: documentAtStart, targetLanguage, automatic: !force, controller, promise: request });
  }
  return pendingTranslation.get(key).promise;
}

async function cachedReaderTranslation(page, text) {
  if (!preferences.translate) return null;
  const hash = await textFingerprint(text);
  const targetLanguage = preferences.translationTarget || 'zh-CN';
  const saved = savedTranslation(state.active, page, hash, targetLanguage);
  if (translationNeedsRefresh(saved, text, targetLanguage)) return null;
  if (saved && (state.active.translations?.[page]?.targetLanguage || 'zh-CN') !== targetLanguage) {
    await editBook(book => ({ translations: { ...book.translations, [page]: withTranslationTarget(book, page, saved, targetLanguage) } }));
  }
  return saved;
}

function syncWholeTranslationView(book) {
  const progress = wholeTranslationProgress(book, wholeTranslation.waitingAhead(book.id));
  const card = document.querySelector(`.book-card[data-book-id="${CSS.escape(String(book.id))}"]`);
  const cardProgress = card?.querySelector('.book-progress-link');
  if (cardProgress) updateBookTranslationStatus(cardProgress, progress);
  dialogs.updateBookProgress(book.id, progress);
  if (state.active?.id !== book.id) return;
  const section = document.getElementById('reader-whole-translation');
  if (section) updateReaderWholeTranslationStatus(section, progress);
}

function wholeTranslationChanged(book) {
  const index = state.books.findIndex(item => item.id === book.id);
  const previousStatus = state.books[index]?.translationJob?.status;
  if (index >= 0) state.books[index] = { ...state.books[index], translationJob: book.translationJob };
  if (state.active?.id === book.id) {
    const targetLanguage = preferences.translationTarget || 'zh-CN';
    const wasOwned = wholeTranslationOwnsPage(state.active, state.page, targetLanguage);
    state.active = { ...state.active, translationJob: book.translationJob };
    const owned = wholeTranslationOwnsPage(state.active, state.page, targetLanguage);
    if (wasOwned !== owned) {
      if (owned) {
        for (const [key, job] of pendingTranslation) {
          if (job.doc !== opened || !job.automatic || job.targetLanguage !== targetLanguage) continue;
          pendingTranslation.delete(key);
          job.controller.abort();
        }
      }
      readerTranslation.refreshAutomatic();
    }
  }
  syncWholeTranslationView(book);
  if (state.active && state.active.id !== book.id) syncWholeTranslationView(state.active);
  if (state.screen === 'shelf' && previousStatus !== book.translationJob?.status) {
    for (const queued of state.books) {
      if (queued.id !== book.id && queued.translationJob?.status === 'queued') syncWholeTranslationView(queued);
    }
  }
}

const wholeTranslationSources = new WeakMap();
const wholeScanRecognition = recognizeWithPriority(ocrPriority.scan);

async function openWholeTranslationDocument(book, signal) {
  const { orientation, omitFurniture, detector, scanLayout } = preferences;
  const linked = book.source ? await readLinkedBookSource(book.source) : undefined;
  const embedded = linked ? undefined : await readBookData(book);
  signal.throwIfAborted();
  const sourceRevision = linked?.revision ||
    (embedded?.bytes && !book.protected ? await embeddedRevision(embedded.bytes) : undefined);
  signal.throwIfAborted();
  const loadCache = async (format, pageCount) => sourceRevision && !book.protected && format &&
    openWholeTranslationSourceCache({
      cache: await getPageSearchCache(), bookId: book.id, revision: sourceRevision, pageCount,
      format, orientation, omitFurniture, detector, scanLayout, signal,
    });
  const expectedFormat = documentFormat(book.fileName);
  let sourceCache = await loadCache(expectedFormat, book.pageCount);
  signal.throwIfAborted();
  let doc;
  try {
    // A complete cache for the verified source revision needs no PDF or archive decoding.
    if (sourceCache?.complete) {
      doc = { pageCount: book.pageCount, format: expectedFormat, close: async () => {} };
    } else {
      const { bytes, range } = embedded ?? await readBookData(book, book.fileName, linked);
      signal.throwIfAborted();
      doc = await openDocument(book.fileName, range ?? bytes, dialogs.password);
      signal.throwIfAborted();
      if (doc.protectedByPassword) sourceCache = null;
      else if (doc.format !== expectedFormat || doc.pageCount !== book.pageCount) {
        sourceCache = await loadCache(doc.format || doc.kind, doc.pageCount);
        signal.throwIfAborted();
      }
    }
    const scanKey = sourceRevision && !book.protected && !doc.protectedByPassword
      ? JSON.stringify([sourceRevision, wholeTranslationSourceVariant({
        format: doc.format, pageCount: doc.pageCount, orientation, omitFurniture, detector, scanLayout,
      })])
      : undefined;
    const matchingOpenDocument = () => sourceRevision && state.active?.id === book.id &&
      persistentSearchSessions.get(opened)?.revision === sourceRevision ? opened : undefined;
    const reader = createWholeTranslationReader(doc, {
      orientation, omitFurniture, detector, scanLayout, sourceCache,
      recognize: ocrDispatcher ? wholeScanRecognition : undefined,
      readStatus: bridge?.localStatus, waitForForeground: waitForPageRecognition,
      liveNative(page) {
        const search = preparedSearchLayouts.get(matchingOpenDocument());
        const base = search?.variant === searchLayoutVariant({ orientation, omitFurniture }) ? search.pages.get(page)?.layout : undefined;
        return base && (doc.kind === 'text' || typeof base.needsImageOcr === 'boolean') ? base : undefined;
      },
      liveOcr(page, supplemental) {
        const matching = matchingOpenDocument();
        if (!matching) return undefined;
        const store = automaticReading.get(matching);
        const options = { detector, scanLayout };
        const text = store?.ocrSource(page, options, supplemental);
        if (text !== undefined) return text;
        const pending = pendingScans.get(readingScanKey(book, page, options));
        return pending?.supplementalImageOcr === supplemental ?
          pending.promise.then(() => store?.ocrSource(page, options, supplemental), () => undefined) : undefined;
      },
    });
    wholeTranslationSources.set(doc, { reader, scanKey });
    return doc;
  } catch (error) {
    if (doc) void doc.close().catch(() => {});
    throw error;
  }
}

async function scanWholeTranslationPage(source, book, page, targetLanguage, signal) {
  const hash = await textFingerprint(source);
  signal.throwIfAborted();
  const previous = savedTranslation(book, page, hash, targetLanguage);
  const plan = await inspectTranslationPage(source, targetLanguage, previous, hash);
  signal.throwIfAborted();
  if (plan.requiredCount && !plan.pendingCount && previous?.failures?.length) {
    // All model chunks are cached, but old bookkeeping still marks the page as failed.
    const restored = await translateParagraphs(source, () => { throw new Error('已有译文缓存不完整。'); },
      () => !signal.aborted, previous, targetLanguage);
    signal.throwIfAborted();
    if (!restored || restored.failures?.length) return { ...plan, pendingCount: plan.requiredCount };
    await saveWholeTranslationResult(book.id, page, restored, targetLanguage, signal, { fromCachedParts: true });
  }
  return plan;
}

async function saveWholeTranslationResult(bookId, page, result, targetLanguage, signal, options) {
  let stored = result;
  signal.throwIfAborted();
  const updated = await database.edit(bookId, current => {
    signal.throwIfAborted();
    const update = pageTranslationUpdate(current, page, result, targetLanguage, options);
    stored = update.record;
    return update.changes;
  }, { metadataOnly: true });
  if (state.active?.id === bookId && updated) state.active = { ...state.active, translations: updated.translations };
  return stored;
}

async function translateWholeTranslationPage(source, book, page, targetLanguage, signal) {
  const hash = await textFingerprint(source);
  signal.throwIfAborted();
  const previous = savedTranslation(book, page, hash, targetLanguage);
  const result = await translateParagraphs(source, input => requestTranslationChunk(input, signal, book),
    () => !signal.aborted, previous, targetLanguage);
  return result && saveWholeTranslationResult(book.id, page, result, targetLanguage, signal);
}

const wholeTranslation = createWholeTranslationQueue({
  get: id => database.get(id),
  list: () => database.list(),
  edit: (id, update) => database.edit(id, update, { metadataOnly: true }),
  target: () => preferences.translationTarget || 'zh-CN',
  changed: wholeTranslationChanged,
  open: openWholeTranslationDocument,
  scanKey: doc => wholeTranslationSources.get(doc)?.scanKey,
  scanConcurrency: 4,
  readPage: (doc, book, page, signal) => wholeTranslationSources.get(doc).reader.read(page, signal),
  flushScan: doc => wholeTranslationSources.get(doc)?.reader.flush(),
  scanPage: scanWholeTranslationPage,
  translatePage: translateWholeTranslationPage,
});

async function toggleWholeTranslation() {
  const book = state.active;
  const job = wholeTranslationProgress(book);
  if (!book || book.protected) return;
  try {
    if (job && canPauseWholeTranslation(job)) await wholeTranslation.pause(book.id);
    else await wholeTranslation.enqueue(book.id, { targetLanguage: preferences.translationTarget || 'zh-CN' });
  } catch (error) { message(errorText(error)); }
}

function closeContinuousText() {
  continuousText?.destroy();
  continuousText = undefined;
}

function readerContinuousText(body, doc, view) {
  if (view !== 'text' || !preferences.continuous || doc.pageCount === 1) {
    closeContinuousText();
    return null;
  }
  if (continuousText) return continuousText;
  const bookId = state.active.id;
  const current = () => body.isConnected && state.view === 'text' && opened === doc && state.active?.id === bookId;
  continuousText = createContinuousText(body, {
    pageCount: doc.pageCount,
    async loadPage(page) {
      if (!current()) return null;
      const image = !savedReadingText(state.active, page)?.trim() && await doc.imagePageKind?.(page);
      if (image || !current()) return null;
      const layout = await readLayout(page);
      if (!current()) return null;
      // Prefetch native or already reviewed text. OCR runs only after an explicit page move.
      if (doc.kind === 'pdf' && (!layout.text.trim() ||
          (layout.needsImageOcr && savedReadingText(state.active, page) === undefined))) return null;
      const translated = await cachedReaderTranslation(page, layout.text);
      return current() ? textView(layout, translated, page) : null;
    },
    onViewportPage(page) {
      if (!current() || page === state.page) return;
      audioFollow = false;
      setReaderPage(page);
      markRenderedText(page, continuousText.resident(page));
      syncSelection();
      syncPlayerAvailability(playback.state);
      syncBookProgress();
    },
  });
  return continuousText;
}

function markRenderedText(page, article) {
  const body = document.getElementById('reading-stage');
  const reading = renderedText.get(article);
  if (!body || !reading) return;
  body.dataset.renderedPage = String(page);
  body.dataset.hasReadableText = String(Boolean(reading.text.trim()));
  readerPanels?.syncAppearance();
  readerTranslation.sync({ doc: opened, page, view: state.view, body, article,
    source: reading.text, translated: reading.translation });
  showReadingPass(reading.pass);
  schedulePageVerification(opened, page, article);
  scheduleNarrationPrewarm();
  scheduleLegacyOcrRefresh();
}

function showReadingPass(pass) {
  const notice = document.getElementById('reader-page-pending');
  if (!notice) return;
  notice.hidden = pass !== 'preview';
  notice.textContent = pass === 'preview' ? '快速预览 · 正文待复核' : '';
  notice.removeAttribute('title');
}

function schedulePageVerification(doc, page, article) {
  clearTimeout(pageVerificationTimer);
  const before = renderedText.get(article);
  if (before?.pass !== 'preview') return;
  const generation = readerIndex?.generation;
  const current = () => opened === doc && state.page === page && generation === readerIndex?.generation && article.isConnected;
  pageVerificationTimer = setTimeout(() => {
    pageVerificationWork = pageVerificationWork.then(async () => {
      if (!current()) return;
      const layout = await readLayout(page, { verify: true });
      if (!current() || layout.readingPass !== 'verified' || document.getSelection()?.toString()) return;
      const translated = await cachedReaderTranslation(page, layout.text);
      if (!current() || document.getSelection()?.toString()) return;
      const body = document.getElementById('reading-stage');
      if (!body || body.hasAttribute('aria-busy')) return;
      replaceReadingArticle(doc, page, body, article, layout, translated);
    }).catch(() => {});
  }, 180);
}

function replaceReadingArticle(doc, page, body, article, layout, translated, dimensions) {
  const parent = article.parentElement;
  const previous = renderedText.get(article)?.text;
  const replacement = textView(layout, translated, page, dimensions);
  const selected = previous && correctionAnchor(previous, state.chosen);
  if (selected && previous !== layout.text) state.chosen = resolveCorrectionAnchor(layout.text, selected);
  if (state.view === 'text' && continuousText) {
    const anchor = continuousText.captureAnchor();
    continuousText.commit(page, replacement);
    continuousText.restoreAnchor(anchor);
  } else {
    const { scrollTop, scrollLeft } = parent;
    article.replaceWith(replacement);
    parent.scrollTop = scrollTop;
    parent.scrollLeft = scrollLeft;
  }
  if (painted?.page === page) painted.layout = layout;
  body.dataset.hasReadableText = String(Boolean(layout.text.trim()));
  syncSelection();
  showReadingPass(layout.readingPass);
  readerTranslation.sync({ doc, page, view: state.view, body: parent, article: replacement, source: layout.text, translated });
  scheduleNarrationPrewarm();
}

function renderRefreshedLegacyPage() {
  const job = legacyOcrPresentation;
  if (!job || playback?.state.status !== 'idle' || document.getSelection()?.toString()) return;
  const { doc, page, view, layout } = job;
  const article = readerTextPage(page);
  const body = document.getElementById('reading-stage');
  const current = () => legacyOcrPresentation === job && doc === opened && state.page === page && state.view === view &&
    state.screen === 'reader' && playback?.state.status === 'idle' && !body?.hasAttribute('aria-busy') &&
    reviewedPageText(state.active, page) === undefined && !document.getSelection()?.toString();
  if (!current() || job.rendering) return;
  if (view === 'original' && painted?.page === page) {
    painted.layout = layout;
    legacyOcrPresentation = undefined;
    return;
  }
  if (!article?.isConnected || !renderedText.get(article)?.layout.legacyOcr) return;
  job.rendering = true;
  const size = !layout.spatial ? undefined : view === 'compare' && painted?.page === page
    ? { width: parseFloat(painted.canvas.style.width), height: parseFloat(painted.canvas.style.height) }
    : doc.displaySize(page, Math.max(1, Math.min(standaloneFitWidth ?? body.clientWidth, body.clientWidth - 28)), preferences.zoom);
  void Promise.all([cachedReaderTranslation(page, layout.text), size]).then(([translated, dimensions]) => {
    if (!article.isConnected || !current()) return;
    legacyOcrPresentation = undefined;
    replaceReadingArticle(doc, page, body, article, layout, translated, dimensions);
  }).catch(() => {}).finally(() => { job.rendering = false; });
}

function pdfViewport(body) {
  return body?.querySelector('.has-comparison > .pdf-surface') || body;
}

function readerViewportAt(body, target) {
  return target?.closest?.('.has-comparison > :is(.pdf-surface, .comparison-text-surface)')
    || body.querySelector('.comparison-text-surface') || body;
}

function capturePdfAnchor(body, pointer) {
  const viewport = pdfViewport(body);
  const canvas = viewport?.querySelector('canvas');
  if (!canvas) return;
  const box = viewport.getBoundingClientRect();
  const image = canvas.getBoundingClientRect();
  if (!image.width || !image.height) return;
  const x = pointer?.clientX ?? box.left + viewport.clientWidth / 2;
  const y = pointer?.clientY ?? box.top + viewport.clientHeight / 2;
  return { x: x - box.left, y: y - box.top, pageX: (x - image.left) / image.width, pageY: (y - image.top) / image.height };
}

function restorePdfAnchor(viewport, canvas, anchor) {
  const box = viewport.getBoundingClientRect();
  const image = canvas.getBoundingClientRect();
  viewport.scrollLeft += image.left + anchor.pageX * image.width - box.left - anchor.x;
  viewport.scrollTop += image.top + anchor.pageY * image.height - box.top - anchor.y;
}

function comparisonFitWidth(body) {
  return Math.max(1, Math.floor((body.clientWidth - 15) / 2) - 28 - 9);
}

function captureTextSheetAnchor(surface, pointer, frame) {
  const sheet = surface?.querySelector('.positioned-text-sheet, .source-page-image');
  if (!sheet) return;
  const bounds = sheet.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const box = surface.getBoundingClientRect();
  const x = pointer?.clientX ?? box.left + surface.clientLeft;
  const y = pointer?.clientY ?? box.top + surface.clientTop;
  return { x: x - box.left, y: y - (frame?.getBoundingClientRect().top ?? box.top),
    pageX: (x - bounds.left) / bounds.width, pageY: (y - bounds.top) / bounds.height, stageY: Boolean(frame) };
}

function restoreTextSheetAnchor(surface, anchor, frame) {
  if (!anchor) return;
  const sheet = surface?.querySelector('.positioned-text-sheet, .source-page-image');
  if (!sheet) return;
  const y = anchor.stageY ? anchor.y + frame.getBoundingClientRect().top - surface.getBoundingClientRect().top : anchor.y;
  restorePdfAnchor(surface, sheet, { ...anchor, y });
}

function readerPaneArtwork(pane) {
  return pane?.querySelector('.positioned-text-sheet, canvas');
}

function captureReaderPane(pane) {
  if (!pane) return;
  const { scrollLeft: left, scrollTop: top } = pane;
  const artwork = readerPaneArtwork(pane)?.getBoundingClientRect();
  if (!artwork?.width || !artwork.height) return { left, top };
  const box = pane.getBoundingClientRect();
  return { left, top,
    pageX: (box.left + pane.clientWidth / 2 - artwork.left) / artwork.width,
    pageY: (box.top + pane.clientHeight / 2 - artwork.top) / artwork.height,
  };
}

// View changes share a point on the physical PDF page. A narrower pane can
// clamp that point to its edge. Keep the intended point until the user scrolls.
const viewPositions = new WeakMap();

function viewLeaf(body) {
  return state.view === 'text' ? readerTextPage(state.page) || body.firstElementChild : body.firstElementChild;
}

function paneStamp(body) {
  const pane = pdfViewport(body);
  // Prepending a neighbour changes scrollTop even when no ink has moved.
  const page = state.view === 'text' && readerTextPage(state.page);
  const y = page ? page.getBoundingClientRect().top - pane.getBoundingClientRect().top : pane.scrollTop;
  return [pane.scrollLeft, y, pane.clientWidth, pane.clientHeight, preferences.zoom];
}

function pageSpans(layout) {
  const box = layout?.view;
  if (!Array.isArray(box) || !layout.spans?.length) return [];
  const [x, y, right, top] = box;
  if (!(right > x && top > y)) return [];
  const spans = [];
  for (const { bounds, start, end } of layout.spans) {
    if (!Array.isArray(bounds) || !(end > start)) continue;
    const left = (bounds[0] - x) / (right - x);
    const width = (bounds[2] - bounds[0]) / (right - x);
    const center = (top - (bounds[1] + bounds[3]) / 2) / (top - y);
    if (Number.isFinite(left + width + center)) spans.push({ left, width, center, start, end });
  }
  return spans;
}

function reflowPoint(body, article) {
  const reading = renderedText.get(article);
  if (!reading?.text) return;
  const frame = body.getBoundingClientRect(), rect = article.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = Math.min(rect.bottom - 2, Math.max(rect.top + 2, frame.top + body.clientHeight / 2));
  const caret = document.caretPositionFromPoint?.(x, y);
  const element = caret?.offsetNode.parentElement?.closest('[data-sentence]');
  if (!element || !article.contains(element) || caret.offsetNode.parentElement.closest('.translation')) return;
  const part = reading.spoken[Number(element.dataset.sentence)];
  if (!part) return;
  const prefix = document.createRange();
  prefix.selectNodeContents(element);
  prefix.setEnd(caret.offsetNode, caret.offset);
  const offset = Math.min(part.end - 1, part.start + prefix.toString().length);
  const span = pageSpans(reading.layout).find(s => s.start <= offset && offset < s.end);
  if (!span) return;
  return { pageX: span.left + span.width * (offset - span.start + .5) / (span.end - span.start),
    pageY: span.center, textOffset: offset, top: rect.top >= frame.top - 1 };
}

function captureViewPoint(body, previous) {
  if (!body || opened?.kind !== 'pdf' || body.dataset.renderedPage !== String(state.page)) return;
  const saved = viewPositions.get(body);
  const stamp = paneStamp(body);
  if (saved?.doc === opened && saved.page === state.page && (saved.pending ||
      (saved.view === previous && saved.leaf === viewLeaf(body) &&
      stamp.every((value, i) => Math.abs(value - saved.stamp[i]) < (i < 2 ? 1.1 : .01))))) return saved.point;
  if (body.hasAttribute('aria-busy')) return;
  const pane = pdfViewport(body);
  const article = readerTextPage(state.page);
  if (previous === 'text' && article && !article.querySelector('canvas')) {
    const reflow = captureReflowAnchor(body, article);
    const point = reflowPoint(body, article);
    if (point) return { ...point, reflow };
    const frame = body.getBoundingClientRect(), rect = article.getBoundingClientRect();
    if (!rect.height) return;
    return { pageX: .5, pageY: Math.max(0, Math.min(1, (frame.top + body.clientHeight / 2 - rect.top) / rect.height)),
      top: rect.top >= frame.top - 1, reflow };
  }
  const point = captureReaderPane(pane);
  if (!Number.isFinite(point?.pageY) || !Number.isFinite(point.pageX)) return;
  const maxX = pane.scrollWidth - pane.clientWidth, maxY = pane.scrollHeight - pane.clientHeight;
  return { pageX: maxX < 2 ? .5 : point.pageX, pageY: point.pageY,
    top: pane.scrollTop < 1, bottom: maxY > 1 && pane.scrollTop >= maxY - 1,
    start: maxX > 1 && pane.scrollLeft < 1, end: maxX > 1 && pane.scrollLeft >= maxX - 1 };
}

function restoreReflowPoint(body, article, point) {
  const reading = renderedText.get(article);
  if (!reading?.text) return false;
  if (point.reflow?.page === reading.page && restoreReflowAnchor(body, article, point.reflow)) {
    continuousText?.holdViewport(reading.page, point.reflow);
    return true;
  }
  const spans = pageSpans(reading.layout);
  let best, distance = Infinity;
  for (const span of spans) {
    const dx = point.pageX - Math.max(span.left, Math.min(span.left + span.width, point.pageX));
    const score = Math.abs(point.pageY - span.center) + Math.abs(dx) * .25;
    if (score < distance) { best = span; distance = score; }
  }
  if (!best) return false;
  const fraction = Math.min(1, Math.max(0, (point.pageX - best.left) / (best.width || 1)));
  const offset = point.textOffset ?? Math.min(best.end - 1, best.start + Math.floor(fraction * (best.end - best.start)));
  const sentence = reading.spoken.findIndex(part => part.end > offset);
  if (sentence < 0) return false;
  const anchor = { page: reading.page, sentence, offset: Math.max(0, offset - reading.spoken[sentence].start),
    y: body.clientHeight / 2 - (parseFloat(getComputedStyle(article).fontSize) || 20) / 2 };
  if (point.top) body.scrollTop += article.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientTop;
  else if (point.bottom) body.scrollTop += article.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
  else if (!restoreReflowAnchor(body, article, anchor)) return false;
  continuousText?.holdViewport(reading.page, point.top || point.bottom ? undefined : anchor);
  return true;
}

function restoreViewPoint(body, article, point) {
  const pane = pdfViewport(body);
  if (state.view === 'text' && !article?.querySelector('canvas')) return restoreReflowPoint(body, article, point);
  for (const surface of [pane, body.querySelector(':scope > .comparison-text-surface')]) {
    if (!surface) continue;
    const sheet = readerPaneArtwork(surface);
    if (!sheet) continue;
    const box = surface.getBoundingClientRect(), rect = sheet.getBoundingClientRect();
    surface.scrollTop = point.top ? 0 : point.bottom ? surface.scrollHeight :
      surface.scrollTop + rect.top + point.pageY * rect.height - box.top - surface.clientHeight / 2;
    surface.scrollLeft = point.start ? 0 : point.end ? surface.scrollWidth :
      surface.scrollLeft + rect.left + point.pageX * rect.width - box.left - surface.clientWidth / 2;
    if (pane !== body) comparisonScroll.rememberPosition(surface);
  }
  return true;
}

function revealChangedView(body, previous, next) {
  if (previous === next || !shelfMotion.matches || body.closest('[data-theme="e-ink"]')) return;
  // Animate only the ink. The frame, scroll coordinates and player stay put.
  const panes = next === 'compare' ? body.querySelectorAll(':scope > .pdf-surface, :scope > .comparison-text-surface') : [body];
  for (const pane of panes) {
    const active = pane.getAnimations().find(effect => effect.id === 'reader-view-reveal');
    active?.cancel();
    pane.animate([{ opacity: .68 }, { opacity: 1 }], {
      id: 'reader-view-reveal', duration: 165, easing: 'cubic-bezier(.2,.65,.25,1)',
    });
  }
}

function rememberOriginalHorizontalPosition(surface) {
  if (state.view !== 'original' || surface.scrollWidth <= surface.clientWidth + 1
    || surface.dataset.renderedPage !== String(state.page)) return;
  const position = captureReaderPane(surface);
  if (Number.isFinite(position?.pageX)) {
    originalHorizontalLocation = { doc: opened, page: state.page, zoom: preferences.zoom, pageX: position.pageX };
  }
}

// A centered sentence can leave the preceding page's padding along the top edge.
// Keep history on the displayed page whenever its chosen sentence is on screen.
function captureHistoryLocation() {
  const location = captureReaderLocation();
  if (!continuousText || location.page === state.page) return location;
  const stage = document.getElementById('reading-stage');
  const article = continuousText.resident(state.page);
  const bounds = article && readerSentenceElement(article, state.chosen)?.getBoundingClientRect();
  const viewport = stage?.getBoundingClientRect();
  if (!bounds || !viewport || bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) return location;
  const anchor = captureReflowAnchor(stage, article);
  return anchor ? { page: state.page, sentence: state.chosen, view: state.view, anchor } : location;
}

function captureReaderLocation(surface = document.getElementById('reading-stage')) {
  const singleArticle = surface && !continuousText && state.view === 'text' && !surface.hasAttribute('aria-busy')
    ? readerTextPage(state.page) : null;
  const anchor = continuousText?.captureAnchor() ??
    (singleArticle ? captureReflowAnchor(surface, singleArticle, { pinEdges: true }) : null);
  const page = anchor?.page ?? state.page;
  const sentence = page === state.page ? state.chosen : anchor?.sentence ?? 0;
  const location = { page, sentence, view: state.view, anchor };
  if (anchor || !surface) return location;
  const primary = pdfViewport(surface);
  if (surface.dataset.renderedPage !== String(page) && primary.dataset.sourcePage !== String(page)) return location;
  return { ...location, primary: captureReaderPane(primary),
    secondary: captureReaderPane(surface.querySelector('.comparison-text-surface')) };
}

function restoreReaderPane(pane, position) {
  if (!pane || !position) return;
  const artwork = readerPaneArtwork(pane);
  if (artwork && Number.isFinite(position.pageX) && Number.isFinite(position.pageY)) {
    restorePdfAnchor(pane, artwork, { ...position, x: pane.clientWidth / 2, y: pane.clientHeight / 2 });
  } else {
    pane.scrollTop = position.top;
    pane.scrollLeft = position.left;
  }
  if (pane.parentElement?.classList.contains('has-comparison')) comparisonScroll.rememberPosition(pane);
}

function restoreReaderPanes(surface, location) {
  restoreReaderPane(pdfViewport(surface), location.primary);
  restoreReaderPane(surface.querySelector('.comparison-text-surface'), location.secondary);
}

const imagePageCorrections = new WeakMap();

function imagePageView(doc, page, kind, source, fitWidth) {
  const canvas = node('canvas', { class: 'source-page-image', role: 'img', 'aria-label': `第 ${page} 页原页图像` });
  canvas.style.width = fitWidth ? '100%' : source.style.width;
  canvas.style.height = fitWidth ? 'auto' : source.style.height;
  const corrections = imagePageCorrections.get(doc) ?? new Map();
  imagePageCorrections.set(doc, corrections);
  const angle = drawStraightenedPage(source, canvas, corrections.get(page));
  corrections.set(page, angle);
  if (corrections.size > 96) corrections.delete(corrections.keys().next().value);
  canvas.dataset.deskewAngle = String(angle);
  const article = node('div', { class: 'reader-image-page', 'data-image-page-kind': kind, 'data-source-page': page }, canvas);
  renderedText.set(article, { page, text: '', spoken: [], layout: imageOnlyLayout(page) });
  return article;
}

// In continuous reading, consecutive scans otherwise appear as separate
// identical notices. Preview only the explicitly opened page, after OCR has
// returned no text. The original text model and its retry marker stay intact.
async function previewUnreadablePdf(doc, page, article, body, signal, failed) {
  const hint = article.querySelector('.missing-text');
  if (!hint || !doc.view) return;
  const canvas = node('canvas', { class: 'scan-preview', role: 'img', 'aria-label': '第 ' + page + ' 页原图' });
  try {
    const width = Math.min(880, Math.max(280, body.clientWidth - 60));
    const size = await doc.displaySize(page, width, 0);
    const fit = Math.max(1, Math.round(width * Math.min(1, 1440 / size.height)));
    await doc.view(page, canvas, fit, 0, signal);
  } catch {
    // A damaged page may have neither text nor a renderable original.
    return;
  }
  if (signal?.aborted) return;
  canvas.style.removeProperty('width');
  canvas.style.removeProperty('height');
  article.classList.add('scan-leaf');
  article.setAttribute('aria-label', '第 ' + page + ' 页原页预览');
  const toggle = node('button', { type: 'button', class: 'scan-magnifier',
    'aria-label': '放大第 ' + page + ' 页原图', 'aria-pressed': 'false', title: '放大原页' }, canvas);
  let animation;
  toggle.addEventListener('click', event => {
    const before = canvas.getBoundingClientRect();
    const pivot = event.detail && before.height ? Math.max(0, Math.min(1, (event.clientY - before.top) / before.height)) : .5;
    animation?.cancel();
    const expanded = article.classList.toggle('scan-expanded');
    toggle.setAttribute('aria-pressed', String(expanded));
    toggle.title = expanded ? '显示整页' : '放大原页';
    const after = canvas.getBoundingClientRect();
    // Keep the tapped line at the same screen height, including in continuous mode.
    const top = article.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientTop;
    const delta = after.top - before.top + pivot * (after.height - before.height);
    const end = top + Math.max(0, article.offsetHeight - body.clientHeight);
    body.scrollTop += expanded ? Math.max(top, Math.min(end, delta)) : top;
    if (shelfMotion.matches && !article.closest('[data-theme="e-ink"]') && before.width && after.width) {
      const target = canvas.getBoundingClientRect();
      const x = before.left - target.left, y = before.top - target.top;
      animation = canvas.animate([
        { transform: `translate(${x}px, ${y}px) scale(${before.width / target.width})` },
        { transform: 'none' },
      ], { duration: expanded ? 235 : 190, easing: 'cubic-bezier(.2,.74,.25,1)' });
    }
  });
  hint.textContent = '第 ' + page + ' 页 · 原页预览　' +
    (failed ? '识别未完成，可在「工具」中重试' : '可在「工具」中重新识别文字');
  article.replaceChildren(toggle, hint);
}

function cancelPageRender() {
  renderCancellation?.abort();
  renderCancellation = undefined;
}

async function paintPage({ bottom = false, locate = false, searchHit, anchor, textSheetAnchor, retainedSize, location,
  viewPoint, reuseTextSheet = false, announce = false, preserveComparisonText = false, direction = 1 } = {}) {
  const body = document.getElementById('reading-stage');
  if (!body || !opened) return;
  const ticket = ++renderGeneration;
  const doc = opened;
  const page = state.page;
  const view = state.view;
  cancelPageRender();
  const controller = view !== 'text' || doc.imagePageKind ? new AbortController() : undefined;
  renderCancellation = controller;
  const positioned = keepsPageLayout(view);
  stopComparisonWork(positioned ? doc : undefined, positioned ? page : undefined);
  if (view !== 'text') clearTimeout(pageVerificationTimer);
  let retainedText = preserveComparisonText && view === 'compare' && body.dataset.renderedPage === String(page)
    ? body.querySelector(':scope > .comparison-text-surface') : null;
  let retainedPdf = retainedText?.previousElementSibling;
  const reusedArticle = view === 'layout' && reuseTextSheet && body.dataset.renderedPage === String(page)
    ? body.querySelector(`.positioned-reading-page[data-source-page="${page}"]`) : null;
  const reusedReading = renderedText.get(reusedArticle);
  const notice = document.getElementById('reader-page-pending');
  if (notice) {
    notice.hidden = true;
    notice.textContent = '';
    notice.removeAttribute('title');
  }
  let pendingTextSurface;
  const timer = (announce || view !== 'original') && notice ? setTimeout(() => {
    if (ticket !== renderGeneration || doc !== opened || !notice.isConnected) return;
    const label = pendingTextSurface ? `正在识别第 ${page} 页正文` : `正在准备第 ${page} 页`;
    const previous = body.dataset.renderedPage;
    notice.hidden = false;
    notice.textContent = label;
    notice.title = previous ? `${label}，当前第 ${previous} 页` : label;
  }, 150) : undefined;
  body.setAttribute('aria-busy', 'true');
  syncPlayerAvailability(playback.state);
  let canvas;
  let pdfSurface;
  let readingPass;
  try {
    const imageKind = controller && !savedReadingText(state.active, page)?.trim()
      ? await doc.imagePageKind?.(page, { signal: controller.signal }) : undefined;
    if (ticket !== renderGeneration || doc !== opened) return;
    const displayImage = Boolean(imageKind && view !== 'original');
    if (retainedText && Boolean(retainedText.querySelector('.source-page-image')) !== displayImage) {
      retainedText = retainedPdf = null;
    }
    const readingFont = positioned && !imageKind && !reusedReading && prepareReadingFont(document);
    const baseWork = imageKind ? null : reusedReading?.layout
      ? Promise.resolve(reusedReading.layout) : readLayout(page, { scan: view === 'text' });
    if (view === 'original') void baseWork?.catch(() => {});
    let comparisonReady = false;
    const comparison = positioned && !imageKind && !reusedReading ? baseWork.then(base => ticket === renderGeneration && doc === opened
      ? compareLayout(doc, page, base).catch(() => base) : base).catch(() => null).then(layout => {
      comparisonReady = true;
      return layout;
    }) : null;
    const paneLabels = view === 'compare' ? node('div', { class: 'comparison-pane-labels', 'aria-hidden': 'true' },
      node('span', {}, 'PDF 原页'), node('span', {}, displayImage ? '原页图像' : '原版式文字')) : null;
    const content = paneLabels ? [paneLabels] : [];
    let viewport;
    let dimensions;
    if (view === 'original' || view === 'compare' || displayImage) {
      canvas = node('canvas', { role: 'img', 'aria-label': `PDF 第 ${page} 页原图` });
      // Keep alpha available for the display-only paper treatment after PDF.js renders.
      canvas.getContext('2d', { alpha: true });
      if (view === 'original' || view === 'compare') {
        pdfSurface = node('section', { class: 'pdf-surface',
          tabindex: view === 'compare' ? 0 : undefined, 'aria-label': view === 'compare' ? '对照原页' : undefined,
          'data-source-page': page }, canvas);
        content.push(pdfSurface);
      }
      // Fit uses the left column's content width, excluding its padding and scrollbar.
      const width = view === 'compare' ? comparisonFitWidth(body) : Math.max(180, body.clientWidth - 28);
      const fit = view === 'layout' ? Math.min(standaloneFitWidth ?? width, width) : width;
      const zoom = view === 'text' ? 0 : preferences.zoom;
      viewport = await doc.view(page, canvas, fit, zoom, controller?.signal);
      if (ticket !== renderGeneration || doc !== opened) return;
      if (view === 'compare') dimensions = { width: parseFloat(canvas.style.width), height: parseFloat(canvas.style.height) };
      if (dimensions && !displayImage && !retainedText && !comparisonReady) {
        const waiting = node('article', { class: 'reflow-text positioned-reading-page comparison-page-wait' },
          node('p', { role: 'status' }, `正在识别第 ${page} 页正文…`));
        waiting.style.setProperty('--source-page-width', `${dimensions.width}px`);
        waiting.style.minHeight = `${dimensions.height}px`;
        pendingTextSurface = node('section', { class: 'comparison-text-surface', tabindex: 0, 'aria-label': '对照正文',
          'aria-busy': 'true', 'data-source-page': page }, waiting);
        const focus = document.activeElement?.closest('.comparison-text-surface, .pdf-surface');
        body.classList.add('has-comparison');
        body.replaceChildren(paneLabels, pdfSurface, pendingTextSurface);
        delete body.dataset.renderedPage;
        body.dataset.hasReadableText = 'false';
        painted = { page, layout: null, viewport, canvas };
        refreshPdfPaper(painted);
        if (focus) (focus.classList.contains('pdf-surface') ? pdfSurface : pendingTextSurface).focus({ preventScroll: true });
        if (bottom) {
          pdfSurface.scrollTop = pdfSurface.scrollHeight;
          pendingTextSurface.scrollTop = pendingTextSurface.scrollHeight;
        }
        if (anchor) restorePdfAnchor(pdfSurface, canvas, anchor);
        if (location?.primary) restoreReaderPanes(body, location);
        if (notice && !notice.hidden) {
          notice.textContent = `正在识别第 ${page} 页正文`;
          notice.removeAttribute('title');
        }
      }
    }
    if (view === 'layout' && !displayImage) {
      const width = Math.max(1, body.clientWidth - 28);
      dimensions = retainedSize ?? await doc.displaySize(page, Math.min(standaloneFitWidth ?? width, width), preferences.zoom);
    }
    const compared = comparison && await comparison;
    const layout = imageKind ? imageOnlyLayout(page) : compared || await baseWork;
    if (ticket !== renderGeneration || doc !== opened) return;
    const translated = imageKind ? null : reusedReading ? reusedReading.translation : await cachedReaderTranslation(page, layout.text);
    if (readingFont) await readingFont;
    if (ticket !== renderGeneration || doc !== opened) return;
    const article = view === 'original' ? null : displayImage ? imagePageView(doc, page, imageKind, canvas, view === 'text')
      : reusedArticle || retainedText?.firstElementChild || textView(layout, translated, page, dimensions);
    if (view === 'text' && doc.kind === 'pdf' && !displayImage && !layout.text.trim()) {
      await previewUnreadablePdf(doc, page, article, body, controller?.signal, layout.recognitionFailed);
      if (ticket !== renderGeneration || doc !== opened) return;
    }
    if (!displayImage && reusedArticle && dimensions && !retainedSize) {
      const sheet = reusedArticle.querySelector('.positioned-text-sheet');
      reusedArticle.style.setProperty('--source-page-width', `${dimensions.width}px`);
      if (sheet) placeTextSheet(sheet, dimensions.width, dimensions.height);
    }
    if (retainedText && displayImage) {
      const previous = retainedText.querySelector('.source-page-image').getBoundingClientRect();
      const { scrollTop, scrollLeft } = retainedText;
      retainedText.replaceChildren(article);
      retainedText.scrollTop = previous.height ? scrollTop * dimensions.height / previous.height : scrollTop;
      retainedText.scrollLeft = previous.width ? scrollLeft * dimensions.width / previous.width : scrollLeft;
    } else if (retainedText && dimensions) {
      const sheet = article.querySelector('.positioned-text-sheet');
      if (sheet) {
        const priorHeight = sheet.getBoundingClientRect().height;
        const priorWidth = sheet.getBoundingClientRect().width;
        const scrollTop = retainedText.scrollTop;
        const scrollLeft = retainedText.scrollLeft;
        article.style.setProperty('--source-page-width', `${dimensions.width}px`);
        placeTextSheet(sheet, dimensions.width, dimensions.height);
        retainedText.scrollTop = priorHeight ? scrollTop * dimensions.height / priorHeight : scrollTop;
        retainedText.scrollLeft = priorWidth ? scrollLeft * dimensions.width / priorWidth : scrollLeft;
      }
    }
    readingPass = renderedText.get(article)?.pass;
    const textSurface = view === 'compare' ? retainedText || pendingTextSurface || node('section', {
      class: 'comparison-text-surface', tabindex: 0, 'aria-label': displayImage ? '对照图像' : '对照正文', 'data-source-page': page,
    }, article) : null;
    if (article) content.push(textSurface || article);
    if (canvas && pdfSurface) {
      if (pendingTextSurface) painted.layout = layout;
      else {
        painted = { page, layout, viewport, canvas };
        refreshPdfPaper(painted);
      }
    } else painted = null;
    body.classList.toggle('has-comparison', view === 'compare');
    const continuous = readerContinuousText(body, doc, view);
    if (continuous) continuous.commit(page, article, { bottom });
    else if (pendingTextSurface) {
      const { scrollTop, scrollLeft, scrollHeight, clientHeight } = pendingTextSurface;
      pendingTextSurface.replaceChildren(article);
      pendingTextSurface.removeAttribute('aria-busy');
      pendingTextSurface.scrollTop = bottom && scrollTop + clientHeight + 3 >= scrollHeight ? pendingTextSurface.scrollHeight : scrollTop;
      pendingTextSurface.scrollLeft = scrollLeft;
    }
    else if (retainedPdf?.parentElement === body) {
      const restoreFocus = document.activeElement === retainedPdf;
      retainedPdf.replaceWith(pdfSurface);
      if (restoreFocus) pdfSurface.focus({ preventScroll: true });
    } else {
      body.replaceChildren(...content);
      const viewport = view === 'compare' ? pdfSurface : body;
      viewport.scrollTop = bottom ? viewport.scrollHeight : 0;
      if (bottom && textSurface) textSurface.scrollTop = textSurface.scrollHeight;
    }
    body.dataset.renderedPage = String(page);
    body.dataset.hasReadableText = String(Boolean(layout.text.trim()));
    const copy = document.getElementById('copy-spatial-page');
    if (copy) copy.disabled = displayImage;
    if (anchor && pdfSurface && !pendingTextSurface) restorePdfAnchor(pdfViewport(body), canvas, anchor);
    restoreTextSheetAnchor(textSurface || body, textSheetAnchor, body);
    const pinned = viewPoint && restoreViewPoint(body, article, viewPoint);
    syncSelection({ scroll: !pinned && locate && !textSheetAnchor, searchHit });
    readerTranslation.sync({ doc, page, view, body: textSurface || body, article, source: layout.text, translated });
    if (location?.primary && !continuous) restoreReaderPanes(body, location);
    if (view === 'original') rememberOriginalHorizontalPosition(body);
    if (!pinned && view === 'compare' && !displayImage && !bottom && !locate && !location?.primary) {
      // Valid anchors stay untouched; only reveal when their restored viewport has no readable text.
      revealComparisonContentAfterLayout(body, () => ticket === renderGeneration && doc === opened && state.page === page);
    }
    if (view === 'text') schedulePageVerification(doc, page, article);
    if (positioned) warmComparisonNeighbor(doc, page, direction);
    scheduleNarrationPrewarm();
    scheduleLegacyOcrRefresh();
    return true;
  } catch (failure) {
    if (ticket === renderGeneration) {
      painted = null;
      closeContinuousText();
      delete body.dataset.renderedPage;
      delete body.dataset.hasReadableText;
      body.replaceChildren(node('p', { role: 'alert' }, errorText(failure)));
    }
  } finally {
    if (renderCancellation === controller) renderCancellation = undefined;
    clearTimeout(timer);
    if (ticket === renderGeneration) {
      if (notice) {
        notice.hidden = true;
        notice.textContent = '';
        notice.removeAttribute('title');
      }
      body.removeAttribute('aria-busy');
      readerPanels?.syncAppearance();
      if (view === 'text') queueReflowSnapshot(body);
      showReadingPass(readingPass);
      syncPlayerAvailability(playback.state);
      syncBookProgress();
      if (refitPending) {
        refitPending = false;
        refitOriginal();
      }
    }
  }
}

function pdfHighlight() {
  const current = painted;
  if (!current?.layout || current.page !== state.page) return;
  const sentence = sentences(current.layout.text)[state.chosen];
  const excluded = state.search?.page === state.page ? state.search.excluded : null;
  const reference = excluded || (sentence && current.layout.spans.find(span => span.end > sentence.start && span.start < sentence.end));
  const bounds = reference?.bounds;
  if (!bounds) return;
  const rectangle = viewportBounds(current.viewport, Array.isArray(bounds) ? bounds
    : [bounds.left, bounds.bottom, bounds.right, bounds.top]);
  if (!rectangle) return;
  const pdf = current.canvas.parentElement;
  pdf.querySelector('.pdf-mark')?.remove();
  const marker = node('div', { class: 'pdf-mark' });
  const factor = current.canvas.clientWidth / current.canvas.width;
  marker.style.left = current.canvas.offsetLeft + factor * rectangle[0] + 'px';
  marker.style.top = current.canvas.offsetTop + factor * rectangle[1] + 'px';
  marker.style.width = factor * (rectangle[2] - rectangle[0]) + 'px';
  marker.style.height = factor * (rectangle[3] - rectangle[1]) + 'px';
  pdf.append(marker);
  marker.scrollIntoView({ block: 'center', inline: 'nearest' });
}

function setReaderPage(index, { record = false, recordWithinPage = false, sentence = 0 } = {}) {
  const pageChanged = index !== state.page;
  if (pageChanged && state.search?.external && state.search.page !== index) state.search = null;
  if (pageChanged || sentence !== state.chosen) clearBookmarkNotice();
  clearBookmarkReturn();
  if (record && (pageChanged || recordWithinPage)) {
    state.history.push(captureHistoryLocation());
    if (state.history.length > 50) state.history.shift();
  }
  if (pageChanged) {
    cancelNarrationPrewarm();
    cancelLegacyOcrRefresh();
    legacyOcrPresentation = undefined;
    cancelRecognition();
    cancelReaderTranslations();
  }
  state.page = index;
  state.chosen = sentence;
  if (pageChanged && playback?.state.finished) playback.restore({ page: index, sentence });
  syncBookProgress();
  const field = document.getElementById('page-value');
  if (field) {
    field.defaultValue = String(index);
    field.value = index;
    const previous = document.getElementById('previous-page');
    const next = document.getElementById('next-page');
    const history = document.getElementById('reading-history');
    const focused = document.activeElement;
    const atEnd = (focused === previous && index === 1) || (focused === next && index >= opened.pageCount);
    const endingHistory = focused === history && !state.history.length;
    // Keep keyboard focus in the page controls before the active arrow becomes disabled.
    if (atEnd && focused.matches(':focus-visible')) {
      field.focus({ preventScroll: true });
      field.select();
    } else if (atEnd || endingHistory) {
      document.getElementById('reading-stage')?.focus({ preventScroll: true });
    }
    previous.disabled = index === 1;
    next.disabled = index >= opened.pageCount;
    history.disabled = state.history.length === 0;
    syncBookmarkButton();
    readerPanels?.drawNavigation();
  }
  void editBook({ pageCount: opened.pageCount, lastPage: index, lastOpenedAt: Date.now(),
    ...(pageChanged ? { readerAnchor: undefined } : {}) }).catch(error => message(errorText(error)));
  return pageChanged;
}

function revealEpubTitle(article) {
  if (!article?.hasAttribute('data-epub-opening') || !shelfMotion.matches ||
      article.closest('.reader-root')?.dataset.theme === 'e-ink') return;
  const opening = renderedText.get(article)?.layout.epubOpening;
  if (!opening) return;
  const spoken = renderedText.get(article).spoken;
  let line = 0;
  for (const part of article.children) {
    if (!part.hasAttribute('data-sentence')) continue;
    if (spoken[Number(part.dataset.sentence)]?.start >= opening.length) break;
    if (part.previousElementSibling?.classList.contains('paragraph-break')) ++line;
    part.animate([{ opacity: .48 }, { opacity: 1 }], {
      duration: 210, delay: Math.min(line, 3) * 34, easing: 'cubic-bezier(.22,.61,.36,1)', fill: 'backwards',
    });
  }
}

async function movePage(target, { record = true, recordWithinPage = false, bottom = false, sentence = 0, locate = false, searchHit, location } = {}) {
  if (!opened || !Number.isFinite(target)) return;
  const index = Math.min(opened.pageCount, Math.max(1, Math.trunc(target)));
  const direction = index < state.page ? -1 : 1;
  const saved = location?.page === index && location.view === state.view ? location : undefined;
  const textAnchor = saved?.anchor;
  const locateSentence = locate && !textAnchor && !saved?.primary;
  const pageChanged = setReaderPage(index, { record, recordWithinPage, sentence });
  const reveal = pageChanged && !bottom && !searchHit && !locate && !saved && state.view === 'text' && opened.format === 'epub';
  const body = document.getElementById('reading-stage');
  const resident = continuousText?.resident(index);
  const savedText = resident && savedReadingText(state.active, index);
  if (resident && (savedText === undefined || renderedText.get(resident)?.text === savedText) &&
      !resident.querySelector('.missing-text') && !body?.hasAttribute('aria-busy')) {
    continuousText.showPage(index, { bottom });
    markRenderedText(index, resident);
    if (reveal) revealEpubTitle(resident);
    syncSelection({ scroll: locateSentence, searchHit });
    const restored = textAnchor && continuousText.restoreAnchor(textAnchor);
    rememberReflowViewport(body, { refresh: true, anchor: restored ? textAnchor : undefined });
    syncPlayerAvailability(playback.state);
    syncBookProgress();
    return;
  }
  if (await paintPage({ bottom, locate: locateSentence, searchHit, announce: pageChanged, direction, location: saved })) {
    const restored = textAnchor && body && state.page === index && (continuousText
      ? continuousText.restoreAnchor(textAnchor) : restoreReflowAnchor(body, readerTextPage(index), textAnchor));
    rememberReflowViewport(body, { refresh: true, anchor: restored ? textAnchor : undefined });
    if (reveal && state.page === index) revealEpubTitle(readerTextPage(index));
    if (locateSentence) pdfHighlight();
  }
}

function listeningPosition(value = playback?.state) {
  return value && (value.status !== 'idle' || value.finished || value.failure) ? value : null;
}
function playbackFailureLocation(value) {
  const page = `第 ${value.page} / ${opened.pageCount} 页`;
  return value.total ? `${page} · 第 ${Math.min(value.sentence + 1, value.total)} 句` : page;
}
function finishProgressPreview(revision) {
  if (progressPreview?.revision !== revision) return;
  progressPreview = undefined;
  syncBookProgress();
}
function cancelProgressPreview() {
  if (!progressPreview || progressPreview.committed) return;
  progressPreview = undefined;
  syncBookProgress();
}
function syncShelfLocation() {
  if (state.screen !== 'shelf' || !state.active || !opened) return;
  const index = state.books.findIndex(item => item.id === state.active.id);
  if (index < 0) return;
  const book = state.books[index];
  const playbackPage = playback?.state.page ?? book.playbackPage;
  if (book.lastPage === state.page && book.playbackPage === playbackPage && book.pageCount === opened.pageCount) return;
  const next = { ...book, lastPage: state.page, playbackPage, pageCount: opened.pageCount };
  state.books[index] = next;
  refreshShelfPosition(application.querySelector('.shelf-root'), next,
    wholeTranslationProgress(next, wholeTranslation.waitingAhead(next.id)));
}
function syncBookProgress() {
  const range = document.getElementById('play-progress');
  if (!range || !opened || progressPreview?.range === range) return;
  syncShelfLocation();
  range.closest('.reader-footer').removeAttribute('data-position-preview');
  const position = listeningPosition();
  const page = position?.page ?? state.page;
  const sentence = position?.sentence ?? state.chosen;
  const article = readerTextPage(page);
  const total = position?.total ?? renderedText.get(article)?.spoken.length ?? 0;
  const scale = createProgressScale(opened.pageCount);
  const progress = scale.valueAt({ page, sentence, total, finished: position?.finished });
  const prefix = position?.finished ? '已读完 · ' : position?.status === 'paused' ? '已暂停 · ' :
    position?.status === 'loading' ? '正在准备朗读 · ' : position && !position.failure ? '朗读 · ' : '';
  const location = `第 ${page} / ${opened.pageCount} 页`;
  const detail = total ? ` · 第 ${Math.min(sentence + 1, total)} / ${total} 句` : '';
  range.max = scale.maximum;
  range.step = 1;
  range.value = progress;
  paintPlaybackProgress(range, progress);
  range.setAttribute('aria-valuetext', location + detail);
  const label = document.getElementById('audio-position');
  const percent = scale.percent(progress);
  label.title = prefix + location + ' · ' + percent;
  label.replaceChildren(
    prefix && node('span', { class: 'position-state' }, prefix),
    node('span', { class: 'position-preview-unit' }, '第 '),
    node('span', { class: 'position-current' }, String(page)),
    node('span', { class: 'position-total' }, ' / ' + opened.pageCount),
    node('span', { class: 'position-preview-unit' }, ' 页'),
    node('span', { class: 'position-percent' }, ' · ' + percent));
}
function syncPlayerAvailability(value) {
  const play = document.getElementById('play-button');
  if (!play) return;
  const body = document.getElementById('reading-stage');
  const range = document.getElementById('play-progress');
  const hasSentences = body && value.status === 'idle' && !value.failure ? body.dataset.hasReadableText === 'true' : value.total > 0;
  const loading = value.status === 'loading';
  const pageBusy = !!body?.hasAttribute('aria-busy');
  play.disabled = pageBusy && !loading;
  const changingPosition = loading || pageBusy;
  document.getElementById('previous-sentence').disabled = pageBusy || !hasSentences;
  document.getElementById('next-sentence').disabled = pageBusy || !hasSentences;
  range.disabled = changingPosition || (!body && opened.pageCount < 2);
  const current = document.getElementById('return-playback');
  if (current) {
    current.disabled = changingPosition || (value.status === 'idle' && !value.failure);
    current.classList.toggle('active', !current.disabled);
  }
}

function playerChanged(value) {
  if (value.status !== 'loading') scheduleVisibleShelfCover();
  ocrDispatcher?.wake();
  trackListening(value.status === 'playing');
  if (value.status === 'loading') cancelLegacyOcrRefresh();
  else {
    if (value.status === 'idle') renderRefreshedLegacyPage();
    scheduleLegacyOcrRefresh();
  }
  const play = document.getElementById('play-button');
  const footer = play?.closest('.reader-footer');
  if (!footer || footer.hasAttribute('data-player-idle')) return;
  if (footer.dataset.playbackState !== value.status) footer.dataset.playbackState = value.status;
  syncVoiceLabel();
  const interrupted = Boolean(value.failure);
  const reason = footer.querySelector('#playback-failure-button');
  const announcement = footer.querySelector('#playback-failure-status');
  reason.hidden = !interrupted;
  footer.toggleAttribute('data-playback-failure', interrupted);
  const status = interrupted ? `朗读中断，${playbackFailureLocation(value)}。可重试朗读或查看原因。` : '';
  if (announcement.textContent !== status) announcement.textContent = status;
  const label = interrupted ? '重试朗读' : value.status === 'loading' ? '取消准备朗读' :
    value.status === 'playing' ? '暂停朗读' : value.status === 'paused' ? '继续朗读' : '播放';
  play.setAttribute('aria-label', label);
  play.title = label;
  const glyph = interrupted ? 'rotate-ccw' : value.status === 'loading' ? 'square' : value.status === 'playing' ? 'pause' : 'play';
  setButtonGlyph(play, glyph);
  syncPlayerAvailability(value);
  syncBookProgress();
  if (value.status !== 'loading' && storedPosition !== `${value.page}/${value.sentence}`) {
    storedPosition = `${value.page}/${value.sentence}`;
    void editBook({ playbackPage: value.page, sentenceIndex: value.sentence, playableAnchor: undefined }).catch(error => message(errorText(error)));
  }
  if (state.screen !== 'reader') return;
  if (preferences.follow && audioFollow && value.status === 'playing' && state.page !== value.page) {
    void movePage(value.page, { record: false, sentence: value.sentence, locate: true });
  } else if (preferences.follow && audioFollow && state.page === value.page) {
    state.chosen = value.sentence;
    syncSelection({ scroll: ['playing', 'loading'].includes(value.status) });
  } else syncSelection();
}

function bookOutline() {
  if (state.active?.manualOutline?.length) return state.active.manualOutline;
  if (state.outline.length) return state.outline;
  if (readerIndex?.entries.length) return readerIndex.entries;
  return state.active?.generatedOutline || [];
}

async function preReadBook() {
  const index = readerIndex;
  const doc = opened;
  if (!index || index.controller || !doc || index.status === 'completed' || index.status === 'paused') return;
  const controller = new AbortController();
  const { signal } = controller;
  const options = recognitionOptions();
  const variant = searchLayoutVariant(options);
  const id = state.active.id;
  const generation = index.generation;
  let ocrStatus;
  const localStatus = typeof bridge?.localStatus === 'function' ? () => ocrStatus ??= bridge.localStatus() : undefined;
  const current = () => index === readerIndex && doc === opened && state.active?.id === id;
  const acceptsBatch = () => current() && generation === index.generation && (!signal.aborted || index.status === 'paused');
  index.controller = controller;
  index.status = 'running';
  readerPanels?.showIndex();
  try {
    await recognizeBookPages({
      pageCount: doc.pageCount, startPage: state.page, completed: index.completed, signal,
      priorityPage: () => state.page,
      ocrConcurrency: async () => {
        if (options.detector === 'windows') {
          // Prepare a second raster while the first one is being recognized by WinRT.
          return (await localStatus?.())?.windowsOcr?.available ? 2 : 1;
        }
        return ['rapid', 'rapid-primary', 'rapid-legacy'].includes(options.detector) ? (await localStatus?.())?.rapidOcr?.parallelJobs : 1;
      },
      async readPage(page) {
        if (!savedReadingText(state.active, page, doc, options)?.trim() && await doc.imagePageKind?.(page, { signal })) {
          return { base: imageOnlyLayout(page), text: '', needsOcr: false };
        }
        signal.throwIfAborted();
        const prepared = preparedSearchLayouts.get(doc);
        const cached = prepared?.variant === variant ? prepared.pages.get(page)?.layout : undefined;
        const base = cached && (doc.kind === 'text' || typeof cached.needsImageOcr === 'boolean') ? cached :
          await doc.layout(page, options);
        signal.throwIfAborted();
        const text = savedReadingText(state.active, page, doc, options);
        return { base, text: text ?? base.text,
          needsOcr: Boolean(doc.recognize && text === undefined && (!base.text.trim() || base.needsImageOcr)) };
      },
      async recognizePage(page, result) {
        await waitForPageRecognition(signal);
        signal.throwIfAborted();
        const text = savedReadingText(state.active, page, doc, options);
        if (text !== undefined) return { ...result, text };
        if (!bridge?.recognize) throw new Error('本地识别引擎不可用。');
        const recognized = await recognizeReadingPage(doc, state.active, page, result.base, options, localStatus, undefined, ocrPriority.index);
        return { ...result, text: recognized, recognized: true };
      },
      async commit(batch) {
        if (!acceptsBatch()) return;
        const prepared = preparedSearchLayouts.get(doc);
        const pages = prepared?.variant === variant ? prepared.pages : new Map();
        const writes = [];
        const changed = [];
        let navigationChanged = false;
        for (const { page, result, error } of batch) {
          if (error) index.failed.add(page);
          if (!result) continue;
          const { text, excluded, needsImageOcr } = result.base;
          const layout = { text, excluded, needsImageOcr: Boolean(needsImageOcr) };
          const review = savedReadingText(state.active, page, doc, options);
          const previous = pages.get(page);
          if (!previous || previous.layout.text !== text || previous.layout.excluded !== excluded ||
            previous.layout.needsImageOcr !== layout.needsImageOcr) writes.push({ page, layout });
          if (!previous || previous.layout.text !== text || previous.layout.excluded !== excluded || previous.review !== review) {
            changed.push(page);
          }
          pages.set(page, { layout, review });
          if (error) continue;
          index.completed.add(page);
          index.failed.delete(page);
          const headings = indexedChapterEntries(review ?? result.text, page, doc.kind === 'text');
          index.entries.push(...headings);
          navigationChanged ||= Boolean(headings.length);
        }
        preparedSearchLayouts.set(doc, { variant, pages });
        if (changed.length) readerPanels?.refreshBookSearch(changed);
        if (navigationChanged && !state.outline.length) {
          index.entries.sort((left, right) => left.page - right.page);
          readerPanels?.drawNavigation();
        }
        readerPanels?.showIndex();
        const surface = document.getElementById('reading-stage');
        if (surface?.dataset.hasReadableText === 'false' && state.view !== 'original' && !surface.hasAttribute('aria-busy') &&
          batch.some(({ page, result }) => page === state.page && result?.recognized && savedReadingText(state.active, page)?.trim())) {
          const anchor = state.view === 'compare' ? capturePdfAnchor(surface) : undefined;
          void paintPage({ anchor });
        }
        const session = persistentSearchSessions.get(doc);
        if (session && writes.length) {
          await session.cache.saveMany(id, session.revision, variant, writes).catch(() => {});
        }
      },
    });
    if (!current() || signal.aborted) return;
    index.status = index.completed.size === doc.pageCount ? 'completed' : 'error';
    if (!state.outline.length && index.entries.length) {
      await editBook({ generatedOutline: index.entries });
    }
  } catch (error) {
    if (current() && !signal.aborted) {
      index.status = 'error';
      throw error;
    }
  } finally {
    index.controller = undefined;
    if (current()) {
      readerPanels?.showIndex();
      readerPanels?.drawNavigation();
      if (index.status === 'idle') void preReadBook().catch(error => message(errorText(error)));
    }
  }
}

function waitForPageRecognition(signal) {
  if (!foregroundRecognition) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const settle = () => {
      if (foregroundRecognition && !signal.aborted) return;
      document.removeEventListener('astra-recognition-change', settle);
      signal.removeEventListener('abort', settle);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    document.addEventListener('astra-recognition-change', settle);
    signal.addEventListener('abort', settle, { once: true });
    settle();
  });
}

function togglePreRead() {
  if (!readerIndex || readerIndex.changingMode || readerIndex.status === 'completed') return;
  if (readerIndex.status === 'running') {
    readerIndex.status = 'paused';
    readerIndex.controller?.abort();
    readerPanels?.showIndex();
    void editBook({ indexPaused: true }).catch(error => message(errorText(error)));
  } else {
    readerIndex.status = 'idle';
    void editBook({ indexPaused: false }).catch(error => message(errorText(error)));
    void preReadBook().catch(error => message(errorText(error)));
    readerPanels?.showIndex();
  }
}

async function toggleFastRecognition() {
  const doc = opened;
  const index = readerIndex;
  const book = state.active;
  if (!doc?.recognize || !book || !index || index.changingMode) return;
  index.changingMode = true;
  readerPanels?.showIndex();
  try {
    const fastIndex = !index.fastMode;
    if (fastIndex && !(await bridge?.localStatus?.())?.windowsOcr?.available) {
      message('快速识别需要可用的 Windows OCR 语言包。');
      return;
    }
    if (doc !== opened || index !== readerIndex) return;
    index.generation++;
    index.status = 'paused';
    cancelLegacyOcrRefresh();
    index.controller?.abort();
    if (state.view !== 'original') renderGeneration++;
    for (const scan of pendingScans.values()) scan.controller.abort();
    pendingScans.clear();
    await editBook({ fastIndex, indexPaused: false });
    if (doc !== opened || index !== readerIndex) return;
    index.fastMode = fastIndex;
    void librarySearch.invalidate(book.id);
    await automaticReading.get(doc)?.load(recognitionOptions());
    if (doc !== opened || index !== readerIndex) return;
    index.completed.clear();
    index.failed.clear();
    index.entries = [];
    index.status = 'idle';
    closeContinuousText();
    readerPanels?.refreshBookSearch();
    if (state.view !== 'original') void paintPage();
    scheduleLegacyOcrRefresh();
    void preReadBook().catch(error => message(errorText(error)));
  } finally {
    index.changingMode = false;
    if (doc === opened) readerPanels?.showIndex();
  }
}

const visibleCoverIds = new Set();
const coverAttempts = new Map();
let shelfCoverObserver;
let shelfCoverTimer;
let shelfCoverRunning = false;

async function saveBookCover(book, cover) {
  if (!cover) return;
  const { id, source } = book;
  const saved = await database.edit(id, current => current.source === source && !current.protected && !current.cover
    ? { cover } : {}, { metadataOnly: true });
  if (saved?.cover !== cover || saved.source !== source || saved.protected) return;
  const active = state.active?.id === id && state.active.source === source;
  const listed = state.books.some(item => item.id === id && item.source === source);
  if (!active && !listed) return;
  if (listed) state.books = state.books.map(item => item.id === id && item.source === source ? { ...item, cover } : item);
  if (active) state.active = { ...state.active, cover };
  refreshBookCoverDisplay({ ...book, cover });
}

function generateCoverLater(doc, book) {
  if (!book || book.cover || book.protected) return;
  void readDocumentCover(doc).then(cover => saveBookCover(book, cover)).catch(() => {});
}

function needsVisibleCover(book) {
  return !book.cover && !book.protected && (!book.source || book.sourceState === 'available') &&
    ['pdf', 'epub'].includes(book.format || documentFormat(book.fileName)) &&
    (!coverAttempts.has(book.id) || coverAttempts.get(book.id) !== book.source);
}

function stopWatchingShelfCovers() {
  shelfCoverObserver?.disconnect();
  shelfCoverObserver = undefined;
  clearTimeout(shelfCoverTimer);
  shelfCoverTimer = undefined;
  visibleCoverIds.clear();
}

function watchShelfCovers(shelf) {
  stopWatchingShelfCovers();
  const catalog = shelf.querySelector('.catalog');
  const pending = new Map(visibleShelfBooks(shelf).filter(needsVisibleCover).map(book => [String(book.id), book.id]));
  const featured = pending.get(shelf.querySelector('.shelf-resume')?.dataset.resumeBookId);
  if (featured !== undefined) visibleCoverIds.add(featured);
  if (pending.size) {
    const observer = new IntersectionObserver(entries => {
      if (shelfCoverObserver !== observer) return;
      for (const { target, isIntersecting } of entries) {
        const id = pending.get(target.dataset.bookId);
        if (isIntersecting) visibleCoverIds.add(id);
        else if (id !== featured) visibleCoverIds.delete(id);
      }
      scheduleVisibleShelfCover();
    }, { root: catalog });
    shelfCoverObserver = observer;
    for (const card of catalog.querySelectorAll('.book-card[data-book-id]')) {
      if (pending.has(card.dataset.bookId)) observer.observe(card);
    }
  }
  scheduleVisibleShelfCover();
}

function scheduleVisibleShelfCover() {
  if (state.screen !== 'shelf' || !visibleCoverIds.size || shelfCoverRunning || shelfCoverTimer !== undefined ||
      importBusy || openingBook || playback?.state.status === 'loading') return;
  shelfCoverTimer = setTimeout(() => {
    shelfCoverTimer = undefined;
    if (state.screen !== 'shelf' || importBusy || openingBook || playback?.state.status === 'loading') return;
    const book = state.books.find(item => visibleCoverIds.has(item.id) && needsVisibleCover(item));
    if (book) void fillVisibleShelfCover(book);
  }, 120);
}

async function fillVisibleShelfCover(book) {
  shelfCoverRunning = true;
  coverAttempts.set(book.id, book.source);
  let temporary;
  try {
    const active = state.active?.id === book.id && state.active.source === book.source ? opened : undefined;
    if (!active) {
      const { range, bytes } = await readBookData(book);
      if (state.screen !== 'shelf' || !visibleCoverIds.has(book.id)) {
        coverAttempts.delete(book.id);
        return;
      }
      temporary = await openDocument(book.fileName, range ?? bytes);
    }
    await saveBookCover(book, await readDocumentCover(active ?? temporary));
  } catch {
    // Erroneous or protected sources retain the cover placeholder in this session.
  } finally {
    if (temporary) await temporary.close().catch(() => {});
    if (coverAttempts.has(book.id) && coverAttempts.get(book.id) === book.source) visibleCoverIds.delete(book.id);
    shelfCoverRunning = false;
    scheduleVisibleShelfCover();
  }
}

async function openBook(id, loadedDocument, preparedRevision, { listen = false } = {}) {
  shelfSearchTask.cancel();
  if (state.active?.id === id && opened && playback) {
    const current = opened;
    const generation = openGeneration;
    const source = state.active.source;
    const receipt = source && await bridge.documentStatus(source, { revision: true }).catch(() => null);
    if (current !== opened || generation !== openGeneration) {
      if (loadedDocument) await loadedDocument.close().catch(() => {});
      return false;
    }
    if (!source || (receipt?.state === 'available' && sourceRevision(receipt) === openedSourceRevisions.get(current))) {
      if (loadedDocument) await loadedDocument.close().catch(() => {});
      await showOpenedBook(listen);
      return state.active?.id === id;
    }
    await purgePageSearch(id);
    if (current !== opened) return false;
    await closeReading();
    if (state.active?.id === id) state.active = null;
  }
  cancelLegacyOcrRefresh();
  legacyOcrPresentation = undefined;
  const token = ++openGeneration;
  openingBook = token;
  openingBookId = id;
  let next = loadedDocument;
  let adopted = false;
  try {
    let book = state.books.find(value => value.id === id);
    if (!book) throw new Error('原文件未找到。');
    message(`正在打开 ${bookDisplayTitle(book)}…`, false, true);
    warmNarrationModel();
    // Notebook and full-text jumps may reopen a book without refreshing the shelf.
    const [documentData, latestBook] = await Promise.all([
      loadedDocument ? undefined : readBookData(book), database.getWithReviews(id),
    ]);
    if (token !== openGeneration) return;
    if (!latestBook) throw new Error('这本书已经不在书架上。');
    book = { ...latestBook, sourceState: book.sourceState };
    const bytes = documentData?.bytes;
    const revision = documentData?.revision ?? preparedRevision;
    if (!loadedDocument && !bytes && !documentData?.range) throw new Error('原文件未找到。');
    next ??= await openDocument(book.fileName, documentData.range ?? bytes, dialogs.password);
    if (token !== openGeneration) return;
    if (next.protectedByPassword && !book.protected) {
      await librarySearch.remove(id);
      book = await database.edit(id, { protected: true, cover: '', bookmarks: [], annotations: [], corrections: {}, reviewedPages: {},
        translations: {}, manualOutline: [], readerAnchor: undefined, playableAnchor: undefined }) || book;
      if (token !== openGeneration) return;
    }
    const [session, fastMode] = await Promise.all([
      prepareSearchSession(book, next, revision, bytes),
      next.kind === 'pdf' && chooseFastRecognition(book.fastIndex, next.isScanned, bridge?.recognize ? bridge.localStatus : undefined),
    ]);
    const reading = createAutomaticReading({ ...session, pageCount: next.pageCount });
    const verification = verificationOptions(book, fastMode);
    await Promise.all([reading.load(recognitionOptions(preferences, fastMode)), verification && reading.load(verification)]);
    if (token !== openGeneration) return;
    await closeReading();
    if (token !== openGeneration) return;
    opened = next;
    automaticReading.set(next, reading);
    adopted = true;
    state.active = { ...book, kind: next.kind, pageCount: next.pageCount };
    if (book.source) openedSourceRevisions.set(next, revision);
    if (session) {
      const { variant, rows, ...context } = session;
      persistentSearchSessions.set(next, context);
      addCachedSearchRows(next, variant, rows);
    }
    state.screen = 'reader';
    state.page = validPage(book.lastPage, next.pageCount);
    state.view = next.kind === 'text' ? 'text' : preferences.view;
    state.chosen = 0;
    state.history = [];
    state.search = null;
    state.outline = [];
    readerViewport = undefined;
    readerIndex = { status: book.indexPaused ? 'paused' : 'idle', fastMode, generation: 0, completed: new Set(), entries: [], failed: new Set() };
    pendingScans.clear();
    storedPosition = null;
    audioFollow = false;
    const controller = makePlayback({
      getPage: readNarrationPage, pageCount: next.pageCount, transport: voice,
      preferences: () => preferences, changed: playerChanged,
      failed: error => { if (controller === playback && !controller.state.failure) message(errorText(error)); },
      continueAcrossPages: next.kind === 'pdf',
    });
    playback = controller;
    const selected = await legacySentence(state.page, book.readerAnchor);
    if (token !== openGeneration || next !== opened) return;
    const playingPage = validPage(book.playbackPage ?? state.page, next.pageCount);
    const playingSentence = await legacySentence(playingPage, book.playableAnchor, book.sentenceIndex || 0);
    if (token !== openGeneration || next !== opened) return;
    state.chosen = selected;
    playback.restore({ page: playingPage, sentence: playingSentence });
    const shown = showOpenedBook(listen);
    if (!book.indexPaused && opened === next) void preReadBook().catch(error => message(errorText(error)));
    await shown;
    generateCoverLater(next, book);
    const loadOutline = () => {
      if (next !== opened) return;
      next.outline().then(value => {
        if (next !== opened) return;
        state.outline = value;
        readerPanels?.drawNavigation();
      }).catch(() => {});
    };
    if (next.kind === 'text') {
      // Give the reader a frame to paint before resolving large reflowable outlines.
      const frame = requestAnimationFrame(() => {
        clearTimeout(fallback);
        setTimeout(loadOutline, 0);
      });
      const fallback = setTimeout(() => {
        cancelAnimationFrame(frame);
        loadOutline();
      }, 150);
    } else loadOutline();
    return token === openGeneration && next === opened;
  } catch (error) {
    if (token !== openGeneration) return false;
    if (!showBookSourceIssue(id, error?.sourceState)) message(errorText(error));
  }
  finally {
    if (next && !adopted) await next.close().catch(() => {});
    if (openingBook === token) {
      openingBook = undefined;
      openingBookId = undefined;
      scheduleVisibleShelfCover();
    }
  }
}

async function continueListening(id) {
  await openBook(id, undefined, undefined, { listen: true });
}

async function showOpenedBook(listen) {
  const book = state.active;
  const lastOpenedAt = Math.max(Date.now(), (book.addedAt || 0) + 1);
  state.books = state.books.map(item => item.id === book.id ? { ...item, lastOpenedAt } : item);
  void editBook({ lastOpenedAt }).catch(error => message(errorText(error)));
  const showing = showReader(true);
  // Start narration as soon as the saved position is known. The comparison
  // render can load images and OCR geometry while the first clip is generated.
  const controller = playback;
  if (!controller) return showing;
  const position = controller.state;
  if (!listen) {
    if (position.status === 'idle' && !position.failure && preferences.engine === 'local' && isLocalNarrator(preferences.voice)) {
      const page = state.page;
      const settings = preferences;
      void readNarrationPage(page, { lookahead: true }).then(layout => {
        if (playback === controller && state.screen === 'reader' && state.page === page && preferences === settings &&
            controller.state.status === 'idle') {
          controller.prewarm(page, position.page === page ? position.sentence : 0, layout);
        }
      }).catch(() => {});
    }
    return showing;
  }
  audioFollow = true;
  if (position.status === 'paused') playback.toggle(position.page);
  else if (position.status === 'idle') {
    await Promise.all([showing, playback.seek(position.page, position.sentence, { playing: true })]);
    return;
  }
  await showing;
}

async function showReader(focus, viaPlayer = false) {
  const enteringReader = application.firstElementChild?.matches('.shelf-root');
  readerFromPlayer = enteringReader && viaPlayer;
  const jacket = enteringReader && takeJacket(true, readerFromPlayer);
  if (enteringReader) shelfScrollForQuery(application.querySelector('.catalog-scroll'), shelfRenderedQuery);
  stopWatchingShelfCovers();
  clearPositionedHighlights();
  clearReflowSnapshot();
  stopShelfScrollEdges?.();
  stopShelfScrollEdges = undefined;
  state.screen = 'reader';
  updateCaptionSurface('reader');
  closeContinuousText();
  application.replaceChildren(readerView(state.active, { ...state, ...preferences, view: state.view }, readerActions));
  if (enteringReader) application.firstElementChild.classList.add('astra-a-enter-reader');
  let navigationJump = 0;
  readerPanels = installReaderPanels(application.firstElementChild, {
    prefs: () => preferences, view: () => state.view, book: () => state.active, page: () => state.page,
    outline: bookOutline, outlinePosition: currentOutlinePosition, fullscreen: () => state.fullscreen, leaveFullscreen: () => windowAction('fullscreen'),
    bookmarkTarget: () => bookmarkTarget(reflowViewport?.anchor),
    indexState: readerIndex, toggleIndex: togglePreRead, hasEmbeddedOutline: () => Boolean(state.outline.length),
    fastIndex: bridge?.localStatus ? () => void toggleFastRecognition().catch(error => message(errorText(error))) : undefined,
    move: async (page, options) => {
      audioFollow = false;
      const doc = opened;
      const jump = ++navigationJump;
      const startPage = state.page;
      const view = state.view;
      const chapter = options?.chapterLocation;
      let anchor;
      if (chapter && doc?.kind === 'text' && view === 'text') {
        const text = await textAt(page).catch(() => '');
        if (text) anchor = chapterTextAnchor(text, chapter, sentences(text), page);
      }
      const sentence = anchor?.sentence ??
        (options?.sourceAnchor ? await legacySentence(page, options.sourceAnchor, options.sentence) : options?.sentence);
      if (opened !== doc || state.screen !== 'reader' || navigationJump !== jump ||
          state.page !== startPage || state.view !== view) return;
      const line = options?.bookmarkLine;
      if (line && doc?.kind === 'text' && view === 'text' && Number.isInteger(sentence)
        && Number.isSafeInteger(line.offset) && line.offset >= 0 && Number.isFinite(line.y)) {
        const height = document.getElementById('reading-stage').clientHeight;
        const y = line.typeSize === preferences.typeSize ? line.y : Math.max(0, line.y);
        anchor = { page, sentence, offset: line.offset, y: Math.max(-preferences.typeSize * 1.5, Math.min(y, height * .5)) };
      }
      const here = reflowViewport?.anchor;
      const recordWithinPage = Boolean(options?.fromBookmark && sentence !== state.chosen ||
        anchor && (page !== startPage || (chapter ? currentOutlinePosition() !== chapter.offset
        : here?.sentence !== sentence || here?.offset !== anchor.offset)));
      await movePage(page, { ...options, sentence, recordWithinPage,
        ...(anchor ? { location: { page, view, anchor } } : {}) });
      if (options?.fromBookmark && doc === opened && jump === navigationJump && state.chosen === sentence) {
        showBookmarkReturn(page, sentence);
      }
    },
    layout: readLayout, cachedSearchLayout, cachedSearchPages, settings: updateSettings, setView: readerActions.view,
    editOutline: () => dialogs.outline(),
    refit: refitOriginal,
    removeBookmark: async id => {
      await editBook(book => ({ bookmarks: (book.bookmarks || []).filter(item => item.id !== id) }));
      clearBookmarkNotice();
      clearBookmarkReturn();
      syncBookmarkButton();
      readerPanels?.drawNavigation();
    },
    highlight: async hit => {
      state.search = hit;
      if (hit) {
        audioFollow = false;
        await movePage(hit.page, { sentence: hit.sentence, locate: true, searchHit: hit });
      } else { syncSelection(); pdfHighlight(); }
    },
  });
  const surface = document.getElementById('reading-stage');
  surface.addEventListener('pointerdown', () => {
    clearBookmarkNotice();
    clearBookmarkReturn();
  });
  surface.addEventListener('contextmenu', event => sentenceMenu(event, surface));
  surface.addEventListener('keydown', event => {
    if (!event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey
      && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) sentenceMenu(event, surface, true);
  });
  reflowResizeObserver.observe(surface);
  if (focus) surface.focus({ preventScroll: true });
  updateSettings({});
  playerChanged(playback.state);
  const position = playback.state;
  const following = preferences.follow && audioFollow && position.status === 'playing';
  const saved = readerViewport?.view === state.view && (!following || readerViewport.page === position.page)
    ? readerViewport : undefined;
  await movePage(saved?.page ?? state.page, {
    record: false, sentence: saved?.sentence ?? state.chosen, locate: following && !saved, location: saved,
  });
  if (jacket) placeJacket(jacket, surface);
}

async function closeReading() {
  cancelPageRender();
  cancelNarrationPrewarm();
  cancelLegacyOcrRefresh();
  legacyOcrPresentation = undefined;
  clearTimeout(pageVerificationTimer);
  stopComparisonWork();
  standaloneFitWidth = undefined;
  const previous = opened;
  readerIndex?.controller?.abort();
  if (previous) {
    preparedSearchLayouts.delete(previous);
    persistentSearchSessions.delete(previous);
    automaticReading.delete(previous);
    openedSourceRevisions.delete(previous);
  }
  cancelReaderTranslations();
  closeContinuousText();
  refitPending = false;
  clearTimeout(resizeTimer);
  resizeTimer = undefined;
  originalHorizontalLocation = undefined;
  cancelRecognition();
  for (const scan of pendingScans.values()) scan.controller.abort();
  pendingScans.clear();
  playback?.stop();
  clearPositionedHighlights();
  playback = undefined;
  opened = undefined;
  readerIndex = undefined;
  renderGeneration++;
  if (previous) await previous.close().catch(() => {});
}
async function returnToShelf(viaPlayer = false) {
  const jacket = takeJacket(false, viaPlayer || readerFromPlayer);
  readerViewport = captureReaderLocation();
  clearReflowSnapshot();
  cancelPageRender();
  cancelNarrationPrewarm();
  cancelLegacyOcrRefresh();
  legacyOcrPresentation = undefined;
  cancelReaderTranslations();
  stopComparisonWork();
  refitPending = false;
  clearTimeout(resizeTimer);
  resizeTimer = undefined;
  openGeneration++;
  renderGeneration++;
  cancelRecognition();
  closeContinuousText();
  readerPanels = undefined;
  const bookIndex = state.books.findIndex(book => book.id === state.active?.id);
  if (opened && bookIndex >= 0) {
    const book = state.books[bookIndex];
    const listening = playback?.state;
    state.books[bookIndex] = { ...book, pageCount: opened.pageCount, lastPage: state.page,
      playbackPage: listening?.page ?? book.playbackPage, sentenceIndex: listening?.sentence ?? book.sentenceIndex };
  }
  state.screen = 'shelf';
  const arrival = performance.now();
  renderShelf();
  if (jacket) placeJacket(jacket, application);
  document.getElementById('reader-surface')?.focus({ preventScroll: true });
  await refresh();
  // The library refresh replaces the grid. Continue the transition at its original time.
  const elapsed = performance.now() - arrival;
  const shelf = application.querySelector('.shelf-root');
  if (shelf && elapsed < 235 && !shelf.classList.contains('astra-a-enter-shelf')) {
    shelf.style.setProperty('--shelf-arrival-offset', -elapsed + 'ms');
    shelf.classList.add('astra-a-enter-shelf');
  }
  if (state.screen === 'shelf' && document.activeElement === document.body) {
    document.getElementById('reader-surface')?.focus({ preventScroll: true });
  }
}

let importQueue = Promise.resolve();
let relinking;

function addImport(work) {
  importBusy++;
  importQueue = importQueue.catch(() => {}).then(work).finally(() => {
    importBusy--;
    scheduleVisibleShelfCover();
  });
  return importQueue;
}

function chooseBookSource(book) {
  relinking = book;
  picker.multiple = false;
  picker.click();
}

function showBookSourceIssue(id, status) {
  if (!['missing', 'changed'].includes(status)) return false;
  state.books = state.books.map(book => book.id === id ? { ...book, sourceState: status } : book);
  if (state.screen !== 'shelf') return false;

  const top = shelfViewport(application.querySelector('.catalog-scroll'))?.scrollTop ?? 0;
  const fromResume = document.activeElement?.closest('.shelf-resume')?.dataset.resumeBookId === String(id);
  renderShelf();
  restoreShelfPosition(application.querySelector('.catalog-scroll'), top);
  const currentResume = application.querySelector('.shelf-resume');
  const recovery = fromResume && currentResume?.dataset.resumeBookId === String(id)
    ? currentResume.querySelector('#resume-source-recovery')
    : application.querySelector(`[data-book-id="${CSS.escape(id)}"] .source-recovery`);
  recovery?.focus({ preventScroll: true });
  return true;
}

async function readLinkedBookSource(id) {
  const status = await bridge.documentStatus(id, { revision: true });
  if (status.state !== 'available') {
    const error = new Error(status.state === 'missing' ? '原文件未找到。请从书架重新定位。' : '原文件已更改或不可用。');
    error.sourceState = status.state;
    throw error;
  }
  const revision = sourceRevision(status);
  return { size: status.size, revision, chunkSize: linkedFileChunk, returnsFreshBytes: true,
    read: (offset, length) => bridge.documentBytes(id, offset, length, revision) };
}

async function readBookData(book, filename = book.fileName, linked) {
  if (!book.source) return { bytes: await database.read(book.id) };
  const source = linked ?? await readLinkedBookSource(book.source);
  const { revision } = source;
  if (/\.pdf$/iu.test(filename) && source.size >= 4 * 1024 * 1024) return { range: source, size: source.size, revision };
  return { bytes: (await readPdfRange(source, 0, source.size)).buffer, size: source.size, revision };
}

function enqueueFiles(files, batch) {
  if (!files.length) return;
  const selectedRelink = batch ? undefined : relinking;
  if (!batch) relinking = undefined;
  const bundled = batch && files.length === 1 && /\.(zip|rar)$/iu.test(files[0].name);
  if (!batch) message(files.some(file => /\.(?:zip|rar)$/iu.test(file.name)) ? '正在展开 ZIP／RAR 书籍合集…' : `正在导入 ${files.length} 本书…`);
  return addImport(async () => {
    let processed = 0;
    let count = 0;
    let eligible = 0;
    const failures = [];
    const accepted = [];
    const imported = [];
    const seenSources = new Set();
    const initialOpen = openGeneration;
    let prepared;
    let preparedRevision;
    try {
      const expandedFiles = [];
      for (const file of files) {
        if (!/\.(?:zip|rar)$/iu.test(file.name)) {
          expandedFiles.push(file);
          continue;
        }
        try {
          if (selectedRelink) throw new Error('ZIP／RAR 合集不能用于重新定位单本书籍。');
          if (!bridge?.registerArchive) throw new Error('当前运行环境不支持 ZIP／RAR 书籍合集。');
          const entries = await bridge.registerArchive(file);
          expandedFiles.push(...entries.map(entry => ({ ...entry, archiveEntry: true })));
        } catch (error) {
          failures.push({ name: file.name, reason: errorText(error) });
        }
      }
      files = expandedFiles;
      const knownBooks = batch ? state.books : await database.list();
      const knownSources = sourceMap(knownBooks);
      const registration = batch && !bundled && bridge?.registerDocuments && files.length && files.length <= 16
        ? await bridge.registerDocuments(files) : undefined;
      for (const [index, file] of files.entries()) {
        // Archive members share a single registration. Finish that unit before cancelling.
        if (batch?.signal?.aborted && !bundled) break;
        if (batch) batch.onProgress?.({ current: index + 1, total: files.length, name: file.name });
        else message(importProgress(index + 1, files.length, failures.length));
        processed++;
        let loaded;
        try {
          assertSupportedDocumentName(file.name);
          if (selectedRelink && !selectedRelink.source) {
            const embedded = await database.read(selectedRelink.id);
            const bytes = await file.arrayBuffer();
            if (!embedded || !sameDocumentBytes(embedded, bytes)) throw new Error('所选文件与旧备份中保存的原书内容不同。');
          }
          if (registration?.[index]?.error) throw new Error(registration[index].error);
          const selected = file.archiveEntry ? file : registration?.[index]?.entry ??
            (bridge ? await bridge.registerDocument(file, selectedRelink?.source) : null);
          if (selectedRelink) {
            if (!selected || knownBooks.some(book => book.id !== selectedRelink.id && book.source === selected.id)) {
              throw new Error('这个原文件已登记在另一条书架记录中。');
            }
            await database.edit(selectedRelink.id, { source: selected.id });
            coverAttempts.delete(selectedRelink.id);
            const current = opened;
            await purgePageSearch(selectedRelink.id);
            if (current && opened === current && state.active?.id === selectedRelink.id) {
              await closeReading();
              state.active = null;
            }
            count++;
            break;
          }
          if (selected && seenSources.has(selected.id)) continue;
          if (selected) seenSources.add(selected.id);
          eligible++;
          const existing = selected && knownSources.get(selected.id);
          if (existing) { accepted.push(existing.id); continue; }
          const { bytes, range, size, revision } = selected ? await readBookData({ source: selected.id }, file.name) : { bytes: await file.arrayBuffer() };
          loaded = await openDocument(file.name, range ?? bytes, batch ? undefined : dialogs.password);
          const book = newBook(file.name, loaded, size ?? bytes.byteLength);
          book.protected = loaded.protectedByPassword || false;
          // Lazy thumbnails avoid decoding thousands of full-page images during a folder import.
          book.cover = batch && ['pdf', 'epub'].includes(book.format) ? '' : await readDocumentCover(loaded);
          if (selected) book.source = selected.id;
          await database.add(book, selected ? undefined : bytes);
          knownBooks.push(book);
          if (book.source) knownSources.set(book.source, book);
          accepted.push(book.id);
          imported.push(book.id);
          count++;
          if (!batch && accepted.length === 1) {
            prepared = loaded;
            preparedRevision = revision ?? (!selected && !book.protected ? await embeddedRevision(bytes) : undefined);
            loaded = undefined;
          }
        } catch (error) {
          failures.push({ name: file.name, reason: errorText(error) });
        } finally {
          if (loaded) await loaded.close().catch(() => {});
          if (files.length > 1) await nextFrame();
        }
      }
      if (batch) return { added: count, skipped: Math.max(0, accepted.length - count),
        processed: bundled ? 1 : processed, failures };
      if (accepted.length) { state.term = ''; resetShelfFilters(); }
      if (accepted.length && (eligible > 1 || failures.length) && state.screen === 'reader' && openGeneration === initialOpen) {
        await returnToShelf();
      } else await refresh();
      let queued = 0;
      if (typeof bridge?.translate === 'function') {
        for (const id of imported) if (await wholeTranslation.enqueue(id)) queued++;
      }
      const summary = selectedRelink
        ? count ? '已定位原文件。可以继续阅读。' : '未能重新定位原文件。'
        : importSummary(count, accepted.length, queued);
      announceImportResult(summary, failures, selectedRelink ? 'relink' : 'import');
      if (eligible === 1 && accepted.length === 1 && !failures.length && openGeneration === initialOpen) {
        const document = prepared;
        prepared = undefined;
        await openBook(accepted[0], document, preparedRevision);
      }
    } finally {
      if (prepared) await prepared.close().catch(() => {});
    }
  }).catch(error => {
    if (batch) throw error;
    message(errorText(error));
  });
}

function sameDocumentBytes(left, right) {
  const size = left.byteLength;
  if (size !== right.byteLength) return false;
  const words = Math.floor(size / 4);
  const source = new Uint32Array(left, 0, words);
  const selected = new Uint32Array(right, 0, words);
  for (let index = 0; index < words; index++) {
    if (source[index] !== selected[index]) return false;
  }
  const tail = words * 4;
  const sourceTail = new Uint8Array(left, tail);
  const selectedTail = new Uint8Array(right, tail);
  for (let index = 0; index < sourceTail.length; index++) {
    if (sourceTail[index] !== selectedTail[index]) return false;
  }
  return true;
}

function openLaunchFiles() {
  if (!bridge?.takeLaunchFiles || !database) return;
  void addImport(async () => {
    const [knownBooks, sources] = await Promise.all([database.list(), bridge.takeLaunchFiles()]);
    const expandedSources = [];
    for (const source of sources) {
      if (/\.(?:zip|rar)$/iu.test(source.name)) expandedSources.push(...await bridge.registerArchiveSource(source.id));
      else expandedSources.push(source);
    }
    const knownSources = sourceMap(knownBooks);
    for (const source of expandedSources) {
      const existing = knownSources.get(source.id);
      if (existing) { await refresh(); await openBook(existing.id); continue; }
      let loaded;
      try {
        const { bytes, range, size, revision } = await readBookData({ source: source.id }, source.name);
        loaded = await openDocument(source.name, range ?? bytes, dialogs.password);
        const book = newBook(source.name, loaded, size ?? bytes.byteLength);
        book.source = source.id;
        book.protected = loaded.protectedByPassword || false;
        book.cover = await readDocumentCover(loaded);
        await database.add(book);
        knownBooks.push(book);
        knownSources.set(book.source, book);
        await refresh();
        if (typeof bridge?.translate === 'function') await wholeTranslation.enqueue(book.id);
        const ready = loaded;
        loaded = null;
        await openBook(book.id, ready, revision);
      } catch (error) {
        if (loaded) await loaded.close().catch(() => {});
        message(errorText(error));
      }
    }
  }).catch(error => message(errorText(error)));
}

function fileDrag(event) { return Array.from(event.dataTransfer?.types || []).includes('Files'); }
window.addEventListener('dragover', event => { if (fileDrag(event)) event.preventDefault(); });
window.addEventListener('drop', event => {
  if (!fileDrag(event)) return;
  event.preventDefault();
  if (document.querySelector('dialog[open]')) return;
  if ([...event.dataTransfer.items].some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
    message('请点击「导入文件夹」选择目录，可预览和筛选各版本。', true);
    return;
  }
  enqueueFiles([...event.dataTransfer.files]);
});
picker.addEventListener('change', () => {
  enqueueFiles([...picker.files]);
  picker.value = '';
  picker.multiple = true;
});
picker.addEventListener('cancel', () => {
  relinking = undefined;
  picker.multiple = true;
});

const readerTranslation = makeReaderTranslation({
  document: () => opened, page: () => state.page, view: () => state.view,
  enabled: () => preferences.translate,
  target: () => preferences.translationTarget || 'zh-CN',
  enable: () => {
    if (!preferences.translate) {
      const location = captureReaderLocation();
      updateSettings({ translate: true });
      void movePage(state.page, { sentence: state.chosen, location });
    }
  },
  available: () => typeof bridge?.translate === 'function',
  deferAutomatic: targetLanguage => wholeTranslationOwnsPage(state.active, state.page, targetLanguage),
  request: requestTranslation, errorText,
  reason: (value, anchor) => dialogs.translationFailure(value, anchor), settings: () => dialogs.settings('translation'),
  showTranslations: (source, record, anchor) => dialogs.pageTranslations(source, record, anchor),
  holdPosition: page => continuousText?.holdViewport(page),
  preserveReflow: preserveReflowDuring,
});

async function applyTranslationSettings(values) {
  if (values.translate === preferences.translate && values.translationTarget === preferences.translationTarget) return;
  const doc = opened;
  const { page, view } = state;
  const surface = state.screen === 'reader' && view !== 'original' ? document.getElementById('reading-stage') : null;
  const current = () => surface?.isConnected && opened === doc && state.page === page && state.view === view;
  const location = surface && !surface.hasAttribute('aria-busy') ? captureReaderLocation(surface) : null;
  if (Number.isInteger(location?.anchor?.translation)) {
    const { anchor } = location;
    const spoken = renderedText.get(readerTextPage(location.page))?.spoken;
    const sentence = spoken?.findLastIndex(part => part.start < anchor.translation) ?? -1;
    const part = spoken?.[sentence];
    if (part) {
      // The old translation may disappear. Keep its last source character in view.
      location.anchor = { page: location.page, sentence,
        offset: Math.min(part.end, anchor.translation) - part.start - 1,
        y: Math.max(0, anchor.y), articleY: anchor.articleY };
    }
  }
  updateSettings(values);
  if (!current()) return;

  const saved = location?.page === page ? location : undefined;
  const ticket = renderGeneration + 1;
  if (!await paintPage({ location: saved }) || ticket !== renderGeneration || !current() || !saved?.anchor) return;
  const restored = continuousText ? continuousText.restoreAnchor(saved.anchor)
    : restoreReflowAnchor(surface, readerTextPage(page), saved.anchor);
  rememberReflowViewport(surface, { refresh: true, anchor: restored ? saved.anchor : undefined });
}

function changeReaderZoom(zoom, pointer) {
  const body = document.getElementById('reading-stage');
  const fixedText = state.view === 'layout';
  const right = body?.querySelector('.comparison-text-surface');
  const readingPointer = readerPointerWithin(pointer, pdfViewport(body), right);
  const pointsToRight = readingPointer && right?.contains(readingPointer.target);
  const anchor = fixedText ? undefined : capturePdfAnchor(body, pointsToRight ? undefined : readingPointer);
  const textSheetAnchor = fixedText ? captureTextSheetAnchor(body, readingPointer) :
    pointsToRight ? captureTextSheetAnchor(right, readingPointer) : undefined;
  if (fixedText) standaloneFitWidth = undefined;
  updateSettings({ zoom });
  void paintPage({ anchor, textSheetAnchor, reuseTextSheet: fixedText, preserveComparisonText: true });
}

const readerActions = {
  window: bridge ? windowAction : undefined,
  shelf: () => void returnToShelf(),
  surface: () => state.screen === 'reader' ? void returnToShelf(true) : void showReader(true, true),
  view: async value => {
    const previous = state.view;
    const body = document.getElementById('reading-stage');
    const viewPoint = captureViewPoint(body, previous);
    const transition = { doc: opened, page: state.page, view: value, point: viewPoint, pending: true };
    if (body) viewPositions.set(body, transition);
    const leavingCompare = previous === 'compare' && value === 'layout';
    const refocusing = leavingCompare && document.activeElement?.id === 'exit-compare';
    const positionSource = previous === 'compare' ? body?.querySelector('.comparison-text-surface') : previous === 'layout' ? body : null;
    const textSheetAnchor = !viewPoint && keepsPageLayout(value) ? captureTextSheetAnchor(positionSource, undefined, body) : undefined;
    const sheet = leavingCompare && body?.dataset.renderedPage === String(state.page) && positionSource?.querySelector('.positioned-text-sheet');
    const retainedSize = sheet ? {
      width: parseFloat(sheet.style.getPropertyValue('--source-page-width')),
      height: parseFloat(sheet.style.getPropertyValue('--source-page-height')),
    } : undefined;
    standaloneFitWidth = leavingCompare && preferences.zoom === 0 && body
      ? retainedSize?.width ?? comparisonFitWidth(body) : undefined;
    if (value === 'original') cancelReaderTranslations();
    if (value !== 'text') closeContinuousText();
    state.view = value;
    const root = application.querySelector('.reader-root');
    if (!root) return;
    root.dataset.view = value;
    root.querySelector('#reader-view').value = value;
    const copyButton = root.querySelector('#copy-spatial-page');
    if (copyButton) copyButton.hidden = !keepsPageLayout(value);
    updateSettings({ view: value });
    if (leavingCompare && !sheet && body?.classList.contains('has-comparison')) {
      const currentRight = positionSource?.dataset.sourcePage === String(state.page) && positionSource.firstElementChild;
      body.classList.remove('has-comparison');
      body.replaceChildren(currentRight || node('p', { role: 'status' }, `正在准备第 ${state.page} 页正文…`));
    }
    const painting = paintPage({ viewPoint, locate: !keepsPageLayout(value), textSheetAnchor, retainedSize, reuseTextSheet: leavingCompare });
    if (refocusing && state.view === value && body?.isConnected) body.focus({ preventScroll: true });
    const rendered = await painting;
    if (body && viewPositions.get(body) === transition) {
      if (rendered && viewPoint) {
        transition.pending = false;
        transition.leaf = viewLeaf(body);
        transition.stamp = paneStamp(body);
      } else viewPositions.delete(body);
      if (rendered) revealChangedView(body, previous, value);
    }
  },
  zoom: changeReaderZoom,
  copySpatial: async () => {
    try {
      const article = readerTextPage(state.page);
      const sheet = article?.querySelector('.positioned-text-sheet');
      const text = sheet ? positionedPlainText(sheet) : renderedText.get(article)?.text ?? '';
      if (!text.trim()) { message('本页还没有可复制的同版文字。'); return; }
      if (bridge) await bridge.copyText(text);
      else await navigator.clipboard.writeText(text);
      message('已复制本页文字。', true);
    } catch (error) { message(errorText(error)); }
  },
  outline: () => void readerPanels?.toggleNavigation(),
  search: () => readerPanels?.toggleFind(),
  notes: () => notebook.open(state.active?.id),
  appearance: () => void readerPanels?.toggleAppearance(),
  tools: event => dialogs.tools(event.currentTarget),
  viewTranslation: readerTranslation.view,
  retryTranslation: readerTranslation.retry,
  translationFailure: readerTranslation.reason,
  translationSettings: readerTranslation.settings,
  wholeTranslationFailure: event => {
    const error = wholeTranslationProgress(state.active)?.error;
    if (error) dialogs.translationFailure(error, event?.currentTarget);
  },
  wholeTranslationAhead: id => wholeTranslation.waitingAhead(id),
  toggleWholeTranslation,
  cancelWholeTranslation: () => {
    if (!state.active?.translationJob) return;
    void wholeTranslation.cancel(state.active.id).catch(error => message(errorText(error)));
  },
  previousLocation: () => {
    const location = state.history.pop();
    if (location) {
      audioFollow = false;
      void movePage(location.page, { record: false, sentence: location.sentence, locate: true, location });
    }
  },
  page: page => { audioFollow = false; void movePage(page); },
  pageBy: offset => { audioFollow = false; void movePage(state.page + offset); },
  returnToPlayback: event => {
    audioFollow = true;
    const position = playback.state;
    if (event?.currentTarget === document.activeElement) {
      document.getElementById('reading-stage')?.focus({ preventScroll: true });
    }
    void movePage(position.page, { sentence: position.sentence, locate: true });
  },
  playbackFailure: event => {
    const value = playback?.state;
    if (value?.failure) dialogs.playbackFailure(errorText(value.failure), playbackFailureLocation(value), event.currentTarget);
  },
  toggle: () => {
    audioFollow = true;
    const value = playback.state;
    if (value.failure) void playback.seek(value.page, value.sentence, { playing: true, explicit: true });
    else if (value.status === 'loading') playback.stop();
    else playback.toggle(state.page);
  },
  previewProgress: value => {
    const range = document.getElementById('play-progress');
    if (!opened || !range) return;
    const scale = createProgressScale(opened.pageCount);
    const page = scale.pageAt(value);
    const location = `第 ${page} / ${opened.pageCount} 页`;
    const percent = scale.percent(value);
    progressPreview = { range, revision: ++progressRevision, committed: false };
    range.setAttribute('aria-valuetext', `松开跳转到${location}，${percent}`);
    // The pointer already has a live page cue. Keep the book's current
    // position readable until commit. Keyboard and fallback keep the label.
    if (range.parentElement.matches('[data-astra-seek-grabbed]:has(.seek-preview)')) return;
    range.closest('.reader-footer').setAttribute('data-position-preview', '');
    document.getElementById('audio-position').replaceChildren(
      node('span', { class: 'position-preview-prompt' }, '松开跳转到'),
      node('span', { class: 'position-preview-unit' }, '第 '), `${page} / ${opened.pageCount}`,
      node('span', { class: 'position-preview-unit' }, ' 页'),
      node('span', { class: 'position-percent' }, ` · ${percent}`));
  },
  cancelProgress: cancelProgressPreview,
  seekBook: async value => {
    const revision = progressPreview?.revision ?? ++progressRevision;
    if (progressPreview?.revision === revision) progressPreview.committed = true;
    if (!opened || !playback) { finishProgressPreview(revision); return; }
    const page = createProgressScale(opened.pageCount).pageAt(value);
    const active = playback;
    const position = listeningPosition(active.state);
    try {
      if (page === (position?.page ?? state.page)) { syncBookProgress(); return; }
      // Do not follow the old audio position while the requested page is rendering.
      audioFollow = false;
      await movePage(page);
      if (active === playback && state.page === page) {
        const playing = ['playing', 'loading'].includes(active.state.status);
        audioFollow = playing;
        await active.seek(page, 0, { playing });
      }
    } finally {
      finishProgressPreview(revision);
    }
  },
  stop: () => playback.stop(),
  sentence: offset => {
    audioFollow = true;
    void playback.stepSentence(offset);
  },
  bookmark: () => void addBookmark(),
  voice: () => dialogs.voice(),
  rate: rate => updateSettings({ rate: Number(rate) }),
  playback: event => dialogs.playback(event.currentTarget),
};

const commitBookmark = createBookmarkWriter(async ({ doc, bookmark }) => {
  if (doc !== opened) return false;
  let added = false;
  await editBook(book => {
    const previous = Array.isArray(book.bookmarks) ? book.bookmarks : [];
    const bookmarks = appendUniqueBookmark(previous, bookmark);
    added = bookmarks !== previous;
    return { bookmarks };
  });
  return added;
});

let bookmarkReturnTimer;
function clearBookmarkReturn() {
  clearTimeout(bookmarkReturnTimer);
  document.querySelector('[data-bookmark-return]')?.removeAttribute('data-bookmark-return');
}

function showBookmarkReturn(page, sentence) {
  if (opened?.kind !== 'text' || state.view !== 'text' || page !== state.page) return;
  const el = readerSentenceElement(readerTextPage(page), sentence);
  if (!el) return;
  clearBookmarkReturn();
  el.setAttribute('data-bookmark-return', '');
  bookmarkReturnTimer = setTimeout(() => el.removeAttribute('data-bookmark-return'), 1600);
}

let bookmarkNoticeTimer;
function clearBookmarkNotice() {
  clearTimeout(bookmarkNoticeTimer);
  document.getElementById('bookmark-feedback')?.replaceChildren();
}

function syncBookmarkButton() {
  const button = document.getElementById('add-bookmark');
  if (!button) return;
  const count = state.active?.bookmarks?.filter(mark => mark.page === state.page).length ?? 0;
  button.toggleAttribute('data-marked', count > 0);
  const details = count ? `本页已有 ${count} 个书签` : '';
  button.title = details ? `添加书签 · ${details}` : '添加书签';
  if (details) button.setAttribute('aria-description', details);
  else button.removeAttribute('aria-description');
}

function showBookmarkNotice(added, page, sentence) {
  const status = document.getElementById('bookmark-feedback');
  if (!status || state.page !== page) return;
  clearTimeout(bookmarkNoticeTimer);
  status.dataset.sentence = sentence;
  const caption = added ? '已添加书签' : '此位置已有书签';
  status.replaceChildren(node('span', { class: added ? 'bookmark-added' : 'bookmark-existing' }, caption));
  bookmarkNoticeTimer = setTimeout(() => status.replaceChildren(), 2200);
}

// A scrolled text page can still have its opening sentence selected internally.
// Keep explicit selections, and otherwise fall back to the line actually on screen.
function bookmarkTarget(cachedAnchor) {
  const selection = selectedReaderText();
  const selected = sentenceTarget(selection?.element, selection?.offset);
  if (selected) return { page: selected.page, sentence: selected.index };
  const target = { page: state.page, sentence: state.chosen };
  const stage = document.getElementById('reading-stage');
  if (state.view !== 'text' || opened?.kind !== 'text' || !stage || stage.hasAttribute('aria-busy')) return target;
  const article = readerTextPage(target.page);
  if (!article) return target;
  const bounds = readerSentenceElement(article, target.sentence)?.getBoundingClientRect();
  const viewport = stage.getBoundingClientRect();
  const anchor = cachedAnchor?.page === target.page ? cachedAnchor : captureReflowAnchor(stage, article);
  if (!Number.isInteger(anchor?.sentence)) return target;
  if (bounds?.bottom > viewport.top && bounds.top < viewport.bottom && target.sentence !== anchor.sentence) return target;
  return { page: target.page, sentence: anchor.sentence,
    line: { offset: anchor.offset, y: anchor.y, typeSize: preferences.typeSize } };
}

async function addBookmark() {
  const doc = opened;
  if (!doc) return;
  const { page, sentence, line } = bookmarkTarget();
  const image = await doc.imagePageKind?.(page);
  if (doc !== opened) return;
  const source = image ? '' : await textAt(page);
  const part = sentences(source)[sentence];
  const visible = line?.offset && part ? source.slice(part.start + line.offset, part.end).trim() : '';
  const text = visible.length >= 6 ? '…' + visible : part?.text || '';
  if (doc !== opened) return;
  const bookmark = { id: crypto.randomUUID(), page, segment: sentence, label: text.slice(0, 50) || `第 ${page} 页`,
    ...(line ? { line } : {}) };
  const added = await commitBookmark({ doc, bookmark });
  if (doc !== opened) return;
  readerPanels?.drawNavigation();
  syncBookmarkButton();
  showBookmarkNotice(added, page, sentence);
}

function keepPlaybackVisible(stage) {
  const position = playback?.state;
  if (!stage.isConnected || !preferences.follow || !audioFollow
    || position?.page !== state.page || !['playing', 'loading'].includes(position.status)) return;

  const sentence = readerSentenceElement(readerTextPage(position.page), position.sentence);
  if (!sentence) return;
  const viewport = readerViewportAt(stage, sentence).getBoundingClientRect();
  const range = rangeForPositionedOffsets(sentence, positionedSentenceOffsets(sentence, position.sentence));
  const bounds = (range || sentence).getBoundingClientRect();
  if (bounds.top < viewport.bottom && bounds.bottom > viewport.top &&
      bounds.left < viewport.right && bounds.right > viewport.left) return;

  if (range) revealReaderSentence(sentence, position.sentence);
  else sentence.scrollIntoView({ block: 'center', inline: 'nearest' });
  continuousText?.holdViewport(position.page);
}

function clearReflowSnapshot() {
  reflowResizeObserver.disconnect();
  if (reflowSnapshotFrame !== undefined) cancelAnimationFrame(reflowSnapshotFrame);
  reflowSnapshotFrame = undefined;
  reflowViewport = undefined;
}

function queueReflowSnapshot(surface) {
  if (reflowSnapshotFrame !== undefined) return;
  reflowSnapshotFrame = requestAnimationFrame(() => {
    reflowSnapshotFrame = undefined;
    rememberReflowViewport(surface);
  });
}

function displayedReflow(surface) {
  if (!surface?.isConnected || state.screen !== 'reader' || state.view !== 'text' || surface.hasAttribute('aria-busy')) return null;
  const article = readerTextPage(state.page);
  return article && surface.contains(article) ? article : null;
}

function currentOutlinePosition() {
  if (opened?.kind !== 'text' || state.view !== 'text') return;
  const { anchor, article } = reflowViewport ?? {};
  if (!anchor || anchor.page !== state.page) return;
  const reading = renderedText.get(article);
  if (anchor.edge === 'start') return 0;
  if (anchor.edge === 'end') return reading?.text.length;
  const start = reading?.spoken[anchor.sentence]?.start;
  if (start !== undefined) return start + (anchor.offset ?? 0);
}

function rememberReflowViewport(surface, { refresh = false, anchor } = {}) {
  const article = displayedReflow(surface);
  if (!article) return;
  const { clientWidth: width, clientHeight: height, scrollTop } = surface;
  const previous = reflowViewport;
  if (!refresh && previous?.surface === surface && previous.doc === opened && previous.article === article) {
    // An automatic scroll from the new layout must not overwrite the old reading position.
    if (width !== previous.width || height !== previous.height || scrollTop === previous.scrollTop) return;
  }
  const location = anchor ?? (continuousText ? continuousText.captureAnchor()
    : captureReflowAnchor(surface, article, { pinEdges: true }));
  if (location) {
    reflowViewport = { surface, doc: opened, article, continuous: continuousText,
      width, height, scrollTop, anchor: location, searchHit: visibleReaderMatch(surface) };
    const feedback = document.getElementById('bookmark-feedback');
    if (feedback?.firstChild && bookmarkTarget(location).sentence !== Number(feedback.dataset.sentence)) clearBookmarkNotice();
    readerPanels?.syncOutlinePosition();
  }
}

function preserveReflowDuring(surface, update) {
  const article = displayedReflow(surface);
  if (!article) return false;
  const anchor = continuousText?.captureAnchor() ?? captureReflowAnchor(surface, article, { pinEdges: true });
  update();
  const restored = anchor && (continuousText ? continuousText.restoreAnchor(anchor)
    : restoreReflowAnchor(surface, article, anchor));
  rememberReflowViewport(surface, { refresh: true, anchor: restored ? anchor : undefined });
  return true;
}

function syncPageHeight(surface, height) {
  const property = '--astra-a-page-height';
  const next = height + 'px';
  if (surface.style.getPropertyValue(property) === next) return;
  const update = () => surface.style.setProperty(property, next);
  // A status bar can resize the viewport just after navigation records the
  // new page. Keep its first line still while the preceding cover resizes.
  const prior = reflowViewport;
  if (prior?.surface === surface && prior.height === surface.clientHeight &&
      prior.width === surface.clientWidth && prior.article?.dataset.sourcePage === String(state.page) &&
      surface.querySelector('.epub-cover-page, .epub-title-leaf') &&
      preserveReflowDuring(surface, update)) return;
  update();
}

function restoreReflowAfterResize(surface) {
  const article = displayedReflow(surface);
  if (!article) return;
  const previous = reflowViewport;
  const valid = previous?.surface === surface && previous.doc === opened && previous.continuous === continuousText
    && (continuousText || previous.article === article);
  if (valid && previous.width === surface.clientWidth && previous.height === surface.clientHeight) return;
  if (valid && restoreReaderMatch(surface, previous.searchHit)) {
    rememberReflowViewport(surface, { refresh: true });
    return;
  }
  const restored = valid && (continuousText ? continuousText.restoreAnchor(previous.anchor)
    : restoreReflowAnchor(surface, article, previous.anchor));
  const top = surface.scrollTop;
  keepPlaybackVisible(surface);
  rememberReflowViewport(surface, { refresh: true, anchor: restored && top === surface.scrollTop ? previous.anchor : undefined });
}

function refitOriginal() {
  if (state.screen !== 'reader') return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    resizeTimer = undefined;
    const body = document.getElementById('reading-stage');
    if (!body) return;
    if (body.hasAttribute('aria-busy')) {
      refitPending = true;
      return;
    }
    if (state.view === 'text' && !body.querySelector(`.reader-image-page[data-source-page="${state.page}"]`)) {
      keepPlaybackVisible(body);
      return;
    }
    const fixedText = state.view === 'layout' || state.view === 'text';
    // Opening or closing the outline changes fit width. At the very start
    // keep the title in view instead of rescaling around the old midpoint.
    const atStart = state.view === 'compare' && preferences.zoom === 0 && pdfViewport(body)?.scrollTop <= .5;
    const anchor = fixedText || atStart ? undefined : capturePdfAnchor(body);
    const original = originalHorizontalLocation;
    if (anchor && state.view === 'original' && original?.doc === opened
      && original.page === state.page && original.zoom === preferences.zoom) anchor.pageX = original.pageX;
    void paintPage({ anchor, textSheetAnchor: fixedText ? captureTextSheetAnchor(body) : undefined,
      reuseTextSheet: fixedText, preserveComparisonText: true }).then(rendered => {
      if (rendered) keepPlaybackVisible(body);
    });
  }, 130);
}
window.addEventListener('resize', () => {
  readerPanels?.sync();
  restoreReflowAfterResize(document.getElementById('reading-stage'));
  refitOriginal();
});

function nextReaderEdge(direction) {
  if (!continuousText) return state.page + direction;
  continuousText.requestNeighbors();
  return continuousText.unavailableAtEdge(direction);
}

function onWheel(event) {
  if (!(event.target instanceof Element)) return;
  const body = event.target.closest('.reading-stage');
  if (!body || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  if (event.ctrlKey && state.view === 'text') {
    event.preventDefault();
    if (body.querySelector(`.reader-image-page[data-source-page="${state.page}"]`)) return;
    const now = performance.now();
    if (now - zoomTime < 65) return;
    zoomTime = now;
    updateSettings({ typeSize: Math.min(32, Math.max(14, preferences.typeSize - Math.sign(event.deltaY))) });
    return;
  }
  if (event.ctrlKey) {
    event.preventDefault();
    const values = [.5, .75, 1, 1.25, 1.5, 2, 3];
    const now = performance.now();
    if (now - zoomTime < 65) return;
    zoomTime = now;
    const index = values.indexOf(preferences.zoom || 1);
    const zoom = values[Math.max(0, Math.min(values.length - 1, index - Math.sign(event.deltaY)))];
    const selector = document.querySelector('.page-end-tools select');
    if (selector) selector.value = zoom;
    changeReaderZoom(zoom, event);
    return;
  }
  if (!preferences.continuous || !opened) return;
  const direction = Math.sign(event.deltaY);
  const viewport = readerViewportAt(body, event.target);
  if (body.getAttribute('aria-busy') === 'true' && (state.view !== 'compare' || !viewport.classList.contains('pdf-surface') ||
      viewport.dataset.sourcePage !== String(state.page))) return;
  if (viewport.getAttribute('aria-busy') === 'true') return;
  const edge = direction > 0 ? viewport.scrollTop + viewport.clientHeight + 3 >= viewport.scrollHeight : viewport.scrollTop <= 2;
  if (!edge) { wheelTravel = 0; return; }
  const next = nextReaderEdge(direction);
  if (!next || next < 1 || next > opened.pageCount || performance.now() - edgeTime < 350) return;
  wheelTravel = direction === lastWheelDirection ? wheelTravel + Math.abs(event.deltaY) : Math.abs(event.deltaY);
  lastWheelDirection = direction;
  if (wheelTravel < 55) return;
  event.preventDefault();
  edgeTime = performance.now();
  wheelTravel = 0;
  audioFollow = false;
  void movePage(next, { bottom: direction < 0 });
}
application.addEventListener('wheel', onWheel, { passive: false });

window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]') ||
      event.target.closest?.('[popover], select:open')) return;
  const key = event.key.toLowerCase();
  const control = event.ctrlKey || event.metaKey;
  if (control && event.shiftKey && key === 'f') { event.preventDefault(); librarySearch.open(state.term || undefined); return; }
  if (control && event.shiftKey && key === 'n') { event.preventDefault(); notebook.open(state.screen === 'reader' ? state.active?.id : undefined); return; }
  if (control && event.altKey && key === 'n' && state.screen === 'reader') { event.preventDefault(); notebook.capture(); return; }
  if (control && event.shiftKey && key === 'o') { event.preventDefault(); folderImport.open(); return; }
  if (control && event.shiftKey && key === 'e' && state.screen === 'reader') { event.preventDefault(); exportReadingText(); return; }
  if (key === 'escape' && state.search?.external) { state.search = null; syncSelection(); }
  if (control && key === 'o') { event.preventDefault(); picker.click(); return; }
  if (event.key === 'F11' && bridge) { event.preventDefault(); void windowAction('fullscreen'); return; }
  if (event.key === 'F1') { event.preventDefault(); dialogs.help(); return; }
  if (state.screen === 'reader') {
    if (isPageFocusShortcut(event)) {
      const field = document.getElementById('page-value');
      if (field) {
        event.preventDefault();
        field.focus({ preventScroll: true });
        field.select();
      }
      return;
    }
    if (control && key === 'f') { event.preventDefault(); readerPanels?.openFind(); return; }
    if (event.key === 'F4') { event.preventDefault(); readerActions.outline(); return; }
    if (event.key === 'Escape' && readerPanels?.escape()) { event.preventDefault(); return; }
  }
  if (state.screen === 'shelf' && control && key === 'f') {
    const search = document.getElementById('library-search');
    if (search) {
      event.preventDefault();
      search.focus({ preventScroll: true });
      if (!search.hasAttribute('data-composing')) search.select();
    }
    return;
  }
  if (state.screen === 'shelf' && event.target.matches?.('.title-button, .source-recovery') &&
      /^(Arrow(Left|Right|Down|Up)|Home|End)$/u.test(event.key)) {
    const grid = event.target.closest('.book-grid');
    if (!grid) return;
    const cards = [...grid.querySelectorAll('.book-card')];
    const columns = cards.findIndex(c => c.offsetTop !== cards[0].offsetTop);
    const at = cards.indexOf(event.target.closest('.book-card'));
    const next = shelfDestination(event, at, cards.length, columns < 0 ? cards.length : columns);
    if (next === undefined) return;
    event.preventDefault();
    if (next < 0) document.getElementById('library-search')?.focus();
    else {
      cards[next].querySelector('.title-button:enabled, .source-recovery')?.focus({ preventScroll: true });
      cards[next].scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    return;
  }
  if (!playback || event.target.closest?.('input, textarea, select')) return;
  if (state.screen === 'shelf') {
    if (control && key === ' ') { event.preventDefault(); readerActions.toggle(); }
    return;
  }
  const documentPage = documentShortcutPage(key, control, opened?.pageCount);
  if (documentPage) {
    event.preventDefault();
    audioFollow = false;
    void movePage(documentPage);
    return;
  }
  if (event.altKey && key === 'arrowleft') { event.preventDefault(); readerActions.previousLocation(); return; }
  const shortcuts = {
    ' ': readerActions.toggle, enter: () => dialogs.startHere(), d: readerActions.bookmark,
    arrowleft: () => readerActions.sentence(-1), arrowright: () => readerActions.sentence(1),
  };
  const paging = { pageup: -1, pagedown: 1 };
  if (control && shortcuts[key]) { event.preventDefault(); shortcuts[key](); }
  else if (!control && !event.altKey && paging[key]) {
    const direction = paging[key];
    const body = document.getElementById('reading-stage');
    if (!body) return;
    event.preventDefault();
    const viewport = readerViewportAt(body, event.target);
    const edge = direction > 0 ? viewport.scrollTop + viewport.clientHeight + 2 >= viewport.scrollHeight : viewport.scrollTop <= 2;
    if (edge) {
      audioFollow = false;
      const next = nextReaderEdge(direction);
      if (next) void movePage(next, { bottom: direction < 0 });
    } else viewport.scrollBy({ top: direction * viewport.clientHeight * .92 });
  }
});

// Library tools share the current book and the same revision-checked source reader.
async function updateLibraryBook(id, transform) {
  const updated = await database.edit(id, book => {
    if (book.protected) throw new Error('受保护书籍不保存这些更改。');
    return transform(book);
  }, { metadataOnly: true });
  if (!updated) throw new Error('这本书已从书架移除。');
  const metadata = { ...cleanShelfFields(updated), annotations: updated.annotations || [] };
  state.books = state.books.map(book => book.id === id ? { ...book, ...metadata } : book);
  if (state.active?.id === id) state.active = { ...state.active, ...metadata };
  if (state.screen === 'shelf' && state.shelfFilter.group === 'notes') renderShelfSearchResults();
  return updated;
}

const notifyTool = text => message(text, true);
const saveText = async (name, text) => {
  if (!bridge?.saveText) throw new Error('请在桌面版中导出文件。');
  return bridge.saveText(name, text);
};

function searchRevision(book, digest, config) {
  const { detector, scanLayout, orientation, omitFurniture } = config;
  return JSON.stringify([2, digest || [book.id, book.addedAt], detector, scanLayout, orientation,
    omitFurniture, book.fastIndex, ocrLayoutVersion]);
}

async function getLibraryRevision(book, signal) {
  const linked = book.source && await readLinkedBookSource(book.source);
  signal.throwIfAborted();
  return searchRevision(book, linked?.revision, preferences);
}

async function openLibrarySource(book, signal) {
  if (book.protected) throw new Error('受保护书籍不建立索引。');
  const config = { ...preferences };
  const [data, fresh] = await Promise.all([readBookData(book), database.getWithReviews(book.id)]);
  signal.throwIfAborted();
  if (!fresh || fresh.protected) throw new Error('书籍当前不可用。');
  const revision = searchRevision(fresh, data.revision, config);
  const digest = data.revision || await embeddedRevision(data.bytes);
  signal.throwIfAborted();
  const doc = await openDocument(book.fileName, data.range ?? data.bytes);
  try {
    signal.throwIfAborted();
    if (doc.protectedByPassword) throw new Error('受保护书籍不建立索引。');
    // Never launch an implicit full-library OCR run. Load the same saved recognition passes as the reader.
    const cache = doc.recognize && digest && await getPageSearchCache();
    const reading = cache && createAutomaticReading({ cache, bookId: book.id, revision: digest, pageCount: doc.pageCount });
    const passes = [{ ...config, verification: true }, config];
    if (config.detector !== 'windows') passes.push({ ...config, detector: 'windows' });
    if (fresh.fastIndex === true) passes.unshift({ ...config, detector: 'windows' });
    if (reading) await Promise.all(passes.map(pass => reading.load(pass)));
    signal.throwIfAborted();
    return { revision, pageCount: doc.pageCount, close: () => doc.close(),
      async readPage(page) {
        signal.throwIfAborted();
        const live = state.active?.id === book.id && opened && openedSourceRevisions.get(opened) === data.revision;
        const manual = reviewedPageText(live ? state.active : fresh, page);
        if (manual !== undefined) return manual;
        if (live) {
          const saved = savedReadingText(state.active, page);
          if (saved !== undefined) return saved;
        }
        if (reading) for (const pass of passes) {
          const saved = reading.get(page, pass);
          if (saved !== undefined) return saved;
        }
        const layout = await doc.layout(page, config);
        return layout.text;
      } };
  } catch (error) {
    await doc.close().catch(() => {});
    throw error;
  }
}

async function goToPassage(id, target, note = false) {
  try {
    if (state.active?.id !== id || state.screen !== 'reader') {
      if (!await openBook(id)) return false;
    }
    const doc = opened, page = validPage(target.page, doc.pageCount);
    const current = () => doc === opened && state.active?.id === id && state.screen === 'reader';
    audioFollow = false;
    if (state.view === 'original') await readerActions.view('text');
    if (!current()) return false;
    const text = await textAt(page);
    if (!current()) return false;
    const hit = jumpTarget(text, { ...target, page }, sentences(text));
    state.search = note ? null : hit;
    await movePage(page, { recordWithinPage: true, sentence: hit?.sentence || 0, locate: true, searchHit: state.search });
    if (!current()) return false;
    if (!hit && !note) notifyTool('已到达原页，正文可能已变更，请重建索引。');
    return true;
  } catch (error) { message(errorText(error)); return false; }
}

const notebook = createNotebook({ state, application, updateBook: updateLibraryBook,
  getReading: article => renderedText.get(article), goTo: (id, target) => goToPassage(id, target, true),
  notify: notifyTool, saveText });
const librarySearch = createLibrarySearch({ state, application, getRevision: getLibraryRevision,
  openSource: openLibrarySource, goTo: goToPassage, notify: notifyTool });
const folderImport = createFolderImport({ state, application, importBatch: enqueueFiles, notify: notifyTool,
  onFinish: async () => {
    resetShelfFilters();
    state.term = '';
    await refresh();
  } });

function exportReadingText() {
  const doc = opened;
  if (!doc || state.active?.protected) return notifyTool('受保护书籍不能导出正文。');
  openTextExport({ book: state.active, page: state.page, saveText, notify: notifyTool,
    canVerify: Boolean(verificationOptions()),
    capture: doc.capture && (async page => (await doc.capture(page, 1350)).image),
    async correct(page, text) {
      if (opened !== doc) throw new Error('书籍已切换。');
      return revisePage(page, state.active.id, latest => ({
        corrections: { ...latest.corrections, [page]: revisePageCorrection(latest.corrections?.[page], text) },
      }));
    },
    async read(page, scan, verify) {
      if (opened !== doc) throw new Error('书籍已切换。');
      const layout = await readLayout(page, { scan, verify, recognitionPriority: ocrPriority.scan });
      if (opened !== doc) throw new Error('书籍已切换。');
      if (layout.recognitionFailed) throw new Error('识别失败');
      return { text: layout.text, pass: layout.readingPass, reviewed: reviewedPageText(state.active, page) !== undefined,
        recognized: savedReadingText(state.active, page) !== undefined };
    } });
}

const dialogs = makeDialogs({
  state, prefs: () => preferences, bridge, voice,
  notify: message, settings: updateSettings, applyTranslationSettings,
  librarySearch: query => librarySearch.open(query),
  notes: id => notebook.open(id),
  organize: async (id, changes) => {
    await updateLibraryBook(id, () => cleanShelfFields(changes));
    if (state.screen === 'shelf') renderShelf();
  },
  exportReadingText, toggleWholeTranslation,
  prepareVoice: voiceId => playback?.prepareVoice(voiceId),
  cancelVoicePreparation: () => playback?.cancelVoicePreparation(),
  narrationStatus: () => playback?.state.status,
  textAt, layoutAt: readLayout, editBook, refresh, paintPage, revisePage,
  automaticText: page => automaticReading.get(opened)?.get(page, recognitionOptions()),
  translateCurrent: async () => {
    const before = opened;
    const page = state.page;
    const image = await before?.imagePageKind?.(page);
    if (opened !== before || state.page !== page) return null;
    if (image) {
      message('本页以原图显示，无需翻译。');
      return null;
    }
    const source = await textAt(page);
    if (opened !== before || state.page !== page) return null;
    return readerTranslation.translateCurrent(before, page, source);
  },
  imageAt: async page => opened?.capture ? (await opened.capture(page, 850)).image : '',
  selectedPage: () => state.page,
  move: async (page, options) => {
    audioFollow = false;
    if (options?.sourceAnchor) {
      const doc = opened;
      const sentence = await legacySentence(page, options.sourceAnchor, options.sentence);
      if (opened !== doc) return;
      return movePage(page, { ...options, sentence });
    }
    return movePage(page, options);
  },
  startHere,
  outline: bookOutline, saveManualOutline: async entries => {
    await editBook({ manualOutline: entries });
    readerPanels?.drawNavigation();
  },
  previousLocation: readerActions.previousLocation,
  sleep: value => playback?.sleep(value), sleepRemaining: () => playback?.sleepRemaining || 0,
  sleepMinutes: () => playback?.sleepMinutes || 0,
  stop: () => playback?.stop(),
  addBookmark,
  relink: chooseBookSource,
  remove: async book => {
    await wholeTranslation.cancel(book.id);
    if (book.id === state.active?.id) {
      await closeReading();
      state.active = null;
    }
    const removed = await database.remove(book.id);
    if (!removed) return;
    await purgePageSearch(book.id);
    state.message = { text: '已从书架移除。可撤销这次移除。', revert: async () => {
      await database.add(removed.book, removed.bytes);
      state.message = null;
      await refresh();
    }};
    await refresh();
  },
  prepareBackup: async () => {
    if (openingBook || importBusy || foregroundRecognition || pendingScans.size || readerIndex?.controller) {
      throw new Error('书籍正在加载或识别，请等待完成后再操作备份。');
    }
    playback?.stop();
    await voice.cancel();
    await appearanceWriter.flush();
  },
  export: async () => { await saveListeningTime(); return database.exportMetadata(preferences); },
  importBackup: accessRestore,
  recognitionBusy: () => Boolean(foregroundRecognition),
  cancelRecognition,
  recognize: async (engine, options = {}) => {
    const doc = opened;
    const at = state.page;
    const id = state.active?.id;
    if (!doc?.recognize || !bridge) throw new Error('当前文档没有可识别的 PDF 原页。');
    cancelRecognition();
    for (const scan of pendingScans.values()) if (scan.page === at) scan.controller.abort();
    const controller = new AbortController();
    foregroundRecognition = controller;
    recognitionChanged();
    try {
      const { signal } = controller;
      const recognition = await doc.recognize(at, {
        recognize: recognizeWithPriority(ocrPriority.current), localStatus: bridge.localStatus, visualReview: options.imageReview,
        layout: preferences.scanLayout, signal,
      }, engine, options.language || 'auto');
      signal.throwIfAborted();
      if (opened !== doc || state.page !== at) throw new Error('文档已切换。');
      const previous = state.active.reviewedPages?.[at];
      const review = { ...carryOcrCorrectionHistory(recognition.review, previous), availability: recognition.availability, engine: recognition.usedEngine };
      await revisePage(at, id, book => {
        signal.throwIfAborted();
        const corrections = { ...book.corrections };
        if (corrections[at]) corrections[at] = { ...corrections[at], active: false };
        return { corrections, reviewedPages: { ...book.reviewedPages, [at]: review } };
      });
      return review;
    } finally {
      if (foregroundRecognition === controller) {
        foregroundRecognition = undefined;
        recognitionChanged();
      }
    }
  },
});

async function accessRestore(records) {
  if (records.format !== 'nova') return;
  const updated = await voicePreferences({ ...preferences, ...importedPreferences(records.settings) }, voice.localVoices());
  await database.importNova(records.books, updated);
  preferences = updated;
  syncVoiceLabel();
  await refresh();
}

async function voicePreferences(settings, localVoices) {
  const { voice } = settings;
  // Match the legacy saved ID on startup and when restoring a backup.
  if (settings.engine === 'local' && typeof voice === 'string' && /^local:[a-z]{3}-[a-z]{2}-[a-z]{4}$/u.test(voice) &&
      await textFingerprint(voice) === 'dfaf47434574fe00ad2ed5ee028092a603fcdb441c35cad82764df1c867b5b9e') {
    return { ...settings, voice: localReferenceVoice };
  }
  const status = settings.engine === 'azure' && !settings.voice ? await bridge?.voiceStatus?.().catch(() => null) : null;
  return migrateRetiredVoice(settings, localVoices, status?.voice);
}

function importedPreferences(stored) {
  if (!stored) return {};
  if (Object.hasOwn(stored, 'theme')) stored = { ...stored, theme: supportedPaper(stored.theme) };
  if (Object.hasOwn(stored, 'omitFurniture') || typeof stored.trimMargins !== 'boolean') return stored;
  return { ...stored, omitFurniture: stored.trimMargins };
}

try {
  database = await openLibrary();
  if (!await database.setting('recoveryComplete')) {
    const candidate = await bridge?.recoverOnStartup();
    if (candidate) await database.installRecovered(candidate.books.map(book => recoveredBook(book)),
      importedPreferences(candidate.settings), candidate.archiveSha256);
  }
  const booksReady = loadShelf();
  void booksReady.catch(() => {});
  const [stored, localVoices] = await Promise.all([database.setting('appearance'), voice.localCatalog()]);
  const defaultLocal = preferredMandarinNarrator(localVoices);
  const loaded = { ...defaults, ...importedPreferences(stored),
    ...(!stored?.engine && defaultLocal ? { engine: 'local', voice: defaultLocal } : {}) };
  const enableTranslation = stored && stored.translationAutoEnableVersion !== 1;
  if (enableTranslation) {
    loaded.translate = true;
    loaded.translationAutoEnableVersion = 1;
  }
  preferences = await voicePreferences(loaded, localVoices);
  if (preferences !== loaded || enableTranslation) void database.saveSetting('appearance', preferences).catch(() => {});
  // Only prepare the selected local voice when a book is opened.
  bridge?.onWindowState(showWindowState);
  if (bridge) showWindowState(await bridge.windowState().catch(() => null));
  window.addEventListener('pagehide', () => {
    librarySearch.destroy(); notebook.destroy(); folderImport.destroy();
    wholeTranslation.close(); void saveListeningTime();
  });
  applyShelf(await booksReady);
  void wholeTranslation.restore().catch(error => message(errorText(error)));
  bridge?.onLaunchFiles(openLaunchFiles);
  openLaunchFiles();
  void voice.catalog().then(() => {
    if (state.screen === 'shelf') message(availableVoiceStatus());
    syncVoiceLabel();
  });
  application.removeAttribute('aria-busy');
  await bridge?.recoveryReady();
} catch (error) {
  stopShelfScrollEdges?.();
  application.replaceChildren(node('p', { role: 'alert' }, '无法打开书架。' + errorText(error)));
  await bridge?.recoveryFailed().catch(() => {});
}
