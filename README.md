# Twitch Autograph Farmer

A Chrome extension that collects Twitch channel points for autograph rewards (e.g. Steam autographs).
It tracks your followed channels, picks the best live streams to watch, keeps watch streaks, and
claims bonus chests automatically.

The dashboard UI is in Ukrainian.

## Features

- Checklist of followed channels with the autograph reward, its cost, your balance, and progress.
- Per-channel flags: **✅ autograph obtained** and **🔥 keep streak** (works for channels without an autograph reward).
- Automatic priority: nearly finished autographs and rarely live streamers go first; pending streaks go before everything.
- Up to 2 watch slots, each in its own small window at low volume (1% by default), switched automatically.
- Auto-claims bonus chests and accepts the mature-content prompt.
- Notifications when you have enough points for an autograph.
- JSON backup/restore and CSV export.

## Install

1. Download the code: **Code → Download ZIP** on GitHub and extract it, or `git clone` the repository.
   Keep the folder where it is — Chrome loads the extension from it.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the extracted folder (the one with `manifest.json`).
5. Sign in to [twitch.tv](https://www.twitch.tv) in the same Chrome profile.
6. Click the extension icon to open the dashboard, then press **▶ Старт** (Start).

## Update

1. Replace the folder contents with the new version (or run `git pull`).
2. On `chrome://extensions`, click **↻** on the extension card.
3. Refresh any open Twitch tabs (F5).
4. In the dashboard, press **■ Стоп** (Stop), then **▶ Старт** (Start).

## Usage tips

- Leave the slot windows open and not minimized; Chrome slows down hidden tabs and Twitch may stop counting.
- If the journal says Chrome blocked the sound, click the player once in the slot window.
- Watch at most 2 streams at once (slots plus your own tabs) — Twitch may not count any of them otherwise.
  With **"Звільняти слот, коли я дивлюсь стрім сам"** on, the extension frees a slot when you watch a stream yourself.
- If a reward is not detected, pick it in the reward column or enter the cost manually.
- Settings (⚙️ Налаштування) explain how priority is calculated.

## Privacy

- No account data is stored in the code. The extension reads your Twitch login cookie from your browser
  and sends it only to Twitch (`gql.twitch.tv`).
- Channel list, balances, and settings are stored locally in `chrome.storage`; nothing is sent anywhere else.

## Disclaimer

Automated watching may be against Twitch's Terms of Service. Use at your own risk.
