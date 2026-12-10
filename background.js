importScripts('logic.js');
const { DEFAULT_SETTINGS, MODES, modeOf, migrateChannel, migrateSettings, loginFromUrl, dayKey, goalCost, computeCandidates } = self.TAF;

const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'; // публічний Client-ID вебсайту Twitch
const LIVE_REFRESH_MS = 110 * 1000;
const DETAILS_LIVE_MS = 100 * 1000;
const DETAILS_IDLE_MS = 6 * 3600 * 1000;

// ---------- сховище з послідовним доступом ----------
let chain = Promise.resolve();
function withDb(fn) {
  const p = chain.then(async () => {
    const db = await loadDb();
    const r = await fn(db);
    await chrome.storage.local.set({ db });
    return r;
  });
  chain = p.catch(e => console.error('[TAF]', e));
  return p;
}

async function loadDb() {
  const { db } = await chrome.storage.local.get('db');
  const d = db || {};
  d.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
  migrateSettings(d.settings);
  d.channels = d.channels || {};
  d.slots = d.slots || [];
  d.log = d.log || [];
  d.tabBeats = d.tabBeats || {};
  d.otherStreamTabs = d.otherStreamTabs || [];
  for (const ch of Object.values(d.channels)) migrateChannel(ch);
  return d;
}

function ensureChannel(db, login, now) {
  login = login.toLowerCase();
  if (!db.channels[login]) {
    db.channels[login] = {
      login, name: login, avatar: '', id: null, followed: false, manual: false,
      live: false, streamId: null, streamStart: null, game: '',
      balance: null, balanceAt: 0, balanceSrc: null,
      rewards: [], rewardId: null, rewardAuto: true, manualCost: null, pointsEnabled: null,
      mode: 'goal', keepStreak: false, readyNotified: false,
      firstSeen: now, liveDays: {}, lastLiveCheck: 0, watch: {}, rate: { earned: 0, minutes: 0 },
      chests: 0, detailsAt: 0
    };
  }
  return db.channels[login];
}

function addLog(db, text) {
  db.log.unshift({ t: Date.now(), text });
  db.log.length = Math.min(db.log.length, 80);
}

function setError(db, e) {
  db.lastError = { t: Date.now(), text: String(e && e.message || e) };
  console.warn('[TAF]', e);
}

// ---------- Twitch GQL ----------
async function getToken() {
  const c = await chrome.cookies.get({ url: 'https://www.twitch.tv', name: 'auth-token' });
  return c ? c.value : null;
}

async function gql(query, payload) {
  const token = await getToken();
  if (!token) throw new Error('Немає auth-token: увійдіть у свій акаунт на twitch.tv у цьому Chrome');
  const body = JSON.stringify(payload || { query });
  let json = null;
  try {
    const res = await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-Id': CLIENT_ID, 'Authorization': 'OAuth ' + token, 'Content-Type': 'text/plain;charset=UTF-8' },
      body
    });
    if (res.ok) json = await res.json();
  } catch (e) { /* спробуємо через вкладку */ }
  if (!json) json = await gqlViaTab(body, token);
  if (json.errors && json.errors.length && !json.data) {
    const err = new Error('GQL: ' + json.errors.map(e => e.message).join('; '));
    err.schema = true;
    throw err;
  }
  return json;
}

// Запасний шлях: запит від імені сторінки twitch.tv через content script
async function gqlViaTab(body, token) {
  const tabs = await chrome.tabs.query({ url: 'https://www.twitch.tv/*' });
  for (const t of tabs) {
    try {
      const r = await chrome.tabs.sendMessage(t.id, { type: 'gql', body, token, clientId: CLIENT_ID });
      if (r && r.ok) return r.j;
    } catch { /* вкладка без content script */ }
  }
  throw new Error('Twitch GQL недоступний (ні напряму, ні через відкриту вкладку Twitch)');
}

// Список підписок: збережений (persisted) запит, яким користується сам сайт.
// Сирий запит currentUser.follows Twitch зараз відхиляє ("service error").
const FOLLOWS_HASH = 'eecf815273d3d949e5cf0085cc5084cd8a1b5b7b6f7990cf43cb0beadf546907';
async function persisted(operationName, sha256Hash, variables) {
  return gql(null, { operationName, variables, extensions: { persistedQuery: { version: 1, sha256Hash } } });
}

async function fetchFollows() {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const vars = { limit: 100, order: 'DESC' };
    if (cursor) vars.cursor = cursor;
    const j = await persisted('ChannelFollows', FOLLOWS_HASH, vars);
    const f = j.data && j.data.user && j.data.user.follows;
    if (!f) throw new Error('Не вдалося отримати список підписок' + (j.errors ? ': ' + j.errors[0].message : '') +
      ' (можливо, Twitch оновив запит ChannelFollows — додайте канали вручну)');
    for (const e of f.edges || []) { if (e.node) out.push(e.node); cursor = e.cursor; }
    if (!f.pageInfo || !f.pageInfo.hasNextPage || !cursor) break;
  }
  return out;
}

// Легкий запит: хто зараз у лайві (до 15 каналів за раз — ліміт Twitch)
async function fetchLiveBatch(db, logins, now) {
  const q = 'query{' + logins.map((l, i) => ` c${i}: user(login:${JSON.stringify(l)}){ login stream{ id createdAt game{ name } } }`).join('') + ' }';
  const j = await gql(q);
  logins.forEach((login, i) => {
    const ch = db.channels[login];
    if (!ch) return;
    const u = j.data && j.data['c' + i];
    if (!u) { if (j.data && ('c' + i) in j.data) { ch.notFound = true; updateLive(ch, null, now); } return; }
    ch.notFound = false;
    updateLive(ch, u.stream, now);
  });
}

const REWARD_FIELDS = ['id title cost isEnabled isPaused isInStock', 'id title cost isEnabled', null];

function detailsQuery(logins, rewardFields) {
  const rewards = rewardFields ? ` communityPointsSettings{ isEnabled customRewards{ ${rewardFields} } }` : '';
  return 'query{' + logins.map((l, i) =>
    ` c${i}: user(login:${JSON.stringify(l)}){ id login displayName profileImageURL(width:50) stream{ id createdAt game{ name } }
      channel{ self{ communityPoints{ balance } }${rewards} } }`).join('') + ' }';
}

async function fetchDetailsBatch(db, logins, now) {
  if (!db.queryLevelAt || now - db.queryLevelAt > DETAILS_IDLE_MS) { db.queryLevel = 0; db.queryLevelAt = now; }
  let lvl = db.queryLevel || 0;
  let j;
  for (;;) {
    try {
      j = await gql(detailsQuery(logins, REWARD_FIELDS[lvl]));
      if (j.errors && !Object.values(j.data || {}).some(Boolean)) {
        const err = new Error(j.errors[0].message); err.schema = true; throw err;
      }
      break;
    } catch (e) {
      if (!e.schema || lvl >= REWARD_FIELDS.length - 1) throw e;
      lvl++;
    }
  }
  db.queryLevel = lvl;
  logins.forEach((login, i) => {
    const u = j.data && j.data['c' + i];
    const ch = db.channels[login];
    if (!ch) return;
    ch.detailsAt = now;
    if (!u) { ch.notFound = true; return; }
    ch.notFound = false;
    ch.id = u.id; ch.name = u.displayName || ch.name; ch.avatar = u.profileImageURL || ch.avatar;
    const bal = u.channel && u.channel.self && u.channel.self.communityPoints && u.channel.self.communityPoints.balance;
    if (typeof bal === 'number') { applyBalance(db, ch, bal, now); ch.balanceSrc = 'gql'; }
    const st = u.channel && u.channel.communityPointsSettings;
    if (st && REWARD_FIELDS[lvl]) {
      ch.pointsEnabled = st.isEnabled !== false;
      ch.rewards = (st.customRewards || []).map(r => ({
        id: r.id, title: r.title, cost: r.cost,
        enabled: r.isEnabled !== false && !r.isPaused && r.isInStock !== false
      }));
      autoPickReward(db, ch);
    }
  });
}

function autoPickReward(db, ch) {
  if (!ch.rewardAuto && ch.rewardId && ch.rewards.some(r => r.id === ch.rewardId)) return;
  let re;
  try { re = new RegExp(db.settings.rewardRegex, 'i'); } catch { return; }
  const m = ch.rewards.filter(r => re.test(r.title));
  if (m.length) {
    m.sort((a, b) => (b.enabled - a.enabled) || (a.cost - b.cost));
    ch.rewardId = m[0].id;
  } else {
    ch.rewardId = null;
  }
  ch.rewardAuto = true;
}

function updateLive(ch, stream, now, game) {
  const elapsed = ch.lastLiveCheck ? Math.min(now - ch.lastLiveCheck, 5 * 60000) : 0;
  const wasLive = ch.live;
  ch.live = !!stream;
  if (stream) {
    if (ch.streamId !== stream.id) { ch.streamId = stream.id; ch.streamStart = stream.createdAt; }
    ch.game = (stream.game && stream.game.name) || '';
    if (wasLive && elapsed > 0) {
      const d = dayKey(now);
      ch.liveDays[d] = (ch.liveDays[d] || 0) + elapsed / 60000;
    }
  }
  ch.lastLiveCheck = now;
  // лишаємо тільки останні 14 днів
  const cutoff = dayKey(now - 14 * 86400000);
  for (const k of Object.keys(ch.liveDays)) if (k < cutoff) delete ch.liveDays[k];
}

function applyBalance(db, ch, bal, now) {
  const prev = ch.balance;
  const held = db.slots.some(s => s.login === ch.login && s.tabId);
  if (typeof prev === 'number' && bal !== prev && held) {
    const d = bal - prev;
    if (d > 0 && d <= 250) ch.rate.earned += d;
    else if (d > 250 && d <= 600) addLog(db, `${ch.name}: +${d} балів (схоже на бонус за стрік)`);
  }
  ch.balance = bal;
  ch.balanceAt = now;
  const cost = goalCost(ch);
  if (cost != null && bal < cost) ch.readyNotified = false;
}

// ---------- періодичні оновлення ----------
const FOLLOWS_REFRESH_MS = 30 * 60 * 1000;

async function refreshFollows(db, now, force) {
  if (!force && now - (db.lastFollowsFetch || 0) < FOLLOWS_REFRESH_MS) return;
  db.lastFollowsFetch = now; // навіть при помилці не довбемо Twitch щохвилини
  const follows = await fetchFollows();
  const seen = new Set();
  for (const n of follows) {
    const ch = ensureChannel(db, n.login, now);
    seen.add(ch.login);
    ch.id = n.id; ch.name = n.displayName || ch.name; ch.avatar = n.profileImageURL || ch.avatar;
    ch.followed = true;
  }
  if (follows.length) {
    for (const ch of Object.values(db.channels)) if (!seen.has(ch.login)) ch.followed = false;
    // відписались і не додавали вручну — прибираємо, якщо немає ручних позначок
    for (const ch of Object.values(db.channels)) {
      if (!ch.followed && !ch.manual && modeOf(ch) === 'goal' && !ch.manualCost && !ch.keepStreak) delete db.channels[ch.login];
    }
  }
  db.followsCount = follows.length;
  db.followsOk = now;
}

async function refreshLive(db, now, force) {
  if (!force && now - (db.lastLiveFetch || 0) < LIVE_REFRESH_MS) return;
  const logins = Object.keys(db.channels);
  for (let i = 0; i < logins.length; i += 15) await fetchLiveBatch(db, logins.slice(i, i + 15), now);
  db.lastLiveFetch = now;
}

async function refreshDetails(db, now, limit) {
  const held = new Set(db.slots.map(s => s.login).filter(Boolean));
  const list = Object.values(db.channels).filter(ch => {
    const age = now - (ch.detailsAt || 0);
    const mode = modeOf(ch);
    if (held.has(ch.login) || (ch.live && mode !== 'ignore')) return age >= DETAILS_LIVE_MS;
    if (mode === 'ignore') return age >= DETAILS_IDLE_MS * 4;
    return age >= DETAILS_IDLE_MS;
  }).sort((a, b) => (a.detailsAt || 0) - (b.detailsAt || 0)).map(ch => ch.login);
  const n = Math.min(list.length, limit);
  for (let i = 0; i < n; i += 10) await fetchDetailsBatch(db, list.slice(i, Math.min(i + 10, n)), now); // Twitch: ≤15 аліасів на запит
}

function accountWatching(db, now) {
  const el = db.lastTick ? Math.min(now - db.lastTick, 3 * 60000) / 60000 : 0;
  if (!el) return;
  for (const sl of db.slots) {
    if (!sl.login || !sl.tabId) continue;
    const ch = db.channels[sl.login];
    if (!ch || !ch.live || !ch.streamId) continue;
    addWatch(ch, el);
    ch.rate.minutes += el;
  }
}

function addWatch(ch, minutes) {
  ch.watch = ch.watch || {};
  ch.watch[ch.streamId] = (ch.watch[ch.streamId] || 0) + minutes;
  const keys = Object.keys(ch.watch);
  if (keys.length > 10) for (const k of keys.slice(0, keys.length - 10)) delete ch.watch[k];
}

async function scanTabs(db) {
  const tabs = await chrome.tabs.query({ url: 'https://www.twitch.tv/*' });
  const slotIds = new Set(db.slots.map(s => s.tabId).filter(Boolean));
  db.otherStreamTabs = tabs
    .filter(t => !slotIds.has(t.id))
    .map(t => ({ tabId: t.id, login: loginFromUrl(t.url || '') }))
    .filter(t => t.login && (!db.channels[t.login] || db.channels[t.login].live !== false));
}

// ---------- керування слотами ----------
const closingTabs = new Set();

async function tabAlive(id) {
  if (!id) return null;
  try { return await chrome.tabs.get(id); } catch { return null; }
}

async function setSlot(db, i, login, now) {
  const sl = db.slots[i];
  const url = login ? `https://www.twitch.tv/${login}` : 'about:blank';
  const tab = await tabAlive(sl.tabId);
  if (tab) {
    if (loginFromUrl(tab.url || '') !== login || !login) {
      await chrome.tabs.update(tab.id, { url, muted: db.settings.slotVolume <= 0 });
      if (login) await showSlotWindow(tab.id);
    }
  } else if (login) {
    const w = await openSlotWindow({ url });
    sl.tabId = w.tabs[0].id;
    if (db.settings.slotVolume <= 0) await chrome.tabs.update(sl.tabId, { muted: true });
  } else {
    sl.tabId = null;
  }
  if (sl.login !== login) {
    const name = login ? (db.channels[login] && db.channels[login].name) || login : null;
    addLog(db, name ? `Слот ${i + 1} → ${name}` : `Слот ${i + 1} звільнено`);
    if (name && db.settings.notifySwitch) notify('switch-' + i, 'Перемикання слота', `Слот ${i + 1}: ${name}`);
    sl.since = now;
  }
  sl.login = login;
}

// Фонову вкладку Chrome пригальмовує, заморожує або вивантажує, і Twitch перестає зараховувати перегляд,
// тому кожен слот — окреме розгорнуте вікно, де стрім є єдиною (отже, видимою) вкладкою.
// Вікно у фоні Twitch не прогружає (чорний екран), доки його не відкриють, тому вікно з новим стрімером — зверху.
// Між показами вікон — пауза, щоб попереднє встигло прогрузитись, поки воно ще зверху.
const WINDOW_GAP_MS = 5000;
let lastWindowShown = 0;
async function waitWindowGap() {
  const wait = lastWindowShown + WINDOW_GAP_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastWindowShown = Date.now();
}

async function openSlotWindow(props) {
  await waitWindowGap();
  return chrome.windows.create({ ...props, focused: true, state: 'maximized', type: 'normal' });
}

async function showSlotWindow(tabId) {
  const tab = await tabAlive(tabId);
  if (!tab) return;
  await waitWindowGap();
  try { await chrome.windows.update(tab.windowId, { focused: true, state: 'maximized' }); } catch { /* вікно вже закрили */ }
}

// Перевіряє, що вкладка слота існує і показує потрібний канал (наприклад, після рейду Twitch переводить на інший канал)
async function ensureSlotTab(db, i) {
  const sl = db.slots[i];
  if (!sl.login) return;
  const tab = await tabAlive(sl.tabId);
  if (!tab) { sl.tabId = null; await setSlot(db, i, sl.login, Date.now()); return; }
  const neighbours = await chrome.tabs.query({ windowId: tab.windowId });
  if (neighbours.length > 1) {
    // вкладка слота опинилась серед інших (стара закріплена вкладка до v2.4 або перетягнута) — виносимо в окреме вікно
    if (tab.pinned) await chrome.tabs.update(tab.id, { pinned: false });
    await openSlotWindow({ tabId: tab.id });
    addLog(db, `Слот ${i + 1}: виніс в окреме вікно`);
  }
  const muted = db.settings.slotVolume <= 0;
  if (!!(tab.mutedInfo && tab.mutedInfo.muted) !== muted) await chrome.tabs.update(tab.id, { muted });
  if (tab.status === 'complete' && loginFromUrl(tab.url || '') !== sl.login) {
    await chrome.tabs.update(tab.id, { url: `https://www.twitch.tv/${sl.login}` });
    await showSlotWindow(tab.id);
    addLog(db, `Слот ${i + 1}: повернув на ${sl.login} (вкладку перевело на інший канал)`);
  }
}

async function manageSlots(db, now) {
  const s = db.settings;
  // підганяємо кількість слотів
  while (db.slots.length < s.slotCount) db.slots.push({ tabId: null, login: null, since: 0 });
  while (db.slots.length > s.slotCount) {
    const sl = db.slots.pop();
    if (sl.tabId) { closingTabs.add(sl.tabId); try { await chrome.tabs.remove(sl.tabId); } catch {} }
  }

  let n = s.slotCount;
  if (s.yieldToMyTabs) n = Math.max(0, n - db.otherStreamTabs.length);

  const cands = computeCandidates(db, now);
  db.lastCandidates = cands.slice(0, 15).map(c => ({ login: c.login, score: c.score, kind: c.kind, reason: c.reason }));
  const byLogin = Object.fromEntries(cands.map(c => [c.login, c]));
  // канали, які я вже дивлюсь сам, не займають слот
  const mine = new Set(db.otherStreamTabs.map(t => t.login));
  const pool = cands.filter(c => !mine.has(c.login));
  const targets = pool.slice(0, n).map(c => c.login);

  const held = db.slots.map(sl => sl.login).filter(l => l && byLogin[l] && !mine.has(l));
  const final = [];
  for (const l of held) if (targets.includes(l) && final.length < n) final.push(l);
  // гістерезис: не кидаємо канал, якщо дивимось його недовго або кандидат не набагато кращий.
  // Сильніші утримані канали перевіряємо першими, щоб поступився найслабший.
  const scoreOf = sl => (sl.login && byLogin[sl.login] ? byLogin[sl.login].score : -1);
  for (const sl of [...db.slots].sort((a, b) => scoreOf(b) - scoreOf(a))) {
    const l = sl.login;
    if (!l || !byLogin[l] || mine.has(l) || final.includes(l) || final.length >= n) continue;
    const dwell = (now - (sl.since || 0)) / 60000;
    const challengers = targets.filter(t => !final.includes(t) && !held.includes(t));
    const weakest = challengers[challengers.length - 1];
    // стрік не чекає «мін. хвилин на каналі»: стрімер може піти з ефіру раніше
    const streakCalls = weakest && byLogin[weakest].kind === 'streak' && byLogin[l].kind !== 'streak';
    const keep = !weakest || (dwell < s.minDwellMin && !streakCalls) || byLogin[weakest].score < byLogin[l].score * s.switchFactor;
    if (keep) {
      final.push(l);
      if (weakest) targets.splice(targets.indexOf(weakest), 1);
    }
  }
  for (const t of targets) { if (final.length >= n) break; if (!final.includes(t)) final.push(t); }

  // розкладаємо по вкладках: хто вже на своєму місці — лишається
  const placed = new Set();
  const free = [];
  db.slots.forEach((sl, i) => {
    if (sl.login && final.includes(sl.login) && !placed.has(sl.login)) placed.add(sl.login);
    else free.push(i);
  });
  const queue = final.filter(l => !placed.has(l));
  for (const i of free) await setSlot(db, i, queue.shift() || null, now);
  for (let i = 0; i < db.slots.length; i++) await ensureSlotTab(db, i);
}

async function stopSlots(db, closeTabs) {
  for (const sl of db.slots) {
    if (sl.tabId && closeTabs) { closingTabs.add(sl.tabId); try { await chrome.tabs.remove(sl.tabId); } catch {} }
  }
  db.slots = [];
}

// ---------- сповіщення ----------
function notify(id, title, message) {
  chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority: 1 });
}

function notifyReady(db) {
  if (!db.settings.notifyReady) return;
  for (const ch of Object.values(db.channels)) {
    const cost = goalCost(ch);
    if (modeOf(ch) !== 'goal' || cost == null || typeof ch.balance !== 'number') continue;
    if (ch.balance >= cost && !ch.readyNotified) {
      ch.readyNotified = true;
      notify('ready-' + ch.login, `Можна забрати розпис: ${ch.name}`,
        `Баланс ${ch.balance} ≥ ${cost}. Після обміну поставте галочку «отримано» в розширенні.`);
      addLog(db, `${ch.name}: балів достатньо на розпис (${ch.balance}/${cost})`);
    }
  }
}

// ---------- головний цикл ----------
async function tick(opts = {}) {
  return withDb(async db => {
    const now = Date.now();
    let ok = true;
    try { await refreshFollows(db, now, opts.force); } catch (e) { ok = false; setError(db, e); }
    try { await refreshLive(db, now, opts.force); } catch (e) { ok = false; setError(db, e); }
    try { await refreshDetails(db, now, opts.force ? 600 : 60); } catch (e) { ok = false; setError(db, e); }
    if (ok) { db.lastError = null; db.lastOk = now; }
    accountWatching(db, now);
    await scanTabs(db);
    if (db.running) await manageSlots(db, now);
    notifyReady(db);
    db.lastTick = now;
  });
}

// null — вкладка не є слотом, і її звук не чіпаємо
function slotAudio(db, isSlot) {
  return { slotVolume: isSlot && db.running ? db.settings.slotVolume : null };
}

function parseExactBalance(text) {
  if (!text) return null;
  const t = String(text).trim();
  if (/[a-zа-яіїє]/i.test(t)) return null; // 12.3K, 1,2 тис. — неточно
  const digits = t.replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) : null;
}

chrome.runtime.onMessage.addListener((m, sender, respond) => {
  const handle = async () => {
    switch (m.type) {
      case 'heartbeat':
        return withDb(db => {
          const now = Date.now();
          const tabId = sender.tab && sender.tab.id;
          const ch = m.login && db.channels[m.login];
          const isSlot = db.slots.some(s => s.tabId === tabId);
          if (ch) {
            const bal = parseExactBalance(m.balanceText);
            if (bal != null && (ch.balanceSrc !== 'gql' || now - ch.balanceAt > 180000)) { applyBalance(db, ch, bal, now); ch.balanceSrc = 'dom'; }
            if (!isSlot && m.playing && ch.live && ch.streamId) {
              const last = db.tabBeats[tabId] || now - 60000;
              addWatch(ch, Math.min(now - last, 120000) / 60000);
            }
          }
          db.tabBeats[tabId] = now;
          return slotAudio(db, isSlot);
        });
      case 'slotInfo':
        return withDb(db => slotAudio(db, db.slots.some(s => s.tabId === (sender.tab && sender.tab.id))));
      case 'soundBlocked':
        return withDb(db => {
          addLog(db, `${m.login || 'Слот'}: Chrome не дозволив звук без кліку — грає без звуку. ` +
            'Клікніть один раз по плеєру у вікні слота.');
        });
      case 'claimed':
        return withDb(db => {
          const ch = m.login && db.channels[m.login];
          if (ch) { ch.chests = (ch.chests || 0) + 1; }
          addLog(db, `Сундук +50: ${ch ? ch.name : m.login}`);
        });
      case 'start':
        await withDb(db => { db.running = true; addLog(db, 'Автоперемикання увімкнено'); });
        return tick({ force: true });
      case 'stop':
        return withDb(async db => { db.running = false; await stopSlots(db, true); addLog(db, 'Автоперемикання вимкнено'); });
      case 'refresh':
        return tick({ force: true });
      case 'update':
        return withDb(db => {
          const ch = db.channels[m.login];
          if (!ch) return;
          const p = m.patch || {};
          if ('mode' in p && MODES.includes(p.mode)) { ch.mode = p.mode; ch.readyNotified = false; }
          if ('keepStreak' in p) ch.keepStreak = !!p.keepStreak;
          if ('manualCost' in p) ch.manualCost = p.manualCost > 0 ? Math.round(p.manualCost) : null;
          if ('rewardId' in p) {
            if (p.rewardId) { ch.rewardId = p.rewardId; ch.rewardAuto = false; }
            else { ch.rewardAuto = true; autoPickReward(db, ch); }
          }
        });
      case 'addChannel':
        return withDb(db => {
          const login = String(m.login || '').trim().toLowerCase().replace(/^https?:\/\/(www\.)?twitch\.tv\//, '').replace(/\/.*$/, '');
          if (!/^[a-z0-9_]{2,25}$/.test(login)) throw new Error('Некоректний логін каналу');
          const ch = ensureChannel(db, login, Date.now());
          ch.manual = true; ch.detailsAt = 0;
        }).then(() => tick());
      case 'removeChannel':
        return withDb(db => { const ch = db.channels[m.login]; if (ch && !ch.followed) delete db.channels[m.login]; else if (ch) ch.mode = 'ignore'; });
      case 'settings':
        return withDb(db => {
          db.settings = { ...db.settings, ...m.settings };
          if (db.settings.slotCount < 1) db.settings.slotCount = 1;
          if (db.settings.slotCount > 3) db.settings.slotCount = 3;
          for (const ch of Object.values(db.channels)) if (ch.rewardAuto && ch.rewards.length) autoPickReward(db, ch);
        });
      case 'import':
        return withDb(db => {
          const data = m.data || {};
          for (const [login, v] of Object.entries(data.channels || {})) {
            const ch = ensureChannel(db, login, Date.now());
            const imp = migrateChannel({ ...v });
            if (v.mode || v.ignored || v.status === 'done') ch.mode = imp.mode;
            if ('keepStreak' in v) ch.keepStreak = imp.keepStreak;
            if (v.manualCost) ch.manualCost = v.manualCost;
            if (v.manual) ch.manual = true;
          }
          if (data.settings) db.settings = { ...db.settings, ...migrateSettings({ ...data.settings }) };
        });
      case 'resetRate':
        return withDb(db => { for (const ch of Object.values(db.channels)) ch.rate = { earned: 0, minutes: 0 }; });
      case 'gql': return; // обробляє content script
    }
  };
  if (m.type === 'gql') return false;
  handle().then(r => respond({ ok: true, r })).catch(e => respond({ ok: false, error: String(e && e.message || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  if (closingTabs.delete(tabId)) return;
  withDb(async db => {
    delete db.tabBeats[tabId];
    const i = db.slots.findIndex(s => s.tabId === tabId);
    if (i >= 0 && db.running) {
      // користувач сам закрив вкладку слота — розцінюємо як "стоп"
      db.running = false;
      db.slots[i].tabId = null;
      await stopSlots(db, true);
      addLog(db, 'Вкладку слота закрито — автоперемикання зупинено');
    }
  });
});

chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('dashboard.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) { await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); }
  else await chrome.tabs.create({ url });
});

chrome.notifications.onClicked.addListener(id => {
  if (id.startsWith('ready-')) chrome.tabs.create({ url: 'https://www.twitch.tv/' + id.slice(6) });
});

function setupAlarm() { chrome.alarms.create('tick', { periodInMinutes: 1 }); }
chrome.runtime.onInstalled.addListener(() => { setupAlarm(); tick({ force: true }); });
chrome.runtime.onStartup.addListener(() => { setupAlarm(); tick(); });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'tick') tick(); });
