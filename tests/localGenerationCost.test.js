const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateLocalGenerationCost } = require('../localGenerationCost');

test('Pancake 2 local generation costs 0.020 Snortz Coins per token', () => {
  assert.equal(calculateLocalGenerationCost('snortle-pancake-2', 1), 0.02);
  assert.equal(calculateLocalGenerationCost('snortle-pancake-2', 123), 2.46);
});

test('Pancake 2.1 local generation costs 0.025 Snortz Coins per token', () => {
  assert.equal(calculateLocalGenerationCost('snortle-pancake-2-1', 1), 0.025);
  assert.equal(calculateLocalGenerationCost('snortle-pancake-2-1', 101), 2.525);
});

test('local generation cost rounds to thousandths and clamps invalid counts at zero', () => {
  assert.equal(calculateLocalGenerationCost('snortle-pancake-2-1', 1.234), 0.031);
  assert.equal(calculateLocalGenerationCost('snortle-pancake-2', -2), 0);
  assert.equal(calculateLocalGenerationCost('snortle-pancake-2', 'invalid'), 0);
});
