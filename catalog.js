const MODEL_ACCESS = { free: 0, mid: 1, top: 2 };
const TEMPORARY_PLAN_SELECTOR_ENABLED = false;
const FREE_COIN_ALLOWANCE = 50;
const PLUS_COIN_ALLOWANCE = 100;
const PRO_COIN_ALLOWANCE = 500;

// Server mode is built but switched off until a server has capacity for it.
const SERVER_ENABLED = false;

const PRECISIONS = {
  int8: { id: 'int8', name: 'int8', file: 'model_i8.onnx', costMultiplier: 1 },
  fp32: { id: 'fp32', name: 'fp32', file: 'model.onnx', costMultiplier: 1.5 }
};

function buildPlan({ id, name, price, billing, modelAccess, hourlyFreeCoins, coinAllowance, accessLabel }) {
  return {
    id,
    name,
    price,
    billing,
    modelAccess,
    hourlyFreeCoins,
    coinAllowance,
    details: [
      accessLabel,
      `${coinAllowance} Snortz Coin allowance`,
      `${hourlyFreeCoins} Snortz Coins an hour`
    ]
  };
}

const catalog = {
  models: [
    {
      id: 'snortle-pancake-2',
      name: 'Snortle Pancake 2',
      repo: 'Snortle-AI/Snortle-Pancake-2-ONNX',
      tier: 'free',
      available: true,
      precisions: [PRECISIONS.int8, PRECISIONS.fp32],
      server: { enabled: SERVER_ENABLED, space: 'Snortle-AI/Snortle-Pancake-2' },
      description: 'Base model with a chat fine-tune. Stronger thinking than Pancake 1, and it may use more Snortz Coins on average.'
    },
    {
      id: 'snortle-pancake-2-1',
      name: 'Snortle Pancake 2.1',
      repo: 'Snortle-AI/Snortle-Pancake-2.1-ONNX',
      tier: 'free',
      available: true,
      precisions: [PRECISIONS.int8, PRECISIONS.fp32],
      server: { enabled: SERVER_ENABLED, space: 'Snortle-AI/Snortle-Pancake-2.1' },
      description: 'Pancake 2 fine-tuned on the full SmolTalk dataset. A more assistant-like style, and it uses the same number of Snortz Coins as Pancake 2.'
    }
  ],
  plans: [
    buildPlan({ id: 'free', name: 'Free', price: 0, billing: 'month', modelAccess: MODEL_ACCESS.free, hourlyFreeCoins: 3, coinAllowance: FREE_COIN_ALLOWANCE, accessLabel: 'Access to free models' }),
    buildPlan({ id: 'plus', name: 'Plus', price: 0.49, billing: 'month', modelAccess: MODEL_ACCESS.mid, hourlyFreeCoins: 5, coinAllowance: PLUS_COIN_ALLOWANCE, accessLabel: 'Access to free and mid-tier models' }),
    buildPlan({ id: 'pro', name: 'Pro', price: 0.99, billing: 'month', modelAccess: MODEL_ACCESS.top, hourlyFreeCoins: 8, coinAllowance: PRO_COIN_ALLOWANCE, accessLabel: 'Access to all models (including top models)' })
  ],
  coinPackages: [
    { id: 'coins-1000', amount: 1000, price: 0.49 },
    { id: 'coins-3000', amount: 3000, price: 0.99 },
    { id: 'coins-10000', amount: 10000, price: 1.99 }
  ]
};

catalog.modelAccess = MODEL_ACCESS;
catalog.temporaryPlanSelectorEnabled = TEMPORARY_PLAN_SELECTOR_ENABLED;
catalog.precisions = PRECISIONS;
catalog.serverEnabled = SERVER_ENABLED;

module.exports = catalog;