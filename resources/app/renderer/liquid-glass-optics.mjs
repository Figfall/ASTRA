const svgNamespace = 'http://www.w3.org/2000/svg';
const filterProperty = '--liquid-optics-filter';
const displacementScale = 20;
let nextFilter = 0;

function svgNode(document, name, attributes) {
  const node = document.createElementNS(svgNamespace, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

// The long player has both a rounded bevel and a shallow cylindrical face.
// The red/green channels point towards the centre. Blue is the rim opacity.
export function shelfRefraction(x, y, edge, normalX = x, normalY = y) {
  if (edge <= 0) return [0, 0, 0];
  // A circular section has a shallow crown, then steepens towards the rim.
  // A short fold at grazing angles makes a passing stroke appear reflected.
  const sag = 1 - Math.sqrt(1 - .985 * edge * edge);
  const bend = .74 * sag + .26 * edge;
  return [-(94 * normalX + 27 * x) * bend,
    -(104 * normalY + 13 * y) * bend, 255 * edge ** 4];
}

function edgeMap(document, width, height, radius, density = .5, refractTrack = false, dock = false) {
  // The map is only a vector field. Chromium still samples the live backdrop.
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(dock ? 1024 : 384, Math.ceil(width * density));
  canvas.height = Math.min(128, Math.ceil(height * density));
  const context = canvas.getContext('2d');
  if (!context) return null;
  const image = context.createImageData(canvas.width, canvas.height);
  const pixels = image.data;
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const rimWidth = dock ? Math.min(radius, height / 2) : Math.min(14, Math.max(5, radius * .65), height * .24);
  for (let y = 0; y < canvas.height; y++) {
    const relativeY = (y + .5) * height / canvas.height - halfHeight;
    const cornerY = Math.abs(relativeY) - halfHeight + radius;
    for (let x = 0; x < canvas.width; x++) {
      const relativeX = (x + .5) * width / canvas.width - halfWidth;
      const cornerX = Math.abs(relativeX) - halfWidth + radius;
      const outsideX = Math.max(0, cornerX);
      const outsideY = Math.max(0, cornerY);
      const outside = Math.hypot(outsideX, outsideY);
      const depth = radius - outside - Math.min(Math.max(cornerX, cornerY), 0);
      const offset = (y * canvas.width + x) * 4;
      pixels[offset] = 128;
      pixels[offset + 1] = 128;
      pixels[offset + 3] = 255;
      if (depth >= rimWidth) continue;

      // A convex rim samples inward. Smoothstep confines the bend to the edge.
      const edge = 1 - Math.max(0, depth) / rimWidth;
      if (dock) {
        const nx = outside ? outsideX / outside * Math.sign(relativeX) : 0;
        const ny = outside ? outsideY / outside * Math.sign(relativeY) : 0;
        const [dx, dy, alpha] = shelfRefraction(relativeX / halfWidth, relativeY / halfHeight, edge, nx, ny);
        pixels[offset] += dx;
        pixels[offset + 1] += dy;
        pixels[offset + 2] = alpha;
        continue;
      }
      const profile = edge * edge * (3 - 2 * edge);
      const displacement = 119 * profile;
      // Blue stores the soft rim mask, independent of the X/Y displacement.
      if (density > 1) pixels[offset + 2] = 255 * Math.min(1, edge * 1.9);
      const normalX = outside ? outsideX / outside : Number(cornerX > cornerY);
      const normalY = outside ? outsideY / outside : Number(cornerY >= cornerX);
      pixels[offset] -= displacement * normalX * Math.sign(relativeX);
      // Sample further OUT vertically to pull the real track edges towards
      // the centre of the raised tab. The bend dies away at the side caps,
      // where ink still needs the original horizontal refraction.
      const yShift = refractTrack
        ? 52 * Math.min(1, 2 * profile) * normalY ** 3
        : -displacement * normalY;
      pixels[offset + 1] += yShift * Math.sign(relativeY);
    }
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

function filterNode(document, id, geometry, map) {
  const { width, height, blur, scale = displacementScale } = geometry;
  const margin = Math.max(14, blur * 3);
  const filter = svgNode(document, 'filter', {
    id, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse',
    x: -margin, y: -margin, width: width + margin * 2, height: height + margin * 2,
    'color-interpolation-filters': 'sRGB',
  });
  filter.append(
    svgNode(document, 'feGaussianBlur', { in: 'SourceGraphic', stdDeviation: blur, result: 'diffused' }),
    svgNode(document, 'feImage', {
      href: map, x: 0, y: 0, width, height, preserveAspectRatio: 'none', result: 'vectors',
    }),
    svgNode(document, 'feDisplacementMap', {
      in: 'diffused', in2: 'vectors', scale, xChannelSelector: 'R', yChannelSelector: 'G', result: 'refracted',
    }),
  );
  if (geometry.dock) {
    // The rim is clearer than the frosted body. This is a static filter;
    // scrolling never captures, clones or redraws the catalogue in JS.
    filter.append(
      svgNode(document, 'feGaussianBlur', { in: 'SourceGraphic', stdDeviation: 1.65, result: 'bevel' }),
      svgNode(document, 'feDisplacementMap', {
        in: 'bevel', in2: 'vectors', scale, xChannelSelector: 'R', yChannelSelector: 'G', result: 'glass',
      }),
      svgNode(document, 'feColorMatrix', {
        in: 'vectors', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0', result: 'rim',
      }),
      svgNode(document, 'feComposite', { in: 'glass', in2: 'rim', operator: 'in', result: 'edge' }),
      svgNode(document, 'feComposite', { in: 'edge', in2: 'refracted', operator: 'over' }),
    );
  }
  if (geometry.sharpCenter) {
    // Only the curved shoulder diffuses. Text in the middle stays native and crisp.
    filter.append(
      svgNode(document, 'feColorMatrix', {
        in: 'vectors', values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0', result: 'rim',
      }),
      svgNode(document, 'feComposite', { in: 'refracted', in2: 'rim', operator: 'in', result: 'edge' }),
      svgNode(document, 'feComposite', { in: 'edge', in2: 'SourceGraphic', operator: 'over' }),
    );
  }
  if (geometry.tint) {
    // Recolour ink only where it passes under the raised glass. Keep paper neutral.
    const transfer = svgNode(document, 'feComponentTransfer', {});
    const palette = geometry.tint === 'navigation' ? [
      // Slightly lighter blue for the filled glyph under raised glass.
      // Keep the neutral highlights and the track edge unchanged.
      ['R', '.208 .208 .208 .209 .25 .41 .75 .875 1'],
      ['G', '.397 .397 .397 .398 .41 .54 .75 .875 1'],
      ['B', '.842 .842 .842 .842 .842 .851 .75 .875 1'],
    ] : [
      ['R', '0 0 .02 .06 .15 .38 .75 .875 1'],
      ['G', '.13 .16 .20 .25 .33 .52 .75 .875 1'],
      ['B', '.55 .59 .63 .69 .72 .73 .75 .875 1'],
    ];
    for (const [channel, tableValues] of palette) {
      transfer.append(svgNode(document, 'feFunc' + channel, { type: 'table', tableValues }));
    }
    filter.append(transfer);
  }
  return filter;
}

// Small moving lenses share a displacement field per size. The compositor
// refracts the actual controls, including native text, at the rounded edge.
export function commandRadius(width, height, corner = Infinity) {
  return Math.min(width / 2, height / 2, corner);
}

export function commandFilter(bank, width, height, tint, refractTrack = false, corner) {
  const radius = commandRadius(width, height, corner);
  const document = bank.ownerDocument;
  const id = 'astra-command-' + width + '-' + height + '-r' + String(radius).replace('.', '_') + (tint === 'navigation' ? '-nav' : tint ? '-ink' : '') + (refractTrack ? '-track' : '');
  if (!bank.querySelector('#' + id)) {
    const map = edgeMap(document, width, height, radius, 2, refractTrack);
    if (!map) return 'blur(.4px)';
    bank.append(filterNode(document, id, { width, height, blur: refractTrack ? .42 : .65, scale: 9, sharpCenter: true, tint }, map));
  }
  return 'url("#' + id + '") saturate(1.12)';
}

export function mountLiquidGlassOptics(root, selector) {
  const document = root.ownerDocument || root;
  const view = document.defaultView;
  if (!view?.CSS.supports('backdrop-filter', 'url("#astra-optics")') || !view.ResizeObserver) return () => {};

  const reduced = view.matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)');
  const bank = svgNode(document, 'svg', {
    width: 0, height: 0, 'aria-hidden': 'true', focusable: 'false',
    style: 'position: absolute; inset: 0 auto auto 0; pointer-events: none',
  });
  document.body.append(bank);
  // Native base-select menus live in the top layer. Their dimensions are only
  // available while open. Share one filter and never rasterise the labels.
  let pickerFrame, pickerSize, pickerFilter;
  function syncPicker() {
    pickerFrame = undefined;
    if (reduced.matches) return;
    const field = root.querySelector('select.field-select:open');
    if (!field || root.querySelector('.reader-root[data-theme="e-ink"]')) return;
    const css = view.getComputedStyle(field, '::picker(select)');
    const width = Math.ceil(parseFloat(css.width)), height = Math.ceil(parseFloat(css.height));
    const radius = parseFloat(css.borderTopLeftRadius);
    if (!(width > 0 && height > 0 && radius > 0)) return;
    const key = [width, height, radius].join('/');
    if (key !== pickerSize) {
      const map = edgeMap(document, width, height, radius, 1);
      if (!map) return;
      const filter = filterNode(document, 'astra-picker-optics', { width, height, blur: 6, scale: 17 }, map);
      if (pickerFilter) pickerFilter.replaceWith(filter);
      else bank.append(filter);
      pickerFilter = filter;
      pickerSize = key;
    }
    field.style.setProperty('--astra-picker-map', 'url("#astra-picker-optics") saturate(1.24)');
  }
  function requestPicker(event) {
    if (reduced.matches || pickerFrame !== undefined ||
        (event.type !== 'resize' && !event.target.closest?.('select.field-select'))) return;
    pickerFrame = view.requestAnimationFrame(syncPicker);
  }
  const events = new view.AbortController();
  if (view.CSS.supports('selector(select::picker(select))')) {
    for (const name of ['pointerdown', 'focusin', 'keydown']) {
      root.addEventListener(name, requestPicker, { capture: true, passive: true, signal: events.signal });
    }
    view.addEventListener('resize', requestPicker, { signal: events.signal });
  }

  const tracked = new Map();
  let discoveryFrame;
  let stylesChanged = false;

  function detachFilter(element, entry) {
    element.style.removeProperty(filterProperty);
    entry.filter?.remove();
    entry.filter = null;
  }

  async function refresh(element, entry) {
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const style = view.getComputedStyle(element);
    const corner = style.borderTopLeftRadius;
    const parsedRadius = parseFloat(corner) * (corner.endsWith('%') ? width / 100 : 1);
    const radius = Math.min(width / 2, height / 2, parsedRadius || 0);
    const setBlur = parseFloat(style.getPropertyValue('--liquid-optics-blur'));
    const blur = Number.isFinite(setBlur) ? Math.min(20, Math.max(0, setBlur)) : 3;
    const dock = element.matches('.shelf-root.has-player > .reader-footer');
    const geometry = `${width}/${height}/${radius}/${blur}/${dock}`;
    if (geometry === entry.geometry) return;
    entry.geometry = geometry;

    if (width < 10 || height < 10 || !radius) {
      detachFilter(element, entry);
      return;
    }

    try {
      const map = edgeMap(document, width, height, radius, dock ? 1 : .5, false, dock);
      if (!map) return;
      const image = new view.Image();
      image.src = map;
      await image.decode();
      if (entry.geometry !== geometry || tracked.get(element) !== entry || !element.isConnected) return;
      const filter = filterNode(document, entry.id, { width, height, blur, dock, scale: dock ? 38 : displacementScale }, map);
      if (entry.filter) entry.filter.replaceWith(filter);
      else bank.append(filter);
      entry.filter = filter;
      element.style.setProperty(filterProperty, `url("#${entry.id}") saturate(1.18)`);
    } catch {
      if (entry.geometry === geometry) detachFilter(element, entry);
    }
  }

  const sizes = new view.ResizeObserver(entries => {
    for (const { target } of entries) {
      const entry = tracked.get(target);
      if (entry) void refresh(target, entry);
    }
  });

  function discover() {
    discoveryFrame = undefined;
    const refreshStyles = stylesChanged;
    stylesChanged = false;
    const plain = reduced.matches || root.querySelector('.reader-root[data-theme="e-ink"]');
    const visible = new Set(plain ? [] : root.querySelectorAll(selector));
    for (const [element, entry] of tracked) {
      if (visible.has(element)) continue;
      sizes.unobserve(element);
      detachFilter(element, entry);
      tracked.delete(element);
    }
    for (const element of visible) {
      const existing = tracked.get(element);
      if (existing) {
        if (refreshStyles) void refresh(element, existing);
        continue;
      }
      const entry = { id: `astra-optics-${++nextFilter}` };
      tracked.set(element, entry);
      sizes.observe(element, { box: 'border-box' });
      void refresh(element, entry);
    }
  }

  function scheduleDiscovery() {
    if (discoveryFrame === undefined) discoveryFrame = view.requestAnimationFrame(discover);
  }

  const tree = new view.MutationObserver(records => {
    stylesChanged ||= records.some(record => record.type === 'attributes');
    const removedSurface = [...tracked.keys()].some(element => !root.contains(element));
    const addedSurface = records.some(record => !bank.contains(record.target) && [...record.addedNodes].some(node =>
      node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))));
    if (stylesChanged || removedSurface || addedSurface) scheduleDiscovery();
  });
  tree.observe(root, { childList: true, subtree: true, attributeFilter: ['data-theme', 'open'] });
  reduced.addEventListener('change', scheduleDiscovery);
  discover();

  return () => {
    events.abort();
    view.cancelAnimationFrame(pickerFrame);
    view.cancelAnimationFrame(discoveryFrame);
    tree.disconnect();
    sizes.disconnect();
    reduced.removeEventListener('change', scheduleDiscovery);
    for (const [element, entry] of tracked) detachFilter(element, entry);
    tracked.clear();
    bank.remove();
  };
}
