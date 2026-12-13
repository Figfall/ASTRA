import { cleanShelfFields, collectionNames } from './library-workspace.mjs';
import { readingIcon } from './reading-icons.mjs';
import { createProgressScale } from './reading-progress.mjs';
import { button, dialogBook, icon, node, panelSlider, readingButton, readingPageStart, select, updateWholeTranslationMeter } from './views.mjs';
import { makeVoiceDialogs } from './voice-dialog.mjs';
import { flattenOutline, mixedOptions } from './reader-panels.mjs';
import { applyOcrCorrection, revertOcrCorrection } from './ocr-review.mjs';
import { revisePageCorrection } from './correction-flow.mjs';
import { bookDisplayTitle, printableTitle } from './book-title.mjs';

const scanLayoutOptions = [['auto','自动'],['single','单页'],['double','左右双页']];
const detectorOptions = [['rapid','RapidOCR · 本地模型'],['windows','Windows OCR · 系统组件'],['paddle-vl','PaddleOCR-VL · 原图识别']];
const failure = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');

export function makeDialogs(api) {
  const { state, bridge } = api;
  const dialog = document.getElementById('popup');
  const close = () => dialog.close();
  let lastTab = 'recognition';
  let bookProgressView;
  const { voice, onlineVoice } = makeVoiceDialogs(api, { dialog, frame, close, pronunciation });
  dialog.addEventListener('close', () => { if (!dialog.open) api.cancelRecognition(); });
  document.addEventListener('astra-recognition-change', () => {
    const busy = api.recognitionBusy();
    for (const control of dialog.querySelectorAll('[data-recognition-busy]')) {
      control.disabled = busy || control.dataset.recognitionBusy === 'unavailable';
    }
    for (const control of dialog.querySelectorAll('[data-recognition-cancel]')) control.hidden = !busy;
  });
  function blockDuringRecognition(control) {
    control.dataset.recognitionBusy = control.disabled ? 'unavailable' : 'available';
    control.disabled ||= api.recognitionBusy();
    return control;
  }
  function cancelRecognitionButton() {
    const cancel = button('取消识别', () => api.cancelRecognition(), { tone: 'outline' });
    cancel.dataset.recognitionCancel = '';
    cancel.hidden = !api.recognitionBusy();
    return cancel;
  }
  function frame(title, className = '', { deferOpen = false } = {}) {
    bookProgressView = null;
    const body = node('div', { class: 'popup-body' });
    const actions = node('footer', { class: 'popup-actions' }, button('完成', close, { tone: 'primary' }));
    const header = node('h2', { id: 'popup-title' }, title);
    const panel = node('section', { class: 'popup-panel ' + className }, header, body, actions);
    dialog.setAttribute('aria-labelledby', 'popup-title');
    dialog.replaceChildren(panel);
    if (!deferOpen && !dialog.open) dialog.showModal();
    return { body, actions, panel, header };
  }
  function check(label, checked, onToggle) {
    return node('label', { class: 'label-field' },
      node('input', { type: 'checkbox', checked, onchange: event => onToggle(event.target.checked) }), label);
  }
  function choice(label, values, value, onChange) {
    return node('label', { class: 'label-field' }, label, select(label, values, value, onChange));
  }
  async function apply(action, target) {
    const previous = target?.disabled;
    if (target) target.disabled = true;
    try { return await action(); }
    catch (error) { api.notify(failure(error)); }
    finally { if (target) target.disabled = previous; }
  }

  function password(retry) {
    return new Promise(resolve => {
      const { body, actions } = frame(retry ? '密码不正确' : 'PDF 密码');
      const field = node('input', { type: 'password', 'aria-label': '打开密码', autocomplete: 'off' });
      let result = null;
      function submit() { result = field.value; close(); }
      body.append(node('p', {}, '请输入这本 PDF 的打开密码。'), field);
      field.addEventListener('keydown', event => { if (event.key === 'Enter') submit(); });
      actions.replaceChildren(button('取消', close), button('打开', submit, { tone: 'primary' }));
      dialog.addEventListener('close', () => { field.value = ''; resolve(result); }, { once: true });
      field.focus();
    });
  }

  function settings(start = lastTab) {
    const { body, panel, actions } = frame('设置', 'settings-panel', { deferOpen: true });
    body.id = 'settings-tab-content';
    body.tabIndex = 0;
    body.setAttribute('role', 'tabpanel');
    const tabBar = node('div', { class: 'tabs', role: 'tablist', 'aria-label': '设置类别' });
    panel.insertBefore(tabBar, body);
    const tabData = [['recognition','识别与校对'],['data','数据与读音'],['translation','翻译']];
    const done = actions.firstElementChild;
    let active;
    const translation = { enabled: !!api.prefs().translate };
    function switchTo(key, focus = false) {
      if (active === key) return;
      active = key;
      lastTab = key;
      const items = tabData.map(([name, label]) => {
        const item = button(label, () => switchTo(name, true), {
          id: 'settings-tab-' + name, tone: name === active ? 'selected' : 'plain',
        });
        item.setAttribute('role', 'tab');
        item.setAttribute('aria-selected', String(name === active));
        item.setAttribute('aria-controls', body.id);
        item.tabIndex = name === active ? 0 : -1;
        item.addEventListener('keydown', event => {
          if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
          event.preventDefault();
          const position = tabData.findIndex(row => row[0] === name);
          switchTo(tabData[(position + (event.key === 'ArrowLeft' ? 2 : 1)) % 3][0], true);
        });
        return item;
      });
      tabBar.replaceChildren(...items);
      body.setAttribute('aria-labelledby', 'settings-tab-' + active);
      if (focus) items[tabData.findIndex(row => row[0] === active)]?.focus();
      body.className = 'popup-body settings-' + active;
      body.replaceChildren();
      body.scrollTop = 0;
      translation.renderModel = undefined;
      translation.renderTrial = undefined;
      const showingTranslation = active === 'translation';
      actions.classList.toggle('translation-footer', showingTranslation);
      done.classList.toggle('primary', !showingTranslation);
      done.classList.toggle('outline', showingTranslation);
      actions.replaceChildren(done);
      if (active === 'recognition') return settingsRecognition(body);
      if (active === 'data') return settingsData(body);
      settingsTranslation(body, actions, translation, done);
    }
    switchTo(start);
    const selected = tabBar.querySelector('[aria-selected="true"]');
    selected.autofocus = true;
    if (!dialog.open) dialog.showModal();
    selected.focus({ preventScroll: true });
  }

  function settingsRecognition(body) {
    const prefs = api.prefs();
    const canIdentify = state.active?.kind === 'pdf';
    const status = node('p', { role: 'status' }, '');
    body.append(node('div', { class: 'setting-card' },
      node('h3', {}, '扫描件识别'),
      choice('页面布局', scanLayoutOptions, prefs.scanLayout === 'spread' ? 'double' : prefs.scanLayout,
        value => { api.settings({ scanLayout: value }); void api.paintPage(); }),
      choice('识别引擎', detectorOptions, prefs.detector, value => api.settings({ detector: value })),
      check('过滤页眉、页脚与页码', prefs.omitFurniture, value => { api.settings({ omitFurniture: value }); void api.paintPage(); }),
      node('div', { class: 'recognition-tools' },
        blockDuringRecognition(readingButton('重新识别本页', async () => {
          status.textContent = '正在识别本页…';
          try {
            const review = await api.recognize(api.prefs().detector, { imageReview: true });
            status.textContent = `识别 ${review.lines.length} 行，${review.findings.filter(finding => finding.status === 'pending').length} 项待复核。`;
          } catch (error) { status.textContent = failure(error); }
        }, { glyph: 'scan-text', tone: 'surface-action', disabled: !canIdentify })), cancelRecognitionButton(),
        blockDuringRecognition(readingButton('校对朗读文字', () => void correction(() => {
          settings('recognition');
          const trigger = dialog.querySelector('.settings-recognition [data-glyph="pencil"]');
          trigger?.focus({ preventScroll: true });
          trigger?.scrollIntoView({ block: 'nearest' });
        }), { glyph: 'pencil', disabled: !state.active }))),
      node('p', {}, '校对只修改本软件的朗读内容，原始 PDF 保持不变。'),
      status));
  }

  function settingsData(body) {
    const directory = node('input', { readonly: true, 'aria-label': '当前书架、校对和缓存的数据目录' });
    if (!bridge) directory.value = '独立预览未连接本机数据目录';
    void bridge?.backupDirectory().then(value => { directory.value = value || ''; directory.title = directory.value; })
      .catch(error => api.notify(failure(error)));
    body.append(readingButton('发音替换与自定义读音', () => pronunciation(() => {
      settings('data');
      dialog.querySelector('.settings-data > [data-glyph="pencil"]')?.focus({ preventScroll: true });
    }), { tone: 'outline', glyph: 'pencil' }),
      readingButton('在线语音设置', () => void onlineVoice(() => settings('data')), { glyph: 'headphones', disabled: !bridge }),
      node('div', { class: 'setting-card' }, node('h3', {}, '数据位置'), directory,
        node('p', {}, bridge ? '书架、书单、笔记、进度、校对与书签保存在此目录。备份不包含原书和音频缓存。' : '样书和阅读进度仅在本次预览中保留。'),
        button('备份与恢复', backup, { tone: 'outline', disabled: !bridge })));
  }

  function settingsTranslation(body, actions, draft, done) {
    const targetOptions = [
      ['zh-CN', '简体中文'], ['en', '英语'], ['de', '德语'], ['fr', '法语'],
      ['ja', '日语'], ['ko', '韩语'], ['es', '西班牙语'], ['ru', '俄语'],
    ];
    draft.target ??= api.prefs().translationTarget || 'zh-CN';
    const unchanged = () => draft.enabled === !!api.prefs().translate && draft.target === (api.prefs().translationTarget || 'zh-CN');
    const change = node('p', { class: 'translation-change', role: 'status' });
    const trial = draft.trial ??= { revision: 0, pending: false, output: '', note: '' };
    const canInspectModel = typeof bridge?.localStatus === 'function';
    const canTry = typeof bridge?.translate === 'function';

    const enable = check('启用本地翻译', draft.enabled, value => { draft.enabled = value; sync(); });
    const target = choice('译文语言', targetOptions, draft.target, value => {
      draft.target = value;
      resetSample();
      sync();
    });
    const restore = button('撤销更改', () => {
      const previousTarget = draft.target;
      draft.enabled = !!api.prefs().translate;
      draft.target = api.prefs().translationTarget || 'zh-CN';
      enable.querySelector('input').checked = draft.enabled;
      target.querySelector('select').value = draft.target;
      if (previousTarget !== draft.target) resetSample();
      sync('已撤销更改');
      done.focus({ preventScroll: true });
    });
    const save = button('保存设置', () => {
      if (unchanged()) return;
      const values = { translate: draft.enabled, translationTarget: draft.target };
      void api.applyTranslationSettings(values);
      sync('已保存设置');
      done.focus({ preventScroll: true });
    }, { tone: 'primary' });

    function sync(note) {
      const clean = unchanged();
      restore.disabled = clean;
      save.disabled = clean;
      change.textContent = note ?? (clean ? '' : '有未保存的更改');
    }

    const modelState = node('span', { class: 'translation-model-state', role: 'status' });
    const modelReason = node('p', { class: 'translation-model-reason' });
    const modelPath = node('input', { readonly: true, 'aria-label': '本地翻译模型路径' });
    const model = node('details', { class: 'translation-disclosure', open: draft.modelOpen,
      ontoggle: event => { draft.modelOpen = event.currentTarget.open; } },
      node('summary', {}, node('span', {}, '本地模型'), modelState),
      node('div', { class: 'translation-disclosure-body' }, modelReason, modelPath,
        node('p', { class: 'settings-note' }, '书页文字在本机处理。首次使用时需要加载模型。')));
    draft.renderModel = () => {
      const { caption, detail, location, unavailable } = draft.model;
      modelState.textContent = caption;
      modelState.classList.toggle('unavailable', Boolean(unavailable));
      modelReason.textContent = detail || '';
      modelReason.hidden = !detail;
      modelPath.value = location || '未检测到模型目录';
    };
    if (!draft.model) {
      draft.model = canInspectModel ? { caption: '检查中' }
        : { caption: '不可用', detail: '当前环境无法访问本地翻译模型。', unavailable: true };
      if (canInspectModel) {
        void Promise.resolve().then(() => bridge.localStatus()).then(value => {
          const available = Boolean(value?.translation?.available);
          draft.model = { caption: available ? '可用' : '不可用', location: value?.bundleRoot,
            detail: available ? '' : value?.translation?.reason || '未找到可用的本地翻译模型。', unavailable: !available };
          draft.renderModel?.();
        }).catch(error => {
          draft.model = { caption: '检查失败', detail: failure(error), unavailable: true };
          draft.renderModel?.();
        });
      }
    }

    const sampleText = node('p', { class: 'translation-sample' });
    const trialNote = node('p', { class: 'translation-trial-note', role: 'status' });
    const output = node('textarea', { readonly: true, rows: 3, 'aria-label': '本地翻译测试结果与原因', hidden: true });
    const test = button('测试翻译', runTrial, { tone: 'outline', disabled: !canTry });
    const testPanel = node('details', { class: 'translation-disclosure', open: draft.testOpen,
      ontoggle: event => { draft.testOpen = event.currentTarget.open; } },
      node('summary', {}, node('span', {}, '试译示例')),
      node('div', { class: 'translation-disclosure-body' },
        node('p', { class: 'settings-note' }, '试译使用固定示例。草稿设置由「保存设置」生效。'),
        sampleText, node('div', { class: 'translation-trial-actions' }, test, trialNote), output));

    function sampleFor(language) {
      return language === 'zh-CN' ? 'The sun rises in the east.' : '太阳从东方升起。';
    }
    draft.renderTrial = (reveal = false) => {
      sampleText.textContent = sampleFor(draft.target);
      test.setAttribute('aria-disabled', String(!canTry || trial.pending));
      trialNote.textContent = !canTry ? '当前环境无法试译。'
        : trial.pending ? (trial.target === draft.target ? '正在试译…' : '上一项试译仍在处理。') : trial.note;
      output.hidden = !trial.output;
      output.value = trial.output;
      if (reveal && trial.output && document.activeElement === test) {
        const viewport = body.getBoundingClientRect();
        const resultBelow = output.getBoundingClientRect().bottom - viewport.bottom + 3;
        const roomAbove = test.getBoundingClientRect().top - viewport.top - 4;
        body.scrollTop += Math.max(0, Math.min(resultBelow, roomAbove));
      }
    };
    function resetSample() {
      trial.revision++;
      trial.output = '';
      trial.note = '';
      draft.renderTrial?.();
    }
    async function runTrial() {
      if (!canTry || trial.pending) return;
      const targetLanguage = draft.target;
      const revision = trial.revision;
      trial.pending = true;
      trial.target = targetLanguage;
      trial.output = '';
      trial.note = '';
      draft.renderTrial?.();
      try {
        const result = await bridge.translate({ text: sampleFor(targetLanguage), targetLanguage,
          sourceLanguage: targetLanguage === 'zh-CN' ? undefined : 'zh' });
        if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('模型未返回译文。');
        if (revision === trial.revision) {
          trial.output = result.text;
          trial.note = '试译完成';
        }
      } catch (error) {
        if (revision === trial.revision) {
          trial.output = failure(error);
          trial.note = '试译未完成';
        }
      } finally {
        trial.pending = false;
        draft.renderTrial?.(true);
      }
    }

    body.append(node('div', { class: 'translation-form' },
      node('div', { class: 'translation-preferences' }, enable, target), model, testPanel));
    actions.replaceChildren(change, node('div', { class: 'translation-commit' }, restore, save, done));
    draft.renderModel();
    draft.renderTrial();
    sync();
  }

  // Subpages share a single native dialog. Unbind their cancel handler before returning.
  function onSubpageExit(panel, back) {
    if (!back) return close;
    const life = new AbortController();
    function leave() {
      life.abort();
      back();
    }
    dialog.addEventListener('cancel', event => {
      if (!panel.isConnected) return;
      event.preventDefault();
      leave();
    }, { signal: life.signal });
    dialog.addEventListener('close', () => {
      if (!dialog.open || !panel.isConnected) life.abort();
    }, { signal: life.signal });
    return leave;
  }

  function pronunciation(back) {
    const { body, panel, actions } = frame('发音替换与自定义读音', 'pronunciation-panel');
    const leave = onSubpageExit(panel, back);
    const rules = new Map((api.prefs().pronunciationRules || []).map(rule => Array.isArray(rule) ? rule : [rule.from, rule.to]));
    const list = node('div', { class: 'pronunciation-list', role: 'list', 'aria-label': '读音替换规则' });
    const original = node('input', { 'aria-label': '原词', placeholder: '原词', maxlength: 4096 });
    const replacement = node('input', { 'aria-label': '朗读为', placeholder: '朗读为', maxlength: 4096 });
    const submit = node('button', { type: 'submit', class: 'button outline' }, '添加');
    const status = node('span', { id: 'pronunciation-status', class: 'pronunciation-status', role: 'status' });
    const empty = node('div', { class: 'pronunciation-empty' },
      node('strong', {}, '暂无自定义读音'), node('span', {}, '例如，原词填「单于」，朗读为填「蝉于」'));
    const items = new Map();
    let editing;

    function refresh(event) {
      if (event?.isComposing) return;
      const match = items.get(original.value.trim());
      if (editing !== match) {
        editing?.removeAttribute('data-editing');
        editing = match;
        editing?.setAttribute('data-editing', '');
        submit.textContent = editing ? '更新' : '添加';
        if (editing) editing.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      }
      empty.hidden = rules.size > 0;
      const summary = rules.size ? '共 ' + rules.size + ' 条读音' : '';
      if (status.textContent !== summary) status.textContent = summary;
      status.removeAttribute('data-error');
      for (const input of [original, replacement]) {
        input.removeAttribute('aria-invalid');
        input.removeAttribute('aria-describedby');
      }
    }

    function makeItem(from, to) {
      const remove = readingButton('删除 ' + from, () => {
        const next = item.nextElementSibling || item.previousElementSibling;
        rules.delete(from);
        items.delete(from);
        item.remove();
        refresh();
        (next?.querySelector('button') || original).focus();
      }, { glyph: 'x', iconOnly: true });
      const item = node('div', { class: 'pronunciation-row', role: 'listitem' },
        node('span', {}, from), node('span', {}, to), remove);
      items.set(from, item);
      return item;
    }
    const form = node('form', { class: 'pronunciation-row', oninput: refresh, onsubmit: event => {
      event.preventDefault();
      const from = original.value.trim();
      const to = replacement.value.trim();
      if (!from || !to || ['__proto__', 'constructor', 'prototype'].includes(from)) {
        const input = from && !to ? replacement : original;
        status.textContent = !from ? '请填写原词' : !to ? '请填写替换读音' : '请更换原词';
        status.setAttribute('data-error', '');
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', status.id);
        input.focus();
        return;
      }
      const existing = items.get(from);
      const item = existing || makeItem(from, to);
      if (existing) item.children[1].textContent = to;
      else list.append(item);
      rules.set(from, to);
      original.value = replacement.value = '';
      refresh();
      original.focus({ preventScroll: true });
      item.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      if (!document.querySelector('.reader-root[data-theme="e-ink"]') &&
          window.matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)').matches) {
        item.animate([{ backgroundColor: '#dce9ff' }, { backgroundColor: '#eaf2ff', offset: .58 },
          { backgroundColor: 'transparent' }], { duration: 690, easing: 'ease-out' });
      }
    } }, original, replacement, submit);

    form.addEventListener('compositionend', refresh);
    const headings = node('div', { class: 'pronunciation-row pronunciation-head', 'aria-hidden': 'true' },
      node('span', {}, '原词'), node('span', {}, '朗读为'));
    for (const [from, to] of rules) list.append(makeItem(from, to));
    body.append(node('p', {}, '只替换朗读发音，阅读正文保持原样。'), headings, list, empty, form);
    actions.replaceChildren(status, button('取消', leave), button('保存', () => {
      api.settings({ pronunciationRules: [...rules].map(([from, to]) => ({ from, to })) });
      leave();
    }, { tone: 'primary' }));
    refresh();
    original.focus({ preventScroll: true });
  }

  function selectedTextCoverage(rectangles, { left, right, top, bottom }) {
    const fragments = rectangles.map(box => ({
      left: Math.max(left, box.left), right: Math.min(right, box.right),
      top: Math.max(top, box.top), bottom: Math.min(bottom, box.bottom),
    })).filter(box => box.left < box.right && box.top < box.bottom);
    const edges = [...new Set(fragments.flatMap(box => [box.top, box.bottom]))].sort((a, b) => a - b);
    const coverage = [];
    // Range can report both an inline wrapper and its text, so count each visible pixel once.
    for (let index = 1; index < edges.length; index++) {
      const start = edges[index - 1];
      const end = edges[index];
      const intervals = fragments.filter(box => box.top < end && box.bottom > start).sort((a, b) => a.left - b.left);
      let previous;
      for (const box of intervals) {
        if (previous && previous.right >= box.left) previous.right = Math.max(previous.right, box.right);
        else {
          previous = { left: box.left, right: box.right, top: start, bottom: end };
          coverage.push(previous);
        }
      }
    }
    return coverage;
  }

  function positionSentenceMenu(panel, { x, y, rect, bounds, selectionRects }) {
    const gap = 6;
    const left = Math.max(8, bounds.left + 8);
    const right = Math.min(innerWidth, bounds.right) - 8;
    const top = Math.max(0, bounds.top) + 4;
    const bottom = Math.min(innerHeight, bounds.bottom) - 4;
    const content = selectedTextCoverage(selectionRects?.length ? selectionRects : rect ? [rect] : [], bounds);
    const limits = content.reduce((edges, box) => ({
      left: Math.min(edges.left, box.left), right: Math.max(edges.right, box.right),
      top: Math.min(edges.top, box.top), bottom: Math.max(edges.bottom, box.bottom),
    }), { left: x, right: x, top: y, bottom: y });
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    panel.style.setProperty('--sentence-menu-max-width', Math.max(0, right - left) + 'px');
    panel.toggleAttribute('data-short', bottom - top < 140 && panel.childElementCount === 1);
    let best;
    function place(inline) {
      panel.toggleAttribute('data-inline', inline);
      const w = panel.offsetWidth, h = panel.offsetHeight;
      if (w > right - left || h > bottom - top || panel.scrollWidth > panel.clientWidth + 1 ||
          panel.scrollHeight > panel.clientHeight + 1) return;
      const xp = [x - w/2, x + gap, x - w - gap, limits.left - w - gap, limits.right + gap, left, right - w];
      const yp = [limits.bottom + gap, limits.top - h - gap, y - h/2, (rect?.bottom ?? y) + gap,
        (rect?.top ?? y) - h - gap, top, bottom - h];
      // Check the actual line fragments. A short line may leave a useful gap within a multiline selection.
      const xs = new Set(xp.map(n => clamp(n, left, right - w)));
      const ys = new Set(yp.map(n => clamp(n, top, bottom - h)));
      for (const tx of xs) for (const ty of ys) {
        const dx = Math.max(tx - x, x - tx - w, 0);
        const dy = Math.max(ty - y, y - ty - h, 0);
        let overlap = 0, clearance = Infinity;
        for (const box of content) {
          const gx = Math.max(tx - box.right, box.left - tx - w);
          const gy = Math.max(ty - box.bottom, box.top - ty - h);
          clearance = Math.min(clearance, Math.max(gx, gy));
          if (gx < 0 && gy < 0) {
            overlap += (Math.min(tx + w, box.right) - Math.max(tx, box.left))
              * (Math.min(ty + h, box.bottom) - Math.max(ty, box.top));
          }
        }
        const tight = clearance < gap - .1;
        const score = (overlap > 0 ? 100000 + overlap : 0) + (tight ? 10000 : 0)
          + (dx === 0 && dy === 0 ? 5000 : 0) + Math.hypot(dx, dy)
          + Math.abs(tx + w/2 - x) * .035 + Math.abs(ty + h/2 - y) * .015;
        if (!best || score < best.score) best = { tx, ty, score, inline, overlap, tight, nearPointer: dx === 0 && dy === 0 };
      }
    }
    place(false);
    if (panel.childElementCount > 1 && (!best || best.tight)) place(true);
    // If the selection fills a short viewport, reuse the page bar until the menu closes.
    if (!best || best.overlap > 0 || best.nearPointer) {
      const pages = panel.parentElement.querySelector('.page-navigation');
      const above = !pages?.clientHeight;
      const nav = above ? panel.parentElement.querySelector('#reader-find:not([hidden])') : pages;
      if (nav && getComputedStyle(nav).visibility === 'visible' && nav.clientHeight >= 36) {
        panel.toggleAttribute('data-inline', panel.childElementCount > 1);
        panel.setAttribute('data-dock', above ? 'find' : 'pages');
        const bar = nav.getBoundingClientRect();
        const w = panel.offsetWidth, h = panel.offsetHeight;
        if (w <= right - left && panel.scrollWidth <= panel.clientWidth + 1 && h <= bar.height + 1 &&
            panel.scrollHeight <= panel.clientHeight + 1 && bar.bottom <= innerHeight && (above ? bar.bottom <= bounds.top + 1 : bar.top >= bounds.bottom - 1)) {
          best = { tx: clamp(bar.left + (bar.width - w)/2, left, right - w),
            ty: bar.top + (bar.height - h)/2, inline: panel.hasAttribute('data-inline') };
        } else panel.removeAttribute('data-dock');
      }
    }
    panel.toggleAttribute('data-inline', !!best?.inline);
    if (!best) panel.style.setProperty('--sentence-menu-max-height', Math.max(0, bottom - top) + 'px');
    const tx = best?.tx ?? left, ty = best?.ty ?? top;
    panel.style.left = tx + 'px';
    panel.style.top = ty + 'px';
    const px = clamp(x - tx, 0, panel.offsetWidth), py = clamp(y - ty, 0, panel.offsetHeight);
    panel.style.transformOrigin = px + 'px ' + py + 'px';
    panel.style.setProperty('--sentence-rise', ty > y ? '-3px' : ty + panel.offsetHeight < y ? '3px' : '0px');
  }

  function anchored(anchor, name, className, point) {
    const owner = anchor?.closest('.reader-root, .shelf-root');
    if (!owner) return;
    const old = document.querySelector('.reader-popover');
    if (old) {
      const same = !point && old.dataset.anchor === anchor.id && !old.hasAttribute('data-leaving');
      if (old.matches(':popover-open')) old.hidePopover();
      old.remove();
      if (same) return;
    }
    const aboveAnchor = className === 'playback-popover';
    const panel = node('section', { popover: 'auto', role: 'dialog', 'aria-label': name,
      'data-anchor': anchor.id, class: 'reader-popover ' + className });
    // Clicking a heading or a gap must not redirect reading shortcuts to the page below.
    panel.tabIndex = -1;
    if (point && !point.keyboard) panel.setAttribute('data-pointer', '');
    const listeners = new AbortController();
    const previousFocus = point && anchor.contains(document.activeElement) ? document.activeElement : anchor;
    const closePanel = (focus = false) => {
      panel.toggleAttribute('data-leaving', true);
      if (panel.matches(':popover-open')) panel.hidePopover();
      if (focus) (previousFocus.isConnected ? previousFocus : anchor).focus({ preventScroll: true });
    };
    function position() {
      if (!panel.isConnected || !anchor.isConnected) return;
      if (point) {
        positionSentenceMenu(panel, point);
        return;
      }
      const box = anchor.getBoundingClientRect();
      const bottomSpace = innerHeight - box.bottom - 6 - 8;
      if (aboveAnchor) panel.style.setProperty('--playback-panel-limit', Math.max(0, box.top - 18) + 'px');
      if (className === 'reader-tool-popover') {
        panel.style.setProperty('--reader-tools-menu-limit', Math.max(0, Math.floor(bottomSpace)) + 'px');
      }
      const safeRight = Math.max(8, innerWidth - panel.offsetWidth - 8);
      const x = Math.min(safeRight, Math.max(8, box.right - panel.offsetWidth));
      const y = aboveAnchor ? Math.max(8, box.top - panel.offsetHeight - 10) :
        Math.max(8, Math.min(box.bottom + 6, innerHeight - panel.offsetHeight - 8));
      panel.style.left = x + 'px';
      panel.style.top = y + 'px';
    }
    const controls = (container = panel) => [...container.querySelectorAll(':is(button, input, select):enabled')]
      .filter(control => control.tabIndex >= 0 && control.getClientRects().length);
    function reveal(control) {
      if (!panel.contains(control)) return;
      (control.closest('.playback-option') || control).scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    panel.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing || panel.querySelector('select:open')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closePanel(true);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (point) panel.removeAttribute('data-pointer');
      if (!point && event.key === 'F1') {
        event.preventDefault();
        const index = controls().indexOf(document.activeElement);
        closePanel(true);
        help(anchor, () => {
          if (!anchor.isConnected || document.querySelector(':popover-open')) return;
          if (aboveAnchor) playback(anchor);
          else tools(anchor);
          const next = owner.querySelector('.reader-popover:popover-open');
          if (next) (index < 0 ? next : controls(next)[index])?.focus();
        });
        return;
      }
      const arrow = !aboveAnchor && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key);
      const horizontal = point && panel.hasAttribute('data-inline') && ['ArrowLeft', 'ArrowRight'].includes(event.key);
      if (!arrow && !horizontal && event.key !== 'Tab') return;
      const items = controls();
      if (!items.length) return;
      const index = items.indexOf(document.activeElement);
      const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' || (event.key === 'Tab' && event.shiftKey) ? -1 : 1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
        ((index < 0 && step < 0 ? 0 : index) + step + items.length) % items.length;
      event.preventDefault();
      items[next].focus({ preventScroll: true });
      reveal(items[next]);
    }, { signal: listeners.signal });
    panel.addEventListener('beforetoggle', event => {
      if (event.newState !== 'closed') return;
      panel.inert = true;
      if (!point) anchor.setAttribute('aria-expanded', 'false');
      listeners.abort();
    });
    panel.addEventListener('toggle', event => {
      if (event.newState !== 'closed') return;
      panel.toggleAttribute('data-leaving', true);
      // Let the native top layer finish fading. A new trigger can remove this node immediately.
      const fade = panel.getAnimations().find(a => a.transitionProperty === 'opacity');
      if (fade) fade.finished.then(() => panel.remove(), () => panel.remove());
      else panel.remove();
    });
    owner.append(panel);
    return { panel, closePanel, position, show(focus) {
      panel.showPopover();
      position();
      const options = { signal: listeners.signal };
      if (point) {
        const dismiss = () => {
          if (panel.matches(':popover-open')) closePanel(panel.contains(document.activeElement));
        };
        anchor.addEventListener('scroll', dismiss, { ...options, capture: true });
        window.addEventListener('resize', dismiss, options);
        panel.addEventListener('focusout', event => {
          if (panel.matches(':popover-open') && !panel.contains(event.relatedTarget)) closePanel();
        }, options);
      } else {
        anchor.setAttribute('aria-expanded', 'true');
        window.addEventListener('resize', () => {
          position();
          reveal(document.activeElement);
        }, options);
      }
      focus?.focus({ preventScroll: true });
    } };
  }

  function tools(anchor) {
    const popup = anchored(anchor, '阅读工具', 'reader-tool-popover');
    if (!popup) return;
    const open = action => () => { popup.closePanel(true); action(); };
    const detect = readingButton('重新识别本页', open(() => void api.recognize(api.prefs().detector, { imageReview: true })
      .then(() => api.notify('本页识别完成。')).catch(error => api.notify(failure(error)))), {
      glyph: 'scan-text', disabled: state.active.kind !== 'pdf' || api.recognitionBusy(),
    });
    popup.panel.append(
      node('small', {}, '目录与位置'),
      readingButton('返回阅读位置', open(api.previousLocation), { glyph: 'undo-2', disabled: !state.history.length }),
      readingButton('跨书搜索', open(() => api.librarySearch()), { glyph: 'books' }),
      readingButton('编辑目录', open(outline), { glyph: 'list-tree' }),
      node('small', {}, '文字处理'),
      readingButton('校对本页文字', open(() => void correction()), { glyph: 'pencil', disabled: api.recognitionBusy() }),
      detect,
      readingButton('原图复核与识别证据', open(() => void evidence()), { glyph: 'scan-search', disabled: state.active.kind !== 'pdf' }),
      readingButton('离线翻译本页', open(() => void translateCurrentPage().catch(error => api.notify(failure(error)))), { glyph: 'languages', disabled: !bridge }),
      readingButton('导出正文与 OCR', open(api.exportReadingText), { glyph: 'download', disabled: !!state.active.protected }),
      ...(!state.active.protected && !state.active.translationJob
        ? [readingButton('开始整本翻译', open(() => void api.toggleWholeTranslation()), { glyph: 'languages' })] : []),
      node('small', {}, '应用'),
      readingButton('应用设置', open(() => settings()), { glyph: 'settings-2' }),
      readingButton('快捷操作', open(() => help(anchor)), { glyph: 'circle-help' }));
    const panel = popup.panel;
    const hint = (item, key, text = key) => {
      item.setAttribute('aria-keyshortcuts', key);
      item.append(node('kbd', { 'aria-hidden': 'true' }, text));
    };
    hint(panel.querySelector('[data-glyph="undo-2"]'), 'Alt+ArrowLeft', 'Alt+←');
    hint(panel.lastElementChild, 'F1');
    // A stationary pointer can hover a different row after keyboard navigation.
    // Only the latest input gets a highlight. Leave actual focus on the button.
    panel.addEventListener('keydown', () => panel.removeAttribute('data-mouse'), { capture: true });
    panel.addEventListener('pointermove', event => {
      if ((event.movementX || event.movementY) && !panel.hasAttribute('data-mouse')) {
        panel.setAttribute('data-mouse', '');
      }
    });
    popup.show(popup.panel.querySelector('button:not(:disabled)'));
  }

  async function translateCurrentPage() {
    if (!bridge) throw new Error('本地翻译不可用。');
    const result = await api.translateCurrent();
    api.notify(result?.values.length ? '本页翻译已完成。' : '该页没有可翻译的外文。');
  }

  function pageTranslations(source, record, anchor = document.activeElement) {
    const values = (record?.values || []).filter(value => typeof value.text === 'string' && value.text.trim())
      .toSorted((left, right) => left.start - right.start || left.end - right.end);
    const language = record?.targetLanguage || 'zh-CN';
    const { body, panel, actions } = frame('本页译文', 'page-translation-panel');
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', '本页译文列表');
    if (values.length) {
      body.append(node('p', { class: 'page-translation-note' }, `译文按原文顺序显示，共 ${values.length} 处。`),
        node('ol', { class: 'page-translation-list' }, values.map((value, index) =>
          node('li', { class: 'page-translation-item' },
            node('h3', {}, `译文 ${index + 1} · ${value.inline ? '短语' : '段落'}`),
            node('p', { class: 'page-translation-text', lang: language }, value.text),
            node('p', { class: 'page-translation-source' },
              node('span', { class: 'page-translation-source-label' }, '原文 '), source.slice(value.start, value.end))))));
    } else {
      body.append(node('p', { role: 'status' }, '本页还没有已完成的译文。'));
    }

    const status = node('span', { class: 'page-translation-copy-status', role: 'status' });
    const copy = button('复制全部译文', async () => {
      const text = values.map(value => value.text).join('\n\n');
      try {
        if (bridge) await bridge.copyText(text);
        else await navigator.clipboard.writeText(text);
        status.textContent = '已复制本页全部译文。';
      } catch {
        status.textContent = '复制失败。可选中文本后按 Ctrl+C。';
      }
    }, { glyph: 'copy', tone: 'outline', disabled: !values.length });
    actions.prepend(status, copy);
    restoreDialogFocus(panel, () => {
      const target = anchor?.isConnected ? anchor : (anchor?.id ? document.getElementById(anchor.id) : null);
      return target && !target.disabled && !target.closest('[hidden]') ? target : document.getElementById('reading-stage');
    });
    body.focus({ preventScroll: true });
  }

  function copyFailureReason(reason, status) {
    return button('复制原因', async () => {
      const text = reason();
      if (!text) return;
      let message;
      try {
        if (bridge) await bridge.copyText(text);
        else await navigator.clipboard.writeText(text);
        message = '已复制完整原因。';
      } catch {
        message = '复制失败。可选中文本后按 Ctrl+C。';
      }
      if (reason() === text) status.textContent = message;
    }, { glyph: 'copy', tone: 'outline' });
  }

  function failureDetails(reason, anchor, { title, label, kind, location }) {
    const { body, panel, actions } = frame(title, kind + '-failure-panel failure-reason-panel');
    const text = String(reason ?? '');
    const locationId = 'failure-reason-location';
    if (location) body.append(node('p', { id: locationId, class: 'failure-reason-location' }, location));
    const details = node('textarea', { readonly: true, spellcheck: 'false', 'aria-label': label,
      'aria-describedby': location ? locationId : null }, text);
    const status = node('span', { class: 'failure-reason-status' + (kind === 'translation' ? ' translation-failure-status' : ''),
      role: 'status' });
    const copy = copyFailureReason(() => text, status);
    copy.disabled = !text;
    body.append(details);
    actions.prepend(status, copy);
    if (anchor) restoreDialogFocus(panel, () => {
      const target = anchor.isConnected ? anchor : (anchor.id && document.getElementById(anchor.id));
      return target && !target.disabled && !target.closest('[hidden]') ? target : document.getElementById('reading-stage');
    });
    details.focus({ preventScroll: true });
  }

  function translationFailure(reason, anchor) {
    failureDetails(reason, anchor, { kind: 'translation', title: '本地翻译失败原因', label: '完整翻译失败原因' });
  }

  function playbackFailure(reason, location, anchor) {
    failureDetails(reason, anchor, { kind: 'playback', title: '朗读中断', label: '朗读中断原因', location });
  }

  function playback(anchor) {
    const popup = anchored(anchor, '声音与播放', 'playback-popover');
    if (!popup) return;
    const prefs = api.prefs();
    const level = Math.round(prefs.volume * 100);
    const volume = node('output', { for: 'playback-volume-range' }, level + '%');
    const field = node('input', { id: 'playback-volume-range', type: 'range', min: 0, max: 100, value: level,
      oninput: event => {
        volume.textContent = event.target.value + '%';
        api.settings({ volume: Number(event.target.value) / 100 }, { persist: false });
      },
      onchange: event => api.settings({ volume: Number(event.target.value) / 100 }) });

    const countdown = node('span', { class: 'playback-countdown', role: 'status' });
    // Keep live announcements at minute granularity. The visible clock
    // reads the actual deadline, including after reopening the panel.
    const clock = node('span', { class: 'playback-clock', 'aria-hidden': 'true' });
    const timing = select('睡眠定时', [[0, '关闭定时'], ...[5, 10, 15, 20, 30, 45, 60].map(minutes => [minutes, minutes + ' 分钟'])],
      api.sleepMinutes(), value => { api.sleep(Number(value)); updateCountdown(); });
    timing.id = 'playback-timer-choice';
    let timer;
    function updateCountdown() {
      clearTimeout(timer);
      const remaining = Math.max(0, api.sleepRemaining() || 0);
      if (!remaining) timing.value = '0';
      const status = remaining ? `剩余 ${Math.ceil(remaining / 60000)} 分钟` : '定时已关闭';
      countdown.toggleAttribute('data-inactive', !remaining);
      if (status !== countdown.textContent) countdown.textContent = status;
      if (!remaining) return;
      const seconds = Math.ceil(remaining / 1000);
      const two = n => String(n).padStart(2, '0');
      clock.textContent = `剩余 ${two(Math.floor(seconds / 60))}:${two(seconds % 60)}`;
      const duration = api.sleepMinutes() * 60000;
      clock.style.setProperty('--sleep-left', Math.min(1, remaining / (duration || remaining)) + 'turn');
      timer = setTimeout(() => {
        if (popup.panel.isConnected && popup.panel.matches(':popover-open')) updateCountdown();
      }, remaining % 1000 || 1000);
    }
    popup.panel.addEventListener('beforetoggle', event => {
      if (event.newState === 'closed') clearTimeout(timer);
    });

    const mixed = select('外文读法', mixedOptions, prefs.mixedLanguage?.split('-')[0] || 'auto',
      value => api.settings({ mixedLanguage: value }));
    mixed.id = 'playback-mixed-choice';
    if (!mixed.value) mixed.value = 'auto';
    mixed.disabled = !prefs.mixedReading;
    const languageLabel = node('label', { for: mixed.id }, '外文读法');
    languageLabel.addEventListener('click', event => {
      if (!mixed.showPicker || mixed.disabled || !event.isTrusted) return;
      mixed.focus({ preventScroll: true });
      try {
        mixed.showPicker();
        event.preventDefault();
      } catch { /* The native label can still focus the select. */ }
    });
    const language = node('div', { id: 'playback-language', class: 'playback-option playback-language', hidden: !prefs.mixedReading },
      languageLabel, mixed);
    const mixedToggle = node('input', { type: 'checkbox', role: 'switch', checked: prefs.mixedReading, 'aria-controls': language.id,
      onchange: event => {
        const enabled = event.currentTarget.checked;
        language.hidden = mixed.disabled = !enabled;
        api.settings({ mixedReading: enabled });
        popup.position();
        if (enabled) language.scrollIntoView({ block: 'nearest' });
      } });
    const content = node('div', { class: 'playback-content' }, node('div', { class: 'playback-options' },
      node('div', { class: 'playback-option playback-volume' }, node('label', { for: field.id }, '朗读音量'), panelSlider(field), volume),
      node('div', { class: 'playback-option playback-timer' },
        node('div', {}, node('label', { for: timing.id }, '睡眠定时'), countdown, clock), timing),
      node('div', { class: 'playback-reading' },
        node('label', { class: 'playback-option playback-mixed' }, node('span', {}, '中外文混合朗读'), mixedToggle),
        language)));
    const available = api.voice.audioAvailable() || api.voice.localAvailable();
    const stop = readingButton('立即停止朗读', () => { api.stop(); updateCountdown(); }, { glyph: 'square', tone: 'outline' });
    stop.title = '停止朗读并关闭睡眠定时';
    popup.panel.append(
      node('div', { class: 'reader-panel-title' }, node('h2', {}, '声音与播放'),
        readingButton('关闭播放设置', () => popup.closePanel(true), { glyph: 'x', iconOnly: true })),
      content,
      node('footer', { class: 'playback-footer' },
        node('span', { class: 'playback-status', 'data-unavailable': available ? null : '' }, available ? '声音已就绪' : '本机声音不可用'),
        stop));
    updateCountdown();
    popup.show(field);
  }

  async function correction(back) {
    if (!state.active || api.recognitionBusy()) return;
    const page = state.page;
    const book = state.active;
    const { body, panel, actions } = frame('校对本页文字', 'correction-panel', { deferOpen: true });
    const leave = onSubpageExit(panel, back);
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', '参考原页与校对正文');
    const field = node('textarea', { 'aria-label': '本页朗读正文', rows: 7, disabled: true });
    const preview = node('div', { class: 'correction-preview', 'aria-label': '校对参考原页' },
      node('p', {}, '本页原图尚未准备好。', node('br'), '可取消后切换「原页」查看，再打开校对。'));
    const sideBySide = node('div', { class: 'correction-columns' },
      book.kind === 'pdf' ? preview : null, field);
    body.append(node('p', {}, `第 ${page} 页 · 对照原文修改文字，保存后返回阅读。原书保持不变，校对历史可以恢复。`), sideBySide);
    if (book.kind === 'pdf') void api.imageAt(page).then(image => {
      if (image && preview.isConnected) preview.replaceChildren(node('img', { alt: `PDF 第 ${page} 页原页`, src: image }));
    }).catch(() => {});
    const review = book.reviewedPages?.[page];
    const pending = [];
    const audit = [];
    for (const line of review?.lines || []) {
      if (!line.findings?.some(item => item.status === 'pending')) continue;
      const alternatives = [...new Set([line.proposal?.text, ...(line.alternatives || []).map(value => value.text)])]
        .filter(value => value && value !== line.text);
      if (alternatives.length) pending.push(alternatives.join(' / '));
      audit.push(`待核对：${line.originalText || line.text}${alternatives.length ? ' · 候选 ' + alternatives.join(' / ') : ''}（尚未替换）`);
    }
    for (const item of review?.corrections || []) {
      if (!item.active || item.source === 'manual') continue;
      const changes = item.evidence?.filter?.(entry => entry.original && entry.text) || [];
      audit.unshift(...(changes.length ? changes.map(change => `已确认：${change.original} → ${change.text}`)
        : [`已确认：${item.before} → ${item.after}`]));
    }
    function report(label, accessibleName, values) {
      if (!values.length) return;
      const readOnly = node('textarea', { readonly: true, 'aria-label': accessibleName, rows: 3 });
      readOnly.value = values.join('\n');
      body.append(node('label', { class: 'correction-report' }, label, readOnly));
    }
    report('以下图片文字尚未确认，暂未加入朗读。请对照 PDF 原页后决定是否补入上方正文。', '待核对的图片文字候选', pending);
    report('识别复核：已确认的字形用于阅读；待核对项保留原识别，请对照左侧原页。', '原图识别复核记录', audit);
    const current = book.corrections?.[page];
    const versions = (current?.history || []).filter(value => typeof value === 'string');
    if (current?.text && current.active === false) versions.unshift(current.text);
    const status = node('p', { role: 'status', class: 'correction-status' });
    let committing = false;
    async function commit(text, target) {
      if (committing) return;
      committing = true;
      await apply(async () => {
        try {
          await api.revisePage(page, book.id, latest => ({
            corrections: { ...latest.corrections, [page]: text == null
              ? { ...latest.corrections?.[page], active: false } : revisePageCorrection(latest.corrections?.[page], text) },
          }));
          if (panel.isConnected && dialog.open) close();
        } catch (error) { status.textContent = failure(error); }
      }, target);
      committing = false;
    }
    const restore = button('恢复所选版本', event => void commit(versions[Number(history.value)], event.currentTarget),
      { disabled: true, tone: 'outline' });
    const history = select('校对历史', [['','选择历史'], ...versions.map((value, index) => [index, value.replace(/\s+/g, ' ').slice(0, 52)])],
      '', value => { restore.disabled = value === '' || field.disabled; });
    if (versions.length) body.append(node('div', { class: 'correction-history' }, node('label', { class: 'label-field' }, '校对历史', history), restore));
    if (current?.active) body.append(button('恢复提取文字', event => void commit(null, event.currentTarget), { tone: 'outline' }));
    body.append(status);
    const save = button('保存校对', event => void commit(field.value, event.currentTarget), { tone: 'primary', disabled: true });
    actions.replaceChildren(button('取消', leave, { tone: 'outline' }), save);
    body.autofocus = true;
    if (!dialog.open) dialog.showModal();
    body.focus({ preventScroll: true });
    try {
      const text = await api.textAt(page);
      if (!field.isConnected || !dialog.open || book.id !== state.active?.id) return;
      field.value = text;
      field.disabled = false;
      save.disabled = false;
      restore.disabled = history.value === '';
      if (document.activeElement === body) field.focus({ preventScroll: true });
    } catch (error) { status.textContent = failure(error); }
  }

  async function evidence() {
    const page = state.page;
    const bookId = state.active?.id;
    const { body, actions } = frame('原图复核与识别证据', 'ocr-evidence-panel', { deferOpen: true });
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', '本页识别证据');
    const status = node('p', { class: 'ocr-evidence-status', role: 'status' });
    const details = node('ul', { class: 'ocr-evidence-list' });
    function render(review) {
      if (!review) {
        status.textContent = api.automaticText(page) === undefined ? '尚未识别本页。' : '本页已完成快速识别。可用「原图复核」生成字形证据。';
        return;
      }
      status.textContent = `${review.lines.length} 行，${review.findings.filter(finding => finding.status === 'pending').length} 项待复核。`;
      details.replaceChildren(...review.lines.filter(line => line.findings?.length || line.alternatives?.length).slice(0, 32).map(line => {
        const edit = node('input', { type: 'text' });
        edit.value = line.text;
        const rowLabel = '第 ' + (review.lines.indexOf(line) + 1) + ' 行识别文字';
        const alternatives = (line.alternatives || []).map(value => value.text).filter(Boolean).join(' / ');
        return node('li', {},
          node('label', { class: 'ocr-evidence-field' }, node('span', {}, rowLabel), edit),
          alternatives ? node('p', { class: 'ocr-evidence-candidates' }, '候选文字 · ' + alternatives) : null,
          button('保存该行', async () => {
            const next = applyOcrCorrection(review, { lineId: line.id, text: edit.value, reason: '人工复核' });
            await api.revisePage(page, bookId, book => ({ reviewedPages: { ...book.reviewedPages, [page]: next } }));
            render(next);
          }, { tone: 'outline' }));
      }), ...review.corrections.filter(item => item.active).map(item => node('li', {},
        node('p', { class: 'ocr-evidence-revision' }, item.reason),
        button('撤销这条修订', async () => {
          const next = revertOcrCorrection(review, item.id);
          await api.revisePage(page, bookId, book => ({ reviewedPages: { ...book.reviewedPages, [page]: next } }));
          render(next);
        }, { tone: 'outline' }))));
    }
    body.append(status, details);
    actions.prepend(cancelRecognitionButton(), blockDuringRecognition(button('原图复核', async () => {
      status.textContent = '正在使用本地引擎复核原图…';
      try { render(await api.recognize(api.prefs().detector, { imageReview: true })); }
      catch (error) { status.textContent = failure(error); }
    }, { tone: 'outline' })));
    render(state.active.reviewedPages?.[page]);
    body.autofocus = true;
    if (!dialog.open) dialog.showModal();
    body.focus({ preventScroll: true });
  }

  function outline() {
    const { body, actions } = frame('调整章节目录', 'outline-panel');
    const tableRows = node('tbody');
    const tableWrap = node('div', { class: 'outline-table-wrap', tabindex: 0, role: 'region', 'aria-label': '章节目录列表' },
      node('table', { 'aria-label': '章节目录编辑表格' },
        node('thead', {}, node('tr', {}, node('th', { scope: 'col', 'aria-label': '选择' }),
          node('th', { scope: 'col' }, '章节名称'), node('th', { scope: 'col' }, '页码'), node('th', { scope: 'col' }, '层级'))),
        tableRows));
    const validation = node('p', { id: 'outline-validation', class: 'outline-validation', role: 'status' });
    const jump = button('定位', () => {
      invalidField?.focus({ preventScroll: true });
      revealField();
    });
    jump.classList.add('outline-jump');
    jump.setAttribute('aria-describedby', validation.id);
    const count = state.active.pageCount;
    // Editing or validation may change the height of both the row and the footer.
    function revealField() {
      const target = document.activeElement;
      if (!tableWrap.isConnected || !tableRows.contains(target)) return;
      // A wrapped last title changes where the top row meets the sticky
      // heading. Fit a whole screenful when revealing that last editor.
      const row = target.closest('tr');
      const headerBottom = tableWrap.querySelector('thead').getBoundingClientRect().bottom;
      const viewportBottom = tableWrap.getBoundingClientRect().bottom;
      if (row === tableRows.lastElementChild) {
        const height = viewportBottom - headerBottom;
        const end = row.getBoundingClientRect().bottom;
        let first = row;
        while (first.previousElementSibling && end - first.previousElementSibling.getBoundingClientRect().top <= height + .5) {
          first = first.previousElementSibling;
        }
        const start = first.getBoundingClientRect().top;
        const spare = height - (end - start);
        const extra = first.previousElementSibling && spare > .5 && spare < 40 ? spare : 0;
        const offset = tableWrap.scrollTop + start - headerBottom;
        tableRows.parentElement.style.paddingBlockEnd = extra + 'px';
        if (spare >= -.5 && spare < 40) {
          tableWrap.scrollTop = offset;
          return;
        }
      }
      const rect = target.getBoundingClientRect();
      const top = headerBottom + 2;
      const bottom = viewportBottom - 3;
      if (rect.top < top) tableWrap.scrollTop += rect.top - top;
      else if (rect.bottom > bottom) tableWrap.scrollTop += rect.bottom - bottom;
    }
    tableRows.addEventListener('focusin', revealField);
    tableRows.addEventListener('input', event => {
      if (event.target.matches('textarea')) requestAnimationFrame(revealField);
    });
    const tableSize = new ResizeObserver(revealField);
    tableSize.observe(tableWrap);
    dialog.addEventListener('close', () => tableSize.disconnect(), { once: true });
    let invalidField;
    let saving = false;

    const add = readingButton('添加章节', () => {
      const field = row('新章节', state.page, 1);
      validate();
      field.focus();
      field.select();
    }, { glyph: 'plus', tone: 'outline' });
    const remove = button('删除所选', () => {
      tableRows.parentElement.style.paddingBlockEnd = '';
      for (const selected of tableRows.querySelectorAll('input:checked')) selected.closest('tr').remove();
      add.focus({ preventScroll: true });
      validate();
    });
    const save = button('保存目录', () => {
      const result = validate();
      if (!result || saving) return;
      saving = save.disabled = true;
      void apply(async () => {
        try {
          await api.saveManualOutline(result);
          if (tableWrap.isConnected) close();
        } finally {
          saving = false;
          if (tableWrap.isConnected) validate();
        }
      });
    }, { tone: 'primary' });

    function validate() {
      const checkedCount = tableRows.querySelectorAll('input:checked').length;
      remove.disabled = checkedCount === 0;
      const entries = [];
      let field;
      let problem;
      for (const row of tableRows.rows) {
        const [title, page, level] = row.querySelectorAll('textarea, input[type="number"]');
        const content = title.value.trim().replace(/\s+/gu, ' ');
        if (!content || content.length > 180) {
          field = title;
          problem = content ? '章节名称最多 180 字。' : '请填写章节名称。';
        } else if (!page.validity.valid || !page.value) {
          field = page;
          problem = `页码应在 1 到 ${count} 之间。`;
        } else if (!level.validity.valid || !level.value) {
          field = level;
          problem = '层级应在 1 到 6 之间。';
        }
        if (field) break;
        entries.push({ title: content, page: page.valueAsNumber, level: level.valueAsNumber, children: [] });
      }
      if (invalidField !== field) {
        invalidField?.removeAttribute('aria-invalid');
        invalidField?.removeAttribute('aria-describedby');
        field?.setAttribute('aria-invalid', 'true');
        field?.setAttribute('aria-describedby', validation.id);
        invalidField = field;
      }
      const message = field ? `第 ${entries.length + 1} 行：${problem}` : `共 ${entries.length} 个章节` + (checkedCount ? ' · 已选 ' + checkedCount + ' 个' : '');
      if (validation.textContent !== message) validation.textContent = message;
      validation.toggleAttribute('data-invalid', !!field);
      jump.hidden = !field;
      save.disabled = !!field || saving;
      return field ? undefined : entries;
    }

    function row(title, page, level) {
      const name = node('textarea', { 'aria-label': '章节名称', rows: 1, maxlength: 180, oninput: validate,
        onkeydown: event => { if (event.key === 'Enter' && !event.isComposing) event.preventDefault(); } }, title);
      const selected = node('input', { type: 'checkbox', 'aria-label': '选中章节', onchange: validate });
      tableRows.append(node('tr', {},
        node('td', {}, selected), node('td', {}, name),
        node('td', {}, node('input', { type: 'number', min: 1, max: count, 'aria-label': '章节页码', value: page, oninput: validate })),
        node('td', {}, node('input', { type: 'number', min: 1, max: 6, 'aria-label': '章节层级', value: level, oninput: validate }))));
      return name;
    }

    for (const { entry, depth } of flattenOutline(api.outline())) {
      if (entry.page) row(printableTitle(entry.title), entry.page, Math.min(6, depth + 1));
    }
    body.append(node('div', { class: 'outline-toolbar' },
      node('p', {}, '页码从 1 开始，层级用于区分部、章和节。'),
      node('div', { class: 'row' }, add, remove)), tableWrap);
    actions.replaceChildren(node('div', { class: 'outline-feedback' }, validation, jump), button('取消', close), save);
    validate();
    tableWrap.focus({ preventScroll: true });
  }

  async function backup() {
    if (!bridge) return;
    let current;
    try {
      await api.prepareBackup();
      current = await bridge.backupDirectory();
    } catch (error) { api.notify(failure(error)); return; }
    const { body, actions, panel, header } = frame('备份与恢复', 'backup-panel');
    const intro = node('p', { class: 'backup-intro' }, '保存已经写入本机的阅读数据。原始书籍、OCR 与音频缓存、受保护书籍仅在内存中的临时数据不包含在备份中。');
    panel.insertBefore(intro, body);
    let tab = 'create';
    let busy = false;
    let source;
    let output;
    let recovery;
    let checked;
    let destination;
    let result;
    const logs = node('textarea', { class: 'backup-log', 'aria-label': '备份与恢复日志', 'aria-live': 'polite', readonly: true, rows: 3 });
    logs.value = '选择「创建备份」，或先校验要恢复的备份包。';
    const cancel = button('取消任务', () => { void bridge.cancelBackup(); }, { tone: 'outline', disabled: true });
    cancel.setAttribute('aria-label', '取消当前备份恢复任务');
    const closeBackup = button('关闭', close, { tone: 'outline' });
    panel.insertBefore(logs, actions);
    actions.replaceChildren(cancel, closeBackup);
    const events = new AbortController();
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); }, { signal: events.signal });
    dialog.addEventListener('close', () => events.abort(), { once: true });
    const tabs = node('div', { class: 'tabs backup-tabs', role: 'tablist', 'aria-label': '备份与恢复类别' });
    panel.insertBefore(tabs, body);
    function named(visible, name, id, action, tone = 'outline') {
      const control = button(visible, action, { id, tone });
      control.setAttribute('aria-label', name);
      return control;
    }
    function displayPath(name) { return node('input', { type: 'text', 'aria-label': name, readonly: true }); }
    function pathRow(field, ...controls) { return node('div', { class: 'backup-path' }, field, controls); }
    function message(text) { logs.value = text; }
    async function job(action, canCancel = true) {
      if (busy) return;
      busy = true;
      update(canCancel);
      try { await action(); }
      catch (error) { message(failure(error)); }
      finally { busy = false; update(); }
    }
    const originalField = displayPath('备份来源数据目录');
    const outputField = displayPath('备份文件路径');
    const archiveField = displayPath('要恢复的备份包或旧数据目录');
    const destinationField = displayPath('恢复目标目录');
    const details = node('div', { class: 'backup-preview', 'aria-live': 'polite' }, '校验后显示备份版本、书籍和文件状态。');
    const confirmation = node('div', { class: 'backup-switch', 'aria-live': 'polite' });
    const chooseSource = named('选择…', '选择备份来源数据目录', 'backup-source', () => void job(async () => {
      const selected = await bridge.chooseBackupSource();
      if (selected) source = selected.token ? selected : undefined;
    }));
    const useCurrent = named('×', '使用当前数据目录', 'backup-use-current', () => { source = undefined; update(); });
    const chooseOutput = named('选择…', '选择备份文件路径', 'backup-output', () => void job(async () => {
      const selected = await bridge.chooseBackupOutput();
      if (selected) output = selected;
    }, false));
    const create = named('创建备份', '创建本地阅读数据备份', 'backup-create', () => void job(async () => {
      await api.prepareBackup();
      const saved = await bridge.saveBackup(source ? null : await api.export(), output.token, source?.token);
      if (saved) {
        message(`已创建备份：${saved.path}\n书籍 ${saved.summary?.books || 0}，书签 ${saved.summary?.bookmarks || 0}，笔记 ${saved.summary?.annotations || 0}，校对 ${saved.summary?.corrections || 0}。`);
        const omitted = saved.omitted || {};
        if (omitted.protectedBooks || omitted.unregisteredBooks || omitted.corrections || omitted.outlines) {
          logs.value += `\n跳过受保护书籍 ${omitted.protectedBooks || 0}、未登记书籍 ${omitted.unregisteredBooks || 0}、无有效指纹的校对 ${omitted.corrections || 0} 和目录 ${omitted.outlines || 0}。`;
        }
        output = undefined;
      }
    }), 'primary');
    function selectSource(kind) {
      return void job(async () => {
        const selected = await bridge.chooseRecoverySource(kind);
        if (!selected) return;
        recovery = { ...selected, kind };
        destination = checked = result = undefined;
        details.textContent = '请校验并预览所选资料。';
        confirmation.replaceChildren();
      }, false);
    }
    const chooseArchive = named('选择…', '选择要恢复的备份包路径', 'recovery-source', () => selectSource('archive'));
    const chooseOldDirectory = named('迁移旧数据目录…', '选择要迁移的旧数据目录', 'recovery-old-directory', () => selectSource('directory'), 'plain');
    const preview = named('校验并预览', '校验备份包并预览内容', 'recovery-preview', () => void job(async () => {
      const data = await bridge.previewRecovery(recovery.token);
      recovery.info = data;
      checked = undefined;
      const count = data.summary || {};
      details.replaceChildren(node('p', {}, `版本 ${data.version || 1}，书籍 ${count.books || 0}，书签 ${count.bookmarks || 0}，笔记 ${count.annotations || 0}，校对 ${count.corrections || 0}，手工目录 ${count.manual_tocs || 0}。`),
        node('p', {}, `原书缺失 ${count.missing_books || 0}，已更改 ${count.changed_books || 0}。`),
        data.archiveSha256 && node('p', { class: 'backup-digest' }, 'SHA-256 ' + data.archiveSha256),
        (data.notes || []).map(book => node('p', {}, `${printableTitle(book.title)} · ${({ missing: '原文件未找到', changed: '原文件已更改', unverified: '原文件待验证' })[book.sourceState] || '待核对'}`)),
        (data.warnings || []).map(warning => node('p', {}, warning)));
      message('已校验资料。');
    }));
    function selectDestination(createNew) {
      return void job(async () => {
        const selected = await bridge.chooseRecoveryTarget(recovery.token, createNew);
        if (selected) { destination = selected; checked = undefined; }
      }, false);
    }
    const chooseTarget = named('选择…', '选择恢复目标目录', 'recovery-target', () => selectDestination(false));
    const chooseNewTarget = named('新建…', '指定新建恢复目标目录', 'recovery-new-target', () => selectDestination(true));
    const checkTarget = named('检查目标目录', '检查恢复目标目录是否为空', 'recovery-check', () => void job(async () => {
      checked = undefined;
      checked = await bridge.checkRecoveryTarget(recovery.token);
      message(checked.existing ? '已校验空目录，可恢复。' : '将创建新的恢复数据目录。');
    }, false));
    const restore = named('恢复到此目录', '确认恢复到已检查的新目录或空目录', 'recovery-commit', () => void job(async () => {
      await api.prepareBackup();
      result = await bridge.commitRecovery(recovery.token);
      if (result.format === 'nova') {
        await api.importBackup(result);
        message('已导入旧 Nova 阅读数据。');
        return;
      }
      message(`已恢复到：${result.directory}\n当前阅读数据仍保留。`);
      confirmation.replaceChildren(node('p', {}, '现在打开恢复后的数据吗？'),
        button('打开恢复后的数据', () => void job(() => bridge.openRecovered(result.token), false), { tone: 'primary', id: 'recovery-open' }),
        button('继续使用当前数据', () => confirmation.replaceChildren(), { tone: 'outline' }));
    }), 'primary');
    const createCard = node('div', { class: 'backup-card' }, node('h3', {}, '备份当前已保存的数据'),
      node('p', {}, '包含书架记录、书单、笔记、阅读进度、书签、校对、手工目录和本地设置。'),
      node('label', {}, '备份来源数据目录', pathRow(originalField, useCurrent, chooseSource)),
      node('p', {}, '默认备份当前已经保存的本地阅读数据。其他目录仅读取。'),
      node('label', {}, '备份文件路径', pathRow(outputField, chooseOutput)), create);
    const recoverCard = node('div', { class: 'backup-card' },
      node('div', { class: 'backup-section-head' }, node('h3', {}, '1 选择要恢复的备份包'), chooseOldDirectory),
      pathRow(archiveField, chooseArchive), preview,
      node('h3', {}, '2 核对备份内容'), details,
      node('h3', {}, '3 选择恢复目标目录'), pathRow(destinationField, chooseTarget, chooseNewTarget), checkTarget, restore, confirmation);
    function draw(selected) {
      tab = selected;
      for (const element of tabs.children) {
        const active = element.dataset.tab === tab;
        element.classList.toggle('selected', active);
        element.setAttribute('aria-selected', String(active));
      }
      body.replaceChildren(tab === 'create' ? createCard : recoverCard);
      body.scrollTop = 0;
      update();
    }
    function update(canCancel = false) {
      originalField.value = source?.path || current;
      outputField.value = output?.path || '';
      archiveField.value = recovery?.path || '';
      destinationField.value = destination?.path || '';
      for (const element of [chooseSource, useCurrent, chooseOutput, chooseArchive, chooseOldDirectory, ...tabs.children]) element.disabled = busy;
      useCurrent.disabled ||= !source;
      create.disabled = busy || !output;
      preview.disabled = busy || !recovery || !!result;
      const hasRecovery = !!recovery?.info && !result;
      const nova = recovery?.info?.format === 'nova';
      for (const element of [chooseTarget, chooseNewTarget]) element.disabled = busy || !hasRecovery || nova;
      checkTarget.disabled = busy || !hasRecovery || !destination || nova;
      restore.disabled = busy || !hasRecovery || !(nova || checked);
      restore.textContent = nova ? '导入旧 Nova 备份' : '恢复到此目录';
      cancel.disabled = !busy || !canCancel;
      closeBackup.disabled = busy;
    }
    for (const [value, label] of [['create', '创建备份'], ['restore', '恢复备份']]) {
      const item = named(label, label, 'backup-tab-' + value, () => draw(value), 'plain');
      item.dataset.tab = value;
      item.setAttribute('role', 'tab');
      item.addEventListener('keydown', event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          const next = value === 'create' ? 'restore' : 'create';
          draw(next);
          tabs.querySelector(`[data-tab="${next}"]`)?.focus();
        }
      });
      tabs.append(item);
    }
    header.style.marginBottom = '3px';
    draw(tab);
  }

  function help(anchor = document.activeElement, resume) {
    const { body, panel } = frame('快捷操作', 'help-panel', { deferOpen: true });
    const groups = [
      ['书架与摘录', 'notes', [
        ['导入文件夹', 'Ctrl+Shift+O'], ['跨书搜索', 'Ctrl+Shift+F'],
        ['打开笔记本', 'Ctrl+Shift+N'], ['选中后写想法', 'Ctrl+Alt+N'], ['导出正文与 OCR', 'Ctrl+Shift+E'],
      ]],
      ['阅读位置', 'library-big', [
        ['打开或关闭目录', 'F4'],
        [state.screen === 'shelf' ? '搜索书架' : '查找文字', 'Ctrl+F'],
        [state.screen === 'shelf' ? '阅读时输入页码跳转' : '输入页码跳转', 'Ctrl+G'],
        ['返回跳转前的阅读位置', 'Alt+←'],
        ['跳到第一页', 'Ctrl+Home'],
        ['跳到最后一页', 'Ctrl+End'],
        ['滚动正文，到边缘时翻页', 'PageUp', 'PageDown'],
        ['添加书签', 'Ctrl+D'],
      ]],
      ['朗读', 'headphones', [
        ['播放或暂停', 'Ctrl+Space'],
        ['从当前位置听', 'Ctrl+Enter'],
        ['打开正文操作', 'Shift+F10'],
        ['上一句或下一句', 'Ctrl+←', 'Ctrl+→'],
      ]],
      ['其他操作', 'settings-2', [
        ['调整正文字号或原页缩放', 'Ctrl+滚轮'],
        ['导入书籍', 'Ctrl+O'],
        ['进入或退出全屏（桌面版）', 'F11'],
        ['打开快捷操作', 'F1'],
      ]],
    ];
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', '快捷操作列表');
    const sections = groups.map(([label, glyph, rows]) => {
      const shortcuts = rows.map(([action, ...keys]) => {
        const keycaps = keys.flatMap((key, index) => {
          const keycap = node('kbd', {}, key);
          return index === 0 ? [keycap] : [' / ', keycap];
        });
        return node('div', {}, node('dt', {}, action), node('dd', {}, keycaps));
      });
      return node('section', { class: 'shortcut-group' }, node('h3', {}, readingIcon(glyph), label),
        node('dl', { class: 'shortcut-list' }, shortcuts));
    });
    const tip = state.screen === 'shelf'
      ? ['用方向键选书，按 Enter 打开。', 'Home / End 跳到本页首本或末本。']
      : ['单击正文定位，拖选后可复制文字。', '右键单击句子，选择「从这里朗读」。'];
    sections[0].append(node('p', { class: 'shortcut-tip' }, tip[0], node('br'), tip[1]));
    body.append(node('div', { class: 'shortcut-groups' }, sections));
    body.autofocus = true;
    if (!dialog.open) dialog.showModal();
    restoreDialogFocus(panel, () => {
      if (resume) { resume(); return null; }
      return anchor?.isConnected ? anchor : (anchor?.id ? document.getElementById(anchor.id) : null);
    });
    body.focus({ preventScroll: true });
  }

  function restoreDialogFocus(panel, target) {
    const restore = () => {
      // A close event can arrive after the next panel has already opened.
      if (panel.isConnected && dialog.open) return;
      dialog.removeEventListener('close', restore);
      if (!panel.isConnected) return;
      const control = target();
      if (control?.isConnected) control.focus();
    };
    dialog.addEventListener('close', restore);
  }

  function importFailures(report, anchor) {
    const relink = report.kind === 'relink';
    const { body, panel } = frame(relink ? '原文件定位失败原因' : '导入失败原因', 'import-failures-panel');
    const list = node('ul', { class: 'import-failures-list', tabindex: 0,
      'aria-label': relink ? '未定位的文件' : '未导入文件' },
      report.failures.map(({ name, reason }) => node('li', {},
        node('strong', {}, name), node('p', {}, reason))));
    body.append(node('p', { class: 'import-failures-summary' }, report.summary), list);
    restoreDialogFocus(panel, () => anchor?.isConnected ? anchor : document.getElementById('shelf-import-report-details'));
    list.focus({ preventScroll: true });
  }

  function bookProgress(book, reading, progress, anchor) {
    const { body, panel, actions, header } = frame('书籍进度', 'book-progress-panel', { deferOpen: true });
    const done = actions.lastElementChild;
    const bookId = String(book.id);
    const total = Math.max(1, reading.total);
    const page = Math.max(0, Math.min(reading.page, total));
    const readingValue = node('p', { class: 'book-progress-value' }, page ? node('span', { class: 'reading-page-prefix' }, '第 ') : '未开始 · 共 ',
      node('strong', {}, String(page || total)), page ? ` / ${total} 页` : ' 页');
    const readingMeter = node('progress', { class: 'book-progress-meter', value: readingPageStart(page), max: total,
      'aria-label': '阅读位置，按页首计算', 'aria-valuetext': page ? `第 ${page} / ${total} 页` : '未开始' });
    const readingHeading = node('h3', { id: 'book-progress-reading' }, '阅读进度');
    const translationCaption = node('span', { role: 'status' });
    const translationHeading = node('h3', { id: 'book-progress-translation', class: 'book-progress-caption' }, translationCaption);
    const translationFraction = node('span', { class: 'translation-fraction' });
    const countValue = node('strong');
    const countDetail = document.createTextNode('');
    const count = node('span', { class: 'book-progress-value' }, countValue, countDetail);
    const queue = node('span', { class: 'book-progress-queue', role: 'status' });
    const metrics = node('div', { class: 'book-progress-metrics' }, count, queue, translationFraction);
    const translationMeter = node('progress', { class: 'book-progress-meter' });
    const translation = node('section', { class: 'book-progress-summary', 'aria-labelledby': 'book-progress-translation' },
      node('div', { class: 'book-progress-data' },
        node('div', { class: 'book-progress-summary-line' }, translationHeading, metrics), translationMeter));
    const raw = document.createTextNode('');
    const failureDetails = node('section', { class: 'book-progress-failure', 'aria-labelledby': 'book-progress-reason' },
      node('h3', { id: 'book-progress-reason' }, '失败原因'), node('pre', {}, raw));
    const copyStatus = node('span', { class: 'book-progress-copy-status', role: 'status' });
    const copy = copyFailureReason(() => raw.data, copyStatus);
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-label', '阅读与翻译进度');
    const bookTitle = node('p', { class: 'book-progress-title', title: printableTitle(book.title), tabindex: -1, autofocus: true });
    const scale = createProgressScale(total);
    const fraction = node('span', { class: 'reading-fraction', title: '按当前页页首计算' },
      scale.percent(scale.valueAt({ page })));
    body.append(dialogBook(book, bookTitle), node('div', { class: 'book-progress-grid' },
      node('section', { class: 'book-progress-summary', 'aria-labelledby': 'book-progress-reading' },
        node('div', { class: 'book-progress-data' },
          node('div', { class: 'reading-position' }, readingHeading, readingValue, fraction), readingMeter)), translation),
      failureDetails);
    actions.prepend(copyStatus, copy);

    function update(next) {
      const readingOnly = !next;
      panel.toggleAttribute('data-reading-only', readingOnly);
      readingHeading.hidden = translation.hidden = readingOnly;
      if (next) translation.dataset.status = next.status;
      else delete translation.dataset.status;
      const title = readingOnly ? '阅读进度' : '书籍进度';
      if (header.textContent !== title) {
        header.textContent = title;
        body.setAttribute('aria-label', readingOnly ? '阅读进度' : '阅读与翻译进度');
      }

      const caption = next?.caption || '整本翻译';
      if (translationCaption.textContent !== caption) translationCaption.textContent = caption;
      const completed = next?.count ? String(next.completed) : '';
      const countText = completed ? ' / ' + next.total + ' ' + next.pageUnit : '';
      const percent = completed && next.total > 0 && next.status !== 'queued'
        ? Math.floor(100 * next.completed / next.total) + '%' : '';
      if (translationFraction.textContent !== percent) translationFraction.textContent = percent;
      const queueText = next?.status === 'queued'
        ? (next.waitingAhead ? `前面还有 ${next.waitingAhead} 本` : '排在队首') : '';
      if (countValue.textContent !== completed) countValue.textContent = completed;
      if (countDetail.data !== countText) countDetail.data = countText;
      if (queue.textContent !== queueText) queue.textContent = queueText;
      count.hidden = !completed;
      metrics.hidden = !completed && !queueText;
      updateWholeTranslationMeter(translationMeter, next);

      const reason = next?.error || '';
      if (raw.data !== reason) {
        const selection = document.getSelection();
        const inside = selection?.anchorNode === raw && selection.focusNode === raw;
        const start = inside ? selection.anchorOffset : 0;
        const end = inside ? selection.focusOffset : 0;
        raw.data = reason;
        if (inside && reason) selection.setBaseAndExtent(raw, Math.min(start, reason.length), raw, Math.min(end, reason.length));
        copyStatus.textContent = '';
      }
      if (!reason && document.activeElement === copy) done.focus({ preventScroll: true });
      failureDetails.hidden = copy.hidden = !reason;
    }

    update(progress);
    bookProgressView = { bookId, panel, update };
    restoreDialogFocus(panel, () => {
      if (bookProgressView?.panel === panel) bookProgressView = null;
      if (anchor?.isConnected && !anchor.disabled && !anchor.closest('[hidden]')) return anchor;
      const card = document.querySelector('.book-card[data-book-id="' + CSS.escape(bookId) + '"]');
      const detail = card?.querySelector('.book-progress-link');
      if (detail && !detail.disabled && !detail.closest('[hidden]')) return detail;
      return card?.querySelector('.card-title button[data-glyph="ellipsis"]') || document.getElementById('library-search');
    });
    if (!dialog.open) dialog.showModal();
    if (document.activeElement !== bookTitle) bookTitle.focus({ preventScroll: true });
  }

  function updateBookProgress(bookId, progress) {
    if (dialog.open && bookProgressView?.panel.isConnected && bookProgressView.bookId === String(bookId)) {
      bookProgressView.update(progress);
    }
  }

  function bookMenu(book, anchor) {
    const focusTarget = anchor?.isConnected ? anchor : document.activeElement;
    let removedFromShelf = false;
    const { body, panel, actions } = frame('书籍操作', 'book-action-panel');
    const sourceStatus = {
      missing: '原文件未找到',
      changed: '原文件已更改',
      unverified: '原文件待验证',
      unavailable: '暂时无法读取原文件',
    };
    const needsLink = !book.source || book.sourceState !== 'available';
    const canRelink = needsLink && !!bridge;
    const title = bookDisplayTitle(book);
    const details = node('details', { class: 'book-action-details' },
      node('summary', {}, book.fileName ? '书名与文件名' : '完整书名'),
      node('dl', { class: 'book-action-metadata' },
        node('div', {}, node('dt', {}, '完整书名'), node('dd', {}, printableTitle(book.title) || title)),
        book.fileName && node('div', {}, node('dt', {}, '原文件名'), node('dd', {}, book.fileName))));
    body.append(dialogBook(book, node('p', { class: 'book-action-title', title: printableTitle(book.title) || title })), details);
    if (needsLink && (book.source || canRelink)) {
      const status = book.source ? (sourceStatus[book.sourceState] || '原文件需要重新定位') : '尚未关联原文件';
      body.append(node('div', { class: 'book-action-source' },
        node('strong', {}, status),
        node('p', { id: 'book-action-repair-detail' }, canRelink
          ? '选择原书或内容一致的副本，可保留阅读进度和书签。'
          : '请在星读桌面应用中重新定位。')));
    }

    if (!book.protected) {
      const fav = node('input', { type: 'checkbox', checked: !!book.favorite });
      const done = node('input', { type: 'checkbox', checked: !!book.finished });
      const field = node('input', { type: 'text', id: 'organize-collections', placeholder: '可填写多个书单，用逗号隔开',
        maxlength: 360, value: (book.collections || []).join('，') });
      const result = node('span', { role: 'status' });
      const groups = collectionNames(state.books);
      const read = () => cleanShelfFields({ favorite: fav.checked, finished: done.checked, collections: field.value.split(/[,，、;；]/u) });
      const save = button('保存整理', async () => {
        const fields = read();
        const names = field.value.split(/[,，、;；]/u).map(item => item.trim()).filter(Boolean);
        if (names.some(item => item.length > 28) || names.length > 12) {
          result.textContent = '每个书单名最多 28 字，每本书最多加入 12 个书单。';
          return;
        }
        save.disabled = true;
        try { await api.organize(book.id, fields); if (panel.isConnected) close(); api.notify('已保存书架整理。', true); }
        catch (error) { result.textContent = failure(error); }
        finally { save.disabled = false; }
      }, { tone: 'primary', id: 'organize-save' });
      const existing = groups.length ? select('加入已有书单', [['', '已有书单'], ...groups.map(g => [g,g])], '', name => {
        if (name) field.value = [...new Set([...read().collections, name])].join('，');
        existing.value = '';
      }) : null;
      body.append(node('section', { class: 'organize-book', 'aria-label': '整理书架' },
        node('div', {}, node('label', {}, fav, '收藏'), node('label', {}, done, '已读完'),
          button('笔记本', () => { close(); api.notes(book.id); }, { glyph: 'pencil' })),
        node('div', {}, node('label', { for: field.id }, '书单'), field, existing),
        node('div', {}, result, save)));
    }

    const removalHint = node('p', { id: 'book-action-removal-detail', class: 'book-action-hint' },
      '移除后可在书架上选择「撤销移除」恢复。');
    const status = node('p', { class: 'book-action-error', role: 'status' });
    body.append(removalHint, status);

    const dismiss = button('关闭', close, { tone: canRelink ? 'outline' : 'primary' });
    const repair = canRelink ? button(book.source ? '定位原文件' : '关联原文件', () => {
      close();
      api.relink(book);
    }, { tone: 'primary' }) : null;
    repair?.setAttribute('aria-describedby', 'book-action-repair-detail');
    const remove = button('从书架移除', async () => {
      remove.disabled = true;
      if (repair) repair.disabled = true;
      status.textContent = '';
      try {
        await api.remove(book);
        if (!dialog.open || !panel.isConnected) return;
        removedFromShelf = true;
        close();
      } catch (error) {
        const reason = '移除书籍时出错：' + failure(error);
        if (dialog.open && panel.isConnected) {
          status.textContent = reason;
        } else {
          api.notify(reason);
        }
      } finally {
        remove.disabled = false;
        if (repair) repair.disabled = false;
        if (status.textContent && dialog.open && panel.isConnected) remove.focus({ preventScroll: true });
      }
    });
    remove.classList.add('book-action-remove');
    remove.setAttribute('aria-describedby', removalHint.id);
    actions.replaceChildren(remove, dismiss);
    if (repair) actions.append(repair);
    restoreDialogFocus(panel, () => {
      const undo = removedFromShelf && document.querySelector('.shelf-notice button[aria-label="撤销移除"]');
      if (undo) return undo;
      if (focusTarget?.isConnected) return focusTarget;
      const card = document.querySelector('.book-card[data-book-id="' + CSS.escape(String(book.id)) + '"]');
      return card?.querySelector('.card-title button[data-glyph="ellipsis"]') || document.getElementById('library-search');
    });
    (repair || dismiss).focus({ preventScroll: true });
  }
  function sentenceMenu(point, selectedText, target) {
    if (!target && !selectedText) return;
    const reader = document.getElementById('reading-stage');
    const popup = anchored(reader, '阅读正文操作', 'reader-tool-popover sentence-menu', point);
    if (!popup) return;
    const actions = [];
    if (target) actions.push(readingButton('从这里朗读', () => {
      popup.closePanel(true);
      void api.startHere(target);
    }, { glyph: 'play' }));
    if (selectedText) actions.push(readingButton('复制所选文字', () => {
      popup.closePanel(true);
      const operation = bridge ? bridge.copyText(selectedText) : navigator.clipboard.writeText(selectedText);
      void operation.catch(error => api.notify(failure(error)));
    }, { glyph: 'copy' }));
    if (selectedText && selectedText.trim().length <= 160) actions.push(readingButton('跨书搜索所选文字', () => {
      popup.closePanel(true);
      api.librarySearch('“' + selectedText.trim() + '”');
    }, { glyph: 'books' }));
    popup.panel.append(...actions);
    popup.show(actions[0]);
  }

  return { settings, password, tools, playback, outline, voice, help, bookMenu, bookProgress, updateBookProgress, sentenceMenu, translationFailure, playbackFailure, pageTranslations, importFailures,
    startHere: api.startHere };
}
