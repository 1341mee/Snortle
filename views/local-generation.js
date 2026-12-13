// views/local-generation.js
// On-device generation for the ONNX Pancake models.
// Reads tokenizer.json directly (byte-level BPE), so no tokenizer library is needed.

const ORT_CDN = "https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/ort.min.js";

const cache = new Map();
let ortPromise = null;

// ---------- ONNX Runtime Web ----------

function loadOrt() {
  if (window.ort) return Promise.resolve(window.ort);
  if (!ortPromise) {
    ortPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = ORT_CDN;
      script.onload = () => (window.ort ? resolve(window.ort) : reject(new Error("ONNX Runtime did not load.")));
      script.onerror = () => reject(new Error("Could not download ONNX Runtime Web."));
      document.head.appendChild(script);
    }).catch((error) => {
      ortPromise = null;
      throw error;
    });
  }
  return ortPromise;
}

// ---------- byte-level BPE tokenizer (GPT-2 style) ----------

function buildByteMaps() {
  const bs = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  const byteToChar = new Array(256);
  const charToByte = new Map();
  bs.forEach((b, i) => {
    const ch = String.fromCharCode(cs[i]);
    byteToChar[b] = ch;
    charToByte.set(ch, b);
  });
  return { byteToChar, charToByte };
}

const { byteToChar, charToByte } = buildByteMaps();
const PRETOKEN = /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

async function loadTokenizer(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load tokenizer (${response.status}) from ${url}`);
  const json = await response.json();
  if (json.model?.type !== "BPE") throw new Error("tokenizer.json is not a BPE tokenizer.");

  const vocab = json.model.vocab;
  const ranks = new Map(
    json.model.merges.map((merge, index) => [Array.isArray(merge) ? merge.join(" ") : merge, index])
  );

  const idToToken = [];
  for (const [token, id] of Object.entries(vocab)) idToToken[id] = token;
  const specialIds = new Set();
  for (const added of json.added_tokens || []) {
    idToToken[added.id] = added.content;
    specialIds.add(added.id);
  }

  const id = (token) => {
    const value = vocab[token] ?? json.added_tokens?.find((t) => t.content === token)?.id;
    if (!Number.isInteger(value)) throw new Error(`Tokenizer has no token ${token}.`);
    return value;
  };

  // Hermann uses <user>/<assistant>; Pancake uses <mask>/<unk>. Pick whichever exists.
  const roles = vocab["<user>"] !== undefined
    ? { user: id("<user>"), assistant: id("<assistant>") }
    : { user: id("<mask>"), assistant: id("<unk>") };

  const ids = { bos: id("<s>"), eos: id("</s>"), pad: id("<pad>"), ...roles };
  const hidden = new Set([ids.bos, ids.eos, ids.pad]);
  const roleIds = new Set([ids.user, ids.assistant]);

  const bpeCache = new Map();
  function bpe(mapped) {
    if (bpeCache.has(mapped)) return bpeCache.get(mapped);
    let word = [...mapped];
    while (word.length > 1) {
      let bestIndex = -1;
      let bestRank = Infinity;
      for (let i = 0; i < word.length - 1; i++) {
        const rank = ranks.get(word[i] + " " + word[i + 1]);
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank;
          bestIndex = i;
        }
      }
      if (bestIndex < 0) break;
      word.splice(bestIndex, 2, word[bestIndex] + word[bestIndex + 1]);
    }
    bpeCache.set(mapped, word);
    return word;
  }

  return {
    ids,
    encode(text) {
      const out = [];
      for (const piece of text.match(PRETOKEN) || []) {
        let mapped = "";
        for (const byte of utf8Encoder.encode(piece)) mapped += byteToChar[byte];
        for (const token of bpe(mapped)) {
          const tokenId = vocab[token];
          if (tokenId !== undefined) out.push(tokenId);
        }
      }
      return out;
    },
    // Decodes ids to text. Partial UTF-8 at the end comes out as \uFFFD, which the caller waits on.
    decode(tokenIds, showSeparators) {
      let out = "";
      let bytes = [];
      const flush = () => {
        if (bytes.length) {
          out += utf8Decoder.decode(new Uint8Array(bytes));
          bytes = [];
        }
      };
      for (const tokenId of tokenIds) {
        if (hidden.has(tokenId)) continue;
        if (specialIds.has(tokenId)) {
          if (!showSeparators && roleIds.has(tokenId)) continue;
          flush();
          out += idToToken[tokenId];
          continue;
        }
        const token = idToToken[tokenId];
        if (token === undefined) continue;
        for (const ch of token) {
          const byte = charToByte.get(ch);
          if (byte !== undefined) bytes.push(byte);
        }
      }
      flush();
      return out;
    },
  };
}

// ---------- model session ----------

async function loadLocal(repo, file, tokenizerPath) {
  const key = `${repo}|${file}`;
  if (cache.has(key)) return cache.get(key);

  const promise = (async () => {
    const ort = await loadOrt();
    const base = `https://huggingface.co/${repo}/resolve/main`;
    const session = await ort.InferenceSession.create(`${base}/${file}`, {
      executionProviders: ["wasm"],
    });
    const tokenizer = await loadTokenizer(`${base}/${tokenizerPath}`);
    return { ort, session, tokenizer };
  })();

  cache.set(key, promise);
  try {
    return await promise;
  } catch (error) {
    cache.delete(key);
    throw error;
  }
}

function zeroState(ort, session) {
  return session.inputNames.slice(1).map((name) => {
    const meta = Array.isArray(session.inputMetadata)
      ? session.inputMetadata.find((m) => m.name === name)
      : session.inputMetadata[name];
    const dims = (meta?.shape || []).map((d) => (Number.isInteger(d) && d > 0 ? d : 1));
    const size = dims.reduce((a, b) => a * b, 1);
    return new ort.Tensor("float32", new Float32Array(size), dims);
  });
}

async function step(ort, session, tokenId, state) {
  const feeds = { [session.inputNames[0]]: new ort.Tensor("int64", BigInt64Array.from([BigInt(tokenId)]), [1, 1]) };
  session.inputNames.slice(1).forEach((name, i) => {
    feeds[name] = state[i];
  });
  const outputs = await session.run(feeds);
  const logits = await outputs[session.outputNames[0]].getData();
  const nextState = session.outputNames.slice(1).map((name) => outputs[name]);
  return { logits, nextState };
}

// ---------- sampling ----------

function sample(logits, settings, history) {
  const temperature = Math.max(Number(settings.temperature) || 0.01, 0.01);
  const scaled = new Float32Array(logits.length);
  for (let i = 0; i < logits.length; i++) scaled[i] = logits[i] / temperature;

  const penalty = Number(settings.repeat_penalty) || 1;
  if (penalty > 1) {
    const window = Math.max(1, Number(settings.repeat_window) || 64);
    for (const tokenId of new Set(history.slice(-window))) {
      scaled[tokenId] = scaled[tokenId] < 0 ? scaled[tokenId] * penalty : scaled[tokenId] / penalty;
    }
  }

  const topK = Math.max(1, Math.min(Number(settings.top_k) || 40, scaled.length));
  const candidates = Array.from(scaled.keys())
    .sort((a, b) => scaled[b] - scaled[a])
    .slice(0, topK);

  const max = scaled[candidates[0]];
  const weights = candidates.map((i) => Math.exp(scaled[i] - max));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < candidates.length; i++) {
    r -= weights[i];
    if (r <= 0) return candidates[i];
  }
  return candidates[0];
}

// ---------- public API ----------

// model: a catalog entry with .repo and .tokenizer (optional path)
// precision: a catalog precision with .file (model.onnx or model_i8.onnx)
export async function generateLocal({
  model, precision, prompt, settings, showSeparators = false, onToken = () => {}, onProgress = () => {},
}) {
  if (!model?.repo) throw new Error("This model has no repository configured.");
  if (!precision?.file) throw new Error("No precision file selected.");

  const tokenizerPath = model.tokenizer || "tokenizer/tokenizer.json";
  const { ort, session, tokenizer } = await loadLocal(model.repo, precision.file, tokenizerPath);

  // same template as training: <s> <role-user> question <role-assistant>
  const promptIds = [
    tokenizer.ids.bos,
    tokenizer.ids.user,
    ...tokenizer.encode(prompt),
    tokenizer.ids.assistant,
  ];

  let state = zeroState(ort, session);
  let logits = null;

  const thinkStart = performance.now();
  for (const tokenId of promptIds) {
    ({ logits, nextState: state } = await step(ort, session, tokenId, state));
  }
  const thinkTime = (performance.now() - thinkStart) / 1000;

  const generated = [];
  let emitted = "";
  const maxTokens = Math.max(1, Number(settings.max_tokens) || 128);

  const genStart = performance.now();
  for (let i = 0; i < maxTokens; i++) {
    const next = sample(logits, settings, generated);
    if (next === tokenizer.ids.eos) break;
    generated.push(next);
    onProgress(generated.length);

    const full = tokenizer.decode(generated, showSeparators);
    if (!full.endsWith("\uFFFD") && full.length > emitted.length) {
      onToken(full.slice(emitted.length), generated.length);
      emitted = full;
    }

    ({ logits, nextState: state } = await step(ort, session, next, state));

    // Give the browser a paint opportunity after every token, so text streams live.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const finalText = tokenizer.decode(generated, showSeparators);
  if (finalText.length > emitted.length) onToken(finalText.slice(emitted.length), generated.length);

  return {
    text: finalText,
    thinkTime,
    generationTime: (performance.now() - genStart) / 1000,
    tokens: generated.length,
  };
}