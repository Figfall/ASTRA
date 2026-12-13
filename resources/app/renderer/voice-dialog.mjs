import { createSpeechTransport } from './playback.mjs';
import { isAzureVoiceId, isRetiredVoiceId, voiceCatalogue, voiceLanguages, voiceSelectionLabel } from './voice-catalog.mjs';
import { mixedLanguageChoices } from './mixed-reading.mjs';
import { button, icon, node, select } from './views.mjs';
import { readingIcon } from './reading-icons.mjs';

const chinaRegions = [['chinaeast2', '中国东部 2'], ['chinanorth2', '中国北部 2'], ['chinanorth3', '中国北部 3']];
const genderLabel = { female: '女声', male: '男声', neutral: '中性声' };
const errorText = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');

function filterField(id, title, choices, value, changed) {
  const field = select(title, choices, value, changed);
  field.id = id;
  return [field, node('label', { class: 'voice-filter', for: id }, title, field)];
}

export function makeVoiceDialogs(api, { dialog, frame, close, pronunciation }) {
  const { bridge } = api;
  const preview = createSpeechTransport(bridge, window, { purpose: 'preview' });

  function voice(previous = {}) {
    const { body, actions, header, panel } = frame('选择朗读声音', 'voice-panel', { deferOpen: true });
    let installed = api.voice.voices();
    let generated = api.voice.localVoices();
    let nativeReady = api.voice.audioAvailable();
    let azureStatus;
    let checking = !!bridge?.voiceStatus;
    let checkingLocal = !!bridge?.localVoiceStatus;
    let current;
    let selectionMotion;
    let selectedId = previous.selectedId;
    let selectedManually = !!previous.selectedId || previous.language != null;
    let previewState = 'idle';
    let previewRevision = 0;
    let warmedVoice;
    let preparingVoice;
    let voicePreparationFailed = false;
    let voicePreparationRevision = 0;
    let applied = false;

    function activeId() {
      const { engine, voice: id } = api.prefs();
      if (engine === 'azure') {
        const selected = isAzureVoiceId(id) ? id : azureStatus?.voice;
        return isRetiredVoiceId(selected) ? undefined : selected;
      }
      if (engine === 'local') return id || generated.find(voice => voice.available)?.voiceURI;
      return installed.some(voice => voice.voiceURI === id) ? id : installed[0]?.voiceURI;
    }

    let voiceHeld = false;
    function readingInProgress() {
      return ['playing', 'loading'].includes(api.narrationStatus());
    }
    function holdVoiceForPreparation() {
      if (voiceHeld || !readingInProgress()) return;
      voiceHeld = true;
      api.voice.pause();
    }
    function releaseVoiceHold(resume) {
      if (!voiceHeld) return;
      voiceHeld = false;
      if (resume && readingInProgress()) void api.voice.resume().catch(() => {});
    }

    const list = node('div', { class: 'voice-list', role: 'group', 'aria-label': '声线列表' });
    const using = node('p', { id: 'voice-library-current', class: 'voice-current' });
    const title = node('h3');
    const service = node('p');
    const sample = node('p', { class: 'voice-sample' });
    const hint = node('p', { class: 'voice-hint', role: 'status', id: 'voice-library-status' });
    const custom = node('textarea', {
      id: 'voice-library-custom-text', 'aria-label': '自定义试听文字',
      maxlength: 5000, rows: 3, hidden: true, placeholder: '留空时使用上方示例',
    });
    custom.value = previous.customText || '';

    const initialLanguage = voiceCatalogue(installed, activeId(), generated).find(voice => voice.voiceURI === activeId())?.lang;
    const languages = [...voiceLanguages];
    if (initialLanguage && !languages.some(([id]) => id === initialLanguage)) languages.push([initialLanguage, initialLanguage]);
    const [language, languageLabel] = filterField('voice-library-language', '语言', [['', '全部'], ...languages],
      previous.language ?? initialLanguage ?? (bridge ? 'zh-CN' : ''), () => changeFilter());
    const [source, sourceLabel] = filterField('voice-library-source', '来源', [['', '全部'], ['local', '本机合成'], ['azure', '联网'], ['sapi', '系统离线']],
      previous.source || '', () => changeFilter());
    const [gender, genderFilter] = filterField('voice-library-gender', '声音', [['', '全部'], ['female', '女声'], ['male', '男声']],
      previous.gender || '', () => changeFilter());
    const expandedFilters = node('div', { id: 'voice-library-filters', class: 'voice-extra-filters', hidden: !previous.filtersOpen }, sourceLabel, genderFilter);
    const filtersButton = button('更多筛选', () => toggleExpanded(filtersButton, expandedFilters), { id: 'voice-library-more' });
    bindExpanded(filtersButton, expandedFilters);
    const customButton = button('自定义试听文字', () => {
      toggleExpanded(customButton, custom);
      if (!custom.hidden) {
        custom.focus({ preventScroll: true });
        custom.scrollIntoView({ block: 'nearest' });
      }
    }, { id: 'voice-library-custom' });
    custom.hidden = !previous.customOpen;
    bindExpanded(customButton, custom);

    const settingsButton = button('读音设置', () => {
      stopPreview();
      releaseVoiceHold(true);
      const selection = {
        selectedId, language: language.value, source: source.value, gender: gender.value,
        filtersOpen: !expandedFilters.hidden, customOpen: !custom.hidden, customText: custom.value,
      };
      pronunciation(() => voice({ ...selection, returnFocus: true }));
    }, { id: 'voice-library-reading-settings' });
    const heading = node('div', { class: 'voice-header' });
    header.before(heading);
    heading.append(header, settingsButton);

    const audition = button('试听', () => void auditionVoice(), { glyph: 'play', tone: 'outline', id: 'voice-library-preview' });
    const stop = button('停止', () => stopPreview(), { glyph: 'square', id: 'voice-library-stop' });
    const closeButton = button('关闭', close, { id: 'voice-library-close' });
    const applyButton = button('使用此声音', () => {
      if (!available()) return;
      applied = true;
      stopPreview(false);
      releaseVoiceHold(false);
      api.settings({ voice: current.voiceURI, engine: current.engine });
      close();
    }, { glyph: 'check', tone: 'primary', id: 'voice-library-apply' });
    const footnote = node('p', { class: 'voice-footnote' }, bridge
      ? '联网声音会发送朗读或试听片段，本机声音离线播放。'
      : '独立预览仅展示声线，未连接语音服务。');
    const controls = node('div', { class: 'voice-preview-actions' }, audition, stop);
    // A status indicator only. No microphone, media graph or extra playback timer.
    const levels = [8,13,22,17,10,18,32,46,34,23,14,22,37,55,44,28,15,9,16,26,34,24,16,10,7];
    const wave = node('span', { class: 'voice-wave', 'aria-hidden': 'true' },
      levels.map((height, i) => node('i', { style: `height:${height}px;animation-delay:-${i * 83}ms` })));
    const profile = node('div', { class: 'voice-profile' }, node('div', {}, title, service), wave);
    const previewDetail = node('div', { class: 'voice-preview-detail' }, profile, sample, customButton, custom);
    body.append(node('div', { class: 'voice-toolbar' }, languageLabel, filtersButton, expandedFilters, using),
      node('div', { class: 'voice-columns' }, list,
        node('div', { class: 'voice-preview' }, previewDetail,
          node('div', { class: 'voice-preview-controls' }, controls, hint))));
    actions.replaceChildren(footnote, closeButton, applyButton);

    function available() {
      if (!current) return false;
      if (current.engine === 'azure') return !!azureStatus?.enabled;
      return current.engine === 'local' ? current.available : nativeReady;
    }

    function showPreviewState(error = '') {
      panel.dataset.audition = previewState;
      const [label, glyph] = {
        idle: ['试听', 'play'], loading: ['正在准备…', 'play'], playing: ['暂停', 'pause'], paused: ['继续', 'play'],
      }[previewState];
      audition.setAttribute('aria-label', label);
      audition.setAttribute('aria-disabled', String(previewState === 'loading'));
      audition.dataset.glyph = glyph;
      audition.replaceChildren(icon(glyph), label);
      audition.disabled = !available();
      if (previewState === 'idle' && document.activeElement === stop && available()) {
        audition.focus({ preventScroll: true });
      }
      stop.disabled = previewState === 'idle';
      applyButton.disabled = !available();
      const status = { idle: '', loading: '正在准备试听…', playing: '正在试听。', paused: '试听已暂停。' };
      hint.dataset.kind = error || voicePreparationFailed ? 'warning' : 'info';
      hint.textContent = error || (preparingVoice ? '正在准备当前句。你可以现在切换，也可以等准备完成。' :
        voicePreparationFailed ? '预合成未完成，应用后首次播放需要等待。' : available() ? status[previewState] :
          current?.engine === 'azure' ? (checking ? '正在读取 Azure 语音配置…' : bridge ? '请在「设置」的「数据与读音」中连接在线语音。' : '') :
            current?.engine === 'local' ? (checkingLocal ? '正在检查本机声线…' : '尚未安装这条本机合成声线。') :
              current ? '当前无法使用系统语音输出。' : '');
    }

    function stopPreview(update = true) {
      previewRevision++;
      previewState = 'idle';
      void preview.cancel();
      if (update) showPreviewState();
    }

    async function auditionVoice() {
      if (!available() || previewState === 'loading') return;
      if (previewState === 'playing') {
        preview.pause();
        previewState = 'paused';
      } else if (previewState === 'paused') {
        const revision = previewRevision;
        previewState = 'loading';
        showPreviewState();
        try { await preview.resume(); }
        catch (error) {
          if (revision === previewRevision) {
            stopPreview(false);
            showPreviewState(errorText(error));
          }
          return;
        }
        if (revision !== previewRevision || previewState !== 'loading') return;
        previewState = 'playing';
      } else if (previewState === 'idle') {
        const revision = ++previewRevision;
        previewState = 'loading';
        showPreviewState();
        const finish = error => {
          if (revision !== previewRevision) return;
          previewState = 'idle';
          showPreviewState(error ? errorText(error) : '');
        };
        const text = (!custom.hidden && custom.value.trim()) || current.sample;
        await preview.start(text, { ...api.prefs(), engine: current.engine, voice: current.voiceURI, mixedReading: false },
          () => finish(), finish);
        if (revision !== previewRevision || previewState !== 'loading') return;
        previewState = 'playing';
      }
      showPreviewState();
    }

    function showSelection(item) {
      if (current?.voiceURI !== item?.voiceURI) {
        previewDetail.scrollTop = 0;
        previewDetail.parentElement.scrollTop = 0;
        const revision = ++voicePreparationRevision;
        preparingVoice = undefined;
        voicePreparationFailed = false;
        const local = item?.engine === 'local' && item.available;
        if (local && item.voiceURI !== activeId() && api.prepareVoice) {
          holdVoiceForPreparation();
          preparingVoice = item.voiceURI;
          void Promise.resolve().then(() => api.prepareVoice(item.voiceURI)).then(ready => {
            if (revision !== voicePreparationRevision) return;
            preparingVoice = undefined;
            if (!ready && warmedVoice !== item.voiceURI) {
              warmedVoice = item.voiceURI;
              void bridge?.localVoiceWarmup?.(item.voiceURI)?.catch(() => {});
            }
            showPreviewState();
          }).catch(() => {
            if (revision !== voicePreparationRevision) return;
            preparingVoice = undefined;
            voicePreparationFailed = true;
            showPreviewState();
          });
        } else {
          api.cancelVoicePreparation?.();
          releaseVoiceHold(true);
          if (local && warmedVoice !== item.voiceURI) {
            warmedVoice = item.voiceURI;
            void bridge?.localVoiceWarmup?.(item.voiceURI)?.catch(() => {});
          }
        }
      }
      const switching = current && item && selectedId !== item.voiceURI;
      current = item;
      selectedId = item?.voiceURI;
      for (const row of list.querySelectorAll('[data-voice-id]')) {
        row.setAttribute('aria-pressed', String(row.dataset.voiceId === selectedId));
      }
      title.textContent = item?.name || '无匹配声音';
      const sourceName = { azure: '需要联网', local: '本机合成', sapi: '本机离线' }[item?.engine];
      service.textContent = item ? [item.language, genderLabel[item.gender], sourceName, item.style].filter(Boolean).join(' · ') : '';
      sample.textContent = item?.sample || '';
      if (item?.lang) sample.lang = item.lang;
      if (switching && !window.matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches &&
          !document.querySelector('.reader-root[data-theme="e-ink"]')) {
        const opacity = Math.max(.65, Number(getComputedStyle(profile.firstElementChild).opacity));
        selectionMotion?.cancel();
        selectionMotion = profile.firstElementChild.animate?.([{ opacity: opacity < 1 ? opacity : .68 }, { opacity: 1 }],
          { duration: 130, easing: 'ease-out' });
      }
      customButton.disabled = !item;
      showPreviewState();
    }

    // Keep the choice in view without moving the filters or stealing keyboard focus.
    function revealVoice(row = list.querySelector('.voice-option:focus') || list.querySelector('[aria-pressed="true"]')) {
      if (!row || !list.clientHeight) return;
      const bounds = list.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      const top = bounds.top + list.clientTop;
      const bottom = top + list.clientHeight;
      const pad = Math.min(4, Math.max(0, (list.clientHeight - item.height) / 2));
      if (item.top < top + pad || item.height > list.clientHeight) list.scrollTop += item.top - top - pad;
      else if (item.bottom > bottom - pad) list.scrollTop += item.bottom - bottom + pad;
    }

    function setListTabStop(target) {
      for (const row of list.querySelectorAll('.voice-option')) row.tabIndex = row === target ? 0 : -1;
    }

    list.addEventListener('keydown', event => {
      const rows = [...list.querySelectorAll('.voice-option')];
      const position = rows.indexOf(event.target);
      if (position < 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      let next;
      switch (event.key) {
        case 'ArrowUp': next = Math.max(0, position - 1); break;
        case 'ArrowDown': next = Math.min(rows.length - 1, position + 1); break;
        case 'Home': next = 0; break;
        case 'End': next = rows.length - 1; break;
        default: return;
      }
      event.preventDefault();
      selectedManually = true;
      setListTabStop(rows[next]);
      rows[next].focus({ preventScroll: true });
      revealVoice(rows[next]);
    });

    const resetFilters = button('清除筛选', () => {
      language.value = source.value = gender.value = '';
      selectedId = activeId();
      changeFilter();
      language.focus();
    }, { tone: 'outline', id: 'voice-library-reset' });

    function draw() {
      const applied = activeId();
      const catalogue = voiceCatalogue(installed, isAzureVoiceId(applied) ? applied : azureStatus?.voice, generated);
      // A disconnected preview can have a locale but no installed voice.
      // Only fall back on first open. Keep deliberate filters and return state intact.
      if (!bridge && !selectedManually && previous.language == null && language.value &&
          !catalogue.some(voice => voice.lang === language.value)) language.value = '';
      const shown = catalogue.filter(voice => (!language.value || voice.lang === language.value) &&
        (!source.value || voice.engine === source.value) && (!gender.value || voice.gender === gender.value));
      using.textContent = `当前使用：${voiceSelectionLabel(applied, [...installed, ...generated]) || '系统默认'}`;
      using.title = using.textContent;
      const loading = !shown.length && (checking || checkingLocal);
      const focus = document.activeElement;
      const focusedId = list.contains(focus) ? focus.dataset.voiceId : null;
      const rows = shown.map(item => {
        const sourceName = { azure: '联网', local: item.available ? '本机合成' : '本机合成 · 未安装', sapi: '本机离线' }[item.engine];
        const details = [genderLabel[item.gender], item.language, sourceName].filter(Boolean).join(' · ');
        const row = node('button', {
          type: 'button', class: 'voice-option', 'data-voice-id': item.voiceURI,
          onclick: () => {
            selectedManually = true;
            setListTabStop(row);
            if (current?.voiceURI !== item.voiceURI) stopPreview(false);
            showSelection(item);
            revealVoice(row);
          },
        }, node('span', {}, item.name, item.voiceURI === applied ? node('small', { class: 'voice-applied' }, '使用中') : null), node('span', {}, details), readingIcon('headphones'));
        return row;
      });
      if (shown.length) list.replaceChildren(...rows);
      else {
        const filtered = language.value || source.value || gender.value;
        list.replaceChildren(node('div', { class: 'voice-empty', role: 'status' },
          !loading ? readingIcon('headphones') : null,
          node('p', {}, loading ? '正在读取声音列表…' : filtered ? '没有符合筛选条件的声音' : '暂无可用声音'),
          !loading && filtered ? resetFilters : null));
      }
      showSelection(shown.find(voice => voice.voiceURI === (selectedId ?? applied)) || shown[0]);
      const activeRow = rows.find(row => row.dataset.voiceId === focusedId) || rows.find(row => row.dataset.voiceId === selectedId);
      setListTabStop(activeRow);
      if (focusedId || focus === resetFilters) {
        (activeRow || (resetFilters.isConnected ? resetFilters : language)).focus({ preventScroll: true });
      }
      revealVoice(activeRow);
    }

    function changeFilter() {
      selectedManually = true;
      stopPreview(false);
      draw();
    }

    const cleanup = new AbortController();
    const resize = new ResizeObserver(() => revealVoice());
    resize.observe(list);
    cleanup.signal.addEventListener('abort', () => resize.disconnect(), { once: true });
    dialog.addEventListener('close', () => {
      cleanup.abort();
      voicePreparationRevision++;
      if (!applied) api.cancelVoicePreparation?.();
      releaseVoiceHold(true);
      stopPreview(false);
    }, { once: true, signal: cleanup.signal });
    settingsButton.addEventListener('click', () => cleanup.abort(), { once: true });
    draw();
    const compact = window.matchMedia('(max-height: 410px)').matches;
    const selectedRow = compact ? list.querySelector('.voice-option[tabindex="0"]') : null;
    const initialFocus = previous.returnFocus ? settingsButton : (selectedRow || language);
    initialFocus.autofocus = true;
    if (!dialog.open) dialog.showModal();
    initialFocus.focus({ preventScroll: initialFocus !== selectedRow });
    void Promise.allSettled([bridge?.voiceStatus?.(), api.voice.catalog(), api.voice.localCatalog()]).then(([remote, native, local]) => {
      if (!dialog.open || !panel.isConnected) return;
      checking = false;
      checkingLocal = false;
      if (remote.status === 'fulfilled') azureStatus = remote.value;
      if (native.status === 'fulfilled') installed = native.value;
      if (local.status === 'fulfilled') generated = local.value;
      nativeReady = api.voice.audioAvailable();
      if (!selectedManually) {
        const applied = activeId();
        const active = voiceCatalogue(installed, applied, generated).find(voice => voice.voiceURI === applied);
        if (active) {
          if (![...language.options].some(option => option.value === active.lang)) {
            language.append(node('option', { value: active.lang }, active.language));
          }
          language.value = active.lang;
          selectedId = applied;
        }
      }
      draw();
    });
  }

  async function onlineVoice(back) {
    const { body, actions, panel } = frame('读音设置', 'voice-settings-panel');
    const result = node('p', { role: 'status', id: 'voice-settings-status' }, '正在读取语音配置…');
    const cleanup = new AbortController();
    function finishSettings() {
      cleanup.abort();
      if (back) back();
      else close();
    }
    const finish = button(back ? '返回声音库' : '完成', finishSettings, { tone: 'primary' });
    dialog.addEventListener('close', () => cleanup.abort(), { once: true, signal: cleanup.signal });
    if (back) dialog.addEventListener('cancel', event => {
      if (!panel.isConnected) return;
      event.preventDefault();
      if (!finish.disabled) finishSettings();
    }, { signal: cleanup.signal });
    actions.replaceChildren(finish);
    body.append(result);
    finish.focus({ preventScroll: true });
    if (!bridge?.voiceStatus) { result.textContent = 'Azure 语音不可用。'; return; }
    let saved;
    try { saved = await bridge.voiceStatus(); }
    catch (error) { result.textContent = errorText(error); return; }
    if (!dialog.open || !panel.isConnected) return;

    const regions = [...chinaRegions];
    if (saved.region && !regions.some(([id]) => id === saved.region)) regions.push([saved.region, saved.region]);
    const [region, regionLabel] = filterField('voice-settings-region', 'Azure 区域', regions, saved.region || chinaRegions[0][0], () => {});
    const secret = node('input', { id: 'voice-settings-key', type: 'password', autocomplete: 'off', spellcheck: 'false', maxlength: 128 });
    const preferred = api.prefs().mixedLanguage;
    const initialLanguage = mixedLanguageChoices.find(([value]) => value === preferred ||
      (preferred && value.startsWith(preferred + '-')))?.[0] || 'auto';
    const [foreign, foreignLabel] = filterField('voice-settings-foreign-language', '外语读音', mixedLanguageChoices,
      initialLanguage, value => {
        api.settings({ mixedLanguage: value });
        renderLocalFallback();
      });
    const localFallback = node('p', { role: 'status' });
    const mixed = node('input', { id: 'voice-settings-mixed-reading', type: 'checkbox', checked: !!api.prefs().mixedReading,
      onchange: event => {
        api.settings({ mixedReading: event.currentTarget.checked });
        renderLocalFallback();
      } });
    const save = button('保存连接', () => void saveConnection(true), { tone: 'outline', id: 'voice-settings-save', disabled: !saved.available });
    const disconnect = button('断开连接', () => void saveConnection(false), { id: 'voice-settings-disconnect', disabled: !saved.enabled });
    function renderLocalFallback() {
      foreign.disabled = !mixed.checked;
      const locale = foreign.value.slice(0, 2);
      const noLocalVoice = !api.voice.voices().some(voice => voice.lang?.toLowerCase().startsWith(locale));
      localFallback.textContent = mixed.checked && foreign.value !== 'auto' && api.prefs().engine === 'sapi' && noLocalVoice
        ? '当前未安装该外语的本机声音，朗读会继续使用所选本机声线。' : '';
    }
    function showStatus() {
      result.textContent = saved.enabled ? '已保存 Azure 语音连接。可返回声音库试听。' :
        saved.available ? '尚未配置 Azure 语音资源。' : '当前系统无法安全保存 Azure 密钥。';
      save.disabled = !saved.available;
      disconnect.disabled = !saved.enabled;
    }
    async function saveConnection(enabled) {
      save.disabled = true;
      disconnect.disabled = true;
      finish.disabled = true;
      try {
        saved = await bridge.voiceConfigure(enabled ? { enabled, region: region.value, key: secret.value } : { enabled });
        secret.value = '';
        if (!enabled && api.prefs().engine === 'azure') api.settings({ engine: 'sapi', voice: '' });
        showStatus();
      } catch (error) {
        showStatus();
        result.textContent = errorText(error);
      } finally {
        finish.disabled = false;
      }
    }
    body.replaceChildren(node('div', { class: 'setting-card' },
      node('label', {}, mixed, '中外文混合朗读'), foreignLabel, localFallback, node('h3', {}, 'Azure 语音'),
      node('p', {}, '使用联网声音时，朗读片段会发送到选定区域的 Azure 语音服务。'),
      regionLabel, node('label', { class: 'voice-key-label', for: secret.id }, '语音资源密钥', secret),
      node('div', { class: 'row' }, save, disconnect), result));
    showStatus();
    renderLocalFallback();
  }

  return { voice, onlineVoice };
}

function bindExpanded(button, content) {
  button.setAttribute('aria-controls', content.id);
  button.setAttribute('aria-expanded', String(!content.hidden));
}

function toggleExpanded(button, content) {
  content.hidden = !content.hidden;
  bindExpanded(button, content);
}
