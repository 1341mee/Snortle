(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LocalTokenBatcher = api;
})(typeof globalThis === 'undefined' ? this : globalThis, function () {
  const STREAM_TOKEN_BATCH_SIZE = 4;

  function createTokenBatcher(tokenizer, onToken) {
    const generated = [];
    let emittedTokenCount = 0;
    const flush = () => {
      if (generated.length === emittedTokenCount) return;
      onToken(tokenizer.decode(generated), generated.length);
      emittedTokenCount = generated.length;
    };
    return {
      generated,
      push(tokenId) {
        generated.push(tokenId);
        if (generated.length - emittedTokenCount >= STREAM_TOKEN_BATCH_SIZE) flush();
      },
      flush
    };
  }

  return { createTokenBatcher };
});
