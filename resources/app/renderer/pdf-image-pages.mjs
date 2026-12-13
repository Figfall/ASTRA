import { pdfPagePositions } from './pdf-page-positions.mjs';

export const imagePagePolicyVersion = 2;

const contentsHeading = /^(?:目[录錄次]|索引|序言|前言|导读|引言|table\s*of\s*contents\b|contents\b|index\b|preface\b|foreword\b)/iu;
const imprintHeading = /^(?:图书在版编目|圖書在版編目|版[权權](?:信息|声明|聲明|页|頁)|出版信息|copyright(?:information|page)\b)/iu;
const imprintFields = [
  /图书在版编目|圖書在版編目|\bCIP\b/iu,
  /\bISBN(?:[-‐‑]1[03])?\s*[:：]?\s*[\d-]{6,}/iu,
  /版权所有|版權所有|翻印必究|all rights reserved|copyright\s*©|©\s*copyright/iu,
  /责任编辑|責任編輯|封面设计|封面設計|出版发行|出版發行/iu,
  /印刷|印次|开本|開本|印张|印張|定价|定價/iu,
];
const hasRunningText = /^(?:[^\p{L}\p{N}]*[\p{L}\p{N}]){9}/u;
const folioText = /^(?:第|p\.?)?[\[(【〔]?[—–-]?(?:\d{1,5}|[ivxlcdm]{1,8}|[〇零一二三四五六七八九十百千]{1,8})[—–-]?[\])】〕]?(?:页|頁)?$/iu;

function isImprint(text, heading) {
  if (imprintHeading.test(heading)) return true;
  return imprintFields.filter(pattern => pattern.test(text)).length >= 3;
}

function looksLikeGraphicCover(profile, dominantRaster, firstPage) {
  const broadArtwork = profile.denseTiles >= 9 && (profile.ink >= .25 || profile.chroma >= .16 && profile.ink >= .11);
  if (profile.darkPaper) {
    return profile.highlightBands <= 12 && (profile.paper >= 145 && broadArtwork ||
      dominantRaster && profile.chroma >= .20 && profile.ink >= .18);
  }
  if (broadArtwork) return true;
  // A large connected title or illustration distinguishes quiet cover art from running text.
  return firstPage && dominantRaster && profile.ink >= .07 && profile.longestTextBand >= .08 &&
    profile.extentX >= .65 && profile.extentY >= .55 && profile.textBands <= 16 &&
    (profile.denseTiles >= 3 || profile.chroma >= .025);
}

function looksLikeSectionImage(profile) {
  // Covers can have pale ink on a deeply coloured background. Count broad lines
  // using the foreground polarity so a scanned page of running text stays readable.
  const bands = profile.darkPaper ? profile.highlightBands : profile.textBands;
  return profile.chroma >= .64 && bands <= 14 ||
    profile.ink >= .23 && profile.denseTiles >= 12 && bands <= 10;
}

function looksLikeNativeTitle(textContent, viewport, letters) {
  if (!viewport || !letters || letters > 68) return false;
  const items = pdfPagePositions(textContent, viewport).items.filter(item => /[\p{L}\p{N}]/u.test(item.text));
  if (!items.length || items.length > 22) return false;
  const mainTitle = items.some(item => item.y >= .21 && item.y <= .67 && item.height >= .039 &&
    !/[。！？!?]/u.test(item.text));
  const titleColumns = items.filter(item => item.direction === 'ttb').length;
  return mainTitle || titleColumns >= 2 && titleColumns >= items.length * .65;
}

export async function classifyPdfImagePage({ number, pageCount, textContent, viewport, readVisual, isSectionOpener }) {
  const items = (textContent?.items || []).map(item => item?.str?.trim()).filter(Boolean);
  const firstLines = items.slice(0, 3).join(' ').normalize('NFKC');
  const heading = firstLines.replace(/\s+/gu, '');
  const front = pageCount >= 4 && number <= 5;
  const back = pageCount >= 7 && number >= pageCount - 1;
  if (contentsHeading.test(firstLines) || contentsHeading.test(heading)) return null;
  // More than eight letters on an interior page with five or more runs rules out a folio.
  if (!front && !back && items.length > 4 && hasRunningText.test(firstLines)) return null;
  const text = items.join(' ').normalize('NFKC');
  const compact = text.replace(/\s+/gu, '');
  const letters = compact.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  if ((front || back) && letters <= 1300 && isImprint(text, heading)) return 'imprint';
  const folio = items.length <= 4 && folioText.test(compact);

  if (front && !folio && looksLikeNativeTitle(textContent, viewport, letters)) return 'title';
  const coverCandidate = pageCount >= 4 && (number === 1 || back) && letters <= 75;
  if (!readVisual || !coverCandidate && !folio && letters > 8) return null;
  const { profile, hasHiddenContent, dominantRaster } = await readVisual();
  if (coverCandidate && profile && looksLikeGraphicCover(profile, dominantRaster, number === 1)) return 'cover';

  if (folio && !hasHiddenContent) return 'folio';
  if (letters <= 8 && dominantRaster && profile && looksLikeSectionImage(profile) && await isSectionOpener?.()) return 'title';
  if (!profile || profile.darkPaper || letters > 8 && !folio) return null;
  const { ink, extentX, extentY, textBands } = profile;
  if (ink <= .007 && extentX <= .28 && extentY <= .105 && textBands <= 2) return 'folio';
  if (front && ink <= .024 && extentY >= .25 && textBands <= 2) return 'title';
  return null;
}

// Limit sampling work independently of PDF image dimensions. Relative ink separates
// low-contrast scan paper from the few dark marks on a title or folio page.
export function pdfRasterProfile({ width, height, data }) {
  const channels = data?.length / (width * height);
  if (width < 24 || height < 24 || ![3, 4].includes(channels)) return null;
  const columns = Math.min(128, width), rows = Math.min(168, height);
  const luminance = new Uint8Array(columns * rows), histogram = new Uint16Array(256);
  const xSamples = [], xTiles = [];
  for (let column = 0; column < columns; column++) {
    xSamples.push(Math.floor((column + .5) * width / columns));
    xTiles.push(Math.floor(column * 8 / columns));
  }
  let colorful = 0;
  for (let row = 0; row < rows; row++) {
    const y = Math.floor((row + .5) * height / rows);
    for (let column = 0; column < columns; column++) {
      const offset = (y * width + xSamples[column]) * channels;
      const red = data[offset], green = data[offset + 1], blue = data[offset + 2];
      const alpha = channels === 4 ? data[offset + 3] / 255 : 1;
      const light = Math.round(255 * (1 - alpha) + (.299 * red + .587 * green + .114 * blue) * alpha);
      luminance[row * columns + column] = light;
      histogram[light]++;
      if ((Math.max(red, green, blue) - Math.min(red, green, blue)) * alpha >= 36) colorful++;
    }
  }
  let paper = 255, samples = 0;
  while (paper > 0 && (samples += histogram[paper]) < luminance.length * .15) paper--;
  let median = 255;
  samples = 0;
  while (median > 0 && (samples += histogram[median]) < luminance.length * .5) median--;
  const darkPaper = paper < 145 || median < 110;
  const threshold = Math.min(193, paper - 30);
  const highlightThreshold = Math.min(235, median + 45);
  const tileInk = new Uint16Array(64), tileSamples = new Uint16Array(64);
  let ink = 0, x0 = columns, x1 = -1, y0 = rows, y1 = -1;
  let textBands = 0, bandLength = 0, longestBand = 0, highlightBands = 0, precedingHighlight = false;
  for (let row = 0; row < rows; row++) {
    let dark = 0, highlights = 0, left = columns, right = -1;
    const rowTile = Math.floor(row * 8 / rows) * 8;
    for (let column = 0; column < columns; column++) {
      const tile = rowTile + xTiles[column];
      tileSamples[tile]++;
      const light = luminance[row * columns + column];
      if (darkPaper && light >= highlightThreshold) highlights++;
      if (light > threshold) continue;
      tileInk[tile]++;
      ink++;
      dark++;
      left = Math.min(left, column);
      right = column;
    }
    if (dark) {
      y0 = Math.min(y0, row);
      y1 = row;
      x0 = Math.min(x0, left);
      x1 = Math.max(x1, right);
    }
    const textRow = dark >= columns * .09 && right - left >= columns * .24;
    if (textRow && !bandLength) textBands++;
    bandLength = textRow ? bandLength + 1 : 0;
    longestBand = Math.max(longestBand, bandLength);
    const highlightRow = highlights >= columns * .09;
    if (highlightRow && !precedingHighlight) highlightBands++;
    precedingHighlight = highlightRow;
  }
  return {
    ink: ink / luminance.length, chroma: colorful / luminance.length,
    paper, darkPaper, highlightBands, longestTextBand: longestBand / rows,
    extentX: ink ? (x1 - x0 + 1) / columns : 0, extentY: ink ? (y1 - y0 + 1) / rows : 0, textBands,
    denseTiles: tileInk.filter((value, index) => value >= tileSamples[index] * .43).length,
  };
}

export function profilePdfImage(source) {
  if (!source) return null;
  if (source.data) return pdfRasterProfile(source);
  const image = source.bitmap || source;
  if (typeof document === 'undefined' || !image.width || !image.height) return null;
  const probe = document.createElement('canvas');
  probe.width = Math.min(128, image.width);
  probe.height = Math.min(168, image.height);
  const context = probe.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, probe.width, probe.height);
  context.drawImage(image, 0, 0, probe.width, probe.height);
  return pdfRasterProfile(context.getImageData(0, 0, probe.width, probe.height));
}
