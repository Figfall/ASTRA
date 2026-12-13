function validMatrix(value) {
  return value?.length === 6 && Array.from(value).every(Number.isFinite);
}

function ascentRatio(style) {
  if (Number.isFinite(style.ascent) && style.ascent > 0) return style.ascent;
  if (Number.isFinite(style.descent) && style.descent !== 0 && Math.abs(style.descent) < 1) {
    return 1 - Math.abs(style.descent);
  }
  return .8;
}

/** Project original PDF.js text runs into viewport-relative CSS positions. */
export function pdfPagePositions(textContent, viewport) {
  const { width, height, transform } = viewport ?? {};
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0 || !validMatrix(transform)) {
    throw new TypeError('Invalid PDF text viewport');
  }
  const [xx, yx, xy, yy, shiftX, shiftY] = transform;
  const project = (x, y) => [xx * x + xy * y, yx * x + yy * y];
  const positioned = [];
  (textContent?.items ?? []).forEach((item, sourceIndex) => {
    if (typeof item?.str !== 'string' || !item.str.length || !validMatrix(item.transform)) return;
    const [a, b, c, d, originX, originY] = item.transform;
    const style = textContent.styles?.[item.fontName] ?? {};
    const vertical = item.dir === 'ttb' || style.vertical === true;
    const alongX = vertical ? b : a;
    const alongY = vertical ? -a : b;
    const [stepX, stepY] = project(alongX, alongY);
    const along = Math.hypot(stepX, stepY);
    const fontHeight = Math.hypot(...project(c, d));
    if (!along || !fontHeight || !Number.isFinite(along) || !Number.isFinite(fontHeight)) return;

    const [baselineX, baselineY] = project(originX, originY);
    const ascent = fontHeight * ascentRatio(style);
    const left = baselineX + shiftX + ascent * stepY / along;
    const top = baselineY + shiftY - ascent * stepX / along;
    const sourceAdvance = vertical ? item.height : item.width;
    const advance = Number.isFinite(sourceAdvance) ? Math.abs(sourceAdvance) * (along / Math.hypot(alongX, alongY)) : 0;
    if (![left, top, advance].every(Number.isFinite)) return;
    const size = fontHeight / height;
    positioned.push({
      text: item.str,
      x: left / width,
      y: top / height,
      width: advance / width,
      height: size,
      fontSize: size,
      rotation: Math.atan2(stepY, stepX) * 180 / Math.PI || 0,
      direction: vertical ? 'ttb' : item.dir === 'rtl' ? 'rtl' : 'ltr',
      fontFamily: style.fontFamily || 'sans-serif',
      sourceIndex,
      hasEOL: Boolean(item.hasEOL),
    });
  });
  return { width, height, items: positioned };
}
