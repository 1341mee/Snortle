const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();
const catalog = require('./catalog');
const { getPasswordError } = require('./passwordRules');
const { getBadges, recordUserMessages } = require('./badgeProgress');
const { summarizeUsers } = require('./adminRisk');
const { getPersistedState, persistState } = require('./data/mongoStore');
const {
  FixedWindowRateLimiter,
  GUEST_STARTING_COINS,
  allowGuestSessionRequest,
  createGuestTryoutManager,
  hashGuestToken
} = require('./guestTryout');

const hostname = '0.0.0.0';
const port = Number(process.env.PORT) || 3000;
const rootDir = __dirname;
const dataFile = path.join(rootDir, 'data', 'store.json');
const adminAccessKey = process.env.ADMIN_ACCESS_KEY || 'snortle-admin';
const users = new Map();
const sessions = new Map();
const guestSessions = new Map();
const botChallenges = new Map();
const STARTING_FREE_SNORTZ_COINS = 20;
const DEFAULT_MODEL_ID = catalog.models[0]?.id || catalog.models[0]?.repo || catalog.models[0]?.space;
const DEFAULT_PLAN_ID = 'free';
const HOUR_IN_MS = 60 * 60 * 1000;
const SESSION_IDLE_TIMEOUT_MS = 7 * 24 * HOUR_IN_MS; // log out after 7 days of no activity
const guestCreationLimiter = new FixedWindowRateLimiter({ limit: 12, windowMs: 24 * HOUR_IN_MS });
const guestIpLimiter = new FixedWindowRateLimiter({ limit: 120, windowMs: HOUR_IN_MS });
let gradioClientModule;
let guestModelClient;

const guestTryout = createGuestTryoutManager({
  sessions: guestSessions,
  save: saveStore,
  connectClient: async (modelId) => {
    if (guestModelClient) return guestModelClient;
    gradioClientModule ||= import('@gradio/client');
    const { Client } = await gradioClientModule;
    guestModelClient ||= await Client.connect(modelId);
    return guestModelClient;
  }
});

function getPlan(planId = DEFAULT_PLAN_ID) {
  return catalog.plans.find((plan) => plan.id === planId) || catalog.plans[0];
}

function canUseModel(planId, model) {
  return getPlan(planId).modelAccess >= catalog.modelAccess[model.tier];
}

function findCatalogModel(identifier) {
  return catalog.models.find((model) => [model.id, model.repo, model.space, model.server?.space].includes(identifier));
}

async function loadStore() {
  try {
    const store = await getPersistedState();

    for (const user of store.users || []) {
      users.set(user.username, user);
    }

    for (const session of store.sessions || []) {
      sessions.set(session.token, session.data);
    }

    for (const guestSession of store.guestSessions || []) {
      if (guestSession.tokenHash && guestSession.data) {
        guestSessions.set(guestSession.tokenHash, guestSession.data);
      }
    }
  } catch (error) {
    console.error('Could not load saved data:', error.message);
  }
}

async function saveStore() {
  await persistState(users, sessions, guestSessions);
}

function getAuthenticatedSession(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  const sessionToken = cookies.session;
  if (!sessionToken) return null;

  const sessionData = sessions.get(sessionToken);
  if (!sessionData) return null;

  const lastActivity = Number(sessionData.lastActivity || Date.now());
  if (Date.now() - lastActivity > SESSION_IDLE_TIMEOUT_MS) {
    sessions.delete(sessionToken);
    saveStore();
    return null;
  }

  sessionData.lastActivity = Date.now();
  return sessionData;
}

function getUserChats(username) {
  const user = users.get(username);
  if (!user) return null;
  if (!Array.isArray(user.chats)) user.chats = [];
  return user.chats;
}

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function parseCookies(cookieHeader = '') {
  const cookies = {};
  if (!cookieHeader) return cookies;

  cookieHeader.split(';').forEach((cookie) => {
    const [name, ...rest] = cookie.trim().split('=');
    if (!name) return;
    cookies[name] = decodeURIComponent(rest.join('='));
  });

  return cookies;
}

function getClientAddress(req) {
  if (process.env.TRUST_PROXY === 'true') {
    const forwardedAddress = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwardedAddress) return forwardedAddress;
  }
  return req.socket.remoteAddress || 'unknown';
}

function hasValidSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function shouldUseSecureCookie(req) {
  if (req.socket.encrypted) return true;
  const host = String(req.headers.host || '').toLowerCase().split(':')[0];
  return !['localhost', '127.0.0.1', '[::1]'].includes(host);
}

function getWallets(user) {
  return {
    freeSnortzCoins: Number(user.freeSnortzCoins ?? user.snortzCoins ?? STARTING_FREE_SNORTZ_COINS),
    purchasedSnortzCoins: Number(user.purchasedSnortzCoins ?? 0)
  };
}

function refreshHourlyCoins(sessionData) {
  const user = users.get(sessionData.username);
  const plan = getPlan(sessionData.planId || user?.planId);
  sessionData.freeSnortzCoins = Number(sessionData.freeSnortzCoins ?? sessionData.snortzCoins ?? STARTING_FREE_SNORTZ_COINS);
  sessionData.purchasedSnortzCoins = Number(sessionData.purchasedSnortzCoins ?? 0);
  const lastGrant = Number(sessionData.lastFreeCoinGrant || user?.lastFreeCoinGrant || Date.now());
  const elapsedHours = Math.floor((Date.now() - lastGrant) / HOUR_IN_MS);

  sessionData.planId = plan.id;
  sessionData.lastFreeCoinGrant = elapsedHours > 0 ? lastGrant + elapsedHours * HOUR_IN_MS : lastGrant;

  if (elapsedHours > 0) {
    sessionData.freeSnortzCoins += elapsedHours * plan.hourlyFreeCoins;
  }

  const balanceBeforeClamp = sessionData.freeSnortzCoins;
  sessionData.freeSnortzCoins = Math.min(sessionData.freeSnortzCoins, plan.coinAllowance);

  if (elapsedHours > 0 || balanceBeforeClamp !== sessionData.freeSnortzCoins) {
    if (user) {
      user.freeSnortzCoins = sessionData.freeSnortzCoins;
      user.lastFreeCoinGrant = sessionData.lastFreeCoinGrant;
    }
    saveStore();
  }
}

function createSession(username, freeSnortzCoins = STARTING_FREE_SNORTZ_COINS, purchasedSnortzCoins = 0, planId = DEFAULT_PLAN_ID, lastFreeCoinGrant = Date.now()) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { username, freeSnortzCoins, purchasedSnortzCoins, planId, lastFreeCoinGrant, lastActivity: Date.now() });
  saveStore();
  return token;
}

function parseBody(req) {
  return new Promise((resolve) => {
    let body = '';

    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        req.destroy();
      }
    });

    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

const storeReady = loadStore();
storeReady.catch((error) => {
  console.error('Initial store load failed:', error.message);
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${hostname}:${port}`);

  if (req.method === 'GET' && url.pathname === '/api/tryout/session') {
    await storeReady;
    let token = parseCookies(req.headers.cookie || '').guest_tryout;
    const known = typeof token === 'string'
      && /^[a-f0-9]{64}$/.test(token)
      && guestSessions.has(hashGuestToken(token));
    const address = getClientAddress(req);

    if (!allowGuestSessionRequest({ known, address, creationLimiter: guestCreationLimiter })) {
      return sendJson(res, 429, { success: false, message: 'Guest tryouts are busy right now. Please create an account to continue.' });
    }

    const session = await guestTryout.getOrCreate(token);
    if (!known) {
      const secure = shouldUseSecureCookie(req) ? '; Secure' : '';
      res.setHeader('Set-Cookie', `guest_tryout=${session.token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict${secure}`);
    }
    res.setHeader('Cache-Control', 'no-store');
    return sendJson(res, 200, {
      success: true,
      remainingCoins: session.remainingCoins,
      allowance: GUEST_STARTING_COINS,
      exhausted: session.remainingCoins <= 0
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/tryout/generate') {
    await storeReady;
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      return sendJson(res, 415, { success: false, message: 'Tryout requests must use JSON.' });
    }
    if (!hasValidSameOrigin(req)) {
      return sendJson(res, 403, { success: false, message: 'Tryout requests must come from this site.' });
    }

    const cookies = parseCookies(req.headers.cookie || '');
    const token = cookies.guest_tryout;
    const tokenHash = typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)
      ? hashGuestToken(token)
      : '';
    if (!tokenHash || !guestSessions.has(tokenHash)) {
      return sendJson(res, 401, { success: false, message: 'Start a new tryout session first.' });
    }

    const address = getClientAddress(req);
    if (!guestIpLimiter.take(address)) {
      return sendJson(res, 429, { success: false, message: 'Please wait a moment before trying another message.' });
    }

    let body;
    try {
      body = await parseBody(req);
    } catch {
      return sendJson(res, 400, { success: false, message: 'Invalid request.' });
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) return sendJson(res, 400, { success: false, message: 'Enter a message to try Snortle.' });
    if (prompt.length > 10000) return sendJson(res, 400, { success: false, message: 'Messages must be 10,000 characters or fewer.' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });
    const sendEvent = (event, data) => {
      if (!res.destroyed && res.writable) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const result = await guestTryout.generate({
        token,
        prompt,
        generationProfile: body.generationProfile,
        signal: abortController.signal,
        onEvent: async (event) => sendEvent('update', event)
      });
      sendEvent('complete', result);
      res.end();
    } catch (error) {
      if (!abortController.signal.aborted && !res.destroyed) {
        sendEvent('error', {
          message: error.message || 'The tryout could not connect to the model.',
          exhausted: !!error.exhausted
        });
        res.end();
      }
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/bot-check') {
    const answer = crypto.randomInt(1, 21);
    const token = crypto.randomBytes(24).toString('hex');
    botChallenges.set(token, answer);
    return sendJson(res, 200, { token, min: 0, max: 20, answer });
  }

  if (req.method === 'POST' && url.pathname === '/api/signup') {
    const { username, password, acceptedTerms, botCheckAnswer, botCheckToken } = await parseBody(req);

    if (acceptedTerms !== true) {
      return sendJson(res, 400, { success: false, message: 'You must agree to the Terms of Service to create an account.' });
    }

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      return sendJson(res, 400, { success: false, message: 'Username and password are required.' });
    }

    const trimmedUsername = username.trim();
    if (trimmedUsername.length < 3) {
      return sendJson(res, 400, { success: false, message: 'Username must be at least 3 characters.' });
    }

    if (trimmedUsername.length > 32) {
      return sendJson(res, 400, { success: false, message: 'Username must be 32 characters or less.' });
    }

    const passwordError = getPasswordError(password, trimmedUsername);
    if (passwordError) return sendJson(res, 400, { success: false, message: passwordError });

    const expectedBotAnswer = botChallenges.get(botCheckToken);
    botChallenges.delete(botCheckToken);
    if (expectedBotAnswer === undefined || Number(botCheckAnswer) !== expectedBotAnswer) {
      return sendJson(res, 400, { success: false, message: 'Bot check failed. Please move the slider to the requested number.' });
    }

    if (users.has(trimmedUsername)) {
      return sendJson(res, 409, { success: false, message: 'This username already exists.' });
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt);

    users.set(trimmedUsername, {
      username: trimmedUsername,
      passwordHash,
      salt,
      freeSnortzCoins: STARTING_FREE_SNORTZ_COINS,
      purchasedSnortzCoins: 0,
      chats: [],
      planId: DEFAULT_PLAN_ID,
      theme: 'dark',
      createdAt: new Date().toISOString(),
      lastFreeCoinGrant: Date.now()
    });
    saveStore();

    const newSessionToken = createSession(trimmedUsername, STARTING_FREE_SNORTZ_COINS, 0, DEFAULT_PLAN_ID);
    res.setHeader('Set-Cookie', `session=${newSessionToken}; Path=/; HttpOnly; SameSite=Lax`);
    return sendJson(res, 201, { success: true, message: 'Account created successfully.' });
  }

  if (req.method === 'POST' && url.pathname === '/api/login') {
    const { username, password } = await parseBody(req);

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      return sendJson(res, 400, { success: false, message: 'Username and password are required.' });
    }

    const trimmedUsername = username.trim();
    const user = users.get(trimmedUsername);

    if (!user) {
      return sendJson(res, 401, { success: false, message: 'Invalid username or password.' });
    }

    const hashedPassword = hashPassword(password, user.salt);
    const expectedHash = Buffer.from(user.passwordHash, 'hex');
    const actualHash = Buffer.from(hashedPassword, 'hex');

    const isValid = expectedHash.length === actualHash.length && crypto.timingSafeEqual(expectedHash, actualHash);

    if (!isValid) {
      return sendJson(res, 401, { success: false, message: 'Invalid username or password.' });
    }

    const wallets = getWallets(user);
    user.freeSnortzCoins = wallets.freeSnortzCoins;
    user.purchasedSnortzCoins = wallets.purchasedSnortzCoins;
    const newSessionToken = createSession(trimmedUsername, wallets.freeSnortzCoins, wallets.purchasedSnortzCoins, user.planId || DEFAULT_PLAN_ID, user.lastFreeCoinGrant || Date.now());
    res.setHeader('Set-Cookie', `session=${newSessionToken}; Path=/; HttpOnly; SameSite=Lax`);
    return sendJson(res, 200, { success: true, message: 'Logged in successfully.' });
  }

  if (req.method === 'GET' && url.pathname === '/api/session-status') {
    const sessionData = getAuthenticatedSession(req);
    const isLoggedIn = !!sessionData;
    if (sessionData) refreshHourlyCoins(sessionData);
    const plan = sessionData ? getPlan(sessionData.planId) : getPlan();

    return sendJson(res, 200, {
      loggedIn: isLoggedIn,
      username: isLoggedIn ? sessionData.username : null,
      freeSnortzCoins: isLoggedIn ? sessionData.freeSnortzCoins : 0,
      purchasedSnortzCoins: isLoggedIn ? sessionData.purchasedSnortzCoins : 0,
      snortzCoins: isLoggedIn ? sessionData.freeSnortzCoins + sessionData.purchasedSnortzCoins : 0,
      planId: isLoggedIn ? plan.id : null,
      hourlyFreeCoins: isLoggedIn ? plan.hourlyFreeCoins : 0,
      temporaryPlanSelectorEnabled: isLoggedIn && (sessionData.username === 'admin' || !!catalog.temporaryPlanSelectorEnabled),
      theme: isLoggedIn ? (users.get(sessionData.username)?.theme || 'dark') : 'dark',
      pendingGift: isLoggedIn ? Number(users.get(sessionData.username)?.pendingGift || 0) : 0,
      pendingGifts: isLoggedIn && Array.isArray(users.get(sessionData.username)?.pendingGifts)
        ? users.get(sessionData.username).pendingGifts
        : [],
      nextFreeCoinGrant: isLoggedIn ? sessionData.lastFreeCoinGrant + HOUR_IN_MS : null
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/theme') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const { theme } = await parseBody(req);
    if (!['dark', 'light', 'green', 'futuristic'].includes(theme)) {
      return sendJson(res, 400, { success: false, message: 'Unknown theme.' });
    }

    const user = users.get(sessionData.username);
    if (!user) return sendJson(res, 404, { success: false, message: 'User not found.' });
    user.theme = theme;
    await saveStore();
    return sendJson(res, 200, { success: true, theme });
  }

  if (req.method === 'GET' && url.pathname === '/api/catalog') {
    return sendJson(res, 200, catalog);
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/users') {
    const adminKey = url.searchParams.get('key');
    if (!adminKey || adminKey !== adminAccessKey) {
      return sendJson(res, 403, { success: false, message: 'Admin access denied.' });
    }

    const accountList = [...users.values()].map((user) => ({
      username: user.username,
      planId: user.planId || 'free',
      freeSnortzCoins: Number(user.freeSnortzCoins || 0),
      purchasedSnortzCoins: Number(user.purchasedSnortzCoins || 0),
      chatCount: Array.isArray(user.chats) ? user.chats.length : 0,
      createdAt: user.createdAt || null,
      suspicious: summarizeUsers([user])[0].suspicious
    }));

    return sendJson(res, 200, {
      success: true,
      users: accountList,
      summary: {
        totalUsers: accountList.length,
        suspiciousUsers: accountList.filter((user) => user.suspicious).length
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/give-coins') {
    const { key, username, amount, message } = await parseBody(req);
    if (!key || key !== adminAccessKey) {
      return sendJson(res, 403, { success: false, message: 'Admin access denied.' });
    }

    const user = users.get(String(username || '').trim());
    if (!user) return sendJson(res, 404, { success: false, message: 'User not found.' });
    if (user.username.toLowerCase() === 'admin') {
      return sendJson(res, 400, { success: false, message: "Coins can't be gifted to the admin account." });
    }

    const coins = Number(amount);
    if (!Number.isFinite(coins) || coins === 0 || Math.abs(coins) > 1000000) {
      return sendJson(res, 400, { success: false, message: 'Amount must be a number between -1,000,000 and 1,000,000 (not 0).' });
    }
    const giftMessage = typeof message === 'string' ? message.trim() : '';
    if (giftMessage.length > 500) {
      return sendJson(res, 400, { success: false, message: 'Gift messages must be 500 characters or fewer.' });
    }

    const wallets = getWallets(user);
    const newBalance = Math.max(0, Math.round((wallets.purchasedSnortzCoins + coins) * 1000) / 1000);
    user.purchasedSnortzCoins = newBalance;

    if (coins > 0) {
      if (!Array.isArray(user.pendingGifts)) user.pendingGifts = [];
      user.pendingGifts.push({ source: 'admin', amount: coins, message: giftMessage });
    }

    // Update the user's live login sessions too, so the change isn't overwritten
    for (const sessionData of sessions.values()) {
      if (sessionData.username === user.username) {
        sessionData.purchasedSnortzCoins = newBalance;
      }
    }

    saveStore();
    return sendJson(res, 200, { success: true, username: user.username, purchasedSnortzCoins: newBalance });
  }

  if (req.method === 'GET' && url.pathname === '/api/badges') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });
    const user = users.get(sessionData.username);
    if (!user) return sendJson(res, 404, { success: false, message: 'User not found.' });
    return sendJson(res, 200, { success: true, badges: getBadges(user) });
  }

  if (req.method === 'POST' && url.pathname === '/api/gift-coins') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const { username, amount, message } = await parseBody(req);
    const sender = users.get(sessionData.username);
    const recipient = users.get(String(username || '').trim());
    if (!sender || !recipient) return sendJson(res, 404, { success: false, message: 'User not found.' });
    if (recipient.username.toLowerCase() === 'admin') {
      return sendJson(res, 400, { success: false, message: "Coins can't be gifted to the admin account." });
    }
    if (recipient.username === sender.username) {
      return sendJson(res, 400, { success: false, message: "You can't gift coins to yourself." });
    }

    const giftMessage = typeof message === 'string' ? message.trim() : '';
    if (giftMessage.length > 500) {
      return sendJson(res, 400, { success: false, message: 'Gift messages must be 500 characters or fewer.' });
    }

    const coins = Math.round(Number(amount) * 1000) / 1000;
    if (!Number.isFinite(coins) || coins < 1 || coins > 100000) {
      return sendJson(res, 400, { success: false, message: 'Gift between 1 and 100,000 coins.' });
    }

    refreshHourlyCoins(sessionData);
    if (sessionData.purchasedSnortzCoins < coins) {
      return sendJson(res, 400, { success: false, message: 'You need that many purchased coins. Free coins cannot be gifted.' });
    }

    const senderBalance = Math.round((sessionData.purchasedSnortzCoins - coins) * 1000) / 1000;
    const recipientBalance = Math.round((getWallets(recipient).purchasedSnortzCoins + coins) * 1000) / 1000;
    sender.purchasedSnortzCoins = senderBalance;
    recipient.purchasedSnortzCoins = recipientBalance;
    sender.giftsSent = Number(sender.giftsSent || 0) + 1;
    if (!Array.isArray(recipient.pendingGifts)) recipient.pendingGifts = [];
    recipient.pendingGifts.push({ source: 'user', sender: sender.username, amount: coins, message: giftMessage });

    for (const live of sessions.values()) {
      if (live.username === sender.username) live.purchasedSnortzCoins = senderBalance;
      if (live.username === recipient.username) live.purchasedSnortzCoins = recipientBalance;
    }

    saveStore();
    return sendJson(res, 200, { success: true, purchasedSnortzCoins: senderBalance });
  }

  if (req.method === 'POST' && url.pathname === '/api/set-plan') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });
    if (sessionData.username !== 'admin' && !catalog.temporaryPlanSelectorEnabled) {
      return sendJson(res, 403, { success: false, message: 'Temporary plan selection is disabled.' });
    }
    refreshHourlyCoins(sessionData);
    const { planId } = await parseBody(req);
    const plan = getPlan(planId);
    if (plan.id !== planId) return sendJson(res, 400, { success: false, message: 'Unknown plan.' });
    sessionData.planId = plan.id;
    sessionData.lastFreeCoinGrant = Date.now();
    const user = users.get(sessionData.username);
    if (user) {
      user.planId = plan.id;
      user.lastFreeCoinGrant = sessionData.lastFreeCoinGrant;
    }
    saveStore();
    return sendJson(res, 200, { success: true, planId: plan.id, hourlyFreeCoins: plan.hourlyFreeCoins });
  }

  if (req.method === 'GET' && url.pathname === '/api/chats') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const chats = getUserChats(sessionData.username) || [];
    return sendJson(res, 200, {
      chats: chats
        .filter((chat) => chat.title !== 'New chat' || (Array.isArray(chat.messages) && chat.messages.length > 0))
        .map((chat) => {
          const model = findCatalogModel(chat.modelId) || catalog.models[0];
          return {
            id: chat.id,
            title: chat.title,
            modelId: model.id || model.space || model.repo,
            precisionId: chat.precisionId || model.precisions?.[0]?.id || 'int8',
            location: chat.location === 'server' ? 'server' : 'local',
            disabled: model.available === false || !canUseModel(sessionData.planId || DEFAULT_PLAN_ID, model),
            createdAt: chat.createdAt,
            updatedAt: chat.updatedAt
          };
        })
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/chats') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const chats = getUserChats(sessionData.username);
    const now = new Date().toISOString();
    const body = await parseBody(req);

    refreshHourlyCoins(sessionData);
    const sentFree = Number(body.freeSnortzCoins ?? body.snortzCoins);
    const sentPurchased = Number(body.purchasedSnortzCoins ?? 0);
    if (sentFree > sessionData.freeSnortzCoins + 0.001 || sentPurchased > sessionData.purchasedSnortzCoins + 0.001) {
      return sendJson(res, 400, { success: false, message: 'Balance can only go down.' });
    }

    const selectedModel = findCatalogModel(body.modelId);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) return sendJson(res, 400, { success: false, message: 'Chat name is required.' });
    const location = body.location === 'server' ? 'server' : 'local';
    if (location === 'server' && !catalog.serverEnabled) {
      return sendJson(res, 503, { success: false, message: 'Server mode is not available yet.' });
    }
    if (!selectedModel) return sendJson(res, 400, { success: false, message: 'Choose a valid model.' });
    if (location === 'server' && selectedModel.server?.enabled !== true) {
      return sendJson(res, 503, { success: false, message: `${selectedModel.name} is not available on the server.` });
    }
    if (selectedModel?.available === false) {
      return sendJson(res, 503, { success: false, message: `${selectedModel.name} is currently unavailable.` });
    }
    const precisionId = body.precisionId || selectedModel.precisions?.[0]?.id || 'int8';
    if (!selectedModel.precisions?.some((precision) => precision.id === precisionId)) {
      return sendJson(res, 400, { success: false, message: 'Choose a supported model precision.' });
    }
    const planId = sessionData.planId || DEFAULT_PLAN_ID;
    if (selectedModel && !canUseModel(planId, selectedModel)) {
      return sendJson(res, 403, { success: false, message: 'Your current plan does not unlock this model.' });
    }
    const chat = {
      id: crypto.randomUUID(),
      title: title.slice(0, 80),
      modelId: selectedModel.id || selectedModel.space || selectedModel.repo,
      precisionId,
      location,
      messages: [],
      createdAt: now,
      updatedAt: now
    };
    chats.unshift(chat);
    saveStore();
    return sendJson(res, 201, { success: true, chat });
  }

  const chatMatch = url.pathname.match(/^\/api\/chats\/([^/]+)$/);
  if (req.method === 'GET' && chatMatch) {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const chat = (getUserChats(sessionData.username) || []).find((entry) => entry.id === chatMatch[1]);
    if (!chat) return sendJson(res, 404, { success: false, message: 'Chat not found.' });
    const model = findCatalogModel(chat.modelId) || catalog.models[0];
    const disabled = model.available === false || !canUseModel(sessionData.planId || DEFAULT_PLAN_ID, model);
    return sendJson(res, 200, {
      chat: {
        ...chat,
        modelId: model.id || model.space || model.repo,
        precisionId: chat.precisionId || model.precisions?.[0]?.id || 'int8',
        location: chat.location === 'server' ? 'server' : 'local',
        disabled
      }
    });
  }

  if (req.method === 'POST' && chatMatch) {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const chat = (getUserChats(sessionData.username) || []).find((entry) => entry.id === chatMatch[1]);
    if (!chat) return sendJson(res, 404, { success: false, message: 'Chat not found.' });

    const body = await parseBody(req);
    const { messages } = body;
    if (!Array.isArray(messages)) return sendJson(res, 400, { success: false, message: 'Messages must be an array.' });
    const savedMessages = messages
      .filter((message) => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
      .map((message) => message.role === 'assistant'
        ? {
            role: message.role,
            content: message.content,
            thinkTime: Number(message.thinkTime),
            generationTime: Number(message.generationTime),
            generatedTokens: Number(message.generatedTokens),
            totalTime: Number(message.totalTime),
            spent: Number(message.spent)
          }
        : { role: message.role, content: message.content });
      recordUserMessages(users.get(sessionData.username), chat, savedMessages);
      chat.messages = savedMessages;
    chat.updatedAt = new Date().toISOString();
    saveStore();
    return sendJson(res, 200, { success: true, chat });
  }

  if (req.method === 'PATCH' && chatMatch) {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const chat = (getUserChats(sessionData.username) || []).find((entry) => entry.id === chatMatch[1]);
    if (!chat) return sendJson(res, 404, { success: false, message: 'Chat not found.' });

    const { title } = await parseBody(req);
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 80) : '';
    if (!cleanTitle) return sendJson(res, 400, { success: false, message: 'Chat name is required.' });

    chat.title = cleanTitle;
    chat.updatedAt = new Date().toISOString();
    saveStore();
    return sendJson(res, 200, { success: true, title: chat.title });
  }

  if (req.method === 'DELETE' && chatMatch) {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const chats = getUserChats(sessionData.username) || [];
    const chatIndex = chats.findIndex((entry) => entry.id === chatMatch[1]);
    if (chatIndex === -1) return sendJson(res, 404, { success: false, message: 'Chat not found.' });
    chats.splice(chatIndex, 1);
    saveStore();
    return sendJson(res, 200, { success: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/update-coins') {
    const sessionData = getAuthenticatedSession(req);

    if (!sessionData) {
      return sendJson(res, 401, { success: false, message: 'You must be logged in.' });
    }

    const body = await parseBody(req);
    const spent = Number(body.spent);
    if (!Number.isFinite(spent) || spent < 0 || spent > 100) {
      return sendJson(res, 400, { success: false, message: 'Invalid amount.' });
    }

    refreshHourlyCoins(sessionData);
    const fromFree = Math.min(sessionData.freeSnortzCoins, spent);
    const cappedFreeBalance = Math.round((sessionData.freeSnortzCoins - fromFree) * 1000) / 1000;
    const roundedPurchasedBalance = Math.round(Math.max(0, sessionData.purchasedSnortzCoins - (spent - fromFree)) * 1000) / 1000;
    sessionData.freeSnortzCoins = cappedFreeBalance;
    sessionData.purchasedSnortzCoins = roundedPurchasedBalance;
    const user = users.get(sessionData.username);
    if (user) {
      user.freeSnortzCoins = cappedFreeBalance;
      user.purchasedSnortzCoins = roundedPurchasedBalance;
    }
    saveStore();

    return sendJson(res, 200, {
      success: true,
      freeSnortzCoins: cappedFreeBalance,
      purchasedSnortzCoins: roundedPurchasedBalance,
      snortzCoins: cappedFreeBalance + roundedPurchasedBalance
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/logout') {
    const cookies = parseCookies(req.headers.cookie || '');
    if (cookies.session) {
      sessions.delete(cookies.session);
      saveStore();
    }
    res.setHeader('Set-Cookie', 'session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
    return sendJson(res, 200, { success: true, message: 'Logged out.' });
  }

  if (req.method === 'POST' && url.pathname === '/api/delete-account') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) {
      return sendJson(res, 401, { success: false, message: 'You must be logged in.' });
    }

    const username = sessionData.username;
    users.delete(username);

    const cookies = parseCookies(req.headers.cookie || '');
    if (cookies.session) {
      sessions.delete(cookies.session);
    }
    saveStore();

    res.setHeader('Set-Cookie', 'session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
    return sendJson(res, 200, { success: true, message: 'Account deleted.' });
  }

  if (req.method === 'POST' && url.pathname === '/api/gift-seen') {
    const sessionData = getAuthenticatedSession(req);
    if (!sessionData) return sendJson(res, 401, { success: false, message: 'You must be logged in.' });

    const user = users.get(sessionData.username);
    if (user) {
      user.pendingGift = 0;
      user.pendingGifts = [];
      saveStore();
    }
    return sendJson(res, 200, { success: true });
  }

  if (url.pathname === '/index.html') {
    res.writeHead(302, { Location: '/' });
    res.end();
    return;
  }

  if (url.pathname === '/settings.html') {
    res.writeHead(302, { Location: '/settings' });
    res.end();
    return;
  }

  if (url.pathname === '/views/chat.html') {
    res.writeHead(302, { Location: '/chat' });
    res.end();
    return;
  }

  if (url.pathname === '/views/terms.html') {
    res.writeHead(302, { Location: '/terms' });
    res.end();
    return;
  }

  if (url.pathname === '/views/data.html') {
    res.writeHead(302, { Location: '/data' });
    res.end();
    return;
  }

  let requestPath = url.pathname === '/' ? '/views/chat.html' : url.pathname;
  if (url.pathname === '/chat') {
    requestPath = '/views/chat.html';
  }
  if (url.pathname === '/plans') {
    res.writeHead(302, { Location: '/chat?settings=1&section=plan' });
    res.end();
    return;
  }
  if (url.pathname === '/settings') {
    res.writeHead(302, { Location: '/chat?settings=1' });
    res.end();
    return;
  }
  if (url.pathname === '/admin') {
    requestPath = '/views/admin.html';
  }
  if (url.pathname === '/terms') {
    requestPath = '/views/terms.html';
  }
  if (url.pathname === '/data') {
    requestPath = '/views/data.html';
  }
  if (url.pathname === '/plans.html') {
    res.writeHead(302, { Location: '/plans' });
    res.end();
    return;
  }
  if (url.pathname === '/terms.html') {
    res.writeHead(302, { Location: '/terms' });
    res.end();
    return;
  }
  if (url.pathname === '/data.html') {
    res.writeHead(302, { Location: '/data' });
    res.end();
    return;
  }

  const safePath = path.normalize(requestPath).replace(/^\.+[\\/]+/, '');
  const filePath = path.join(rootDir, safePath);

  if (!filePath.startsWith(rootDir)) {
    return sendJson(res, 403, { success: false, message: 'Forbidden' });
  }

  if (filePath.endsWith('plans.html') || filePath.endsWith('views/plans.html') || url.pathname === '/plans') {
    if (!getAuthenticatedSession(req)) {
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }
  }

  if (filePath.endsWith('settings.html') || filePath.endsWith('views/settings.html') || url.pathname === '/settings') {
    if (!getAuthenticatedSession(req)) {
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }
  }

  if (filePath.endsWith('admin.html') || url.pathname === '/admin') {
    const adminKey = url.searchParams.get('key');
    if (!adminKey || adminKey !== adminAccessKey) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Admin access denied.');
      return;
    }
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }

      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('500 Internal Server Error');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(port, hostname, () => {
  console.log(`Snortle landing page running at http://${hostname}:${port}`);
});