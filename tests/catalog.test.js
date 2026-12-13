const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../catalog');

test('Snortle Pancake 2 is the default catalog model', () => {
  assert.equal(catalog.models[0].id, 'snortle-pancake-2');
  assert.equal(catalog.models[0].repo, 'Snortle-AI/Snortle-Pancake-2-ONNX');
  assert.deepEqual(catalog.models[0].precisions.map((precision) => precision.id), ['int8', 'fp32']);
});

test('Snortle Pancake 2.1 is an available assistant-style ONNX model', () => {
  const model = catalog.models.find((entry) => entry.id === 'snortle-pancake-2-1');

  assert.ok(model);
  assert.equal(model.available, true);
  assert.equal(model.repo, 'Snortle-AI/Snortle-Pancake-2.1-ONNX');
  assert.match(model.description, /more assistant-like/i);
});

test('server execution stays disabled until capacity is enabled', () => {
  assert.equal(catalog.serverEnabled, false);
  assert.equal(catalog.models.every((model) => model.server.enabled === false), true);
});