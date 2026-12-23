# Adhan Focus — Browser Extension

[![Featured on Product Hunt](https://img.shields.io/badge/Product%20Hunt-Adhan%20Focus-DA552F?style=flat&logo=producthunt&logoColor=white)](https://www.producthunt.com/products/adhan-focus?utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-adhan-focus)
[![AlternativeTo](https://img.shields.io/badge/AlternativeTo-Adhan%20Focus-2B96D7?style=flat&logo=alternative-to&logoColor=white)](https://alternativeto.net/software/adhan-focus/)
[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-253%20passing-brightgreen.svg)](tests/)

Upcoming Islamic prayer times with a live countdown, and **automatic pausing of
media in every Chrome tab** at Adhan time — with an optional full-screen "prayer
focus" screen.

It's a standalone browser extension — published on the Chrome Web Store,
Firefox Add-ons, Microsoft Edge Add-ons, and Opera Add-ons from this one MV3 codebase. It
fetches prayer times directly from the
public [AlAdhan API](https://aladhan.com/prayer-times-api) (`api.aladhan.com`)
and resolves locations via the free
[Open-Meteo](https://open-meteo.com/) geocoding API.

**Install:** **[Chrome](https://chromewebstore.google.com/detail/adhan-caster-muslim-praye/jfjknglldcdminelckmmfdbnlikiogia?utm_source=readme)** &nbsp;·&nbsp; **[Firefox (Desktop)](https://addons.mozilla.org/en-US/firefox/addon/adhan-caster-prayer-times/?utm_source=readme)** &nbsp;·&nbsp; **[Firefox for Android](https://addons.mozilla.org/en-US/android/addon/adhan-caster-prayer-times/)** &nbsp;·&nbsp; **[Edge](https://microsoftedge.microsoft.com/addons/detail/adhan-caster-muslim-pray/kapmpaofgphfbkpkmhhiooafplhckblg)** &nbsp;·&nbsp; **[Opera](https://addons.opera.com/)** &nbsp;·&nbsp; **[🌐 Website &amp; FAQ](https://adhan.bilalahamad.com/)**

![Prayer focus flow — in-page countdown, cross-tab media pause, full-screen focus screen, and resume](docs/demo.gif)

## Features

- **Next-prayer popup** — all five daily prayers with the next one highlighted and a live countdown.
- **Islamic midnight** (optional, off by default: Settings → Islamic midnight → ON) — a greyed row after Isha at the midpoint between sunset and true dawn (Fajr), the way [islamqa.info #9940](https://islamqa.info/en/answers/9940) calculates the middle of the night. For information only: it pauses nothing, sends no alert, and claims nothing about when Isha's time ends, on which Sunni scholars differ (a third of the night, half, or dawn — Ibn Rushd, *Bidayat al-Mujtahid* 1/104). Asked from Aladhan with `midnightMode=1` — its default midpoint runs to *sunrise* instead, 40–50 minutes later.
- **Per-prayer adjustment** — move any Adhan up to 5 minutes earlier or later (Settings → Adjust prayer times; **All prayers** sets the five at once) to match your local mosque; the time shown, the countdown, the notification and the auto-pause all follow, and an adjusted time is marked (e.g. `+2`) in the list.
- **Prayer tracking** — check each prayer off as you pray (enabled only once its time has passed); a monthly calendar shows your history as a heat-map with a streak, navigable month to month. Stored on-device (`prayerLog`).
- **In-page heads-up countdown** — a card pinned to the bottom-right of whatever tab you're looking at, appearing before the prayer (default **30s**, configurable 15/30/60). No Resume button here, so it never competes with the focus screen.
- **Auto-pause across tabs** — at the exact prayer time, every playing `<video>`/`<audio>` (including same-/cross-origin iframes) is paused.
- **Resume** — one **Resume** button (popup or the in-page card) restores the paused tabs, and playback **auto-resumes** after a configurable delay (default 5 min). Both overlays show a live "Auto-resumes in M:SS" countdown.
- **Prayer focus mode** (opt-in) — a full-screen, dismissible focus screen across tabs during the Adhan. Enable by default in settings, or trigger per-event from the notification's **Prayer focus** button, the popup, or `Ctrl/Cmd+Shift+Y`. Exit with **Resume** or **Esc**.
- **Desktop notification** at prayer time, with **Prayer focus** / **Resume now** action buttons.
- **Location picker** — one search box backed by Open-Meteo geocoding. Type a city and pick a real place; it resolves the region/province + country and stores coordinates. You can't save a location that isn't a real geocoded place.
- **Nothing fires before you choose a place** — a new install shows a default city's times (Sunnyvale) as a preview only. Until a city is picked or detected (on the welcome page, or Settings → Location), no prayer pauses media, notifies, chimes or counts down, and the popup says so with a **Choose city** button.

## Setup (for development)

```bash
npm install      # installs Jest + jsdom (dev only — the extension itself has no runtime deps)
npm test         # full suite: pure-lib units, service-worker / content / popup integration, manifest
npm run test:cov # same, with a coverage report + enforced thresholds (~96% statements)
npm run pack     # runs the tests, then zips a clean build → adhan-focus-<version>.zip
```

Every push and pull request runs the suite on Linux, **Windows and macOS** (see
[`.github/workflows/ci.yml`](.github/workflows/ci.yml)) so the timezone, DST and
locale-formatting paths are verified on each OS the extension ships to.

To publish a new version to the Chrome Web Store, Firefox/AMO or Microsoft Edge
Add-ons, see [RELEASING.md](RELEASING.md).

## Load it (unpacked)

1. Open `chrome://extensions` in Chrome.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked** and select **this repo folder**.
4. Pin the extension, click its icon, open **⚙ settings**, search your city, then **Save**.

> First load asks for broad site access ("read and change all your data on all websites").
> That permission is what lets the extension reach into any tab to pause media — the core feature.

## Dev demo — see it without waiting for a prayer

1. Open a tab playing media (e.g. a YouTube video) and start it.
2. Extension icon → **⚙ settings** → **Run test Adhan (30s)**. _(Shown only in unpacked/dev builds; hidden in the published version.)_
3. Switch to the media tab. A countdown ticks down; at zero the media **pauses**, the desktop notification fires, and (if focus mode is on, or you press **Prayer focus**) the **focus screen** takes over. It auto-resumes after your delay, or press **Resume** / **Esc**.

It's ~30s because `chrome.alarms` clamps shorter delays. The OS must allow notifications for Chrome for the desktop banner. Regenerate the demo GIF with `npm run demo` and the store screenshots with `npm run shots`.

## How it works

For an interactive, animated tour — the component map, the message/data flow,
and the full Adhan event lifecycle step by step — open
**[docs/architecture.html](docs/architecture.html)** in a browser. The table
below is the same architecture in words.

| Piece | Responsibility |
| :--- | :--- |
| `background.js` (module service worker) | Fetches the schedule, parses prayer times into timestamps, arms `chrome.alarms`, fires the desktop notification + broadcasts the cross-tab pause, and arms auto-resume. |
| `content.js` (all frames) | Per-second ticker: bottom-right countdown overlay + full-screen focus overlay (top visible frame, Shadow DOM), and pauses/resumes its own frame's media. |
| `popup.html/js/css` | Prayer list, live countdown, Resume, the Open-Meteo location search, and settings. |
| `lib/schedule.js`, `lib/geocode.js`, `lib/i18n.js` | Pure, dependency-free helpers (time parsing / next-prayer / formatting; geocoding; runtime i18n) — unit-tested. |
| `icons/generate-icons.cjs` | Regenerates the PNG icons with pure Node `zlib` (`npm run icons`). |

See [docs/TESTING.md](docs/TESTING.md) for the full pre-publish QA checklist.

### Notes & assumptions

- Prayer times are requested from Aladhan with `iso8601=true`, so each one carries the location's UTC offset (e.g. `2026-10-10T12:17:00+00:00`), and its exact moment comes from that offset — never from the browser's own tz database, which can lag the real rules by months (Morocco moved to permanent GMT+0 on 2026-09-20; British Columbia and Alberta stop falling back from 2026-11-01). The popup clock and "today" follow the browser's tz data only while it agrees with Aladhan's offsets. Times show as `"hh:mm a"`, in the chosen location's time, whatever your machine's timezone.
- The place is asked for by its English name (`timingsByCity`). When Aladhan's own geocoder cannot take that name (it has answered 503 for every name it had not cached, and 400 for "Cairo, Cairo Governorate, Egypt"), the same day is asked for by the place's saved coordinates (`timings`), which gives the same times (to within a minute).
- `chrome.alarms` isn't second-accurate when the service worker is asleep, so `content.js` self-triggers the pause when its own countdown hits zero. Both paths are idempotent.
- Whether the user chose the place is stored as `locationConfirmed`. A new install starts at `false`; an update counts as chosen when setup was finished (or predates it) or a place with coordinates was saved. Any settings save that carries a place sets it, and only those do (a toggle's autosave carries none; the welcome page sends a place only when one was picked or detected, and the popup's search starts empty until then, so its Save needs a pick). While it is `false` the worker arms no prayer, revalidation or badge alarm and ignores a late prayer alarm or a tab's fallback pause, and `content.js` shows no heads-up card and does no fallback pause; a missing key counts as chosen. Choosing a place other than the default drops the default's stored day with it, so nothing of it is alerted while the chosen place's day is fetched, nor after that fetch fails (the next tick or popup open fetches it again).
- Restricted pages (`chrome://`, the Web Store, the PDF viewer) can't host content scripts, so media there isn't paused — a Chrome platform limitation.

## Marketing, reach & store listing

Assets for getting the extension in front of more people:

- **[docs/index.html](https://adhan.bilalahamad.com/)** — public landing page (SEO-optimized, served via Vercel at `adhan.bilalahamad.com`).
- **[docs/store-listing.md](docs/store-listing.md)** — copy/paste source of truth for the Chrome Web Store Developer Dashboard: keyword-optimized title, summary, description, permission justifications, and screenshot captions.
- **[docs/launch-kit.md](docs/launch-kit.md)** — ready-to-post launch copy (Reddit, Show HN, Product Hunt, Facebook, X), the channel/subreddit plan, review-collection tips, and Ramadan timing.
