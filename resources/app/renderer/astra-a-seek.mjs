
import { createProgressScale } from './reading-progress.mjs';

const TRACK_HEIGHT = 4;
const NATIVE_THUMB_RADIUS = 4;
const DRAG_RADIUS = 20;
const REST_RADIUS = 7;
const HOVER_RADIUS = 8.5;
const PREVIEW_RADIUS = 10;
const HOVER_DELAY = 65;
const OPTICAL_DENSITY = 4;
const LENS_SIZE = (DRAG_RADIUS + 1) * 2 * OPTICAL_DENSITY;
const SAMPLE_SIZE = LENS_SIZE + 16 * OPTICAL_DENSITY;
const LENS_EXTENT = LENS_SIZE / OPTICAL_DENSITY;
const clamp = value => Math.min(1, Math.max(0, value));
const mix = (from, to, ratio) => from + (to - from) * ratio;

function paintRail(context, left, right, center, y, colors) {
  context.save();
  context.beginPath();
  context.roundRect(left, y - TRACK_HEIGHT / 2, right - left, TRACK_HEIGHT, TRACK_HEIGHT / 2);
  context.clip();
  context.fillStyle = colors.track;
  context.fillRect(left, y - TRACK_HEIGHT / 2, right - left, TRACK_HEIGHT);
  context.fillStyle = colors.played;
  const origin = center + (colors.offset ?? 0);
  const start = Math.min(center, origin);
  context.fillRect(left, y - TRACK_HEIGHT / 2, start - left, TRACK_HEIGHT);
  // The tinted interval is only a preview. The solid mark stays at the
  // committed position until the native range takes over on pointerdown.
  if (origin !== center) {
    context.globalAlpha = origin > center ? 1 - colors.preview : colors.preview;
    context.fillRect(start, y - TRACK_HEIGHT / 2, Math.abs(origin - center), TRACK_HEIGHT);
  }
  context.restore();
}

function sample(pixels, x, y, channel) {
  const col = Math.floor(x);
  const row = Math.floor(y);
  const offset = 4 * (row * SAMPLE_SIZE + col) + channel;
  const nextRow = offset + SAMPLE_SIZE * 4;
  return mix(
    mix(pixels[offset], pixels[offset + 4], x - col),
    mix(pixels[nextRow], pixels[nextRow + 4], x - col),
    y - row,
  );
}

function premultiplied(context) {
  const pixels = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] / 255;
    pixels[i] *= alpha;
    pixels[i + 1] *= alpha;
    pixels[i + 2] *= alpha;
  }
  return pixels;
}

function makeOptics(doc) {
  function surface(size, read = false) {
    const canvas = doc.createElement('canvas');
    canvas.width = canvas.height = size;
    return canvas.getContext('2d', { willReadFrequently: read });
  }
  const source = surface(SAMPLE_SIZE, true);
  const blurred = surface(SAMPLE_SIZE, true);
  const target = surface(LENS_SIZE, true);
  if (!source || !blurred || !target) return null;
  blurred.filter = 'blur(' + 1.20 * OPTICAL_DENSITY + 'px)';
  const output = target.createImageData(LENS_SIZE, LENS_SIZE);
  const half = SAMPLE_SIZE / 2;
  const localHalf = LENS_SIZE / 2;
  const overscan = SAMPLE_SIZE / OPTICAL_DENSITY;
  let cachedRail;
  let lastRadius;
  return (left, right, radius, colors) => {
    const start = Math.max(left, -overscan);
    const end = Math.min(right, overscan);
    const offset = Math.max(start, Math.min(end, colors.offset ?? 0));
    const key = [start, end, colors.track, colors.played, offset, colors.preview].join('/');
    if (cachedRail?.key !== key) {
      source.setTransform(1, 0, 0, 1, 0, 0);
      source.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      source.setTransform(OPTICAL_DENSITY, 0, 0, OPTICAL_DENSITY, half, half);
      paintRail(source, start, end, 0, 0, { ...colors, offset });
      blurred.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      blurred.drawImage(source.canvas, 0, 0);
      cachedRail = { key, sharp: premultiplied(source), soft: premultiplied(blurred) };
      lastRadius = undefined;
    }
    if (lastRadius === radius) return target.canvas;
    lastRadius = radius;
    const { sharp, soft } = cachedRail;
    const pixels = output.data;
    const expanded = clamp((radius - REST_RADIUS) / (DRAG_RADIUS - REST_RADIUS));
    pixels.fill(0);
    // Mirror one half of the rail so antialiasing at either rounded cap cannot pull the axis off center.
    const stride = LENS_SIZE * 4;
    for (let row = 0; row < localHalf; row++) {
      const y = (row + .5 - localHalf) / OPTICAL_DENSITY;
      if (Math.abs(y) > radius + .5) continue;
      for (let col = 0; col < LENS_SIZE; col++) {
        const x = (col + .5 - localHalf) / OPTICAL_DENSITY;
        const depth = 1 - (x * x + y * y) / (radius * radius);
        if (depth < -.06) continue;
        // Both edge and center are fixed. The vertical sampling is symmetric.
        const interior = Math.max(0, depth);
        const scale = 1 - (.16 + .21 * expanded) * interior * (1.75 - .75 * interior);
        const sx = half - .5 + x * scale * OPTICAL_DENSITY;
        const sy = half - .5 + y * scale * OPTICAL_DENSITY;
        const softness = (.24 + .65 * expanded) * Math.sqrt(interior);
        const alpha = mix(sample(sharp, sx, sy, 3), sample(soft, sx, sy, 3), softness);
        if (alpha < .5) continue;
        const index = (row * LENS_SIZE + col) * 4;
        for (let channel = 0; channel < 3; channel++) {
          pixels[index + channel] = 255 * mix(sample(sharp, sx, sy, channel), sample(soft, sx, sy, channel), softness) / alpha;
        }
        pixels[index + 3] = alpha;
      }
      pixels.copyWithin((LENS_SIZE - row - 1) * stride, row * stride, (row + 1) * stride);
    }
    target.putImageData(output, 0, 0);
    return target.canvas;
  };
}

function drawRim(context, x, y, r, dark, opacity, panel) {
  const lift = clamp((r - REST_RADIUS) / (DRAG_RADIUS - REST_RADIUS));
  context.save();
  context.translate(x, y);
  context.beginPath();
  context.arc(0, 0, r, 0, 2 * Math.PI);

  // A small frosted face is legible before press. Clear the centre as the
  // lens opens, exposing the full refracted rail without a second thumb.
  const frost = 1 - clamp((r - PREVIEW_RADIUS) / (DRAG_RADIUS - PREVIEW_RADIUS));
  if (!panel && opacity && frost) {
    context.save();
    context.globalAlpha = opacity * frost;
    const face = context.createLinearGradient(0, -r, 0, r);
    const tone = dark ? '105,135,182' : '255,255,255';
    face.addColorStop(0, 'rgba(' + tone + ',.95)');
    face.addColorStop(.28, 'rgba(' + tone + ',.8)');
    face.addColorStop(.51, 'rgba(' + tone + ',.45)');
    face.addColorStop(.8, 'rgba(' + tone + ',.7)');
    face.addColorStop(1, 'rgba(' + tone + ',.92)');
    context.fillStyle = face;
    context.shadowOffsetY = 1.1;
    context.shadowBlur = 3.2;
    context.shadowColor = 'rgba(21,38,70,.23)';
    context.fill();
    context.restore();
  }

  // Let only the bevel catch ambient light when dragging.
  const bevel = context.createRadialGradient(0, 0, r * .69, 0, 0, r);
  const tint = dark ? '183,207,241' : '38,59,78';
  bevel.addColorStop(0, `rgba(${tint},0)`);
  bevel.addColorStop(.50, `rgba(${tint},.025)`);
  bevel.addColorStop(.65, `rgba(${tint},.095)`);
  bevel.addColorStop(.74, 'rgba(255,255,255,.33)');
  bevel.addColorStop(.85, 'rgba(255,255,255,.18)');
  bevel.addColorStop(1, 'rgba(255,255,255,0)');
  context.globalAlpha = opacity * (.25 + lift * .75);
  context.fillStyle = bevel;
  context.fill();

  const sky = context.createLinearGradient(0, -r, 0, r);
  sky.addColorStop(0, 'rgba(255,255,255,.68)');
  sky.addColorStop(.066, 'rgba(255,255,255,.35)');
  sky.addColorStop(.125, 'rgba(40,55,74,.10)');
  sky.addColorStop(.29, 'rgba(40,55,74,0)');
  sky.addColorStop(.85, 'rgba(255,255,255,0)');
  sky.addColorStop(.95, 'rgba(255,255,255,.26)');
  sky.addColorStop(1, 'rgba(255,255,255,.10)');
  context.globalAlpha = opacity * lift * (dark ? .55 : 1);
  context.fillStyle = sky;
  context.fill();

  // Faint warm and cool reflections stay inside the shoulder, clear of the rail.
  const rim = context.createLinearGradient(-r, 0, r, 0);
  rim.addColorStop(0, 'rgba(255,255,255,.03)');
  rim.addColorStop(.15, 'rgba(239,192,102,.24)');
  rim.addColorStop(.33, 'rgba(255,255,255,.40)');
  rim.addColorStop(.68, 'rgba(255,255,255,.30)');
  rim.addColorStop(.85, 'rgba(113,203,214,.24)');
  rim.addColorStop(1, 'rgba(255,255,255,.03)');
  context.strokeStyle = rim;
  context.lineWidth = 1.8;
  context.beginPath();
  context.arc(0, 0, r - 1.3, 0, 2 * Math.PI);
  context.stroke();

  const edge = context.createLinearGradient(-.34 * r, -r, .34 * r, r);
  const ink = dark ? '205,225,255' : '29,55,92';
  edge.addColorStop(0, `rgba(${ink},${mix(.71, .38, lift)})`);
  edge.addColorStop(.50, `rgba(${ink},${mix(.57, .29, lift)})`);
  edge.addColorStop(1, `rgba(${ink},${mix(.76, .45, lift)})`);
  context.globalAlpha = opacity * (panel ? 1 : 1 - .61 * frost);
  context.lineWidth = mix(1.14, .82, lift);
  context.strokeStyle = edge;
  context.beginPath();
  context.arc(0, 0, r - context.lineWidth / 2, 0, 2 * Math.PI);
  context.stroke();
  context.restore();
}

if (typeof customElements !== 'undefined' && !customElements.get('astra-seek-lens')) {
  class AstraSeekLens extends HTMLElement {
    connectedCallback() {
      const lens = this;
      const host = lens.parentElement;
      const range = host.querySelector('input[type="range"]');
      const panel = host.classList.contains('astra-panel-slider');
      const surface = panel ? host : host.closest('.reader-footer');
      if (!range || !surface) return;
      const doc = this.ownerDocument;
      const view = doc.defaultView;
      const canvas = doc.createElement('canvas');
      canvas.className = 'astra-seek-canvas';
      // Keep this small strip on the same CPU raster path as the optical samples.
      // A GPU-backed canvas can lose its composited layer on the first DPR change.
      const context = canvas.getContext('2d', { willReadFrequently: true });
      const optics = makeOptics(doc);
      if (!context || !optics) return;
      lens.replaceChildren(canvas);
      // Read-only hover uses the same page calculation as a committed seek.
      const hint = !panel && host.querySelector('.seek-preview');
      const pages = Number(range.dataset.pages);
      const scale = hint && Number.isSafeInteger(pages) && pages > 0 ? createProgressScale(pages) : null;
      const pageLabel = hint && hint.querySelector('b');
      const percentLabel = hint && hint.querySelector('span');
      const reduced = view.matchMedia('(prefers-reduced-motion: reduce)');
      const plain = view.matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)');
      const listeners = new view.AbortController();
      const events = { signal: listeners.signal };
      let pointer;
      let hovered = false;
      let hoverTimer;
      let hoverX;
      const clearHover = () => {
        view.clearTimeout(hoverTimer);
        hoverTimer = undefined;
      };
      let frame = 0;
      let radius = REST_RADIUS;
      let target = radius;
      let transition;
      let screenCenter = NaN;
      let previewClientX;
      let landing;
      const ratioAtHandle = () => clamp((Number(range.value) - Number(range.min)) /
        (Number(range.max) - Number(range.min)) || 0);

      const schedule = () => {
        if (!frame) frame = view.requestAnimationFrame(draw);
      };
      const radiusTo = (next, duration) => {
        if (target === next) return;
        target = next;
        transition = { from: radius, start: view.performance.now(), duration };
        schedule();
      };
      function draw(time) {
        frame = 0;
        const theme = surface.closest('.reader-root')?.dataset.theme;
        if (transition) {
          const t = reduced.matches || plain.matches || theme === 'e-ink' ? 1 : clamp((time - transition.start) / transition.duration);
          // The return eases into contraction instead of snapping smaller on the first frame.
          const falloff = target < transition.from ? 1 + 2 * t : 1;
          radius = mix(transition.from, target, 1 - (1 - t) ** 3 * falloff);
          if (t === 1) transition = undefined;
          else schedule();
        }
        const useOptics = !plain.matches && theme !== 'e-ink' && !context.isContextLost?.();
        host.toggleAttribute('data-astra-seek-ready', useOptics);
        if (range.disabled) {
          clearHover();
          pointer = undefined;
          hovered = false;
          // Loading a requested page can temporarily disable the range.
          // Keep the release motion alive through that short interval.
          if (!landing) {
            radius = target = REST_RADIUS;
            transition = undefined;
          }
          host.removeAttribute('data-astra-seek-grabbed');
        }
        if (!hovered && !transition) previewClientX = undefined;
        const rail = range.getBoundingClientRect();
        const box = canvas.getBoundingClientRect();
        if (rail.width <= 2 * NATIVE_THUMB_RADIUS || !box.width || !box.height) return;
        // Page-based books can resolve the request to a different sentence.
        // Contract at the release point before settling onto the real location.
        let ratio = ratioAtHandle();
        if (landing) {
          const t = reduced.matches || !useOptics ? 1 : clamp((time - landing.end) / 145);
          ratio = mix(landing.ratio, ratio, t * t * (3 - 2 * t));
          if (t === 1) landing = undefined;
          else schedule();
        }
        const left = rail.left - box.left + NATIVE_THUMB_RADIUS;
        const right = rail.right - box.left - NATIVE_THUMB_RADIUS;
        const actual = mix(left, right, ratio);
        const preview = !panel && pointer === undefined && previewClientX !== undefined;
        const away = preview && Math.abs(previewClientX - (box.left + actual)) > 1;
        const center = away ? Math.max(left, Math.min(right, previewClientX - box.left)) : actual;
        const y = rail.top + rail.height / 2 - box.top;
        screenCenter = box.left + actual;
        if (scale) {
          const show = !range.disabled && (hovered || pointer !== undefined);
          if (show) {
            const value = Math.round(scale.maximum * (center - left) / (right - left));
            const page = '第 ' + scale.pageAt(value) + ' / ' + pages + ' 页';
            const percent = scale.percent(value);
            if (pageLabel.textContent !== page) pageLabel.textContent = page;
            if (percentLabel.textContent !== percent) percentLabel.textContent = percent;
            host.style.setProperty('--preview-at', (box.left + center - rail.left) + 'px');
          }
          host.toggleAttribute('data-seek-preview', show);
          host.toggleAttribute('data-plain-cue', show && !useOptics && away && Math.abs(center - actual) > 14);
        }
        if (!useOptics) {
          delete lens.dataset.diameter;
          return;
        }
        const density = Math.min(view.devicePixelRatio || 1, 2);
        const width = Math.round(box.width * density);
        const height = Math.round(box.height * density);
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        context.setTransform(width / box.width, 0, 0, height / box.height, 0, 0);
        context.clearRect(0, 0, box.width, box.height);
        const style = view.getComputedStyle(surface);
        const trackColor = style.getPropertyValue('--progress-track').trim() || '#dce1e8';
        const accent = style.getPropertyValue('--progress-accent').trim() || '#002fa7';
        const t = clamp((radius - REST_RADIUS) / (PREVIEW_RADIUS - REST_RADIUS));
        const glass = t * t * (3 - 2 * t);
        const colors = { track: trackColor, played: accent,
          offset: preview ? actual - center : 0, preview: preview ? glass * .52 : 0 };
        paintRail(context, left, right, center, y, colors);
        if (glass > 0) {
          const field = optics(left - center, right - center, radius, colors);
          context.save();
          context.beginPath();
          context.arc(center, y, radius, 0, Math.PI * 2);
          context.clip();
          context.globalCompositeOperation = 'copy';
          context.drawImage(field, center - LENS_EXTENT / 2, y - LENS_EXTENT / 2, LENS_EXTENT, LENS_EXTENT);
          context.restore();
          drawRim(context, center, y, radius, theme === 'night' || theme === 'black', glass, panel);
        }
        if (glass < 1 || preview) {
          // At rest this is a single opaque, unadorned disk in the rail colour.
          // Merge the two marks when the cursor crosses the actual progress.
          const separate = preview ? clamp((Math.abs(actual - center) - radius - 4) / 6) : 0;
          const opacity = 1 - glass * (1 - separate);
          if (opacity > 0) {
            context.save();
            context.globalAlpha = opacity;
            context.fillStyle = accent;
            context.beginPath();
            context.arc(actual, y, REST_RADIUS - 2 * separate * glass, 0, Math.PI * 2);
            context.fill();
            context.restore();
          }
        }
        const diameter = String(Math.round(radius * 20) / 10);
        if (lens.dataset.diameter !== diameter) lens.dataset.diameter = diameter;
      }

      const release = event => {
        if (pointer === undefined || (event && event.pointerId !== undefined && pointer !== event.pointerId)) return;
        pointer = undefined;
        hovered = false;
        previewClientX = undefined;
        host.removeAttribute('data-astra-seek-grabbed');
        radiusTo(REST_RADIUS, 210);
        if (!panel && event?.type === 'pointerup' && !reduced.matches && !plain.matches) {
          landing = { ratio: ratioAtHandle(), end: view.performance.now() + 210 };
        }
      };
      const pageFocus = () => doc.activeElement?.matches('.page-navigation :focus-visible');
      const leave = () => {
        clearHover();
        if (pointer !== undefined || !hovered) return;
        hovered = false;
        radiusTo(REST_RADIUS, 150);
      };
      range.addEventListener('pointermove', event => {
        if (event.pointerType !== 'mouse' || pointer !== undefined || range.disabled) return;
        if (!panel) {
          if (event.buttons || pageFocus()) return;
          hoverX = event.clientX;
          // Crossing the track on the way to a button should not blank the page tools.
          if (hovered) {
            previewClientX = hoverX;
            schedule();
          } else if (hoverTimer === undefined) {
            hoverTimer = view.setTimeout(() => {
              hoverTimer = undefined;
              if (range.disabled || pointer !== undefined || pageFocus()) return;
              previewClientX = hoverX;
              hovered = true;
              radiusTo(PREVIEW_RADIUS, 135);
              schedule();
            }, HOVER_DELAY);
          }
          return;
        }
        const nearCenter = Math.abs(event.clientX - screenCenter) <= 10;
        if (nearCenter === hovered) return;
        hovered = nearCenter;
        radiusTo(hovered ? HOVER_RADIUS : REST_RADIUS, 130);
      }, events);
      range.addEventListener('pointerleave', leave, events);
      range.addEventListener('pointerdown', event => {
        if (range.disabled || !event.isPrimary || event.button !== 0) return;
        clearHover();
        pointer = event.pointerId;
        hovered = false;
        previewClientX = undefined;
        landing = undefined;
        host.setAttribute('data-astra-seek-grabbed', '');
        radiusTo(DRAG_RADIUS, 160);
      }, events);
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        doc.addEventListener(type, release, { ...events, capture: true });
      }
      if (!panel) {
        doc.addEventListener('keydown', event => {
          if (event.key === 'Tab' || (event.key === 'Escape' && event.target !== range)) leave();
        }, { ...events, capture: true });
        doc.addEventListener('focusin', event => {
          if (event.target.closest('.page-navigation, dialog, [popover]')) leave();
        }, events);
      } else {
        host.closest('[popover], #reader-appearance')?.addEventListener('animationend', schedule, events);
      }
      range.addEventListener('keydown', event => {
        landing = undefined;
        if (event.key === 'Escape') { leave(); release(); }
        if (/^(Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down))$/.test(event.key)) {
          leave();
          previewClientX = undefined;
          schedule();
        }
      }, events);
      canvas.addEventListener('contextlost', () => host.removeAttribute('data-astra-seek-ready'), events);
      canvas.addEventListener('contextrestored', schedule, events);
      range.addEventListener('input', schedule, events);
      reduced.addEventListener('change', schedule, events);
      plain.addEventListener('change', schedule, events);
      view.addEventListener('resize', schedule, events);
      view.addEventListener('blur', () => { leave(); release(); }, events);
      const sizes = new view.ResizeObserver(schedule);
      sizes.observe(host);
      const changes = new view.MutationObserver(schedule);
      changes.observe(surface, { attributeFilter: ['style'] });
      changes.observe(range, { attributeFilter: ['disabled', 'value', 'max', 'aria-valuetext'] });
      const reader = surface.closest('.reader-root');
      if (reader) changes.observe(reader, { attributeFilter: ['data-theme'] });
      this.cleanup = () => {
        clearHover();
        listeners.abort();
        sizes.disconnect();
        changes.disconnect();
        view.cancelAnimationFrame(frame);
      };
      schedule();
    }

    disconnectedCallback() {
      this.cleanup?.();
      this.cleanup = undefined;
    }
  }
  customElements.define('astra-seek-lens', AstraSeekLens);
}
