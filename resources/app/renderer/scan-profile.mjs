import { supplementalTextRegions } from './layout.mjs';

export async function detectScannedPdf(pageCount, getPage, operators) {
  let samples;
  if (pageCount <= 2) samples = [1, 2].slice(0, pageCount);
  else if (pageCount <= 4) samples = [2, 3, 4].slice(0, pageCount - 1);
  else samples = [...new Set([.2, .5, .8].map(fraction => Math.max(2, Math.round(pageCount * fraction))))];
  if (!samples.length) return false;
  const required = Math.floor(samples.length / 2) + 1;
  let remaining = samples.length;
  let scans = 0;
  let decided = false;

  async function inspect(number) {
    try {
      const page = await getPage(number);
      const { items } = await page.getTextContent();
      let letters = 0;
      for (const { str } of items) {
        if (typeof str === 'string') letters += str.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
        if (letters >= 80) return false;
      }
      if (decided) return false;
      const display = await page.getOperatorList();
      return supplementalTextRegions(display, operators, page.view, [], { dominantRasterOnly: true }).length > 0;
    } catch { return false; }
  }

  // The same majority determines the classification without waiting for an unnecessary page.
  return new Promise(resolve => {
    for (const number of samples) {
      void inspect(number).then(scanned => {
        if (decided) return;
        remaining--;
        if (scanned) scans++;
        if (scans >= required || scans + remaining < required) {
          decided = true;
          resolve(scans >= required);
        }
      });
    }
  });
}

export async function chooseFastRecognition(override, isScanned, localStatus) {
  if (override === false || typeof localStatus !== 'function') return false;
  try {
    if (override !== true && !await isScanned?.()) return false;
    return (await localStatus())?.windowsOcr?.available === true;
  } catch { return false; }
}
