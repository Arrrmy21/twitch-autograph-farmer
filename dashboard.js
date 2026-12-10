const { goalCost, measuredRate, channelInfo, referenceLiveHours, modeOf, wantsStreak, streakMarked, migrateChannel, MODES, DEFAULT_SETTINGS } = self.TAF;
const MODE_LABELS = { streakOnly: '🔥 Тільки стрік', goal: '🎯 Розпис', done: '✅ Розпис є · стрік', farm: '💰 Розпис є · бали на розіграш', ignore: '🚫 Ігнор' };

let db = null;
let filter = 'goal';
let sortKey = 'default';
let sortDir = -1;
let pendingRender = false;

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => n == null ? '—' : Math.round(n).toLocaleString('uk-UA');
const ago = t => { if (!t) return 'ніколи'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'щойно' : m < 60 ? m + ' хв тому' : Math.round(m / 60) + ' год тому'; };

function send(msg) {
  return new Promise((res, rej) => chrome.runtime.sendMessage(msg, r => {
    if (chrome.runtime.lastError) return rej(chrome.runtime.lastError);
    if (r && !r.ok) { alert(r.error); return rej(new Error(r.error)); }
    res(r && r.r);
  }));
}

async function load() {
  const r = await chrome.storage.local.get('db');
  db = r.db || { channels: {}, slots: [], log: [], settings: {} };
  db.settings = { ...DEFAULT_SETTINGS, ...(db.settings || {}) };
  db.channels = db.channels || {};
  Object.values(db.channels).forEach(migrateChannel);
  render();
}

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.db) {
    db = ch.db.newValue;
    db.settings = { ...DEFAULT_SETTINGS, ...(db.settings || {}) };
    Object.values(db.channels || {}).forEach(migrateChannel);
    const a = document.activeElement;
    if (a && a.closest && (a.closest('#rows') || a.closest('#settings')) && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) { pendingRender = true; return; }
    render();
  }
});
document.addEventListener('focusout', () => { if (pendingRender) { pendingRender = false; setTimeout(render, 50); } });

function render() {
  if (!db) return;
  renderHeader(); renderSlots(); renderStreaks(); renderRows(); renderSettings();
}

function renderHeader() {
  const chs = Object.values(db.channels);
  const cnt = m => chs.filter(c => modeOf(c) === m).length;
  const todo = cnt('goal'), done = cnt('done') + cnt('farm'), farm = cnt('farm'), streakOnly = cnt('streakOnly');
  const live = chs.filter(c => c.live && modeOf(c) !== 'ignore').length;
  $('runState').textContent = db.running ? '● працює' : '○ зупинено';
  $('runState').className = 'pill' + (db.running ? ' on' : '');
  $('summary').textContent = `Розписів потрібно: ${todo} · Отримано: ${done} · Бали на розіграш: ${farm} · Тільки стрік: ${streakOnly} · У лайві: ${live} · Оновлено ${ago(db.lastOk)}`;
}

function renderSlots() {
  const now = Date.now();
  const slots = db.slots || [];
  const cands = Object.fromEntries((db.lastCandidates || []).map(c => [c.login, c]));
  $('slots').innerHTML = slots.length ? slots.map((sl, i) => {
    const ch = sl.login && db.channels[sl.login];
    const c = sl.login && cands[sl.login];
    const mins = sl.since ? Math.round((now - sl.since) / 60000) : 0;
    return `<div class="slot"><div><b>Слот ${i + 1}:</b> ${ch ? `<a href="https://www.twitch.tv/${esc(sl.login)}" target="_blank">${esc(ch.name)}</a>` : '<span class="muted">вільний</span>'}
      ${c ? `<div class="help">${esc(c.reason)}</div>` : ''}</div>
      <div class="muted">${ch ? mins + ' хв' : ''}${c ? ' · ' + c.score.toFixed(2) : ''}</div></div>`;
  }).join('') : `<div class="muted">${db.running ? 'Немає каналів для перегляду' : 'Натисніть «Старт» — розширення відкриє ' + db.settings.slotCount + ' закріплені вкладки й саме перемикатиме канали.'}</div>`;

  const w = [];
  if (db.lastError) w.push(`<div class="bad">Помилка (${ago(db.lastError.t)}): ${esc(db.lastError.text)}</div>`);
  const others = db.otherStreamTabs || [];
  if (others.length) {
    w.push(`<div class="warn">Ви дивитесь ще ${others.length} стрім(и) в інших вкладках: ${others.map(o => esc(o.login)).join(', ')}. ` +
      (db.settings.yieldToMyTabs ? 'Під них звільнено слоти, щоб разом не було більше 2.' : 'Більше 2 стрімів одночасно Twitch може не зарахувати жодного!') + '</div>');
  }
  if (db.settings.slotCount > 2) w.push('<div class="warn">Слотів більше 2: за повідомленнями, Twitch тоді не зараховує жоден стрім. Перевіряйте «бал/год» у таблиці.</div>');
  $('warnings').innerHTML = w.join('');

  $('cands').innerHTML = (db.lastCandidates || []).map(c => {
    const ch = db.channels[c.login];
    return `<div>${c.score.toFixed(2)} — <b>${esc(ch ? ch.name : c.login)}</b> <span class="muted">${esc(c.reason)}</span></div>`;
  }).join('') || '<div class="muted">Оновиться після старту</div>';

  $('log').innerHTML = (db.log || []).map(l => `<div><span class="muted">${new Date(l.t).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' })}</span> ${esc(l.text)}</div>`).join('');
}

// Стріки на поточних стрімах: прогрес і відмітка «вже є», якщо стрік отримано не тут (телефон, інший браузер)
function renderStreaks() {
  const min = db.settings.streakMinutes;
  const items = Object.values(db.channels).filter(ch => ch.live && ch.streamId && wantsStreak(ch)).map(ch => {
    const watched = (ch.watch || {})[ch.streamId] || 0;
    return { ch, watched, counted: watched >= min, marked: streakMarked(ch) };
  }).sort((a, b) => ((a.counted || a.marked) - (b.counted || b.marked)) || (b.watched - a.watched) ||
    (a.ch.name || a.ch.login).localeCompare(b.ch.name || b.ch.login));
  $('streaks').innerHTML = items.map(({ ch, watched, counted, marked }) => {
    const state = counted ? '<span class="ok">✓ зараховано</span>'
      : marked ? '<span class="ok">✓ відмічено</span>'
      : `${Math.floor(watched)} / ${min} хв`;
    return `<div class="slot" data-login="${esc(ch.login)}"><div><b>${esc(ch.name || ch.login)}</b> <span class="muted">${state}</span></div>
      <label class="help"><input type="checkbox" data-a="streakDone" ${counted || marked ? 'checked' : ''} ${counted ? 'disabled' : ''}> вже є</label></div>`;
  }).join('') || '<div class="muted">Зараз нікому в лайві не потрібен стрік</div>';
}

$('streaks').addEventListener('change', e => {
  const row = e.target.closest('[data-login]');
  if (row && e.target.dataset.a === 'streakDone') send({ type: 'update', login: row.dataset.login, patch: { streakDone: e.target.checked } });
});

function rowData() {
  const now = Date.now();
  const Lref = referenceLiveHours(db, now);
  const q = $('search').value.trim().toLowerCase();
  return Object.values(db.channels).filter(ch => {
    if (q && !ch.login.includes(q) && !(ch.name || '').toLowerCase().includes(q)) return false;
    if (filter === 'all') return true;
    if (filter === 'live') return ch.live && modeOf(ch) !== 'ignore';
    return modeOf(ch) === filter;
  }).map(ch => {
    const info = channelInfo(db, ch, now, Lref);
    const cost = goalCost(ch);
    const progress = cost ? Math.min(1, (ch.balance || 0) / cost) : null;
    return { ch, info, cost, progress };
  });
}

function sortRows(rows) {
  const k = sortKey, d = sortDir;
  const val = r => ({
    mode: MODES.indexOf(modeOf(r.ch)), name: (r.ch.name || r.ch.login).toLowerCase(),
    reward: r.cost == null ? 0 : 1, cost: r.cost ?? -1, balance: r.ch.balance ?? -1, progress: r.progress ?? -1,
    remaining: r.info.remaining ?? 1e12, L: r.info.L, eta: r.info.etaDays ?? 1e9, score: r.info.score
  })[k];
  if (k === 'default') {
    return rows.sort((a, b) => (b.ch.live - a.ch.live) || ((b.info.ready ? 1 : 0) - (a.info.ready ? 1 : 0)) ||
      (b.info.score - a.info.score) || ((b.progress || 0) - (a.progress || 0)) || a.ch.login.localeCompare(b.ch.login));
  }
  return rows.sort((a, b) => {
    // Канали без пріоритету (офлайн, нема що дивитись) завжди внизу, в обох напрямках
    if (k === 'score' && !!a.info.kind !== !!b.info.kind) return a.info.kind ? -1 : 1;
    const x = val(a), y = val(b); return (x > y ? 1 : x < y ? -1 : 0) * d;
  });
}

function renderRows() {
  const rows = sortRows(rowData());
  $('rows').innerHTML = rows.map(({ ch, info, cost, progress }) => {
    const rewards = ch.rewards || [];
    const opts = [`<option value="">${ch.rewardAuto ? 'авто' : '↺ авто'}${rewards.length ? '' : ' (нагород не знайдено)'}</option>`]
      .concat(rewards.map(r => `<option value="${esc(r.id)}" ${r.id === ch.rewardId ? 'selected' : ''}>${esc(r.title)} — ${fmt(r.cost)}${r.enabled ? '' : ' (недоступна)'}</option>`)).join('');
    const rate = measuredRate(ch);
    const mode = modeOf(ch);
    const isGoal = mode === 'goal', isFarm = mode === 'farm';
    const cls = ['m-' + mode, info.ready && isGoal ? 'ready' : ''].join(' ');
    const streakCounted = info.watched >= db.settings.streakMinutes;
    const streakBox = ch.live && ch.streamId && wantsStreak(ch)
      ? ` · <label><input type="checkbox" data-a="streakDone" ${streakCounted || info.streakMarked ? 'checked' : ''} ${streakCounted ? 'disabled' : ''}> стрік вже є</label>` : '';
    const modeSel = `<select class="mode" data-a="mode">${Object.entries(MODE_LABELS).map(([k, v]) => `<option value="${k}" ${k === mode ? 'selected' : ''}>${v}</option>`).join('')}</select>`;
    const hoursNote = info.hours != null ? `<div class="help">${info.hours.toFixed(1)} год</div>` : '';
    const remainingCell = isGoal
      ? (info.ready ? '<b class="ok">готово!</b>' : fmt(info.remaining)) + hoursNote
      : isFarm && info.remaining != null ? fmt(info.remaining) + hoursNote
      : '<span class="muted">—</span>';
    const title = `Баланс: ${ch.balanceSrc || '—'}, ${ago(ch.balanceAt)}. Сундуків: ${ch.chests || 0}. ` +
      `Швидкість: ${rate ? Math.round(rate) + ' бал/год (виміряно)' : db.settings.baseRate + ' бал/год (типово)'}. ` +
      `Цей стрім переглянуто: ${Math.round(info.watched)} хв.`;
    return `<tr class="${cls}" data-login="${esc(ch.login)}" title="${esc(title)}">
      <td>${modeSel}</td>
      <td><div class="ch"><span class="dot ${ch.live ? 'live' : ''}"></span>${ch.avatar ? `<img src="${esc(ch.avatar)}">` : ''}
        <div><a href="https://www.twitch.tv/${esc(ch.login)}" target="_blank">${esc(ch.name || ch.login)}</a>
        <div class="help">${ch.live ? esc(ch.game || 'у лайві') : ''}${ch.followed ? '' : ' · не у підписках'}${ch.pointsEnabled === false ? ' · бали вимкнено' : ''}${streakBox}</div></div></div></td>
      <td><select class="reward" data-a="reward">${opts}</select></td>
      <td><input class="cost" type="number" min="0" step="10" data-a="cost" placeholder="${isFarm ? 'ціль?' : cost != null && !ch.manualCost ? fmt(cost) : 'вручну'}" value="${ch.manualCost || ''}"></td>
      <td class="num">${fmt(ch.balance)}</td>
      <td>${progress != null && (isGoal || (isFarm && ch.manualCost)) ? `<div class="bar ${progress >= 1 ? 'full' : ''}"><i style="width:${(progress * 100).toFixed(0)}%"></i></div><span class="help">${(progress * 100).toFixed(0)}%</span>` : '<span class="muted">—</span>'}</td>
      <td class="num">${remainingCell}</td>
      <td class="num">${info.L.toFixed(1)}</td>
      <td class="num">${info.etaDays != null && isGoal ? info.etaDays.toFixed(info.etaDays < 10 ? 1 : 0) : '—'}</td>
      <td class="num" title="${esc(info.reason)}">${info.kind ? info.score.toFixed(2) : '<span class="muted">' + esc(info.kind ? '' : (ch.live ? info.reason : 'офлайн')) + '</span>'}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="10" class="muted">Нічого не знайдено. Якщо список порожній — перевірте, що ви увійшли в Twitch у цьому Chrome, і натисніть «Оновити зараз».</td></tr>';
}

$('rows').addEventListener('change', e => {
  const tr = e.target.closest('tr'); if (!tr) return;
  const login = tr.dataset.login, a = e.target.dataset.a;
  const patch = {};
  if (a === 'mode') patch.mode = e.target.value;
  if (a === 'streakDone') patch.streakDone = e.target.checked;
  if (a === 'reward') patch.rewardId = e.target.value || null;
  if (a === 'cost') patch.manualCost = parseFloat(e.target.value) || null;
  send({ type: 'update', login, patch });
});

document.querySelectorAll('th[data-s]').forEach(th => th.addEventListener('click', () => {
  const k = th.dataset.s;
  if (sortKey === k) { if (sortDir === 1) { sortKey = 'default'; } else sortDir = 1; } else { sortKey = k; sortDir = -1; }
  renderRows();
}));

$('filters').addEventListener('click', e => {
  const b = e.target.closest('button[data-f]'); if (!b) return;
  filter = b.dataset.f;
  document.querySelectorAll('#filters button[data-f]').forEach(x => x.classList.toggle('active', x === b));
  renderRows();
});
$('search').addEventListener('input', renderRows);

$('startBtn').onclick = () => send({ type: 'start' });
$('stopBtn').onclick = () => send({ type: 'stop' });
$('refreshBtn').onclick = () => { $('refreshBtn').textContent = '⟳ Оновлюю…'; send({ type: 'refresh' }).finally(() => $('refreshBtn').textContent = '⟳ Оновити зараз'); };
$('addBtn').onclick = () => { const v = $('addLogin').value; if (v) send({ type: 'addChannel', login: v }).then(() => $('addLogin').value = ''); };

// ---------- налаштування ----------
const SETTINGS_UI = [
  ['slotCount', 'Слотів (одночасних стрімів)', 'number', 1, 3, 1],
  ['minDwellMin', 'Мін. хвилин на каналі перед перемиканням', 'number', 0, 120, 1],
  ['switchFactor', 'Коефіцієнт перемикання', 'number', 1, 5, 0.1],
  ['baseRate', 'Балів за годину (типово)', 'number', 50, 2000, 10],
  ['streakMinutes', 'Хвилин на стрім для стріку', 'number', 1, 120, 1],
  ['streakBoost', 'Множник, поки стрік не набрано', 'number', 1, 5, 0.1],
  ['streakPriority', 'Пріоритет стріку', 'number', 0, 100, 0.05],
  ['farmHours', 'Год для «набору балів» (менше = вищий пріоритет)', 'number', 1, 500, 1],
  ['unknownCost', 'Ціна, якщо невідома', 'number', 0, 100000, 50],
  ['priorLiveHours', 'Год/тижд, поки мало статистики', 'number', 0, 100, 1],
  ['yieldToMyTabs', 'Звільняти слот, коли я дивлюсь стрім сам', 'checkbox'],
  ['slotVolume', 'Гучність у слотах, % (0 — без звуку)', 'number', 0, 100, 1],
  ['notifyReady', 'Сповіщати, коли вистачає на розпис', 'checkbox'],
  ['notifySwitch', 'Сповіщати про кожне перемикання', 'checkbox'],
  ['rewardRegex', 'Слова для пошуку нагороди (RegExp)', 'text']
];

function renderSettings() {
  const box = $('settings');
  if (box.contains(document.activeElement)) return;
  const s = db.settings;
  box.innerHTML = SETTINGS_UI.map(([k, label, type, min, max, step]) => type === 'checkbox'
    ? `<label>${label}<input type="checkbox" data-k="${k}" ${s[k] ? 'checked' : ''}></label>`
    : type === 'text'
      ? `<label style="grid-column:1/-1">${label}<input type="text" data-k="${k}" value="${esc(s[k])}"></label>`
      : `<label>${label}<input type="number" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${s[k]}"></label>`).join('');
  const chs = Object.values(db.channels);
  $('diag').innerHTML = `Підписок отримано: ${db.followsCount ?? '—'} · Каналів у базі: ${chs.length} · ` +
    `З ціною розпису: ${chs.filter(c => goalCost(c) != null).length} · Рівень запиту нагород: ${db.queryLevel ?? 0} ` +
    `(0 — повний, 2 — нагороди недоступні, вкажіть ціни вручну) · Остання вдала синхронізація: ${ago(db.lastOk)}`;
}

$('settings').addEventListener('change', e => {
  const k = e.target.dataset.k; if (!k) return;
  let v = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'number' ? parseFloat(e.target.value) : e.target.value;
  if (k === 'rewardRegex') { try { new RegExp(v, 'i'); } catch { alert('Некоректний RegExp'); return; } }
  if (typeof v === 'number' && isNaN(v)) return;
  send({ type: 'settings', settings: { [k]: v } });
});

// ---------- експорт/імпорт ----------
function download(name, text, mime) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('exportJson').onclick = () => {
  const channels = {};
  for (const ch of Object.values(db.channels)) channels[ch.login] = { mode: modeOf(ch), manualCost: ch.manualCost, manual: ch.manual };
  download('twitch-autographs-backup.json', JSON.stringify({ version: 6, settings: db.settings, channels }, null, 2), 'application/json');
};
$('importJson').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try { await send({ type: 'import', data: JSON.parse(await f.text()) }); alert('Імпортовано'); } catch (err) { alert('Помилка імпорту: ' + err.message); }
  e.target.value = '';
};
$('exportCsv').onclick = () => {
  const rows = [['channel', 'url', 'mode', 'reward', 'cost', 'balance', 'live_hours_week']];
  const now = Date.now(), Lref = referenceLiveHours(db, now);
  for (const ch of Object.values(db.channels)) {
    const r = (ch.rewards || []).find(x => x.id === ch.rewardId);
    rows.push([ch.name || ch.login, 'https://www.twitch.tv/' + ch.login, modeOf(ch),
      r ? r.title : '', goalCost(ch) ?? '', ch.balance ?? '', channelInfo(db, ch, now, Lref).L.toFixed(1)]);
  }
  download('twitch-autographs.csv', '﻿' + rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n'), 'text/csv');
};
$('resetRate').onclick = () => send({ type: 'resetRate' });

load();
setInterval(() => { if (!pendingRender) { renderSlots(); renderStreaks(); } }, 30000);
