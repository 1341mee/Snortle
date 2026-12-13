const LOCAL_TOKEN_RATES = Object.freeze({
  'snortle-pancake-2': 0.02,
  'snortle-pancake-2-1': 0.025,
  'Snortle-AI/Snortle-Pancake-2': 0.02,
  'Snortle-AI/Snortle-Pancake-2.1': 0.025
});

function calculateLocalGenerationCost(modelId, generatedTokens) {
  const rate = LOCAL_TOKEN_RATES[modelId] ?? 0.02;
  const tokenCount = Math.max(0, Number(generatedTokens) || 0);
  return Math.round(tokenCount * rate * 1000) / 1000;
}

const localGenerationCost = { LOCAL_TOKEN_RATES, calculateLocalGenerationCost };

if (typeof module === 'object' && module.exports) {
  module.exports = localGenerationCost;
}

if (typeof window !== 'undefined') {
  window.LocalGenerationCost = localGenerationCost;
}
