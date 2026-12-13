import { commandFilter } from './liquid-glass-optics.mjs';

// Keep the lens on the rail: the app replaces the individual tab buttons
// when changing pages, including during keyboard navigation.
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
const plain = window.matchMedia('(forced-colors: active), (prefers-reduced-transparency: reduce)');
const selector = '.reader-mode-controls, .reader-tool-actions, .transport-main, .transport-settings, .tabs[role="tablist"]';
const bank = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
bank.setAttribute('aria-hidden', 'true');
bank.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none';
document.body.append(bank);

function bindRail(rail, signal) {
  const tabs = rail.matches('[role="tablist"]');
  const transport = rail.matches('.transport-main');
  const settings = rail.matches('.transport-settings');
  const navigation = tabs && !!rail.closest('#reader-navigation');
  const readerControls = rail.matches('.reader-mode-controls, .reader-tool-actions');
  const readerLens = navigation || readerControls;
  const restingTool = () => readerControls && (
    rail.querySelector(':scope > button[aria-expanded="true"]:enabled:not([hidden])') ||
    rail.querySelector(':scope > button[aria-pressed="true"]:enabled:not([hidden])'));
  // Pointer preview is independent from the committed, accessible selection.
  function previewTab(item) {
    if (!tabs) return;
    const previous = rail.querySelector('[data-tab-preview]');
    if (previous === item) return;
    previous?.removeAttribute('data-tab-preview');
    item?.setAttribute('data-tab-preview', '');
  }
  const events = { signal };
  const readingTheme = () => (rail.closest('.reader-root') || document.querySelector('.reader-root'))?.dataset.theme;
  const tab = () => rail.querySelector('[aria-selected="true"]');
  const itemAt = node => {
    const item = node?.closest?.('button,select');
    return item?.parentElement === rail && !item.disabled ? item : null;
  };
  let active, press, settle, gapTimer;
  const resizing = [];
  function cancelResize() {
    for (const effect of resizing.splice(0)) effect.cancel();
  }
  let previousWidth, previousHeight, stretchTimer;
  rail.classList.add('astra-rail');

  function lift(value) {
    clearTimeout(settle);
    rail.classList.toggle('astra-raised', value);
    if (value && !press) {
      settle = setTimeout(() => rail.classList.remove('astra-raised'), 145);
    }
  }
  // Translate viewport coordinates into the rail's local padding box.
  // Account for the dialog entrance scale and fractional widths at Windows zoom.
  function railSpace() {
    const rect = rail.getBoundingClientRect();
    const style = getComputedStyle(rail);
    const sx = parseFloat(style.width) / rect.width || 1;
    const sy = parseFloat(style.height) / rect.height || 1;
    return {
      x: x => (x - rect.left) * sx - rail.clientLeft + rail.scrollLeft,
      y: y => (y - rect.top) * sy - rail.clientTop + rail.scrollTop
    };
  }
  function show(item, immediate = false) {
    clearTimeout(gapTimer);
    const visible = item && !item.disabled && item.offsetWidth;
    if (settings && (!visible || item !== active)) active?.removeAttribute('data-dock-target');
    if ((settings || transport) && !press && active !== item) lift(false);
    if (!visible || immediate) cancelResize();
    if (!visible) {
      if (readerControls) lift(false);
      rail.classList.remove('astra-visible');
      active = null;
      return;
    }
    // Local layout coordinates stay stable during the modal entrance transform.
    const h = transport ? item.offsetWidth + 4 : item.offsetHeight;
    const w = transport ? h : Math.max(h, item.offsetWidth);
    const theme = readingTheme();
    const animate = theme !== 'e-ink' && !motion.matches && !plain.matches;
    if (active && (previousWidth !== w || previousHeight !== h) && !immediate && animate && !(readerControls && press?.moved)) {
      const [sx, sy] = getComputedStyle(rail, '::after').scale.split(' ').map(Number);
      cancelResize();
      // The resting fill and the glass must track one another even on
      // transitions between a wide view selector and a square close button.
      for (const pseudoElement of readerControls ? ['::before', '::after'] : ['::after']) {
        resizing.push(rail.animate([
          { scale: (previousWidth / w * (sx || 1)) + ' ' + (previousHeight / h * (sy || sx || 1)) },
          { scale: '1 1' }
        ], { pseudoElement, easing: 'cubic-bezier(.19,.75,.3,1)', duration: 190 }));
      }
    }
    previousWidth = w;
    previousHeight = h;
    const space = railSpace();
    const rect = item.getBoundingClientRect();
    const cx = space.x(rect.left + rect.width / 2);
    const cy = space.y(rect.top + rect.height / 2);
    if (!active || immediate) rail.classList.add('astra-place');
    rail.style.setProperty('--lens-x', cx + 'px');
    rail.style.setProperty('--lens-y', cy + 'px');
    rail.style.setProperty('--lens-w', w + 'px');
    rail.style.setProperty('--lens-h', h + 'px');
    if (animate) {
      const tint = readerLens ? (theme === 'black' || theme === 'night' ? false : 'navigation') : !transport;
      rail.style.setProperty('--lens-map', commandFilter(bank, w, h, tint, tabs || readerControls));
    }
    // Moving between player commands is a hover, not a press.
    if (!transport && !settings && active && active !== item && (!tabs || active.id !== item.id) && !immediate && !press) lift(true);
    if (settings) item.toggleAttribute('data-dock-target', !plain.matches && theme !== 'e-ink');
    active = item;
    rail.classList.add('astra-visible');
    if (rail.classList.contains('astra-place')) {
      getComputedStyle(rail, '::after').translate;
      rail.classList.remove('astra-place');
    }
  }
  function restore() {
    if (press) return;
    const focused = itemAt(rail.querySelector(':focus-visible'));
    show(tabs ? tab() : focused || itemAt(rail.querySelector(':scope > :hover')) || restingTool());
  }
  function release(event) {
    if (!press || (event.pointerId != null && event.pointerId !== press.id)) return;
    if (event.type === 'lostpointercapture' && (event.target !== rail || rail.hasPointerCapture(press.id))) return;
    const held = press;
    press = undefined;
    previewTab(null);
    if (tabs || readerControls) {
      clearTimeout(stretchTimer);
      rail.style.removeProperty('--tab-stretch');
    }
    if (held.followWidth) {
      previousWidth = held.followWidth;
      rail.style.removeProperty('--lens-drag-scale');
    }
    rail.classList.remove('astra-follow');
    if (rail.hasPointerCapture(held.id)) rail.releasePointerCapture(held.id);
    if (tabs && held.moved && event.type === 'pointerup') {
      const rect = rail.getBoundingClientRect();
      const bounds = navigation ? rail.parentElement.getBoundingClientRect() : rect;
      // Only segmented tabs allow a slide to change the selection.
      if (event.clientY >= rect.top - 6 && event.clientY <= rect.bottom + 6 &&
          event.clientX >= bounds.left - 6 && event.clientX <= bounds.right + 6) {
        const target = stopsAt(event.clientX)?.nearest;
        if (target && !target.disabled) {
          target.click();
          if (target.isConnected) target.focus({ preventScroll: true });
        }
      }
    }
    // Let a native click replace the tabs first. Don't target the old index for a frame.
    if (tabs && !held.moved && event.type === 'pointerup') {
      requestAnimationFrame(() => { if (!signal.aborted) restore(); });
    } else restore();
    // Quick clicks should have time to rise before they settle.
    lift((tabs || active === held.item) && event.type === 'pointerup' && !held.moved && performance.now() - held.time < 105);
  }
  rail.addEventListener('pointerdown', event => {
    const item = itemAt(event.target);
    if (!item || event.button !== 0 || !event.isPrimary || press) return;
    // Keep native picker focus, pointer capture and dismissal entirely native.
    if (item.matches('select')) {
      if (readerControls) { show(item); lift(true); }
      return;
    }
    press = { id: event.pointerId, start: event.clientX, item, time: performance.now() };
    if (tabs || readerControls) {
      const box = item.getBoundingClientRect();
      press.offset = event.clientX - box.left - box.width / 2;
      press.radius = box.width / 2;
    }
    // A quick press can interrupt a moving, resizing highlight. Anchor the lens
    // to the pressed control before the foreground is refracted.
    if (settings || transport) cancelResize();
    show(item, settings || transport);
    if (!plain.matches && readingTheme() !== 'e-ink') previewTab(item);
    lift(true);
  }, events);

  if (tabs) {
    const changes = new MutationObserver(() => {
      if (press) return;
      const next = tab();
      if (next !== active) show(next);
    });
    changes.observe(rail, { childList: true, subtree: true, attributeFilter: ['aria-selected'] });
    signal.addEventListener('abort', () => changes.disconnect());
  } else {
    rail.addEventListener('pointerover', event => {
      if (event.pointerType !== 'mouse' || press) return;
      clearTimeout(gapTimer);
      const item = itemAt(event.target);
      if (item) {
        const arriving = readerControls && !active;
        if (item !== active) show(item);
        if (arriving && !motion.matches && !plain.matches && readingTheme() !== 'e-ink') lift(true);
      } else if (active) {
        // Bridge the few pixels between adjacent controls without leaving a stale lens.
        gapTimer = setTimeout(restore, 75);
      }
    }, events);
    rail.addEventListener('pointerleave', () => {
      if (!press) show(itemAt(rail.querySelector(':focus-visible')) || restingTool());
    }, events);
    const enabled = new MutationObserver(() => {
      if (active?.disabled || active?.hidden) {
        if (press) release({ type: 'pointercancel' });
        else restore();
      } else if (readerControls) restore();
    });
    const attributeFilter = readerControls ? ['disabled', 'hidden', 'aria-pressed', 'aria-expanded'] : ['disabled'];
    enabled.observe(rail, { subtree: true, attributeFilter });
    signal.addEventListener('abort', () => enabled.disconnect());
    rail.addEventListener('focusin', restore, events);
    rail.addEventListener('focusout', () => queueMicrotask(restore), events);
  }
  function stopsAt(clientX) {
    const stops = [...rail.children].filter(item => item.offsetWidth).map(item => {
      const box = item.getBoundingClientRect();
      return { item, x: box.left + box.width / 2 };
    });
    if (!stops.length) return null;
    const x = Math.max(stops[0].x, Math.min(stops.at(-1).x, clientX));
    const nearest = stops.reduce((a, b) => Math.abs(x - a.x) < Math.abs(x - b.x) ? a : b).item;
    // Blend adjacent button widths by distance. A wide view selector can
    // sit next to a square close button. Moving their centre alone would
    // let the wide glass hang past the end of the track.
    let width;
    if (readerControls && press?.moved && !motion.matches) {
      const right = stops.findIndex(stop => stop.x >= x);
      const a = stops[Math.max(0, right - 1)], b = stops[right];
      const t = (x - a.x) / (b.x - a.x || 1);
      width = a.item.offsetWidth * (1 - t) + b.item.offsetWidth * t;
    }
    return { nearest, center: railSpace().x(x), width };
  }
  rail.addEventListener('pointermove', event => {
    if (event.pointerId !== press?.id || !rail.contains(press.item) || plain.matches ||
        readingTheme() === 'e-ink') return;
    const dx = event.clientX - press.start;
    if (!press.moved) {
      if (Math.abs(dx) < 4) return;
      if (tabs) rail.setPointerCapture(event.pointerId);
      if (readerControls) cancelResize();
      rail.classList.add('astra-follow');
      press.moved = true;
    }
    // Start from the thumb centre even if the pointer landed on an edge.
    const bias = tabs || readerControls ? press.offset * Math.max(0, 1 - Math.abs(dx) / press.radius) : 0;
    const hit = stopsAt(event.clientX - bias);
    if (!hit) return;
    if (tabs || readerControls) {
      previewTab(hit.nearest);
      // The thumb widens with motion, then regains its shape even if held.
      if (!motion.matches) {
        const speed = Math.abs(hit.center - (press.lastCenter ?? hit.center))
          / Math.max(8, event.timeStamp - (press.lastMove ?? event.timeStamp));
        press.lastCenter = hit.center;
        press.lastMove = event.timeStamp;
        rail.style.setProperty('--tab-stretch', Math.min(.085, speed * .105).toFixed(3));
        clearTimeout(stretchTimer);
        stretchTimer = setTimeout(() => rail.style.removeProperty('--tab-stretch'), 60);
      }
    }
    if (!tabs && hit.nearest !== active && !hit.nearest.disabled) show(hit.nearest);
    if (hit.width) {
      press.followWidth = hit.width;
      rail.style.setProperty('--lens-drag-scale', String(hit.width / previousWidth));
    }
    rail.style.setProperty('--lens-x', hit.center + 'px');
  }, events);
  const sizes = new ResizeObserver(() => {
    if (press) return;
    // An invisible highlight can still extend the scroll area after a resize.
    if (!tabs && !active && !restingTool()) {
      rail.style.removeProperty('--lens-w');
      rail.style.removeProperty('--lens-h');
      rail.style.removeProperty('--lens-x');
      rail.style.removeProperty('--lens-y');
      return;
    }
    show(tabs ? tab() : active || restingTool(), true);
  });
  sizes.observe(rail);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    document.addEventListener(type, release, { signal, capture: true });
  }
  window.addEventListener('blur', release, events);
  rail.addEventListener('keydown', event => { if (event.key === 'Escape') release(event); }, events);
  signal.addEventListener('abort', () => {
    previewTab(null);
    clearTimeout(stretchTimer);
    if (settings) active?.removeAttribute('data-dock-target');
    sizes.disconnect();
    clearTimeout(settle);
    clearTimeout(gapTimer);
    cancelResize();
  });
}

function mount(root) {
  let bindings;
  function sync() {
    bindings?.abort();
    bindings = new AbortController();
    const { signal } = bindings;
    for (const rail of root.querySelectorAll(selector)) bindRail(rail, signal);
  }
  // Observe scene changes only. Text pagination and playback updates never rescan the page.
  new MutationObserver(sync).observe(root, { childList: true });
  sync();
}
// Trim maps from intermediate window widths once resizing settles.
let sweep;
window.addEventListener('resize', () => {
  clearTimeout(sweep);
  sweep = setTimeout(() => {
    const used = [...document.querySelectorAll(selector)].map(rail => rail.style.getPropertyValue('--lens-map'));
    for (const filter of [...bank.children]) {
      if (!used.some(value => value.includes('#' + filter.id + '"'))) filter.remove();
    }
  }, 450);
});
mount(document.getElementById('application'));
mount(document.getElementById('popup'));
