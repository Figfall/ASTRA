import { node, restoreTranslationActionFocus } from './views.mjs';

const statusMessages = {
  pending: ['正在翻译本页', '首次加载本地翻译模型需要稍候。'],
  paused: ['本地翻译暂不可用', '当前启动环境无法运行本地翻译模型。'],
};

function mountTranslation(article, record) {
  const values = new Map(record.values.map(value => [Number(value.end), value.text]));
  const language = record.targetLanguage || 'zh-CN';
  for (const anchor of article.querySelectorAll('[data-translation-end]')) {
    const text = values.get(Number(anchor.dataset.translationEnd));
    if (anchor.hasAttribute('data-translation-inline')) {
      let translation = anchor.querySelector(':scope > .translation-inline');
      if (text && !translation) {
        translation = node('span', { class: 'translation translation-inline', lang: language, 'aria-label': '短语翻译' });
        anchor.append(translation);
      }
      if (translation) {
        translation.lang = language;
        if (text) translation.textContent = text;
        else translation.remove();
      }
      continue;
    }
    const prior = anchor.nextSibling;
    if (prior?.classList?.contains('translation')) {
      prior.lang = language;
      if (text) prior.textContent = text;
      else prior.remove();
    } else if (text) {
      anchor.after(node('aside', { class: 'translation translation-block', lang: language, 'aria-label': '本段翻译' }, text));
    }
  }
}

function keepSourcePosition(body, update, afterScroll) {
  if (!body?.isConnected) { update(); return; }
  const bounds = body.getBoundingClientRect();
  const inside = element => {
    const rect = element?.getBoundingClientRect();
    return rect && rect.bottom > bounds.top && rect.top < bounds.bottom;
  };
  const selection = window.getSelection()?.anchorNode;
  const chosen = (selection?.nodeType === Node.ELEMENT_NODE ? selection : selection?.parentElement)?.closest('.sentence');
  const anchor = body.contains(chosen) && inside(chosen) ? chosen : Array.from(body.querySelectorAll('.sentence')).find(inside);
  const before = anchor ? anchor.getBoundingClientRect().top - bounds.top : 0;
  update();
  if (anchor?.isConnected) {
    const delta = anchor.getBoundingClientRect().top - body.getBoundingClientRect().top - before;
    if (delta) {
      body.scrollTop += delta;
      afterScroll();
    }
  }
}

export function makeReaderTranslation(api) {
  let active;
  const translatedArticles = new WeakMap();
  const preserve = (context, update) => {
    if (!api.preserveReflow?.(context.body, update)) {
      keepSourcePosition(context.body, update, () => api.holdPosition?.(api.page()));
    }
  };

  function matchesPage(context) {
    return context?.doc === api.document() && context?.page === api.page() && api.view() !== 'original' &&
      (context.targetLanguage || 'zh-CN') === (api.target?.() || 'zh-CN');
  }

  function show(context) {
    const banner = document.getElementById('reader-translation-status');
    if (!banner || context !== active) return;
    const visible = Boolean(context?.article?.isConnected && context.phase !== 'deferred' && matchesPage(context) &&
      (api.enabled() || context.manual));
    const focused = banner.contains(document.activeElement) ? document.activeElement : null;
    banner.hidden = !visible;
    if (!visible) {
      delete banner.dataset.state;
      restoreTranslationActionFocus(banner, focused);
      return;
    }
    const label = banner.querySelector('[role="status"]');
    const error = context.phase === 'error';
    const wholeBookRetry = error && !context.explicitWork && api.deferAutomatic?.(context.targetLanguage);
    const values = context.record?.values || [];
    let text, detail;
    if (wholeBookRetry) {
      text = '本页由整本翻译处理';
    } else if (error) {
      text = context.failedCount ? `本页有 ${context.failedCount} 处未译完` : '本页翻译未完成';
      detail = context.error;
    } else if (context.phase === 'ready') {
      text = values.length ? `本页已译 ${values.length} 处` : '本页没有待译内容';
      detail = text;
    } else {
      [text, detail] = statusMessages[context.phase] ?? ['', ''];
    }
    banner.dataset.state = wholeBookRetry ? 'pending' : context.phase;
    if (label.textContent !== text) label.textContent = text;
    label.title = detail || text;
    const view = banner.querySelector('#reader-translation-view');
    view.hidden = !context.article.classList.contains('positioned-reading-page') || !values.length;
    banner.querySelector('#reader-translation-retry').hidden = !error || wholeBookRetry;
    banner.querySelector('#reader-translation-reason').hidden = !error || wholeBookRetry;
    restoreTranslationActionFocus(banner, focused);
  }

  function contextFor(info) {
    const targetLanguage = api.target?.() || 'zh-CN';
    if (active?.doc === info.doc && active.page === info.page && active.source === info.source && active.targetLanguage === targetLanguage) {
      active.body = info.body;
      active.article = info.article;
    } else active = { ...info, targetLanguage };
    return active;
  }

  function showRecord(context, record) {
    context.record = record;
    const failures = Array.isArray(record.failures) ? record.failures : [];
    context.failedCount = failures.length;
    context.phase = failures.length ? 'error' : 'ready';
    if (failures.length) context.error = failures.map(item => api.errorText(item?.message)).join('\n');
  }

  function start(context, { manual = false, retry = false } = {}) {
    if (context.work) return context.work;
    context.phase = 'pending';
    const force = manual || retry;
    context.explicitWork = force;
    preserve(context, () => show(context));
    const operation = api.request(context.page, context.source, { force }).then(result => {
      if (context.work !== operation) return null;
      if (!result) {
        context.phase = 'paused';
        preserve(context, () => show(context));
        return null;
      }
      if (context.manual && matchesPage(context)) api.enable();
      showRecord(context, result);
      preserve(context, () => {
        if (api.enabled() && context.doc === api.document() && context.article.isConnected) {
          mountTranslation(context.article, result);
          translatedArticles.set(context.article, result);
        }
        show(context);
      });
      return result;
    }).catch(error => {
      if (context.work !== operation) return null;
      context.phase = 'error';
      context.failedCount = 0;
      context.error = api.errorText(error);
      preserve(context, () => show(context));
      if (manual) throw error;
      return null;
    }).finally(() => {
      if (context.work === operation) {
        context.work = undefined;
        context.explicitWork = false;
      }
    });
    context.work = operation;
    return operation;
  }

  function syncStatus(context) {
    if (!context.record && !context.manual && !context.explicitWork && api.deferAutomatic?.(context.targetLanguage)) {
      context.work = undefined;
      context.phase = 'deferred';
    } else if (context.phase === 'deferred') context.phase = undefined;
    if (!context.phase && !api.available()) context.phase = 'paused';
    if (context.phase) preserve(context, () => show(context));
    else void start(context);
  }

  function sync(info) {
    const enabled = api.enabled();
    if (!enabled || info.view === 'original' || !info.article?.querySelector('[data-translation-end]')) {
      active = undefined;
      preserve(info, () => {
        if (!enabled) {
          for (const item of info.body.querySelectorAll('.reflow-text .translation')) {
            translatedArticles.delete(item.closest('.reflow-text'));
            item.remove();
          }
        }
        show(active);
      });
      return;
    }
    const context = contextFor(info);
    const record = translatedArticles.get(info.article) || info.translated;
    if (record) showRecord(context, record);
    syncStatus(context);
  }

  async function translateCurrent(doc, page, source) {
    const stage = document.getElementById('reading-stage');
    const body = stage?.querySelector('.comparison-text-surface') || stage;
    const article = body?.querySelector(`.reflow-text[data-source-page="${page}"]`);
    if (!article || api.view() === 'original') {
      const result = await api.request(page, source, { force: true });
      if (result?.values.length && doc === api.document() && page === api.page()) api.enable();
      return result;
    }
    if (!article.querySelector('[data-translation-end]')) return null;
    const context = contextFor({ doc, page, source, body, article });
    context.manual = true;
    return start(context, { manual: true });
  }

  return {
    sync, translateCurrent,
    refreshAutomatic: () => {
      if (!active?.article?.isConnected || !matchesPage(active) || !api.enabled()) return;
      if (active.record?.failures?.length && !active.work && !api.deferAutomatic?.(active.targetLanguage)) {
        active.record = undefined;
        active.phase = undefined;
      }
      syncStatus(active);
    },
    view: event => {
      if (matchesPage(active) && active.record?.values?.length) api.showTranslations(active.source, active.record, event?.currentTarget);
    },
    retry: () => { if (matchesPage(active) && active?.phase === 'error') void start(active, { retry: true }); },
    reason: event => { if (matchesPage(active) && active?.phase === 'error') api.reason(active.error, event?.currentTarget); },
    settings: api.settings,
  };
}
