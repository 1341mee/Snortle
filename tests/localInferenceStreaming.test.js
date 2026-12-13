const test = require('node:test');
const assert = require('node:assert/strict');
const { createTokenBatcher } = require('../localTokenBatcher');

test('local inference emits cumulative text every four tokens and flushes the remainder', () => {
  const updates = [];
  const tokenizer = { decode: (tokens) => tokens.join(' ') };
  const stream = createTokenBatcher(tokenizer, (text, count) => updates.push({ text, count }));

  stream.push('one');
  stream.push('two');
  stream.push('three');
  assert.deepEqual(updates, []);
  stream.push('four');
  assert.deepEqual(updates, [{ text: 'one two three four', count: 4 }]);

  stream.push('five');
  stream.push('six');
  stream.flush();
  assert.deepEqual(updates, [
    { text: 'one two three four', count: 4 },
    { text: 'one two three four five six', count: 6 }
  ]);
});
