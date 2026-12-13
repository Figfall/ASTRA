import { analyzePage, detectRepeatedFurniture, detectVectorTables, preparePdfFurniturePage, preparePdfTranslationPage,
  supplementalTextRegions, viewportBounds } from './layout.mjs';
import { normalizePdfTextItems } from './ocr-review.mjs';
import { acquireOcrEvidence, renderPdfOcrCrop } from './ocr-acquisition.mjs';
import { mapPdfGlyphs, measureEmbeddedPdfGlyphs, pdfReadingItems } from './pdf-glyphs.mjs';
import { boundedPdfPages, cachedPdfValue } from './pdf-page-resources.mjs';
import { detectScannedPdf } from './scan-profile.mjs';
import { createPdfRange } from './pdf-range.mjs';
import { pdfPagePositions } from './pdf-page-positions.mjs';
import { classifyPdfImagePage, profilePdfImage } from './pdf-image-pages.mjs';
import { paginateText } from './text-pagination.mjs';
import { decodeText } from './text-decoding.mjs';
import { createPdfRenderQueue, waitForPdfRender } from './pdf-render.mjs';
import { assertSupportedDocumentName, documentFormat } from './document-formats.mjs';
import { openHtmlDocument, openMarkdownDocument } from './markup-document.mjs';
import { openDocxDocument, openEpubDocument } from './archive-documents.mjs';
import { openMobiPublication } from './mobi-document.mjs';
import { openFb2Document } from './fb2-document.mjs';
import { openOdtDocument } from './odt-document.mjs';
import { openRtfDocument } from './rtf-document.mjs';
import { cbzToPdf, imagesToPdf } from './cbz-document.mjs';
import { openDocDocument } from './doc-document.mjs';
import { djvuToPdf } from './djvu-document.mjs';
import { xpsToPdf } from './xps-document.mjs';

const assets = new URL('./vendor/pdfjs/', import.meta.url);
let pdfEngine;

function loadPdfEngine() {
  return pdfEngine ??= import('./vendor/pdfjs/build/pdf.mjs').then(engine => {
    engine.GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.mjs', assets).href;
    return engine;
  });
}

async function encodeScanPng(canvas) {
  const blob = typeof canvas.toBlob === 'function' && typeof FileReader === 'function'
    ? await new Promise(resolve => canvas.toBlob(resolve, 'image/png')) : null;
  if (!blob) return canvas.toDataURL('image/png');
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function textDocument(bytes) {
  const text = decodeText(bytes);
  if (!text.trim() || text.includes('\u0000')) throw new Error('文本文件没有可读取的内容。');
  const pages = paginateText(text);
  return {
    kind: 'text', pageCount: pages.length,
    async layout(pageNumber) {
      return { pageNumber, text: pages[pageNumber - 1] || '', blocks: [], spans: [], excluded: [] };
    },
    async outline() { return []; },
    async close() {},
  };
}

function readTitle(metadata) {
  const title = metadata?.info?.Title || metadata?.metadata?.get('dc:title');
  if (typeof title !== 'string' || title.length > 160) return '';
  const cleaned = title.trim();
  return /^(?:untitled|document|microsoft word|无标题|文档)\b/i.test(cleaned) ? '' : cleaned;
}

function pdfResource(name) { return new URL(name + '/', assets).href; }

async function openPdf(bytes, passwordPrompt, { takeOwnership = false } = {}) {
  const { getDocument, OPS, PDFDataRangeTransport } = await loadPdfEngine();
  let task, readFailure, closing;
  const close = () => closing ??= task.destroy();
  const source = typeof bytes?.read === 'function' ? bytes : undefined;
  const range = source && createPdfRange(PDFDataRangeTransport, source, error => {
    readFailure = error;
    void close().catch(() => {});
  });
  let input;
  if (range) {
    input = { range, rangeChunkSize: 256 * 1024, disableStream: true, disableAutoFetch: true };
  } else {
    // PDF.js can transfer the data to its worker. A caller's bytes must remain usable.
    const data = takeOwnership ? bytes : new Uint8Array(bytes instanceof Uint8Array ? bytes : bytes.slice(0));
    input = { data };
  }
  task = getDocument({
    ...input,
    cMapUrl: pdfResource('cmaps'), cMapPacked: true,
    standardFontDataUrl: pdfResource('standard_fonts'), wasmUrl: pdfResource('wasm'),
    isEvalSupported: false, enableXfa: false,
  });
  let protectedByPassword = false;
  if (passwordPrompt) {
    task.onPassword = (resume, code) => {
      protectedByPassword = true;
      Promise.resolve(passwordPrompt(code === 2)).then(value => {
        resume(typeof value === 'string' ? value : new Error('已取消打开加密 PDF。'));
      }, resume);
    };
  }
  let pdf;
  try { pdf = await task.promise; }
  catch (error) { await close().catch(() => {}); throw readFailure ?? error; }
  const pageLayouts = new Map();
  const furniturePages = new Map();
  const analysis = new Map();
  const indexInputs = new Map();
  const textInputs = new Map();
  const annotationInputs = new Map();
  const translationPages = new Map();
  const imagePageKinds = new Map();
  const getPage = boundedPdfPages(number => pdf.getPage(number));
  let scanProfile, documentOutline, sectionOpeners;
  const isScanned = () => scanProfile ??= detectScannedPdf(pdf.numPages, getPage, OPS);

  function nativeTextContent(number, page) {
    return cachedPdfValue(textInputs, number, () => Promise.resolve(page ?? getPage(number))
      .then(value => value.getTextContent({ includeMarkedContent: true })).catch(error => {
        textInputs.delete(number);
        throw error;
      }), 18);
  }

  async function samplePagePreview(number, width) {
    const preview = await capture(number, width, undefined, false);
    try { return profilePdfImage(preview.canvas); }
    finally { preview.canvas.width = 0; preview.canvas.height = 0; }
  }

  async function isSectionOpener(number) {
    const openers = await (sectionOpeners ??= outline().then(items => {
      const pages = new Set(), remaining = [...items];
      while (remaining.length) {
        const { page, children } = remaining.pop();
        if (Number.isInteger(page) && children.some(child => child.page > page && child.page <= page + 3)) pages.add(page);
        remaining.push(...children);
      }
      return pages;
    }).catch(() => new Set()));
    if (openers.has(number)) return true;
    if (number <= 1 || number >= pdf.numPages || typeof document === 'undefined') return false;

    // A silent white verso followed by prose also identifies an unbookmarked plate.
    const previous = await nativeTextContent(number - 1);
    if (previous.items.some(item => item?.str?.trim())) return false;
    const following = await nativeTextContent(number + 1);
    const letters = following.items.reduce((count, item) => count + (item?.str?.match(/[\p{L}\p{N}]/gu)?.length ?? 0), 0);
    if (letters < 40) return false;
    const blank = await samplePagePreview(number - 1, 96);
    return Boolean(blank && blank.paper >= 220 && blank.ink < .001 && blank.chroma < .025);
  }

  async function inspectPageImage(number, page, textContent, canvas) {
    const operators = await page.getOperatorList();
    const dominantRaster = supplementalTextRegions(operators, OPS, page.view, [], { dominantRasterOnly: true }).length > 0;
    const hasHiddenContent = dominantRaster || supplementalTextRegions(operators, OPS, page.view, textContent).length > 0;
    if (!hasHiddenContent && textContent.items.some(item => item?.str?.trim())) return { profile: null, hasHiddenContent, dominantRaster };
    const sample = source => {
      try { return profilePdfImage(source); }
      catch { return null; }
    };
    let profile = sample(canvas);
    if (!profile && dominantRaster) {
      const images = [];
      for (let index = 0; index < operators.fnArray.length; index++) {
        const operation = operators.fnArray[index];
        const args = operators.argsArray[index];
        if (operation === OPS.paintImageXObject) {
          const [id, width, height] = args ?? [];
          if (width < 240 || height < 240) continue;
          const objects = id?.startsWith('g_') ? page.commonObjs : page.objs;
          images.push(objects.has(id) ? objects.get(id) : null);
        } else if (operation === OPS.paintInlineImageXObject && args?.[0]?.width >= 240 && args[0].height >= 240) {
          images.push(args[0]);
        }
      }
      // A single decoded image avoids another PDF render. Mixed images must be sampled as painted.
      if (images.length === 1) profile = sample(images[0]);
    }
    if (!profile && (dominantRaster || number <= 5 || number >= pdf.numPages - 1) && typeof document !== 'undefined') {
      profile = await samplePagePreview(number, 160);
    }
    return { profile, hasHiddenContent, dominantRaster };
  }

  async function imagePageKind(number, { signal, canvas } = {}) {
    signal?.throwIfAborted();
    if (!Number.isInteger(number) || number < 1 || number > pdf.numPages) return null;
    const kind = await cachedPdfValue(imagePageKinds, number, async () => {
      const page = await getPage(number);
      const textContent = await nativeTextContent(number, page);
      return classifyPdfImagePage({
        number, pageCount: pdf.numPages, textContent, viewport: page.getViewport({ scale: 1 }),
        readVisual: () => inspectPageImage(number, page, textContent, canvas),
        isSectionOpener: () => isSectionOpener(number),
      });
    }, 128).catch(() => {
      imagePageKinds.delete(number);
      return null;
    });
    signal?.throwIfAborted();
    return kind;
  }

  async function surroundingReadingPages(number, read) {
    const start = Math.max(1, Math.min(number - 1, pdf.numPages - 2));
    const pages = await Promise.all([start, start + 1, start + 2].map(async page =>
      page !== number && await imagePageKind(page) ? null : read(page)));
    return pages.filter(Boolean);
  }

  function pageAnnotations(number) {
    return cachedPdfValue(annotationInputs, number, () => getPage(number)
      .then(page => page.getAnnotations()).catch(() => []), 18);
  }

  async function readPage(number) {
    const page = await getPage(number);
    const [textContent, operators] = await Promise.all([
      nativeTextContent(number, page),
      page.getOperatorList().catch(() => null),
    ]);
    const tableRegions = operators ? detectVectorTables(operators, OPS, page.view) : [];
    const imageRegions = supplementalTextRegions(operators, OPS, page.view, textContent);
    const layoutText = { ...textContent, items: await pdfReadingItems(page, textContent.items, operators, OPS) };
    return { page, textContent, layoutText, operators, tableRegions, imageRegions, needsImageOcr: imageRegions.length > 0, view: page.view };
  }
  function inputs(number) {
    return cachedPdfValue(indexInputs, number, () => readPage(number).catch(error => {
      indexInputs.delete(number);
      throw error;
    }), 18);
  }
  async function pageLayout(number, preference, includeFurniture = false) {
    const key = `${number}/${preference}/${includeFurniture}`;
    return cachedPdfValue(pageLayouts, key, () => {
      const result = Promise.all([inputs(number), pageAnnotations(number)]).then(([value, annotations]) => analyzePage(number, value.layoutText, {
        view: value.view, annotations, tableRegions: value.tableRegions, needsImageOcr: value.needsImageOcr,
        direction: preference, includeFurniture,
      }));
      result.catch(() => pageLayouts.delete(key));
      return result;
    }, 48);
  }

  async function outline() {
    return documentOutline ??= pdf.getOutline().then(items => {
      const namedPages = new Map();
      const indexedPages = new Map();

      function destinationPage(destination) {
        const reference = destination?.[0];
        if (Number.isInteger(reference)) return reference + 1;
        if (!Number.isInteger(reference?.num) || !Number.isInteger(reference?.gen)) return null;
        const key = `${reference.num}:${reference.gen}`;
        if (!indexedPages.has(key)) indexedPages.set(key, pdf.getPageIndex(reference).then(index => index + 1));
        return indexedPages.get(key);
      }

      function namedPage(name) {
        if (!namedPages.has(name)) namedPages.set(name, pdf.getDestination(name).then(destinationPage));
        return namedPages.get(name);
      }

      function include(entries) {
        return Promise.all(entries.map(async entry => {
          let page = null;
          try {
            page = await (typeof entry.dest === 'string' ? namedPage(entry.dest) : destinationPage(entry.dest));
          } catch {}
          return { title: entry.title, page, children: await include(entry.items || []) };
        }));
      }

      return include(items || []);
    });
  }

  function displayGeometry(page, width, zoom) {
    const nominal = page.getViewport({ scale: 1 });
    const rasterWidth = Math.ceil(nominal.width * Math.min(1100 / nominal.width, 1800 / nominal.height, 3));
    const displayWidth = zoom === 0 ? width : Math.round(rasterWidth * zoom);
    const scale = displayWidth / nominal.width;
    return { width: displayWidth, height: nominal.height * scale, scale };
  }

  async function displaySize(number, width, zoom = 0) {
    const { width: displayWidth, height } = displayGeometry(await getPage(number), width, zoom);
    return { width: displayWidth, height };
  }

  async function view(number, canvas, width, zoom = 0, signal) {
    signal?.throwIfAborted();
    const page = await getPage(number);
    signal?.throwIfAborted();
    const { width: displayWidth, height: displayHeight, scale } = displayGeometry(page, width, zoom);
    const density = Math.min(2, globalThis.devicePixelRatio || 1, Math.sqrt(24_000_000 / (displayWidth * displayHeight)));
    const viewport = page.getViewport({ scale: scale * density });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext('2d', { alpha: false });
    canvas.style.width = `${displayWidth}px`;
    canvas.style.height = `${displayHeight}px`;
    await waitForPdfRender(page.render({ canvas, canvasContext: context, viewport }), signal);
    return viewport;
  }

  async function cover() {
    const canvas = document.createElement('canvas');
    await view(1, canvas, 248, 0);
    return canvas.toDataURL('image/jpeg', 0.8);
  }

  function furniturePage(number, orientation) {
    const key = `${number}/${orientation}`;
    return cachedPdfValue(furniturePages, key, () => inputs(number).then(value => preparePdfFurniturePage(number, value.layoutText, {
      view: value.view, tableRegions: value.tableRegions, direction: orientation, needsImageOcr: value.needsImageOcr,
    })).catch(error => {
      furniturePages.delete(key);
      throw error;
    }), 12);
  }

  async function layout(number, { orientation = 'auto', omitFurniture = true } = {}) {
    const preference = orientation;
    if (!omitFurniture || pdf.numPages < 3) return pageLayout(number, preference, !omitFurniture);
    const key = `${number}/${preference}`;
    return cachedPdfValue(analysis, key, () => {
      const result = surroundingReadingPages(number, value => furniturePage(value, preference)).then(async layouts => {
        if (layouts.length < 2) return layouts[0] && pageLayout(layouts[0].pageNumber, preference);
        const [value, annotations] = await Promise.all([inputs(number), pageAnnotations(number)]);
        const repeatedFurniture = detectRepeatedFurniture(layouts);
        const prepared = layouts.find(page => page.pageNumber === number)?.layout({ annotations, repeatedFurniture });
        if (prepared) return prepared;
        return analyzePage(number, value.layoutText, {
          view: value.view, annotations, tableRegions: value.tableRegions, needsImageOcr: value.needsImageOcr,
          direction: preference, repeatedFurniture,
        });
      });
      result.catch(() => analysis.delete(key));
      return result;
    }, 48);
  }

  const hasNativeText = content => content.items.some(item => item?.str?.trim());

  function translationPage(number, orientation) {
    const key = number + '/' + orientation;
    return cachedPdfValue(translationPages, key, () => nativeTextContent(number).then(async content => {
      if (!hasNativeText(content)) return { pageNumber: number, lines: [] };
      const value = await inputs(number);
      return preparePdfTranslationPage(number, value.layoutText, {
        view: value.view, tableRegions: value.tableRegions, needsImageOcr: value.needsImageOcr, direction: orientation,
      });
    }).catch(error => {
      translationPages.delete(key);
      throw error;
    }), 12);
  }

  async function translationLayout(number, { orientation = 'auto', omitFurniture = true } = {}) {
    // The OCR path still needs operator geometry, but can prepare it alongside the raster.
    if (!hasNativeText(await nativeTextContent(number))) return { text: '', needsImageOcr: true };
    if (!omitFurniture || pdf.numPages < 3) {
      const page = await translationPage(number, orientation);
      return page.layout({ includeFurniture: !omitFurniture });
    }
    const pages = await surroundingReadingPages(number, page => translationPage(page, orientation));
    return pages.find(page => page.pageNumber === number).layout({ repeatedFurniture: detectRepeatedFurniture(pages) });
  }

  const queueCapture = createPdfRenderQueue();
  async function capture(number, requestedWidth = 1350, signal, includeImage = true) {
    return queueCapture(async () => {
      signal?.throwIfAborted();
      const page = await getPage(number);
      signal?.throwIfAborted();
      const normal = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(3.5, requestedWidth / normal.width) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const rendering = page.render({ canvas, canvasContext: canvas.getContext('2d', { alpha: false }), viewport });
      await waitForPdfRender(rendering, signal);
      signal?.throwIfAborted();
      return { canvas, viewport, page, ...(includeImage ? { image: canvas.toDataURL('image/png') } : {}) };
    });
  }

  async function recognize(number, options, engine, language) {
    // Text extraction and rendering share PDF.js's request pipeline. Start both
    // before awaiting either one instead of leaving parsing until after paint.
    const fallback = options.fallbackEngine !== engine ? options.fallbackEngine : undefined;
    const readInputs = () => inputs(number).catch(() => ({ textContent: { items: [] } }));
    const render = () => capture(number, undefined, options.signal, !options.reading);
    let selected = engine;
    let pageInputs = readInputs();
    const captured = await render().catch(error => {
      options.signal?.throwIfAborted();
      if (!fallback) throw error;
      // Retry the render only when there was no usable raster to reuse.
      selected = fallback;
      pageInputs = readInputs();
      return render();
    });
    try {
      return await recognizeCapture(number, captured, options, selected, language, pageInputs).catch(error => {
        options.signal?.throwIfAborted();
        if (!fallback || selected === fallback) throw error;
        return recognizeCapture(number, captured, options, fallback, language, readInputs());
      });
    } finally {
      if (options.reading) {
        captured.canvas.width = 0;
        captured.canvas.height = 0;
      }
    }
  }

  async function recognizeCapture(number, captured, options, engine, language, pageInputs) {
    const { signal } = options;
    const value = await pageInputs;
    signal?.throwIfAborted();
    const glyphs = options.visualReview && value.operators ? mapPdfGlyphs(value.textContent.items, value.operators, OPS,
      captured.viewport, { font: name => value.page.commonObjs.has(name) ? value.page.commonObjs.get(name) : null,
        measure: measureEmbeddedPdfGlyphs(captured.canvas), signal }) : undefined;
    const nativeItems = options.visualReview ? value.textContent.items : value.layoutText?.items ?? value.textContent.items;
    const nativeLines = normalizePdfTextItems(nativeItems, captured.viewport, { glyphs });
    const status = await options.localStatus?.().catch(() => null);
    signal?.throwIfAborted();
    const available = status?.rapidOcr?.variants || [];
    const selected = engine === 'rapid' && status?.rapidOcr?.available === false && status.windowsOcr?.available ? 'windows' : engine;
    const viewportRegion = bounds => {
      const region = viewportBounds(captured.viewport, bounds);
      if (!region) return null;
      const [x1, y1, x2, y2] = region;
      return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
    };
    const protectedRegions = (value.tableRegions || []).map(table => viewportRegion(table.bounds)).filter(Boolean);
    const supplementalRegions = options.supplementalImageOcr && nativeLines.some(line => line.text.trim())
      ? (value.imageRegions || []).map(viewportRegion).filter(Boolean) : [];
    const acquired = await acquireOcrEvidence({
      canvas: captured.canvas,
      fullPageImage: () => captured.image ??= options.forTranslation ? encodeScanPng(captured.canvas) : captured.canvas.toDataURL('image/png'),
      nativeLines, engine: selected, language,
      recognize: options.recognize, visualReview: !!options.visualReview, reading: options.reading && !options.verification, localStatus: status,
      layout: options.layout, sourceScale: captured.viewport.scale, corroborationEngines: available, protectedRegions, supplementalRegions, signal,
      renderCrop: (region, cropOptions) => renderPdfOcrCrop(captured.page, captured.canvas, captured.viewport, region, cropOptions),
    });
    return { ...acquired, ...(options.reading ? {} : { captured }), usedEngine: selected };
  }

  const metadata = await pdf.getMetadata().catch(() => null);
  return {
    kind: 'pdf', pageCount: pdf.numPages,
    protectedByPassword: protectedByPassword || Boolean(metadata?.info?.EncryptFilterName),
    title: readTitle(metadata),
    view, displaySize, layout, translationLayout, outline, cover, capture, recognize, isScanned, imagePageKind,
    async pagePositions(number) {
      const page = await getPage(number);
      return pdfPagePositions(await page.getTextContent({ disableNormalization: true }), page.getViewport({ scale: 1 }));
    },
    close,
  };
}

function withEmbeddedPageText(pdf, format, texts) {
  return {
    ...pdf, format,
    async imagePageKind(number, options) {
      options?.signal?.throwIfAborted();
      return texts[number - 1]?.trim() ? null : pdf.imagePageKind(number, options);
    },
    async layout(number, options) {
      const text = texts[number - 1];
      if (text?.trim()) return { pageNumber: number, text, blocks: [], spans: [], excluded: [] };
      return pdf.layout(number, options);
    },
    async translationLayout(number, options) {
      const text = texts[number - 1];
      return text?.trim() ? { text, needsImageOcr: false } : pdf.translationLayout(number, options);
    },
  };
}

async function openImageBook(images, format, passwordPrompt) {
  const converted = await imagesToPdf(images.pages, { maxPages: 5000 });
  const scanned = await openPdf(converted, passwordPrompt, { takeOwnership: true });
  const book = { ...scanned, format, title: images.title || scanned.title,
    ...(images.cover ? { cover: images.cover } : {}),
    async outline() { return images.outline?.length ? images.outline : scanned.outline(); } };
  return images.texts?.some(text => text?.trim()) ? withEmbeddedPageText(book, format, images.texts) : book;
}

export async function openDocument(name, bytes, passwordPrompt) {
  assertSupportedDocumentName(name);
  const format = documentFormat(name);
  if (format === 'txt') return { ...textDocument(bytes), format };
  if (format === 'epub') {
    const book = openEpubDocument(bytes, { imagePages: true });
    if (book.kind !== 'epub-images') return book;
    try { return await openImageBook(book, format, passwordPrompt); }
    catch (error) {
      if (!book.texts?.some(text => text.trim())) throw error;
      return openEpubDocument(bytes);
    }
  }
  if (format === 'markdown') return openMarkdownDocument(bytes);
  if (format === 'html') return openHtmlDocument(bytes);
  if (format === 'docx') return openDocxDocument(bytes);
  if (['mobi', 'azw3', 'azw', 'prc'].includes(format)) {
    const { book, images } = openMobiPublication(bytes, format);
    if (images) {
      try { return await openImageBook(images, format, passwordPrompt); }
      catch (error) { if (!book) throw error; }
    }
    return book;
  }
  if (format === 'fb2') return openFb2Document(bytes);
  if (format === 'odt') return openOdtDocument(bytes);
  if (format === 'rtf') return openRtfDocument(bytes);
  if (format === 'doc') return openDocDocument(bytes);
  if (format === 'chm') {
    const { openChmDocument } = await import('./chm-document.mjs');
    return openChmDocument(bytes);
  }
  if (format === 'djvu') {
    const { pdf, texts } = await djvuToPdf(bytes);
    const scanned = await openPdf(pdf, passwordPrompt, { takeOwnership: true });
    return withEmbeddedPageText(scanned, format, texts);
  }
  if (format === 'xps') {
    const { pdf, texts } = await xpsToPdf(bytes);
    const scanned = await openPdf(pdf, passwordPrompt, { takeOwnership: true });
    return withEmbeddedPageText(scanned, format, texts);
  }
  if (format === 'cbz' || format === 'cbr') {
    const convert = format === 'cbz' ? cbzToPdf : (await import('./cbr-document.mjs')).cbrToPdf;
    const converted = await convert(bytes);
    const comic = await openPdf(converted, passwordPrompt, { takeOwnership: true });
    return { ...comic, format };
  }
  const pdf = await openPdf(bytes, passwordPrompt);
  return { ...pdf, format };
}
