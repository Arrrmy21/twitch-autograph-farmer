// Спільна логіка для background.js і dashboard.js
// (у service worker підключається через importScripts, у сторінці — через <script>)
(function () {

const DEFAULT_SETTINGS = {
  slotCount: 2,          // скільки стрімів дивитись одночасно (Twitch зараховує максимум 2 з однієї IP)
  baseRate: 320,         // балів/год без підписки: 10 за 5 хв (120) + сундук 50 кожні 15 хв (200)
  minDwellMin: 15,       // мінімум хвилин на каналі перед перемиканням (щоб не втрачати таймер сундука)
  switchFactor: 1.3,     // перемикатись, лише якщо кандидат має пріоритет у 1.3+ рази вищий
  streakMinutes: 10,     // скільки хвилин дивитись кожен стрім, щоб зарахувався стрік (Twitch: ~10 хв)
  farmHours: 20,         // «набір балів» важить як розпис, до якого ще стільки годин перегляду (менше = вищий пріоритет)
  streakPriority: 10,    // пріоритет стріку, поки він не набраний (для порівняння: ~1.0 = розпис за 1 год при середній частоті стрімів)
  streakBoost: 1.5,      // множник пріоритету каналу, де на поточному стрімі стрік ще не зараховано
  unknownCost: 1500,     // ціна-припущення, якщо нагороду не знайдено і ціну не вказано
  priorLiveHours: 10,    // припущення "годин стріму на тиждень", поки статистики ще мало
  slotVolume: 1,         // гучність у вікнах слотів, %: тиха, але не вимкнена вкладка не гальмується Chrome (0 — без звуку)
  yieldToMyTabs: true,   // якщо я сам дивлюсь стрім в іншій вкладці — звільнити під нього слот
  notifyReady: true,     // сповіщення, коли балів вистачає на розпис
  notifySwitch: false,   // сповіщення при кожному перемиканні слота
  rewardRegex: '(розпис|автограф|autograph|роспис|подпис(?!к)|підпис(?!к)|signature|\\bsign\\b)'
};

const RESERVED_PATHS = new Set(['', 'directory', 'settings', 'videos', 'search', 'downloads', 'jobs', 'p', 'subscriptions',
  'inventory', 'drops', 'wallet', 'following', 'friends', 'messages', 'turbo', 'prime', 'store', 'moderator', 'popout',
  'u', 'broadcast', 'dashboard', 'login', 'signup', 'clip', 'clips', 'collections', 'team', 'privacy', 'legal', 'help']);

function loginFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'www.twitch.tv') return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length !== 1) return null; // тільки сторінка каналу /login
    const seg = parts[0].toLowerCase();
    return RESERVED_PATHS.has(seg) ? null : seg;
  } catch { return null; }
}

function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// Категорія каналу:
//   streakOnly — розпису нема, тільки стрік;   goal — збираю на розпис;
//   done       — розпис є, тільки стрік;        farm — розпис є, бали на розіграші (необов'язкова ціль у «Ціні»);
//   ignore     — не дивитись (дивлюсь сам, коли захочу).
// Стрік тримаємо на всіх каналах, крім ignore. streakDoneStream — id стріму, на якому користувач сам
// відмітив стрік як уже отриманий (наприклад, дивився з телефона); з новим стрімом відмітка перестає діяти.
const MODES = ['streakOnly', 'goal', 'done', 'farm', 'ignore'];
function modeOf(ch) {
  if (MODES.includes(ch.mode)) return ch.mode;
  if (ch.mode === 'streak') return 'done'; // до v2.3 'streak' означав «розпис є»
  if (ch.ignored) return 'ignore';
  if (ch.status === 'done') return 'done';
  return 'goal';
}

function wantsStreak(ch) {
  return modeOf(ch) !== 'ignore';
}

function streakMarked(ch) {
  return !!ch.streamId && ch.streakDoneStream === ch.streamId;
}

function migrateChannel(ch) {
  if ('gotAutograph' in ch) { // v2.3: розпис отримано було окремою галкою
    if (ch.gotAutograph && ch.mode === 'goal') ch.mode = ch.keepStreak ? 'done' : 'ignore';
    delete ch.gotAutograph;
  }
  ch.mode = modeOf(ch);
  delete ch.keepStreak; // v2.4: галка «Стрік» — тепер стрік на всіх каналах, крім ignore
  return ch;
}

// Разові зміни збережених налаштувань: старі типові значення, які користувач не міняв, переводимо на нові
const SETTINGS_VERSION = 2;
function migrateSettings(s) {
  if ((s.settingsVersion || 0) < 2) {
    if (s.streakMinutes === 15) s.streakMinutes = 10;
    if (s.streakPriority === 0.3) s.streakPriority = 10;
    delete s.muteSlots;
  }
  s.settingsVersion = SETTINGS_VERSION;
  return s;
}

function goalCost(ch) {
  if (ch.manualCost > 0) return ch.manualCost;
  const r = (ch.rewards || []).find(r => r.id === ch.rewardId);
  return r ? r.cost : null;
}

function measuredRate(ch) {
  const r = ch.rate || {};
  if ((r.minutes || 0) < 60) return null;
  return Math.min(1500, Math.max(100, (r.earned / r.minutes) * 60));
}

// Скільки годин на тиждень канал у лайві (за останні 14 днів спостереження, з плавним стартом від припущення)
function liveHoursPerWeek(ch, now, prior) {
  const days = Math.min(14, Math.max(0, (now - (ch.firstSeen || now)) / 86400000));
  if (days < 0.5) return prior;
  const totalH = Object.values(ch.liveDays || {}).reduce((a, b) => a + b, 0) / 60;
  const observed = totalH / days * 7;
  const w = Math.min(1, days / 4);
  return w * observed + (1 - w) * prior;
}

function referenceLiveHours(db, now) {
  const s = db.settings;
  const Ls = Object.values(db.channels)
    .filter(ch => ['goal', 'farm'].includes(modeOf(ch)) && ch.pointsEnabled !== false)
    .map(ch => liveHoursPerWeek(ch, now, s.priorLiveHours))
    .sort((a, b) => a - b);
  return Ls.length ? Math.max(1, Ls[Math.floor(Ls.length / 2)]) : s.priorLiveHours;
}

/*
  Пріоритет каналу (чим більше — тим раніше дивимось):

    H         = (ціна розпису − баланс) / швидкість_заробітку      — скільки годин перегляду ще треба
    scarcity  = медіана_годин_стріму_всіх / години_стріму_цього    — рідкісний стрімер = вікно, яке не можна пропустити
                (обмежено 0.5…4)
    score     = scarcity / max(H, 0.25)

  Тобто: "майже готові" розписи добираються першими (найкоротша робота — першою, мінімізує середній час
  до отримання), а рідкісні стрімери отримують пріоритет, коли вони нарешті в ефірі.
  ×streakBoost — якщо на поточному стрімі стрік ще не зараховано (бонус до +450).
  ×0.5 — якщо ціна невідома.
  «Бали на розіграш»: як розпис, до якого ще farmHours годин: scarcity / farmHours (×streakBoost).
    Якщо вказано ціль у полі «Ціна» і баланс її досяг — бали більше не збираються.
  «Тільки стрік» і «розпис є · стрік»: бали не збираються, лише стрік.
  Стрік (усі категорії, крім «ігнор»): поки на поточному стрімі стрік не набрано і не відмічено «вже є», пріоритет
    щонайменше streakPriority — стрік беремо першим, бо стрімер може піти з ефіру раніше, ніж до нього
    дійде черга; після стріку слот переходить до наступного за пріоритетом.
  Офлайн-канали пріоритету не мають (дивитись нічого).
*/
function channelInfo(db, ch, now, Lref) {
  const s = db.settings;
  const cost = goalCost(ch);
  const bal = typeof ch.balance === 'number' ? ch.balance : null;
  const rate = measuredRate(ch) || s.baseRate;
  const L = liveHoursPerWeek(ch, now, s.priorLiveHours);
  const watched = ch.streamId ? ((ch.watch || {})[ch.streamId] || 0) : 0;
  const marked = streakMarked(ch);
  const streakPending = !!ch.live && watched < s.streakMinutes && !marked;
  const info = { login: ch.login, cost, balance: bal, rate, L, watched, streakPending, streakMarked: marked, kind: null, score: 0, reason: '' };

  const mode = modeOf(ch);
  info.mode = mode;
  if (mode === 'ignore') { info.reason = 'ігнорується'; return info; }

  if (mode === 'goal' || mode === 'farm') pointsPriority(s, ch, info, Lref);
  else info.reason = mode === 'done' ? 'розпис є' : 'розпису нема';

  if (streakPending && s.streakPriority > info.score) {
    const left = `стрік: ще ${Math.ceil(s.streakMinutes - watched)} хв`;
    info.reason = info.reason ? `${left} (далі: ${info.reason})` : left;
    info.kind = 'streak';
    info.score = s.streakPriority;
  }
  if (!ch.live) { info.kind = null; info.score = 0; info.reason = 'офлайн'; }
  return info;
}

function pointsPriority(s, ch, info, Lref) {
  const { cost, balance: bal, rate, L, streakPending } = info;
  if (ch.pointsEnabled === false) { info.reason = 'бали каналу вимкнено'; return; }
  const scarcityOf = () => Math.min(4, Math.max(0.5, Lref / Math.max(L, 0.1)));

  if (info.mode === 'farm') {
    const target = ch.manualCost > 0 ? ch.manualCost : null;
    if (target && bal != null && bal >= target) { info.reason = `ціль ${target} досягнуто`; return; }
    const scarcity = scarcityOf();
    info.scarcity = scarcity;
    if (target) { info.remaining = Math.max(0, target - (bal || 0)); info.hours = info.remaining / rate; }
    let score = scarcity / s.farmHours;
    const notes = ['бали на розіграш', `рідкісність ×${scarcity.toFixed(1)}`];
    if (streakPending) { score *= s.streakBoost; notes.push('стрік ще не зараховано'); }
    info.kind = 'farm';
    info.score = score;
    info.reason = notes.join(', ');
    return;
  }

  const effCost = cost != null ? cost : s.unknownCost;
  const remaining = Math.max(0, effCost - (bal || 0));
  info.remaining = remaining;

  if (cost != null && bal != null && remaining === 0) {
    info.ready = true;
    info.reason = 'балів достатньо — забирайте розпис';
    return;
  }

  const H = remaining / rate;
  const scarcity = scarcityOf();
  info.hours = H;
  info.scarcity = scarcity;
  info.etaDays = L > 0.05 ? H / (L / 7) : null;

  let score = scarcity / Math.max(H, 0.25);
  const notes = [`~${H.toFixed(1)} год перегляду`, `рідкісність ×${scarcity.toFixed(1)}`];
  if (cost == null) { score *= 0.5; notes.push('ціна невідома'); }
  if (streakPending) { score *= s.streakBoost; notes.push('стрік ще не зараховано'); }
  info.kind = 'goal';
  info.score = score;
  info.reason = notes.join(', ');
}

function computeCandidates(db, now) {
  const Lref = referenceLiveHours(db, now);
  return Object.values(db.channels)
    .filter(ch => ch.live)
    .map(ch => channelInfo(db, ch, now, Lref))
    .filter(i => i.kind)
    .sort((a, b) => b.score - a.score);
}

if (typeof self !== 'undefined') {
  self.TAF = { DEFAULT_SETTINGS, MODES, modeOf, wantsStreak, streakMarked, migrateChannel, migrateSettings, RESERVED_PATHS, loginFromUrl, dayKey, goalCost, measuredRate, liveHoursPerWeek,
    referenceLiveHours, channelInfo, computeCandidates };
}
})();
