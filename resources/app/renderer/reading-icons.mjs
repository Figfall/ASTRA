const artwork = {
  folder: 'M3 7V5a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 2h18',
  notes: 'M7 3h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 8h4m-4 4h4m-4 4h4m4-8h5m-5 4h4',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3',
  books: 'M3 5v14m4-14v14M11 5l3 9m1 4a4.5 4.5 0 1 0 0-9 4.5 4.5 0 1 0 0 9zm3.5-1.5L22 20',
  'chevron-down': 'm6 9 6 6 6-6',
  'chevron-up': 'm6 15 6-6 6 6',
  'chevron-left': 'm14 6-6 6 6 6',
  'chevron-right': 'm10 6 6 6-6 6',
  'library-big': `M5.8 5h1.9q.8 0 .8 .8v13.4q0 .8-.8 .8H5.8q-.8 0-.8-.8V5.8q0-.8 .8-.8Z
    M10.8 5h1.9q.8 0 .8 .8v13.4q0 .8-.8 .8h-1.9q-.8 0-.8-.8V5.8q0-.8 .8-.8Z
    M15.8 5h1.9q.8 0 .8 .8v13.4q0 .8-.8 .8h-1.9q-.8 0-.8-.8V5.8q0-.8 .8-.8Z
    M5 8h3.5M10 8h3.5M15 8h3.5`,
  search: 'M15 9.5a5.5 5.5 0 1 0-11 0 5.5 5.5 0 0 0 11 0ZM14 14l6 6',
  ellipsis: 'M5 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM12 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM19 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z',
  'undo-2': 'M5 8C18 2 24 19 12 20M5 8 6 3M5 8l5 1',
  bookmark: 'M6 4h12v17l-6-4-6 4z',
  copy: 'M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM5 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v1',
  x: 'M6 6l12 12M18 6 6 18',
  'locate-fixed': 'M19.42 3.76 4.18 10.08c-.92.38-.83 1.72.14 1.97l6.03 1.6 1.6 6.03c.25.97 1.59 1.06 1.97.14l6.32-15.24a.63.63 0 0 0-.82-.82Z',
  'skip-back': 'M5 6v12m9-12-6 6 6 6',
  'skip-forward': 'M19 6v12m-9-12 6 6-6 6',
  play: 'M8 5v14l11-7z',
  square: 'M6 6h12v12H6z',
  'rotate-ccw': 'M4 11a8 8 0 1 1 1.8 6.2M4 5v6h6',
  'circle-alert': 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 8v4m0 4h.01',
  pause: 'M7 5h2a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm8 0h2a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z',
  headphones: 'M4 12a8 9 0 0 1 16 0M4.5 11h1a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 5.5 20h-1A1.5 1.5 0 0 1 3 18.5v-6A1.5 1.5 0 0 1 4.5 11ZM18.5 11h1a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-1a1.5 1.5 0 0 1-1.5-1.5v-6a1.5 1.5 0 0 1 1.5-1.5Z',
  'settings-2': 'M4 6h2.8m4.4 0H20M4 12h9.8m4.4 0H20M4 18h.8m4.4 0H20M6.8 6a2.2 2.2 0 1 0 4.4 0 2.2 2.2 0 0 0-4.4 0ZM13.8 12a2.2 2.2 0 1 0 4.4 0 2.2 2.2 0 0 0-4.4 0ZM4.8 18a2.2 2.2 0 1 0 4.4 0 2.2 2.2 0 0 0-4.4 0Z',
  'scan-text': 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5m4-6h8m-8 4h8m-8 4h5',
  'circle-help': 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9.6 9a2.5 2.5 0 1 1 4 2.2L12 12.6v.8M12 16.8h.01',
  'list-tree': 'M5 5v12h5M5 11h5M9 5h10M14 11h5M14 17h5',
  'scan-search': 'M4 8V4h4m8 0h4v4M4 16v4h4m8 0h4v-4M15 11.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0zm-1 2.5 2.5 2.5',
  languages: 'M3 6h11M8 3v3m4 0c-1 5-4 8-9 10m2-7c1 2 3 4 6 5m1 6 4.5-11L21 20m-7-3h5',
  plus: 'M5 12h14M12 5v14',
  pencil: 'M4 21l1-4L17 5l3 3L8 20l-4 1ZM14 8l3 3',
};
const solid = new Set(['play', 'pause', 'square', 'ellipsis']);
const disclosure = new Set(['chevron-down', 'chevron-up']);
const vectorNamespace = 'http://www.w3.org/2000/svg';

export function readingIcon(name) {
  if (!Object.hasOwn(artwork, name)) return null;
  const svg = document.createElementNS(vectorNamespace, 'svg');
  svg.setAttribute('class', 'icon reading-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(vectorNamespace, 'path');
  path.setAttribute('d', artwork[name]);
  path.setAttribute('fill', solid.has(name) ? 'currentColor' : 'none');
  if (!solid.has(name)) {
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', disclosure.has(name) ? '2.7' : '1.65');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
  }
  svg.append(path);
  return svg;
}
