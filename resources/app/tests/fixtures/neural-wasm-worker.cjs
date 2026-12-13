'use strict';

const { InferenceSession } = require('onnxruntime-node');
const create = InferenceSession.create.bind(InferenceSession);
InferenceSession.create = async (model, options) => {
  if (options?.executionProviders?.includes('cpu')) throw new Error('Test-induced native provider miss');
  return create(model, options);
};

require('../../desktop/neural-translator-worker.cjs');
