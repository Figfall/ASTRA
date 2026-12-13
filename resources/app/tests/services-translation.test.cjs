'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { registerServices } = require('../desktop/services.cjs');

test('桌面服务完整转发内联短语标记', async () => {
  const handlers = new Map();
  let forwarded;
  const neuralTranslator = {
    status: () => ({ available: true }),
    translate: async payload => { forwarded = payload; return { text: '本体论保证', engine: 'ASTRA Neural MT · 术语表' }; },
    close: () => {},
  };
  const services = registerServices({
    handle: (name, callback) => handlers.set(name, callback),
    removeHandler: name => handlers.delete(name),
  }, { neuralTranslator });
  try {
    const result = await handlers.get('nova:translate-local')(null, {
      requestId: randomUUID(), text: 'ontological guarantee', targetLanguage: 'zh-CN', sourceLanguage: 'en', inline: true,
    });
    assert.equal(forwarded.inline, true);
    assert.equal(forwarded.sourceLanguage, 'en');
    assert.equal(result.text, '本体论保证');
  } finally { services.close(); }
});
