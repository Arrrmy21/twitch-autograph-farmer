(function () {
  'use strict';

  const RESERVED = new Set(['', 'directory', 'settings', 'videos', 'search', 'downloads', 'jobs', 'p', 'subscriptions',
    'inventory', 'drops', 'wallet', 'following', 'friends', 'messages', 'turbo', 'prime', 'store', 'moderator', 'popout',
    'u', 'broadcast', 'dashboard', 'login', 'signup', 'clip', 'clips', 'collections', 'team', 'privacy', 'legal', 'help']);

  function currentLogin() {
    const parts = location.pathname.split('/').filter(Boolean);
    if (parts.length !== 1) return null;
    const seg = parts[0].toLowerCase();
    return RESERVED.has(seg) ? null : seg;
  }

  function send(msg) {
    try { chrome.runtime.sendMessage(msg, () => void chrome.runtime.lastError); } catch { /* розширення перезавантажено */ }
  }

  function findBonusButton() {
    return (
      document.querySelector('.claimable-bonus__icon')?.closest('button') ||
      document.querySelector('button[aria-label="Claim Bonus"]') ||
      document.querySelector('button[aria-label*="бонус" i]') ||
      document.querySelector('button[aria-label*="bonus" i]')
    );
  }

  function readBalance() {
    const el = document.querySelector('[data-test-selector="copo-balance-string"]') ||
      document.querySelector('[data-test-selector="community-points-summary"] [data-test-selector*="balance"]');
    return el ? (el.getAttribute('title') || el.textContent || '').trim() : null;
  }

  // 1) сундук з бонусом + кнопка "почати перегляд" для каналів 18+
  setInterval(() => {
    const btn = findBonusButton();
    if (btn) {
      btn.click();
      console.log('[TAF] Бонус отримано о', new Date().toLocaleTimeString(), '—', location.pathname);
      send({ type: 'claimed', login: currentLogin() });
    }
    const mature = document.querySelector('[data-a-target="player-overlay-mature-accept"]');
    if (mature) mature.click();
  }, 10000);

  // 2) раз на хвилину: баланс з DOM і чи грає відео (для обліку стріків, коли дивитесь самі)
  setInterval(() => {
    const login = currentLogin();
    if (!login) return;
    const v = document.querySelector('video');
    const playing = !!v && !v.paused && v.readyState > 2;
    send({ type: 'heartbeat', login, playing, balanceText: readBalance() });
  }, 60000);

  // 3) запасний шлях до Twitch GQL від імені сторінки
  chrome.runtime.onMessage.addListener((m, _sender, respond) => {
    if (m.type !== 'gql') return false;
    fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-Id': m.clientId, 'Authorization': 'OAuth ' + m.token, 'Content-Type': 'text/plain;charset=UTF-8' },
      body: m.body
    }).then(r => r.json()).then(j => respond({ ok: true, j })).catch(e => respond({ ok: false, error: String(e) }));
    return true;
  });
})();
