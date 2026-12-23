// Integration tests for the MV3 service worker. background.js registers its
// chrome.* event listeners at import time, so each test installs a fresh chrome
// mock on globalThis, imports the real file (cache-busted), then drives the exact
// handlers the worker registered — onInstalled, onAlarm, onMessage, onCommand,
// notification clicks — and asserts the resulting storage / alarms / broadcasts.
import { jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeChrome, flush } from './helpers/chrome-mock.js';
import { makeFetch, aladhanPayload } from './helpers/fetch-mock.js';
import { simulateStaleTzData } from './helpers/stale-icu.js';
import { OSLO_ISO, OSLO_PLAIN_0621, OSLO_M7_0621, REYKJAVIK_0621, OSLO_STORED_0621 } from './helpers/aladhan-live.js';
import { ymd, ymdInTz, zonedToEpoch, computeNext, buildPrayers, parseTimeToday, hhmmTo12h, epochAtOffset, tzOffsetMs, PRAYER_ORDER, DAY_MS } from '../lib/schedule.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const ALARM_PRAYER = 'adhan-prayer-fire';
const ALARM_RESUME = 'adhan-auto-resume';
const ALARM_TICK = 'adhan-tick';
const ALARM_BADGE = 'adhan-badge-tick';
const ALARM_REVALIDATE = 'adhan-revalidate';
const ALARM_REVALIDATE_RETRY = 'adhan-revalidate-retry';

const DEFAULTS = {
  enabled: true,
  country: 'United States',
  state: 'California',
  city: 'Sunnyvale',
  autoResumeMinutes: 5,
  leadSeconds: 30,
  focusMode: true,
  strictFocus: false,
  adhanChime: true,
  badgeCountdown: true,
  badgeMode: 'auto',
  badgeManualHours: 2,
  method: 2,
  school: 0,
  showHijri: true,
  hijriOffset: 0,
  adjustMinutes: { Fajr: 0, Dhuhr: 0, Asr: 0, Maghrib: 0, Isha: 0 },
  showMidnight: false,
};

// Serve real /locales catalogs to fetch() so the i18n round-trips are faithful.
function localeRoute() {
  return [
    'locales/',
    (url) => {
      const code = url.match(/locales\/(\w+)\.json/)[1];
      return JSON.parse(readFileSync(join(ROOT, 'locales', `${code}.json`), 'utf8'));
    },
  ];
}

// Real Aladhan answers carry the date they are for: the requested one.
function requestedDay(url) {
  const m = String(url).match(/(?:timingsByCity|timings)\/(\d{2}-\d{2}-\d{4})/);
  return m ? { date: { gregorian: { date: m[1] } } } : {};
}

let counter = 0;
async function loadBackground({ storage = {}, fetchRoutes, manifest, uiLang, firefox = false } = {}) {
  const chrome = makeChrome({ initialStorage: storage, manifest, uiLang, firefox });
  // Per-test routes win: they precede the default success routes (first match used).
  const fetch = makeFetch([
    ...(fetchRoutes || []),
    ['api.aladhan.com', (url) => aladhanPayload({ data: requestedDay(url) })],
    localeRoute(),
  ]);
  globalThis.chrome = chrome;
  globalThis.fetch = fetch;
  await import(`../background.js?t=${++counter}`);
  return { chrome, fetch, h: chrome.__ };
}

// A five-prayer schedule anchored to `now` so "which prayer is next" is deterministic.
function scheduleAround(now) {
  const prayers = [
    { name: 'Fajr', time: '04:27 AM', ts: now - 6 * 3600e3 },
    { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 },
    { name: 'Asr', time: '04:56 PM', ts: now + 3 * 3600e3 },
    { name: 'Maghrib', time: '08:17 PM', ts: now + 6 * 3600e3 },
    { name: 'Isha', time: '09:43 PM', ts: now + 8 * 3600e3 },
  ];
  return { date: ymdInTz('America/Los_Angeles', new Date(now)), prayers, sunrise: { time: '06:01 AM', ts: now - 5 * 3600e3 }, tz: 'America/Los_Angeles', fetchedAt: now };
}

let warnSpy;
beforeEach(() => {
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warnSpy.mockRestore();
  delete globalThis.chrome;
  delete globalThis.fetch;
});

describe('onInstalled (first run)', () => {
  it('seeds defaults, fetches the schedule, arms alarms, and injects open tabs', async () => {
    const { h, fetch } = await loadBackground();
    await h.fireInstalled();
    await flush();

    expect(h.store.settings).toEqual(DEFAULTS);
    expect(h.store.paused).toEqual({ active: false });

    // Aladhan timings (24h) become the "hh:mm a" map the app schedules on.
    const names = h.store.schedule.prayers.map((p) => p.name);
    expect(names).toEqual(['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha']);
    expect(h.store.schedule.prayers[0].time).toBe('04:27 AM');
    expect(h.store.schedule.prayers[1].time).toBe('01:05 PM'); // 13:05 → 01:05 PM
    expect(h.store.schedule.sunrise.time).toBe('06:01 AM');
    expect(h.store.schedule.tz).toBe('America/Los_Angeles');
    expect(h.store.nextPrayer).toBeTruthy();

    // Alarms armed; both already-open tabs primed with the content script.
    expect(h.alarms.has(ALARM_PRAYER)).toBe(true);
    expect(h.alarms.has(ALARM_TICK)).toBe(true);
    expect(h.injected.sort()).toEqual([1, 2]);

    // Built the Aladhan request from the default location.
    const url = fetch.calls.find((u) => u.includes('aladhan'));
    expect(url).toContain('city=Sunnyvale');
    expect(url).toContain('country=United%20States');
    expect(url).toContain('state=California');
    expect(url).toContain('method=2');
    expect(url).toContain('school=0');
    expect(url).toMatch(/timingsByCity\/\d{2}-\d{2}-\d{4}\?/); // DD-MM-YYYY date path
    expect(url).toMatch(/&iso8601=true$/); // times carry their UTC offset
    // Each prayer's instant comes from that offset, which is kept with it.
    expect(h.store.schedule.prayers.every((p) => Number.isInteger(p.offsetMin))).toBe(true);
    expect(Number.isInteger(h.store.schedule.sunrise.offsetMin)).toBe(true);
  });

  it('does not overwrite settings/paused that already exist', async () => {
    const custom = { ...DEFAULTS, city: 'London', country: 'United Kingdom', state: '' };
    const { h } = await loadBackground({ storage: { settings: custom, paused: { active: true, prayer: 'Asr' } } });
    await h.fireInstalled();
    await flush();
    expect(h.store.settings.city).toBe('London');
    expect(h.store.paused.active).toBe(true); // mid-Adhan reload keeps the pause
  });

  it('survives a failed initial schedule fetch (still seeds + arms tick)', async () => {
    const { h } = await loadBackground({ fetchRoutes: [['api.aladhan.com', { status: 503 }]] });
    await h.fireInstalled();
    await flush();
    expect(h.store.settings).toEqual(DEFAULTS);
    expect(h.store.schedule).toBeUndefined();
    expect(h.alarms.has(ALARM_TICK)).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('rejects a malformed Aladhan body (missing timings)', async () => {
    const { h } = await loadBackground({ fetchRoutes: [['api.aladhan.com', { code: 200, data: {} }]] });
    await h.fireInstalled();
    await flush();
    expect(h.store.schedule).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe('handlePrayerFire', () => {
  it('on a fresh fire: pauses tabs, notifies, badges, arms auto-resume, advances next', async () => {
    const now = Date.now();
    const schedule = scheduleAround(now);
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, lang: 'en' },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();

    expect(h.store.paused).toMatchObject({ active: true, prayer: 'Dhuhr', focus: true });
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].options.title).toContain('Dhuhr');
    expect(h.notifications[0].options.buttons).toHaveLength(2);
    const prayerNow = h.broadcasts.filter((b) => b.message.type === 'PRAYER_NOW');
    expect(prayerNow.map((b) => b.tabId).sort()).toEqual([1, 2]);
    expect(h.badge.text).toBe('❚❚');
    expect(h.alarms.has(ALARM_RESUME)).toBe(true);
    expect(h.store.nextPrayer.name).toBe('Asr'); // advanced past Dhuhr
  });

  it("words the notification in the browser's language when none is saved, its time kept in order in Arabic", async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      uiLang: 'ar-EG',
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 } },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    const { title, message } = h.notifications[0].options;
    expect(title).toContain('الظهر');
    // Isolated, "(01:05 PM)" stays one left-to-right run: not "(PM 01:05)".
    expect(message).toContain('(\u206601:05 PM\u2069)');
  });

  it('on Firefox: retries a plain toast without buttons, and still counts the alert', async () => {
    const now = Date.now();
    const schedule = scheduleAround(now);
    const { h } = await loadBackground({
      firefox: true, // notifications.create throws on the Chrome-only `buttons`
      storage: { settings: DEFAULTS, schedule, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, lang: 'en' },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();

    // The buttons variant was rejected; the retry shows a plain toast (no buttons).
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].options.title).toContain('Dhuhr');
    expect(h.notifications[0].options.buttons).toBeUndefined();
    expect(h.notifications[0].options.priority).toBeUndefined();
    // And the Alerts counter still increments despite the buttons-throw.
    expect(h.store.usage.totals.notifications).toBe(1);
    // The rest of the prayer flow is unaffected.
    expect(h.store.paused).toMatchObject({ active: true, prayer: 'Dhuhr' });
    expect(h.store.nextPrayer.name).toBe('Asr');
  });

  it('plays chime via offscreen document when adhanChime is true', async () => {
    const now = Date.now();
    const schedule = scheduleAround(now);
    const { h } = await loadBackground({
      storage: { settings: { ...DEFAULTS, adhanChime: true }, schedule, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, lang: 'en' },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();

    expect(h.offscreenDoc.url).toMatch(/^offscreen\.html\?play=audio%2Fchime\.mp3/);
    expect(h.offscreenDoc.reasons).toEqual(['AUDIO_PLAYBACK']);

    // When chime completes, background closes offscreen document
    await h.sendRuntimeMessage({ type: 'CHIME_FINISHED' });
    expect(h.offscreenDoc).toBeNull();
  });

  it('skips chime when adhanChime is false', async () => {
    const now = Date.now();
    const schedule = scheduleAround(now);
    const { h } = await loadBackground({
      storage: { settings: { ...DEFAULTS, adhanChime: false }, schedule, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, lang: 'en' },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();

    expect(h.offscreenDoc).toBeNull();
    const chimeSent = h.sent.filter((s) => s && s.type === 'PLAY_CHIME');
    expect(chimeSent).toHaveLength(0);
  });

  it('treats a fire long past prayer time as missed (device slept), without pausing', async () => {
    const now = Date.now();
    const schedule = scheduleAround(now);
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule, paused: { active: false }, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 100000 } },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();

    expect(h.store.paused).toEqual({ active: false });
    expect(h.notifications).toHaveLength(0);
    expect(h.broadcasts).toHaveLength(0);
    expect(h.store.nextPrayer.name).toBe('Asr'); // jumped forward, no catch-up burst
    expect(h.alarms.has(ALARM_RESUME)).toBe(false);
  });

  it('still fires a test Adhan even though its scheduled time has "passed"', async () => {
    const now = Date.now();
    const schedule = scheduleAround(now);
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule, nextPrayer: { name: 'Test', time: '1:00 PM', ts: now - 100000, test: true }, lang: 'en' },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.paused.active).toBe(true);
  });

  it('does nothing when the caster is disabled', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: { ...DEFAULTS, enabled: false }, schedule: scheduleAround(now), paused: { active: false }, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 } },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.paused).toEqual({ active: false });
  });

  it('ignores a premature/duplicate fire for an already-advanced (future) prayer', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: {
        settings: DEFAULTS,
        schedule: scheduleAround(now),
        // A prior fire (or the content fallback) already paused Dhuhr and advanced
        // nextPrayer to Asr, whose time is still hours away.
        paused: { active: true, prayer: 'Dhuhr', time: '01:05 PM', since: now, focus: true },
        nextPrayer: { name: 'Asr', time: '04:56 PM', ts: now + 3 * 3600e3 },
        lang: 'en',
      },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.notifications).toHaveLength(0); // no wrong-prayer notification
    expect(h.broadcasts).toHaveLength(0); // no re-broadcast
    expect(h.store.paused.prayer).toBe('Dhuhr'); // pause state not clobbered to Asr
    expect(h.store.paused.active).toBe(true);
    expect(h.store.nextPrayer.name).toBe('Asr'); // nextPrayer not re-advanced
    expect(h.alarms.has(ALARM_RESUME)).toBe(false); // no fresh auto-resume armed
    expect(h.store.usage).toBeUndefined(); // and nothing counted
  });
});

describe('handleFallbackPause (content-script safety net)', () => {
  it('records the pause, broadcasts, arms resume, and advances next', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 } },
    });
    await h.sendRuntimeMessage({ type: 'PRAYER_FALLBACK', prayer: 'Dhuhr', time: '01:05 PM', focus: true });
    await flush();
    expect(h.store.paused).toMatchObject({ active: true, prayer: 'Dhuhr', focus: true });
    expect(h.alarms.has(ALARM_RESUME)).toBe(true);
    expect(h.store.nextPrayer.name).toBe('Asr');
  });

  it('is a no-op when a pause is already active (alarm path owns it)', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), paused: { active: true, prayer: 'Dhuhr' }, nextPrayer: { name: 'Asr', ts: now + 3600e3 } },
    });
    await h.sendRuntimeMessage({ type: 'PRAYER_FALLBACK', prayer: 'Dhuhr', time: '01:05 PM' });
    await flush();
    expect(h.broadcasts).toHaveLength(0);
    expect(h.alarms.has(ALARM_RESUME)).toBe(false);
  });
});

describe('auto-resume + reconcile', () => {
  it('handleAutoResume clears the pause, broadcasts RESUME, clears the badge', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS, paused: { active: true, prayer: 'Asr', since: Date.now() } } });
    await h.fireAlarm(ALARM_RESUME);
    await flush();
    expect(h.store.paused).toEqual({ active: false });
    expect(h.broadcasts.every((b) => b.message.type === 'RESUME')).toBe(true);
    expect(h.broadcasts).toHaveLength(2);
    expect(h.badge.text).toBe('');
  });

  it('reconcile (onStartup) re-arms auto-resume for the time still left', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), paused: { active: true, prayer: 'Asr', since: now - 60000 } },
    });
    await h.fireStartup();
    await flush();
    expect(h.alarms.has(ALARM_RESUME)).toBe(true); // 5min window, only 1min elapsed
    expect(h.store.paused.active).toBe(true);
    expect(h.badge.text).toBe('❚❚');
  });

  it('reconcile resumes immediately when the auto-resume window already elapsed', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), paused: { active: true, prayer: 'Asr', since: now - 10 * 60000 } },
    });
    await h.fireStartup();
    await flush();
    expect(h.store.paused).toEqual({ active: false });
  });
});

describe('broadcast inject-then-retry', () => {
  it('injects the content script into a tab that has none, then delivers', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, lang: 'en' },
    });
    h.deadTabs.add(2); // tab 2 has no live content script yet
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.injected).toContain(2); // re-injected
    // After injection the retry send lands, so tab 2 still gets PRAYER_NOW.
    expect(h.broadcasts.some((b) => b.tabId === 2 && b.message.type === 'PRAYER_NOW')).toBe(true);
  });
});

describe('armAlarms', () => {
  it('does not arm a prayer alarm while disabled, but keeps the heartbeat tick', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: { ...DEFAULTS, enabled: false }, schedule: scheduleAround(now), nextPrayer: { name: 'Asr', ts: now + 3600e3 }, paused: { active: false } },
    });
    await h.fireStartup();
    await flush();
    expect(h.alarms.has(ALARM_PRAYER)).toBe(false);
    expect(h.alarms.has(ALARM_TICK)).toBe(true);
  });
});

describe('notifications + command', () => {
  it('clicking the notification opens the popup', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS } });
    await h.clickNotif('adhan-x');
    await flush();
    expect(h.popupOpened).toBe(1);
  });

  it('notification buttons map to Focus (0) and Resume (1)', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS, paused: { active: true, prayer: 'Asr', time: '4:56 PM', since: Date.now(), focus: false } } });
    await h.clickNotifButton('id', 0);
    await flush();
    expect(h.broadcasts.some((b) => b.message.type === 'FOCUS_ON')).toBe(true);

    await h.clickNotifButton('id', 1);
    await flush();
    expect(h.store.paused).toEqual({ active: false });
    expect(h.broadcasts.some((b) => b.message.type === 'RESUME')).toBe(true);
  });

  it('registers the button listener only where notification buttons exist', async () => {
    const chromium = (await loadBackground({ storage: { settings: DEFAULTS } })).h;
    expect(chromium.notifButtonClicked._fns).toHaveLength(1);

    // Gecko's onButtonClicked is a stub that warns "unimplemented" on addListener,
    // so the Firefox build must not call it; a notification click still works.
    const firefox = (await loadBackground({ firefox: true, storage: { settings: DEFAULTS } })).h;
    expect(firefox.notifButtonClicked._fns).toHaveLength(0);
    expect(firefox.notifClicked._fns).toHaveLength(1);
  });

  it('the toggle-focus command flips focus on/off', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS, paused: { active: true, prayer: 'Asr', time: '4:56 PM', since: Date.now(), focus: false } } });
    await h.fireCommand('toggle-focus');
    await flush();
    expect(h.store.paused.focus).toBe(true);
    expect(h.broadcasts.some((b) => b.message.type === 'FOCUS_ON')).toBe(true);

    await h.fireCommand('toggle-focus');
    await flush();
    expect(h.store.paused.focus).toBe(false);
  });
});

describe('message router', () => {
  it('GET_STATE returns the merged settings + schedule + paused', async () => {
    const now = Date.now();
    const { h } = await loadBackground({ storage: { schedule: scheduleAround(now), paused: { active: false } } });
    const state = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(state.settings).toEqual(DEFAULTS); // defaults applied when none stored
    expect(state.schedule.tz).toBe('America/Los_Angeles');
  });

  it('GET_STATE refetches when the stored day has rolled over (location tz)', async () => {
    const now = Date.now();
    const stale = { ...scheduleAround(now), date: ymdInTz('America/Los_Angeles', new Date(now - 24 * 3600e3)) };
    const { h, fetch } = await loadBackground({ storage: { settings: DEFAULTS, schedule: stale } });
    const before = fetch.calls.filter((u) => u.includes('aladhan')).length;
    await h.sendRuntimeMessage({ type: 'GET_STATE' });
    await flush();
    expect(fetch.calls.filter((u) => u.includes('aladhan')).length).toBeGreaterThan(before); // refetched the new day
    expect(h.store.schedule.date).toBe(ymdInTz('America/Los_Angeles')); // now today's (location) date
  });

  it('GET_STATE recomputes nextPrayer without refetching when the day is current', async () => {
    const now = Date.now();
    const { h, fetch } = await loadBackground({ storage: { settings: DEFAULTS, schedule: scheduleAround(now) } });
    const before = fetch.calls.filter((u) => u.includes('aladhan')).length;
    await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(fetch.calls.filter((u) => u.includes('aladhan')).length).toBe(before); // no refetch
    expect(h.store.nextPrayer).toBeTruthy();
  });

  it('GET_I18N resolves direction from the saved language (Arabic → rtl)', async () => {
    const { h } = await loadBackground({ storage: { lang: 'ar' } });
    const res = await h.sendRuntimeMessage({ type: 'GET_I18N' });
    expect(res.lang).toBe('ar');
    expect(res.dir).toBe('rtl');
    expect(res.messages.prayer_Fajr).toBeTruthy();
  });

  it('SAVE_SETTINGS merges, refetches for the new location, and re-arms', async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: DEFAULTS } });
    const res = await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { city: 'London', country: 'United Kingdom', state: '' } });
    await flush();
    expect(res).toEqual({ ok: true });
    expect(h.store.settings.city).toBe('London');
    expect(fetch.calls.some((u) => u.includes('city=London'))).toBe(true);
    expect(h.alarms.has(ALARM_TICK)).toBe(true);
  });

  it('SAVE_SETTINGS forwards a custom calculation method + Asr school to Aladhan', async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: DEFAULTS } });
    await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { method: 3, school: 1 } });
    await flush();
    expect(h.store.settings.method).toBe(3);
    expect(h.store.settings.school).toBe(1);
    const url = fetch.calls.find((u) => u.includes('aladhan') && u.includes('method=3'));
    expect(url).toContain('school=1');
  });

  it('SAVE_SETTINGS reports the error (and still arms) when the refetch fails', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS }, fetchRoutes: [['api.aladhan.com', { status: 500 }]] });
    const res = await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { city: 'Nowhere' } });
    await flush();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/500/);
    expect(h.store.settings.city).toBe('Nowhere'); // settings still persisted
  });

  it('REFRESH re-fetches and reports ok / error', async () => {
    const ok = await loadBackground({ storage: { settings: DEFAULTS } });
    expect(await ok.h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });

    const bad = await loadBackground({ storage: { settings: DEFAULTS }, fetchRoutes: [['api.aladhan.com', { status: 500 }]] });
    const res = await bad.h.sendRuntimeMessage({ type: 'REFRESH' });
    expect(res.ok).toBe(false);
  });

  it('RESUME_NOW / FOCUS_NOW act on the active pause', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS, paused: { active: true, prayer: 'Asr', time: '4:56 PM', since: Date.now(), focus: false } } });
    expect(await h.sendRuntimeMessage({ type: 'FOCUS_NOW' })).toEqual({ ok: true });
    expect(h.store.paused.focus).toBe(true);
    expect(await h.sendRuntimeMessage({ type: 'RESUME_NOW' })).toEqual({ ok: true });
    expect(h.store.paused).toEqual({ active: false });
  });

  it('RESUME_NOW is refused while strictFocus screen freeze is active', async () => {
    const { h } = await loadBackground({
      storage: {
        settings: { ...DEFAULTS, strictFocus: true },
        paused: { active: true, prayer: 'Asr', time: '4:56 PM', since: Date.now(), focus: true },
      },
    });
    const res = await h.sendRuntimeMessage({ type: 'RESUME_NOW' });
    expect(res).toEqual({ ok: false, error: 'strict_focus_locked' });
    expect(h.store.paused.active).toBe(true);
  });

  it('SAVE_SETTINGS prevents turning strictFocus or focusMode OFF during an active prayer freeze', async () => {
    const { h } = await loadBackground({
      storage: {
        settings: { ...DEFAULTS, strictFocus: true, focusMode: true },
        paused: { active: true, prayer: 'Asr', time: '4:56 PM', since: Date.now(), focus: true },
      },
    });
    await h.sendRuntimeMessage({
      type: 'SAVE_SETTINGS',
      settings: { strictFocus: false, focusMode: false },
    });
    await flush();
    expect(h.store.settings.strictFocus).toBe(true);
    expect(h.store.settings.focusMode).toBe(true);
  });

  it('an unknown message is answered, not dropped', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS } });
    expect(await h.sendRuntimeMessage({ type: 'NOPE' })).toEqual({ ok: false, error: 'unknown message' });
  });
});

describe('TEST_ADHAN dev gate', () => {
  // The gate is now the compile-time DEV flag from lib/buildinfo.js (DEV=true in
  // source). The DEV=false store-build refusal is covered behaviorally in
  // tests/devgate.test.js (which mocks the flag off), and the guarantee that
  // packed builds ship DEV=false is in tests/pack.test.js.
  it('schedules a simulated Adhan in dev builds (source DEV=true)', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS } });
    const res = await h.sendRuntimeMessage({ type: 'TEST_ADHAN', seconds: 30 });
    expect(res).toEqual({ ok: true });
    expect(h.store.nextPrayer.test).toBe(true);
    expect(h.alarms.has(ALARM_PRAYER)).toBe(true);
  });
});

// The welcome page's and the popup guide's "Test prayer pause (10s)". It was always
// "Maghrib" at the stored schedule's clock — before setup is done the install
// default's (Sunnyvale), so a user who picked London read "Maghrib 02:39 AM".
describe('the pause demo (TEST_PAUSE_DEMO)', () => {
  const NOW = Date.parse('2026-10-22T14:30:00Z');
  const STORED_NEXT = { name: 'Asr', time: '04:56 PM', ts: NOW + 3 * 3600e3 };
  const demo = (h, msg = {}) => h.sendRuntimeMessage({ type: 'TEST_PAUSE_DEMO', seconds: 10, ...msg });
  const sentOf = (h, type) => h.broadcasts.map((b) => b.message).filter((m) => m.type === type);
  const load = (storage = {}) => loadBackground({ storage: { settings: DEFAULTS, schedule: scheduleAround(NOW), nextPrayer: STORED_NEXT, ...storage } });

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['Intl', 'nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask'] });
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('names the prayer and time the page sends in every tab, as a real fire would, then resumes them', async () => {
    const { h } = await load();
    expect(await demo(h, { prayer: 'Isha', time: '07:52 PM' })).toEqual({ ok: true, prayer: 'Isha', time: '07:52 PM' });
    expect(sentOf(h, 'PRAYER_NOW')).toEqual([1, 2].map(() => ({ type: 'PRAYER_NOW', prayer: 'Isha', time: '07:52 PM', focus: true, since: NOW, until: NOW + 10000, isDemo: true })));
    expect(h.store.paused).toBeUndefined(); // shown, not recorded as a pause
    await jest.advanceTimersByTimeAsync(9999);
    expect(sentOf(h, 'RESUME')).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(sentOf(h, 'RESUME')).toEqual([1, 2].map(() => ({ type: 'RESUME', isDemo: true })));
  });

  it("the welcome page's Resume (or Esc) resumes the tabs at once", async () => {
    const { h } = await load();
    await demo(h, { prayer: 'Isha', time: '07:52 PM' });
    expect(await h.sendRuntimeMessage({ type: 'RESUME_DEMO' })).toEqual({ ok: true });
    expect(sentOf(h, 'RESUME')).toEqual([1, 2].map(() => ({ type: 'RESUME', isDemo: true })));
  });

  // The popup guide runs it from Settings at any time. Mid-prayer, its RESUME ended
  // the real pause in every tab 10 s later, Strict Focus or not, while storage still
  // had it on.
  it('during a real prayer pause (Strict Focus too) refuses, and leaves every tab to it', async () => {
    const realPause = { active: true, prayer: 'Dhuhr', time: '01:05 PM', focus: true, since: NOW - 60e3 };
    const { h } = await load({ settings: { ...DEFAULTS, strictFocus: true }, paused: realPause });
    expect(await h.sendRuntimeMessage({ type: 'RESUME_NOW' })).toEqual({ ok: false, error: 'strict_focus_locked' });
    expect(await demo(h, { prayer: 'Isha', time: '07:52 PM' })).toEqual({ ok: false, error: 'prayer_in_progress' });
    expect(await h.sendRuntimeMessage({ type: 'RESUME_DEMO' })).toEqual({ ok: false, error: 'prayer_in_progress' });
    await jest.advanceTimersByTimeAsync(60e3);
    expect(sentOf(h, 'PRAYER_NOW')).toEqual([]);
    expect(sentOf(h, 'RESUME')).toEqual([]);
    expect(h.offscreenDoc ? h.offscreenDoc.url : null).toBe(null); // no chime either
    expect(h.store.paused).toEqual(realPause);
  });

  // The popup's Test stays clickable while a demo runs: each demo's timer used to
  // send RESUME, so the first one ended the second 4 s in.
  it('a demo started during another runs its full 10 s: the earlier timer does not end it', async () => {
    const { h } = await load();
    await demo(h, { prayer: 'Isha', time: '07:52 PM' });
    await jest.advanceTimersByTimeAsync(6000);
    await demo(h, { prayer: 'Isha', time: '07:52 PM' });
    expect(sentOf(h, 'PRAYER_NOW').at(-1)).toMatchObject({ since: NOW + 6000, until: NOW + 16000 });
    await jest.advanceTimersByTimeAsync(4000); // the first demo's end
    expect(sentOf(h, 'RESUME')).toEqual([]);
    await jest.advanceTimersByTimeAsync(6000); // the second's
    expect(sentOf(h, 'RESUME')).toEqual([1, 2].map(() => ({ type: 'RESUME', isDemo: true })));
  });

  it("a prayer that fires mid-demo keeps the tabs: the demo's RESUME is not sent", async () => {
    const { h } = await load();
    await demo(h, { prayer: 'Isha', time: '07:52 PM' });
    // A tab's fallback (or the alarm) starts the real pause 3 s in.
    await jest.advanceTimersByTimeAsync(3000);
    await h.sendRuntimeMessage({ type: 'PRAYER_FALLBACK', prayer: 'Asr', time: '04:56 PM', focus: true });
    expect(h.store.paused).toMatchObject({ active: true, prayer: 'Asr' });
    await jest.advanceTimersByTimeAsync(7000);
    expect(sentOf(h, 'RESUME')).toEqual([]);
    expect(h.store.paused).toMatchObject({ active: true, prayer: 'Asr' });
  });

  it("with no label of the page's own, shows the stored next prayer, as the tabs' real fire will", async () => {
    const { h } = await load();
    expect(await demo(h)).toEqual({ ok: true, prayer: 'Asr', time: '04:56 PM' });
    expect(sentOf(h, 'PRAYER_NOW').map((m) => [m.prayer, m.time])).toEqual([['Asr', '04:56 PM'], ['Asr', '04:56 PM']]);
  });

  it.each([
    ['a name not one of the five', { prayer: 'Tahajjud', time: '07:52 PM' }],
    ['markup for a name', { prayer: '<img src=x onerror=alert(1)>', time: '07:52 PM' }],
    ['a prayer with no time', { prayer: 'Isha' }],
    ['a time that is not text', { prayer: 'Isha', time: 1952 }],
    ['an empty time', { prayer: 'Isha', time: '  ' }],
    ['a time longer than a clock', { prayer: 'Isha', time: '07:52 PM'.padEnd(40, '!') }],
  ])('refuses %s, and shows the stored next prayer instead', async (_label, msg) => {
    const { h } = await load();
    expect(await demo(h, msg)).toEqual({ ok: true, prayer: 'Asr', time: '04:56 PM' });
    expect(sentOf(h, 'PRAYER_NOW').every((m) => m.prayer === 'Asr' && m.time === '04:56 PM')).toBe(true);
  });

  it("passes over a dev test fire's stored next prayer, for the location's clock now", async () => {
    const { h } = await load({ nextPrayer: { name: 'Asr', time: '10:30 AM', ts: NOW + 30e3, test: true } });
    // The stored schedule is America/Los_Angeles's: 14:30Z is 07:30 there.
    expect(await demo(h)).toEqual({ ok: true, prayer: 'Maghrib', time: '07:30 AM' });
  });

  it.each([
    ['the page asks for it, though off in Settings', false, true, true],
    ['the page turned it off, though on in Settings', true, false, false],
    ['as saved, when the page does not say (on)', true, undefined, true],
    ['as saved, when the page does not say (off)', false, undefined, false],
  ])('plays the chime once, in the worker: %s', async (_label, saved, chime, plays) => {
    const { h } = await load({ settings: { ...DEFAULTS, adhanChime: saved } });
    await demo(h, { prayer: 'Isha', time: '07:52 PM', ...(chime === undefined ? {} : { chime }) });
    expect(h.offscreenDoc ? h.offscreenDoc.url : null).toEqual(plays ? expect.stringMatching(/^offscreen\.html\?play=audio%2Fchime\.mp3/) : null);
  });
});

describe('prayer tracking', () => {
  it('onInstalled stamps installedAt once, never overwriting an existing one', async () => {
    const fresh = await loadBackground();
    await fresh.h.fireInstalled();
    await flush();
    expect(typeof fresh.h.store.installedAt).toBe('number');

    const prior = 1_700_000_000_000;
    const again = await loadBackground({ storage: { installedAt: prior } });
    await again.h.fireInstalled();
    await flush();
    expect(again.h.store.installedAt).toBe(prior);
  });

  it('GET_STATE exposes prayerLog + installedAt (defaulting when absent)', async () => {
    const withData = await loadBackground({ storage: { prayerLog: { '2026-06-04': { Fajr: true } }, installedAt: 123 } });
    const state = await withData.h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(state.prayerLog).toEqual({ '2026-06-04': { Fajr: true } });
    expect(state.installedAt).toBe(123);

    const empty = await loadBackground({ storage: {} });
    const s2 = await empty.h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(s2.prayerLog).toEqual({});
    expect(s2.installedAt).toBeNull();
  });

  it('TOGGLE_PRAYER marks, accumulates, toggles off, and drops emptied days', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS } });
    const r1 = await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-04', prayer: 'Asr' });
    expect(r1.ok).toBe(true);
    expect(h.store.prayerLog['2026-06-04']).toEqual({ Asr: true });

    await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-04', prayer: 'Fajr' });
    expect(h.store.prayerLog['2026-06-04']).toEqual({ Asr: true, Fajr: true });

    await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-04', prayer: 'Asr' });
    expect(h.store.prayerLog['2026-06-04']).toEqual({ Fajr: true });

    const r4 = await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-04', prayer: 'Fajr' });
    expect(r4.prayerLog['2026-06-04']).toBeUndefined(); // emptied day removed
  });

  it('TOGGLE_PRAYER rejects an unknown prayer without touching storage', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS } });
    const res = await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-04', prayer: 'Brunch' });
    expect(res).toEqual({ ok: false, error: 'bad prayer' });
    expect(h.store.prayerLog).toBeUndefined();
  });

  it('TOGGLE_PRAYER rejects marking future dates or upcoming prayers on today', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: {
        settings: DEFAULTS,
        schedule: {
          date: '2026-06-04',
          prayers: [
            { name: 'Fajr', time: '04:27 AM', ts: now - 3600e3 },
            { name: 'Dhuhr', time: '01:05 PM', ts: now + 3600e3 },
          ],
        },
      },
    });

    // 1. Future date rejected
    const rFutureDate = await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-05', prayer: 'Fajr' });
    expect(rFutureDate).toEqual({ ok: false, error: 'cannot mark future prayer' });

    // 2. Upcoming prayer today rejected
    const rFuturePrayer = await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-04', prayer: 'Dhuhr' });
    expect(rFuturePrayer).toEqual({ ok: false, error: 'prayer time has not passed yet' });

    // 3. Past prayer today allowed
    const rPastPrayer = await h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-04', prayer: 'Fajr' });
    expect(rPastPrayer.ok).toBe(true);
    expect(h.store.prayerLog['2026-06-04']).toEqual({ Fajr: true });
  });
});

describe('usage counters (local-only)', () => {
  it('a fresh fire bumps pauses + notifications; auto-resume bumps resumes', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, lang: 'en' },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.usage.totals.pauses).toBe(1);
    expect(h.store.usage.totals.notifications).toBe(1);

    await h.fireAlarm(ALARM_RESUME);
    await flush();
    expect(h.store.usage.totals.resumes).toBe(1);
    // The same day's per-day bucket accumulates each event (keyed by local date).
    const day = Object.values(h.store.usage.perDay)[0];
    expect(day).toMatchObject({ pauses: 1, notifications: 1, resumes: 1 });
  });

  it('counts a pause once when the alarm AND the content fallback fire for one prayer', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, paused: { active: false }, lang: 'en' },
    });
    // Both paths handle the same prayer; whichever writes paused second is a
    // true->true edge, so the transition listener counts the pause exactly once.
    await Promise.all([
      h.fireAlarm(ALARM_PRAYER),
      h.sendRuntimeMessage({ type: 'PRAYER_FALLBACK', prayer: 'Dhuhr', time: '01:05 PM', focus: true }),
    ]);
    await flush();
    expect(h.store.usage.totals.pauses).toBe(1);
  });

  it('does not re-count a pause on a duplicate/delayed fire while already paused', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, lang: 'en' },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.usage.totals.pauses).toBe(1);
    // A second fire arrives while the pause is still active (true->true edge) → no new pause.
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.usage.totals.pauses).toBe(1);
  });

  it('a missed (stale) fire records nothing', async () => {
    const now = Date.now();
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule: scheduleAround(now), paused: { active: false }, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 100000 } },
    });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.usage).toBeUndefined();
  });

  it('FOCUS_NOW bumps focusUsed', async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS, paused: { active: true, prayer: 'Asr', time: '4:56 PM', since: Date.now(), focus: false } } });
    await h.sendRuntimeMessage({ type: 'FOCUS_NOW' });
    await flush();
    expect(h.store.usage.totals.focusUsed).toBe(1);
  });

  it('GET_STATE exposes usage (null when absent)', async () => {
    const { h } = await loadBackground({ storage: {} });
    const s = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(s.usage).toBeNull();
  });
});

describe('toolbar icon badge countdown', () => {
  it('arms ALARM_BADGE and sets countdown badge and tooltip when enabled', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[2] = { name: 'Asr', time: '04:56 PM', ts: now + 45 * 60 * 1000 };
    const { h } = await loadBackground({
      storage: {
        settings: DEFAULTS,
        schedule: sched,
        nextPrayer: sched.prayers[2],
        paused: { active: false },
      },
    });
    await h.fireStartup();
    await flush();
    expect(h.alarms.has(ALARM_BADGE)).toBe(true);
    expect(h.badge.text).toBe('45m');
    expect(h.badge.color).toBe('#d97706'); // Asr is Amber
    expect(h.title).toBe('Next: Asr in 45m (04:56 PM)');
  });

  it('sets Crimson badge color (#be123c) when next prayer is Maghrib', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[2].ts = now - 1000; // Asr in the past
    sched.prayers[3] = { name: 'Maghrib', time: '08:17 PM', ts: now + 50 * 60 * 1000 };
    const { h } = await loadBackground({
      storage: {
        settings: DEFAULTS,
        schedule: sched,
        nextPrayer: sched.prayers[3],
        paused: { active: false },
      },
    });
    await h.fireStartup();
    await flush();
    expect(h.badge.text).toBe('50m');
    expect(h.badge.color).toBe('#be123c'); // Maghrib is Crimson
    expect(h.title).toBe('Next: Maghrib in 50m (08:17 PM)');
  });

  it('sets Yellow badge color (#eab308) and high-contrast text color when next prayer is Dhuhr', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[0].ts = now - 1000; // Fajr in the past
    sched.prayers[1] = { name: 'Dhuhr', time: '01:05 PM', ts: now + 35 * 60 * 1000 };
    const { h } = await loadBackground({
      storage: {
        settings: DEFAULTS,
        schedule: sched,
        nextPrayer: sched.prayers[1],
        paused: { active: false },
      },
    });
    await h.fireStartup();
    await flush();
    expect(h.badge.text).toBe('35m');
    expect(h.badge.color).toBe('#eab308'); // Dhuhr is Yellow
    expect(h.badge.textColor).toBe('#000000'); // Black text on yellow background
    expect(h.title).toBe('Next: Dhuhr in 35m (01:05 PM)');
  });

  it('ALARM_BADGE alarm tick updates badge countdown', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[2] = { name: 'Asr', time: '04:56 PM', ts: now + 15 * 60 * 1000 };
    const { h } = await loadBackground({
      storage: {
        settings: DEFAULTS,
        schedule: sched,
        nextPrayer: sched.prayers[2],
        paused: { active: false },
      },
    });
    await h.fireStartup();
    await flush();
    expect(h.badge.text).toBe('15m');
    await h.fireAlarm(ALARM_BADGE);
    await flush();
    expect(h.badge.text).toBe('15m');
  });

  it('clears badge and resets title when badgeCountdown is disabled', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[2] = { name: 'Asr', time: '04:56 PM', ts: now + 45 * 60 * 1000 };
    const { h } = await loadBackground({
      storage: {
        settings: { ...DEFAULTS, badgeCountdown: false },
        schedule: sched,
        nextPrayer: sched.prayers[2],
        paused: { active: false },
      },
    });
    await h.fireStartup();
    await flush();
    expect(h.alarms.has(ALARM_BADGE)).toBe(false);
    expect(h.badge.text).toBe('');
    expect(h.title).toBe('Adhan Focus — Muslim Prayer Times');
  });

  it('manual timer mode holds off countdown until within configured hours', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[2].ts = now - 1000; // Asr in the past
    // Maghrib is 3 hours away; manual limit is 2 hours
    sched.prayers[3] = { name: 'Maghrib', time: '08:17 PM', ts: now + 3 * 3600 * 1000 };
    const { h } = await loadBackground({
      storage: {
        settings: { ...DEFAULTS, badgeMode: 'manual', badgeManualHours: 2 },
        schedule: sched,
        nextPrayer: sched.prayers[3],
        paused: { active: false },
      },
    });
    await h.fireStartup();
    await flush();
    // Beyond 2 hours: badge text is suppressed (blank)
    expect(h.badge.text).toBe('');
    // Hover tooltip still shows next prayer and full countdown
    expect(h.title).toBe('Next: Maghrib in 3h (08:17 PM)');

    // Now advance next prayer to within 2 hours (1h 30m)
    sched.prayers[3].ts = now + 90 * 60 * 1000;
    await chrome.storage.local.set({ nextPrayer: sched.prayers[3] });
    await h.fireAlarm(ALARM_BADGE);
    await flush();
    expect(h.badge.text).toBe('1h');
    expect(h.badge.color).toBe('#be123c'); // Crimson
  });

  it('switches to pause badge on prayer fire, then to next prayer countdown on resume', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    const { h } = await loadBackground({
      storage: {
        settings: DEFAULTS,
        schedule: sched,
        nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 },
        paused: { active: false },
      },
    });
    // Fire prayer
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.badge.text).toBe('❚❚');
    expect(h.title).toBe('Media paused for Dhuhr');

    // Resume
    await h.fireAlarm(ALARM_RESUME);
    await flush();
    expect(h.store.paused.active).toBe(false);
    // nextPrayer was advanced in handlePrayerFire to Asr (ts = now + 3h), so badge is now the countdown
    expect(h.badge.text).toBe('3h');
    expect(h.badge.color).toBe('#d97706'); // Asr is Amber
    expect(h.title).toBe('Next: Asr in 3h (04:56 PM)');
  });

  it('handles 5-hour Countdown window between consecutive prayers (Asr -> Maghrib and Maghrib -> Isha) with immediate rollover', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    // Asr fires now:
    // Maghrib is at 8:17 PM (delta = 3h 21m < 5 hours)
    // Isha is at 9:43 PM (delta from Maghrib = 1h 26m < 5 hours)
    sched.prayers[2] = { name: 'Asr', time: '04:56 PM', ts: now - 1000 };
    sched.prayers[3] = { name: 'Maghrib', time: '08:17 PM', ts: now + (3 * 3600 + 21 * 60) * 1000 };
    sched.prayers[4] = { name: 'Isha', time: '09:43 PM', ts: now + (4 * 3600 + 47 * 60) * 1000 };

    const { h } = await loadBackground({
      storage: {
        settings: { ...DEFAULTS, badgeMode: 'manual', badgeManualHours: 5 },
        schedule: sched,
        nextPrayer: sched.prayers[2],
        paused: { active: false },
      },
    });

    // 1. Asr fires: badge shows pause icon ❚❚, nextPrayer advances to Maghrib
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.badge.text).toBe('❚❚');
    expect(h.badge.color).toBe('#d97706'); // Asr Amber
    expect(h.title).toBe('Media paused for Asr');
    expect(h.store.nextPrayer.name).toBe('Maghrib');

    // 2. Asr concludes / auto-resumes:
    // Delta between Asr and Maghrib is 3h 21m, which is LESS than the 5h manual window.
    // Therefore, Maghrib countdown starts IMMEDIATELY without any hold-off gap!
    await h.fireAlarm(ALARM_RESUME);
    await flush();
    expect(h.store.paused.active).toBe(false);
    expect(h.badge.text).toBe('3h');
    expect(h.badge.color).toBe('#be123c'); // Maghrib Crimson
    expect(h.title).toBe('Next: Maghrib in 3h 21m (08:17 PM)');

    // 3. Maghrib time arrives (8:17 PM): Maghrib fires
    const maghribNow = now + (3 * 3600 + 21 * 60) * 1000;
    const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(maghribNow);
    try {
      sched.prayers[3].ts = maghribNow - 1000;
      await chrome.storage.local.set({ nextPrayer: sched.prayers[3] });
      await h.fireAlarm(ALARM_PRAYER);
      await flush();
      expect(h.badge.text).toBe('❚❚');
      expect(h.badge.color).toBe('#be123c'); // Maghrib Crimson
      expect(h.title).toBe('Media paused for Maghrib');
      expect(h.store.nextPrayer.name).toBe('Isha');

      // 4. Maghrib concludes / auto-resumes:
      // Delta between Maghrib (8:17 PM) and Isha (9:43 PM) is 1h 26m (< 5h).
      // Therefore, Isha countdown starts IMMEDIATELY with Night Indigo badge!
      await h.fireAlarm(ALARM_RESUME);
      await flush();
      expect(h.store.paused.active).toBe(false);
      expect(h.badge.text).toBe('1h');
      expect(h.badge.color).toBe('#4338ca'); // Isha Night Indigo
      expect(h.title).toBe('Next: Isha in 1h 26m (09:43 PM)');
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('Firefox profile interoperability: badge countdown and clean hover tooltip work without errors', async () => {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[2] = { name: 'Asr', time: '04:56 PM', ts: now + 45 * 60 * 1000 };
    const { h } = await loadBackground({
      firefox: true,
      storage: {
        settings: DEFAULTS,
        schedule: sched,
        nextPrayer: sched.prayers[2],
        paused: { active: false },
      },
    });
    await h.fireStartup();
    await flush();
    expect(h.alarms.has(ALARM_BADGE)).toBe(true);
    expect(h.badge.text).toBe('45m');
    expect(h.badge.color).toBe('#d97706');
    expect(h.title).toBe('Next: Asr in 45m (04:56 PM)');
  });
});

describe('toolbar tooltip in the UI language', () => {
  // The tooltip for Asr `ms` away, with `storage` (e.g. a saved lang) on top.
  async function tooltipFor(ms, { storage = {}, uiLang } = {}) {
    const now = Date.now();
    const sched = scheduleAround(now);
    sched.prayers[2] = { name: 'Asr', time: '04:56 PM', ts: now + ms };
    const loaded = await loadBackground({
      uiLang,
      storage: { settings: DEFAULTS, schedule: sched, nextPrayer: sched.prayers[2], paused: { active: false }, ...storage },
    });
    await loaded.h.fireStartup();
    await flush();
    return loaded;
  }
  // The clock is isolated left-to-right in Arabic and Urdu: "04:56 PM", not "PM 04:56".
  const LRI = '\u2066';
  const PDI = '\u2069';

  it.each([
    ['ar', 45 * 60e3, `الصلاة القادمة: العصر بعد 45 د (${LRI}04:56 PM${PDI})`],
    ['ar', 105 * 60e3, `الصلاة القادمة: العصر بعد 1 س 45 د (${LRI}04:56 PM${PDI})`],
    ['ar', 30e3, `الصلاة القادمة: العصر بعد أقل من دقيقة (${LRI}04:56 PM${PDI})`],
    ['ur', 105 * 60e3, `اگلی نماز: عصر 1 گھنٹے 45 منٹ میں (${LRI}04:56 PM${PDI})`],
    ['ur', 30e3, `اگلی نماز: عصر ایک منٹ سے کم میں (${LRI}04:56 PM${PDI})`],
    ['id', 2 * 3600e3, 'Salat berikutnya: Asar dalam 2 jam (04:56 PM)'],
    ['tr', 105 * 60e3, 'Sonraki namaz: İkindi 1 sa 45 dk içinde (04:56 PM)'],
    ['fr', 30e3, 'Prochaine prière : Asr dans <1 min (04:56 PM)'],
    ['en', 105 * 60e3, 'Next: Asr in 1h 45m (04:56 PM)'],
  ])('%s, %d ms before Asr', async (lang, ms, title) => {
    const { h } = await tooltipFor(ms, { storage: { lang } });
    expect(h.title).toBe(title);
  });

  it("follows the browser's language when none was chosen, as the popup does", async () => {
    const { h } = await tooltipFor(45 * 60e3, { uiLang: 'ar-EG' });
    expect(h.title).toBe(`الصلاة القادمة: العصر بعد 45 د (${LRI}04:56 PM${PDI})`);
  });

  it('keeps the badge compact in every language: it fits about 4 characters', async () => {
    for (const lang of ['ar', 'ur', 'fr']) {
      const { h } = await tooltipFor(45 * 60e3, { storage: { lang } });
      expect(h.badge.text).toBe('45m');
    }
  });

  it('words the paused tooltip in the UI language too, like the popup banner', async () => {
    const { h } = await tooltipFor(45 * 60e3, { storage: { lang: 'ar', paused: { active: true, prayer: 'Asr' } } });
    expect(h.badge.text).toBe('❚❚');
    expect(h.title).toBe('تم إيقاف الوسائط من أجل العصر');
  });

  it('re-words the tooltip as soon as the language is switched', async () => {
    const { h } = await tooltipFor(45 * 60e3);
    expect(h.title).toBe('Next: Asr in 45m (04:56 PM)');
    await chrome.storage.local.set({ lang: 'tr' });
    await flush();
    expect(h.title).toBe('Sonraki namaz: İkindi 45 dk içinde (04:56 PM)');
  });
});

describe('upgrade & historical data preservation', () => {
  it('preserves prayerLog, usage activity, installedAt, and custom settings upon extension upgrade', async () => {
    const historicalInstalledAt = 1_680_000_000_000;
    const historicalPrayerLog = {
      '2026-05-01': { Fajr: true, Dhuhr: true, Asr: true, Maghrib: true, Isha: true },
      '2026-05-02': { Fajr: true, Dhuhr: true },
      '2026-06-15': { Asr: true, Maghrib: true },
    };
    const historicalUsage = {
      totals: { pauses: 42, notifications: 38, resumes: 40 },
      perDay: {
        '2026-06-14': { pauses: 5, notifications: 5 },
        '2026-06-15': { pauses: 4, notifications: 4 },
      },
    };
    const userSettings = {
      ...DEFAULTS,
      city: 'Istanbul',
      country: 'Turkey',
      method: 13,
      school: 1,
      badgeMode: 'manual',
      badgeManualHours: 4,
    };

    // Simulate extension upgrading with pre-existing local storage
    const { h } = await loadBackground({
      storage: {
        settings: userSettings,
        installedAt: historicalInstalledAt,
        prayerLog: historicalPrayerLog,
        usage: historicalUsage,
        paused: { active: false },
      },
    });

    // Fire onInstalled as happens during a version update
    await h.fireInstalled({ reason: 'update', previousVersion: '2.0.3' });
    await flush();

    // 1. Verify installedAt is not overwritten with the upgrade timestamp
    expect(h.store.installedAt).toBe(historicalInstalledAt);

    // 2. Verify prayerLog is 100% intact across all past dates
    expect(h.store.prayerLog).toEqual(historicalPrayerLog);

    // 3. Verify usage counts and activity buckets are 100% intact
    expect(h.store.usage).toEqual(historicalUsage);

    // 4. Verify custom user settings are intact
    expect(h.store.settings.city).toBe('Istanbul');
    expect(h.store.settings.method).toBe(13);
    expect(h.store.settings.school).toBe(1);
    expect(h.store.settings.badgeManualHours).toBe(4);

    // 5. Verify GET_STATE returns the exact historical data
    const state = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(state.installedAt).toBe(historicalInstalledAt);
    expect(state.prayerLog).toEqual(historicalPrayerLog);
    expect(state.usage).toEqual(historicalUsage);
    expect(state.settings.city).toBe('Istanbul');

    // 6. Verify logging a new prayer continues seamlessly on top of historical data
    const res = await h.sendRuntimeMessage({
      type: 'TOGGLE_PRAYER',
      date: '2026-06-15',
      prayer: 'Isha',
    });
    expect(res.ok).toBe(true);
    expect(h.store.prayerLog['2026-06-15']).toEqual({ Asr: true, Maghrib: true, Isha: true });
    // Prior history still completely preserved
    expect(h.store.prayerLog['2026-05-01']).toEqual({ Fajr: true, Dhuhr: true, Asr: true, Maghrib: true, Isha: true });
  });
});


describe('pre-prayer revalidation (self-healing schedule)', () => {
  // 15:32 PDT on 2026-10-03 — exactly 45 min before a 16:17 Asr: the sampling
  // moment (T-45). Re-fetches are due in [T-45, T-30). Only Date is faked
  // (setImmediate stays real so flush() works): Date.now() / new Date() are frozen
  // at NOW until jest.setSystemTime.
  const TZ = 'America/Los_Angeles';
  const NOW = Date.parse('2026-10-03T22:32:00Z');
  const ASR = Date.parse('2026-10-03T23:17:00Z'); // 16:17 PDT
  const MIN = 60e3;
  const TIMINGS = { Fajr: '05:40', Sunrise: '07:05', Dhuhr: '12:50', Asr: '16:17', Sunset: '18:45', Maghrib: '18:45', Isha: '19:58' };
  // The daily request with today's (location) date pinned — the same request any
  // other client following the rule sends.
  const TODAY_URL =
    'https://api.aladhan.com/v1/timingsByCity/03-10-2026?city=Sunnyvale&country=United%20States&method=2&school=0&midnightMode=1&state=California&iso8601=true';

  // The schedule background.js would have stored from a morning fetch of `timings`.
  function morningSchedule(timings = TIMINGS, fetchedAt = NOW - 8 * 3600e3) {
    const base = new Date(NOW);
    const five = Object.fromEntries(PRAYER_ORDER.map((n) => [n, hhmmTo12h(timings[n])]));
    const sunrise = hhmmTo12h(timings.Sunrise);
    return {
      date: ymdInTz(TZ, base),
      prayers: buildPrayers(five, base, TZ),
      sunrise: { time: sunrise, ts: parseTimeToday(sunrise, base, TZ) },
      tz: TZ,
      fetchedAt,
    };
  }
  // Real Aladhan answers carry the day they are for; a re-fetch checks it.
  const DAY = { date: { gregorian: { date: '03-10-2026' } } };
  const payload = (overrides = {}, extra = {}) => aladhanPayload({ timings: { ...TIMINGS, ...overrides }, data: DAY, ...extra });
  const aladhan = (overrides = {}) => ['api.aladhan.com', () => payload(overrides)];
  // A route whose answer waits until release() — to overlap other work with a fetch.
  function gated(match, answer) {
    let release;
    const gate = new Promise((r) => (release = r));
    return { route: [match, async () => (await gate, answer())], release };
  }
  const aladhanCalls = (fetch) => fetch.calls.filter((u) => u.includes('api.aladhan.com'));
  const pick = (p) => ({ name: p.name, time: p.time, ts: p.ts });
  const at = (minutesBeforeAsr) => ASR - minutesBeforeAsr * MIN;

  function load({ schedule = morningSchedule(), timings, fetchRoutes, paused = { active: false }, nextPrayer, settings = DEFAULTS } = {}) {
    return loadBackground({
      storage: { settings, schedule, paused, nextPrayer: nextPrayer || pick(schedule.prayers[2]) },
      fetchRoutes: fetchRoutes || [aladhan(timings)],
    });
  }

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  // ---- the T-45 timer ----
  it('armAlarms arms a T-45 timer for the next prayer, and re-arms it for the following one', async () => {
    jest.setSystemTime(at(60)); // 15:17
    const schedule = morningSchedule();
    const { h, fetch } = await load({ schedule });
    await h.fireStartup();
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(0); // not due yet
    expect(h.alarms.get(ALARM_REVALIDATE)).toEqual({ when: at(45) });

    // Asr fires: the timer moves to Maghrib's T-45.
    jest.setSystemTime(ASR);
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.nextPrayer.name).toBe('Maghrib');
    expect(h.alarms.get(ALARM_REVALIDATE)).toEqual({ when: schedule.prayers[3].ts - 45 * MIN });
  });

  it('does not arm the T-45 timer once that moment passed, while disabled, or for a dev test fire', async () => {
    jest.setSystemTime(at(44));
    const late = await load({ schedule: morningSchedule(TIMINGS, NOW) });
    await late.h.fireStartup();
    await flush();
    expect(late.h.alarms.has(ALARM_REVALIDATE)).toBe(false);
    expect(late.h.alarms.has(ALARM_PRAYER)).toBe(true);

    jest.setSystemTime(at(60));
    const off = await load({ settings: { ...DEFAULTS, enabled: false } });
    await off.h.fireStartup();
    await flush();
    expect(off.h.alarms.has(ALARM_REVALIDATE)).toBe(false);

    const test = await load();
    await test.h.sendRuntimeMessage({ type: 'TEST_ADHAN', seconds: 30 });
    expect(test.h.store.nextPrayer.test).toBe(true);
    await test.h.fireAlarm(ALARM_BADGE);
    await flush();
    expect(test.h.alarms.has(ALARM_REVALIDATE)).toBe(false);
  });

  it('the T-45 timer re-fetches today and re-arms the prayer alarm when Asr moved by a minute', async () => {
    const schedule = morningSchedule();
    const oldAsr = schedule.prayers[2];
    const { h, fetch, chrome } = await load({ schedule, timings: { Asr: '16:16' } });
    // content.js follows nextPrayer through storage.onChanged — capture what it sees.
    const seen = [];
    chrome.storage.onChanged.addListener((c) => c.nextPrayer && seen.push(c.nextPrayer.newValue));

    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();

    expect(aladhanCalls(fetch)).toEqual([TODAY_URL]); // same request, today's date
    const asr = h.store.schedule.prayers[2];
    expect(asr.time).toBe('04:16 PM');
    expect(asr.ts).toBe(oldAsr.ts - MIN);
    expect(h.store.schedule).toMatchObject({ date: schedule.date, tz: TZ, fetchedAt: NOW });
    expect(h.store.nextPrayer).toEqual(pick(asr));
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(asr.ts); // re-armed for the new time
    expect(h.alarms.has(ALARM_REVALIDATE)).toBe(false); // the new T-45 (15:31) already passed
    expect(seen.at(-1)).toEqual(pick(asr));
    expect(warnSpy).not.toHaveBeenCalled();

    // Once per prayer: a later tick inside the window does not re-fetch.
    jest.setSystemTime(at(35));
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(asr.ts);
  });

  it('a prayer that moved later re-arms its T-45 timer, which does not fetch a second time', async () => {
    const schedule = morningSchedule();
    const { h, fetch } = await load({ schedule, timings: { Asr: '16:19' } });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    const moved = h.store.schedule.prayers[2];
    expect(moved.ts).toBe(ASR + 2 * MIN);
    expect(h.alarms.get(ALARM_REVALIDATE)).toEqual({ when: moved.ts - 45 * MIN }); // 15:34

    jest.setSystemTime(moved.ts - 45 * MIN);
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1); // fetched at 15:32, fresh since 15:29
    expect(h.store.schedule.prayers[2]).toEqual(moved);
  });

  // ---- catch-up: the periodic tick, a browser start, the popup ----
  it('a tick anywhere in [T-45, T-30) catches up a missed T-45 timer; outside it does not', async () => {
    const cases = [
      [46, 0], // 15:31: too early
      [44, 1], // 15:33: e.g. a wake from sleep
      [31, 1], // 15:46: last minute of the window
      [30, 0], // 15:47: the window end is exclusive
      [10, 0],
    ];
    for (const [minutesBefore, calls] of cases) {
      jest.setSystemTime(at(minutesBefore));
      const { h, fetch } = await load({ timings: { Asr: '16:16' } });
      await h.fireAlarm(ALARM_TICK);
      await flush();
      expect([minutesBefore, aladhanCalls(fetch).length]).toEqual([minutesBefore, calls]);
      expect(h.store.schedule.prayers[2].time).toBe(calls ? '04:16 PM' : '04:17 PM');
    }
  });

  it('does not re-fetch when today was fetched at or after T-50', async () => {
    for (const fetchedAt of [at(50), at(47), NOW]) {
      const schedule = morningSchedule(TIMINGS, fetchedAt);
      const { h, fetch } = await load({ schedule });
      await h.fireAlarm(ALARM_REVALIDATE);
      await flush();
      expect(aladhanCalls(fetch)).toHaveLength(0);
      expect(h.store.schedule).toEqual(schedule);
    }
  });

  it('an identical answer only records the fetch time', async () => {
    const schedule = morningSchedule();
    const { h, fetch } = await load({ schedule });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();

    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule).toEqual({ ...schedule, fetchedAt: NOW });
    expect(h.store.nextPrayer).toEqual(pick(schedule.prayers[2]));
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts);
  });

  it('opening the popup in the window revalidates and re-arms the prayer alarm itself', async () => {
    jest.setSystemTime(at(40));
    const schedule = morningSchedule();
    const oldTs = schedule.prayers[2].ts;
    const { h } = await load({ schedule, timings: { Asr: '16:18' } });
    h.alarms.set(ALARM_PRAYER, { when: oldTs }); // armed for the morning answer

    const state = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(state.schedule.prayers[2].time).toBe('04:18 PM');
    expect(state.nextPrayer).toEqual({ name: 'Asr', time: '04:18 PM', ts: oldTs + MIN });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(oldTs + MIN);
  });

  it('opening the popup with an identical answer does not touch the alarms', async () => {
    const { h, fetch } = await load();
    await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule.fetchedAt).toBe(NOW);
    expect(h.alarms.size).toBe(0); // no armAlarms() — the heartbeat tick isn't reset
  });

  it('a browser start inside the window revalidates before arming', async () => {
    jest.setSystemTime(at(38));
    const schedule = morningSchedule();
    const { h } = await load({ schedule, timings: { Asr: '16:16' } });
    await h.fireStartup();
    await flush();
    expect(h.store.schedule.prayers[2].time).toBe('04:16 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts - MIN);
  });

  // ---- one request at a time ----
  it('concurrent triggers share one in-flight Aladhan request', async () => {
    const schedule = morningSchedule();
    const slow = gated('api.aladhan.com', () => payload({ Asr: '16:16' }));
    const { h, fetch } = await load({ schedule, fetchRoutes: [slow.route] });

    const startup = h.fireStartup();
    await h.fireAlarm(ALARM_TICK);
    await h.fireAlarm(ALARM_REVALIDATE);
    const popup = h.sendRuntimeMessage({ type: 'GET_STATE' });
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);

    slow.release();
    await startup;
    const state = await popup;
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(state.schedule.prayers[2].time).toBe('04:16 PM');
    expect(h.store.schedule.prayers[2].time).toBe('04:16 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts - MIN);
  });

  it('concurrent triggers share one in-flight day-rollover request', async () => {
    const stale = { ...morningSchedule(), date: '2026-10-02' };
    const slow = gated('api.aladhan.com', () => payload({}));
    const { h, fetch } = await load({ schedule: stale, fetchRoutes: [slow.route] });
    const startup = h.fireStartup();
    await h.fireAlarm(ALARM_TICK);
    const popup = h.sendRuntimeMessage({ type: 'GET_STATE' });
    await flush();
    expect(aladhanCalls(fetch)).toEqual([TODAY_URL]); // the location's today
    slow.release();
    await startup;
    await popup;
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule.date).toBe('2026-10-03');
  });

  // ---- what blocks it ----
  it('never re-fetches for a disabled install', async () => {
    const { h, fetch } = await load({ settings: { ...DEFAULTS, enabled: false } });
    await h.fireAlarm(ALARM_REVALIDATE);
    await h.fireAlarm(ALARM_TICK);
    await flush();
    await h.fireStartup();
    await h.sendRuntimeMessage({ type: 'GET_STATE' });
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(0);
    expect(h.alarms.has(ALARM_REVALIDATE)).toBe(false);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
  });

  // Isha 45-55 min after Maghrib (Jafari / Tehran): Isha's T-45 falls in the 10
  // minutes after Maghrib. The check is tried again at T-35 — when other clients
  // following the rule retry it — as a first attempt that keeps its own retry.
  it('a T-45 held by the 10 minutes after a prayer is tried once at T-35, the same moment as the retry', async () => {
    const close = { ...TIMINGS, Isha: '19:35' }; // 50 min after Maghrib
    const schedule = morningSchedule(close);
    const maghrib = schedule.prayers[3];
    const isha = schedule.prayers[4];
    const T = (m) => isha.ts - m * MIN;
    let n = 0;
    const flaky = ['api.aladhan.com', () => (n++ === 0 ? { status: 503 } : payload({ ...close, Isha: '19:36' }))];
    jest.setSystemTime(maghrib.ts);
    const settings = { ...DEFAULTS, autoResumeMinutes: 120 }; // Maghrib's pause outlasts Isha's window
    const { h, fetch } = await load({ schedule, nextPrayer: pick(maghrib), fetchRoutes: [flaky], settings });

    // Maghrib fires: Isha is next, and its T-45 (18:50) is armed.
    jest.setSystemTime(maghrib.ts + 50);
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.nextPrayer.name).toBe('Isha');
    expect(h.alarms.get(ALARM_REVALIDATE)).toEqual({ when: T(45) });

    // 18:50: still within 10 min of Maghrib, so no fetch; tried again at T-35 (19:00).
    jest.setSystemTime(T(45));
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(0);
    expect(h.alarms.get(ALARM_REVALIDATE)).toEqual({ when: T(35) });
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);

    // A tick inside the quiet period changes nothing.
    jest.setSystemTime(maghrib.ts + 8 * MIN);
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(0);
    expect(h.alarms.get(ALARM_REVALIDATE)).toEqual({ when: T(35) });

    // 19:00 (T-35): the attempt runs during Maghrib's pause. It fails, and T-35 is
    // already the retry moment, so nothing more is armed and later ticks don't fetch.
    jest.setSystemTime(T(35));
    h.alarms.delete(ALARM_REVALIDATE); // Chrome drops a one-shot alarm once it fired
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
    expect(h.alarms.has(ALARM_REVALIDATE)).toBe(false);
    jest.setSystemTime(T(32));
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule.prayers[4].time).toBe('07:35 PM'); // kept
    expect(h.store.paused).toMatchObject({ active: true, prayer: 'Maghrib' });
  });

  it('a T-35 attempt during a long pause applies a moved Isha', async () => {
    const close = { ...TIMINGS, Isha: '19:35' };
    const schedule = morningSchedule(close);
    const maghrib = schedule.prayers[3];
    const isha = schedule.prayers[4];
    const settings = { ...DEFAULTS, autoResumeMinutes: 120 };
    jest.setSystemTime(maghrib.ts);
    const { h, fetch } = await load({ schedule, nextPrayer: pick(maghrib), timings: { ...close, Isha: '19:36' }, settings });
    jest.setSystemTime(maghrib.ts + 50);
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    jest.setSystemTime(isha.ts - 45 * MIN);
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(0); // quiet period after Maghrib
    jest.setSystemTime(isha.ts - 35 * MIN);
    h.alarms.delete(ALARM_REVALIDATE);
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule.prayers[4].time).toBe('07:36 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(isha.ts + MIN);
    expect(h.store.paused).toMatchObject({ active: true, prayer: 'Maghrib' }); // the pause did not block it
  });

  it('Isha exactly 45 min after Maghrib: the Maghrib fire arms Isha\'s check at T-35, when the quiet period ends', async () => {
    const close = { ...TIMINGS, Isha: '19:30' };
    const schedule = morningSchedule(close);
    const maghrib = schedule.prayers[3];
    const isha = schedule.prayers[4];
    jest.setSystemTime(maghrib.ts);
    const { h, fetch } = await load({ schedule, nextPrayer: pick(maghrib), fetchRoutes: [aladhan({ ...close, Isha: '19:31' })] });

    jest.setSystemTime(maghrib.ts + 50);
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.nextPrayer.name).toBe('Isha');
    // Isha's T-45 is Maghrib's own time, already past: T-35 = Maghrib + 10 instead.
    expect(h.alarms.get(ALARM_REVALIDATE)).toEqual({ when: maghrib.ts + 10 * MIN });

    jest.setSystemTime(maghrib.ts + 5 * MIN);
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(0);

    jest.setSystemTime(maghrib.ts + 10 * MIN);
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule.prayers[4].time).toBe('07:31 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(isha.ts + MIN);
  });

  it('arms nothing for a prayer whose T-35 is still in the quiet period of the one before', async () => {
    const close = { ...TIMINGS, Isha: '19:27' }; // 42 min after Maghrib
    const schedule = morningSchedule(close);
    const maghrib = schedule.prayers[3];
    jest.setSystemTime(maghrib.ts + 50);
    const { h } = await load({ schedule, nextPrayer: pick(maghrib) });
    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    expect(h.store.nextPrayer.name).toBe('Isha');
    expect(h.alarms.has(ALARM_REVALIDATE)).toBe(false);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
  });

  it('still re-fetches during a long media pause that began before the fetch', async () => {
    // Maghrib's pause runs for up to 120 min, past Isha's whole window (19:13–19:28).
    const schedule = morningSchedule();
    const maghrib = schedule.prayers[3];
    const isha = schedule.prayers[4];
    jest.setSystemTime(isha.ts - 45 * MIN);
    const paused = { active: true, prayer: 'Maghrib', time: '06:45 PM', since: maghrib.ts, focus: true };
    const { h, fetch } = await load({
      schedule,
      paused,
      nextPrayer: pick(isha),
      settings: { ...DEFAULTS, autoResumeMinutes: 120 },
      timings: { Isha: '19:59' },
    });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule.prayers[4].time).toBe('07:59 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(isha.ts + MIN);
    expect(h.store.paused).toEqual(paused); // the pause carries on
  });

  it('drops the answer when a prayer fires while the re-fetch is in flight', async () => {
    const schedule = morningSchedule();
    const moved = gated('api.aladhan.com', () => payload({ Asr: '16:16' }));
    const { h, chrome } = await load({ schedule, fetchRoutes: [moved.route] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    await chrome.storage.local.set({ paused: { active: true, prayer: 'Asr', time: '03:32 PM', since: NOW, focus: true } });
    moved.release();
    await flush();
    expect(h.store.schedule).toEqual(schedule); // fetchedAt untouched → a later trigger retries
  });

  it('does not re-fetch while a dev test fire is pending', async () => {
    const test = await load({ nextPrayer: { name: 'Asr', time: '03:32 PM', ts: NOW + 30e3, test: true } });
    await test.h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(aladhanCalls(test.fetch)).toHaveLength(0);
  });

  // ---- failures and retries ----
  it('a failed revalidation keeps the stored times, warns, arms one retry, and does not throw', async () => {
    const schedule = morningSchedule();
    const { h, fetch } = await load({ schedule, fetchRoutes: [['api.aladhan.com', { status: 503 }]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();

    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(h.store.schedule).toEqual(schedule); // never cleared, fetchedAt untouched
    expect(h.store.nextPrayer).toEqual(pick(schedule.prayers[2]));
    // refreshNext didn't throw: the alarm path went on to arm the (unchanged) prayer alarm.
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts);
    expect(h.alarms.get(ALARM_REVALIDATE_RETRY)).toEqual({ when: at(35) }); // the one retry, at T-35
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('revalidation failed'), expect.any(Error));
    expect(warnSpy).not.toHaveBeenCalledWith('Adhan: tick failed', expect.anything());

    // The popup still opens on the stored schedule, and does not hit the network
    // again: one attempt per window, then the T-35 retry.
    const state = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(state.schedule).toEqual(schedule);
    expect(aladhanCalls(fetch)).toHaveLength(1);
    jest.setSystemTime(NOW + 5 * MIN);
    await h.sendRuntimeMessage({ type: 'GET_STATE' });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
  });

  it('the retry applies a fresh answer and is then cleared', async () => {
    let n = 0;
    const flaky = ['api.aladhan.com', () => (n++ === 0 ? { status: 503 } : payload({ Asr: '16:16' }))];
    const schedule = morningSchedule();
    const { h, fetch } = await load({ schedule, fetchRoutes: [flaky] });

    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(h.store.schedule.prayers[2].time).toBe('04:17 PM');
    expect(h.alarms.get(ALARM_REVALIDATE_RETRY)).toEqual({ when: at(35) });

    jest.setSystemTime(at(35));
    await h.fireAlarm(ALARM_REVALIDATE_RETRY);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(h.store.schedule.prayers[2].time).toBe('04:16 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts - MIN);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
  });

  it('a failed retry is not retried again', async () => {
    const schedule = morningSchedule();
    const { h, fetch } = await load({ schedule, fetchRoutes: [['api.aladhan.com', { status: 503 }]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    h.alarms.delete(ALARM_REVALIDATE_RETRY); // Chrome drops a one-shot alarm once it fired
    jest.setSystemTime(at(40));
    await h.fireAlarm(ALARM_REVALIDATE_RETRY);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
    expect(h.store.schedule).toEqual(schedule);
  });

  it('a malformed answer is treated as a failure too', async () => {
    const schedule = morningSchedule();
    const { h } = await load({ schedule, fetchRoutes: [['api.aladhan.com', { code: 200, data: {} }]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(h.store.schedule).toEqual(schedule);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('revalidation failed'), expect.any(Error));
  });

  it('a catch-up attempt retries at T-35 only when it ran before T-35', async () => {
    const schedule = morningSchedule();
    jest.setSystemTime(at(38)); // 15:39 catch-up: retry at 15:42 (T-35)
    const a = await load({ schedule, fetchRoutes: [['api.aladhan.com', { status: 503 }]] });
    await a.h.fireAlarm(ALARM_TICK);
    await flush();
    expect(a.h.alarms.get(ALARM_REVALIDATE_RETRY)).toEqual({ when: at(35) });

    jest.setSystemTime(at(34)); // 15:43: past T-35, so this attempt was the last
    const b = await load({ schedule, fetchRoutes: [['api.aladhan.com', { status: 503 }]] });
    await b.h.fireAlarm(ALARM_TICK);
    await flush();
    expect(b.h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
  });

  it('a schedule from another day takes the day-rollover fetch, which still throws on failure', async () => {
    const stale = { ...morningSchedule(), date: '2026-10-02' };
    const { h, fetch } = await load({ schedule: stale, fetchRoutes: [['api.aladhan.com', { status: 503 }]] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith('Adhan: tick failed', expect.any(Error));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('revalidation'), expect.anything());
    expect(h.store.schedule).toEqual(stale);
  });

  // ---- answers that would move a prayer across "now" ----
  it('rejects an answer that would re-fire a passed prayer, and stores it once nothing crosses now', async () => {
    const schedule = morningSchedule();
    const { h, chrome } = await load({ schedule, timings: { Dhuhr: '15:45', Asr: '16:16' } });
    h.alarms.set(ALARM_PRAYER, { when: schedule.prayers[2].ts });
    const seen = [];
    chrome.storage.onChanged.addListener((c) => c.nextPrayer && seen.push(c.nextPrayer.newValue.name));
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();

    // Nothing stored: Dhuhr (passed at 12:50) would come back at 15:45.
    expect(h.store.schedule).toEqual(schedule);
    expect(h.store.nextPrayer).toEqual(pick(schedule.prayers[2]));
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts);
    expect(h.alarms.get(ALARM_REVALIDATE_RETRY)).toEqual({ when: at(35) });
    expect(seen).not.toContain('Dhuhr');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('across now'));
    expect(h.notifications).toHaveLength(0);

    // Maghrib's T-45: with Dhuhr in the past on both sides, the same answer is stored.
    jest.setSystemTime(Date.parse('2026-10-04T01:00:00Z')); // 18:00 PDT
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(h.store.schedule.prayers[1].time).toBe('03:45 PM');
    expect(h.store.nextPrayer.name).toBe('Maghrib');
    expect(h.notifications).toHaveLength(0);
  });

  it('rejects an answer that would skip the pending prayer, and retries once', async () => {
    const schedule = morningSchedule();
    const { h, fetch } = await load({ schedule, timings: { Asr: '15:00' } });
    h.alarms.set(ALARM_PRAYER, { when: schedule.prayers[2].ts });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();

    expect(h.store.schedule).toEqual(schedule); // Asr stays 04:17 PM, not skipped
    expect(h.store.nextPrayer).toEqual(pick(schedule.prayers[2]));
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts);
    expect(h.store.paused || { active: false }).toMatchObject({ active: false });
    expect(h.notifications).toHaveLength(0);

    // fetchedAt was not advanced, so the retry tries again — and stops there.
    h.alarms.delete(ALARM_REVALIDATE_RETRY);
    jest.setSystemTime(at(40));
    await h.fireAlarm(ALARM_REVALIDATE_RETRY);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(h.store.schedule).toEqual(schedule);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
  });

  // ---- a settings save / Refresh that lands while a re-fetch is in flight ----
  it('a settings save during an in-flight revalidation is not overwritten by the old answer', async () => {
    const schedule = morningSchedule();
    const school0 = gated('school=0', () => payload({}));
    const { h, fetch } = await load({
      schedule,
      fetchRoutes: [school0.route, ['school=1', () => payload({ Asr: '17:05' })]],
    });

    await h.fireAlarm(ALARM_REVALIDATE); // 15:32: Asr's T-45 → re-fetch starts
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);

    const saved = await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { school: 1 } });
    expect(saved).toEqual({ ok: true });
    const hanafiAsr = h.store.schedule.prayers[2];
    expect(hanafiAsr.time).toBe('05:05 PM');

    school0.release(); // the stale school=0 answer lands now
    await flush();
    expect(h.store.settings.school).toBe(1);
    expect(h.store.schedule.prayers[2]).toEqual(hanafiAsr);
    expect(h.store.nextPrayer).toEqual(pick(hanafiAsr));
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(hanafiAsr.ts);
  });

  it('a city change during an in-flight revalidation keeps the new city', async () => {
    const sunnyvale = gated('city=Sunnyvale', () => payload({}));
    const { h } = await load({
      fetchRoutes: [sunnyvale.route, ['city=Cupertino', () => payload({ Asr: '17:30' })]],
    });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { city: 'Cupertino' } });
    sunnyvale.release();
    await flush();
    expect(h.store.settings.city).toBe('Cupertino');
    expect(h.store.schedule.prayers[2].time).toBe('05:30 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(h.store.schedule.prayers[2].ts);
  });

  it('a revalidation whose fetch failed after a settings save leaves the new schedule alone', async () => {
    const failing = gated('school=0', () => ({ status: 503 }));
    const { h } = await load({ fetchRoutes: [failing.route, ['school=1', () => payload({ Asr: '17:05' })]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { school: 1 } });
    failing.release();
    await flush();
    expect(h.store.nextPrayer.time).toBe('05:05 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(h.store.schedule.prayers[2].ts);
  });

  // The two commit guards, each on its own: the stored schedule changed (same
  // settings), and the settings changed (same stored schedule).
  it('a Refresh that lands during an in-flight revalidation is not overwritten by the older answer', async () => {
    const schedule = morningSchedule();
    let release;
    const gate = new Promise((r) => (release = r));
    let n = 0;
    // The same request both times: the revalidation's answer is held back, Refresh's is not.
    const route = ['api.aladhan.com', async () => (n++ === 0 ? (await gate, payload({ Asr: '16:16' })) : payload({ Asr: '16:18' }))];
    const { h, fetch } = await load({ schedule, fetchRoutes: [route] });

    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(h.store.schedule.prayers[2].time).toBe('04:18 PM');
    const refreshed = h.store.schedule;

    release();
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(h.store.schedule).toEqual(refreshed);
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(refreshed.prayers[2].ts);
  });

  it('a settings save whose own fetch failed still drops the in-flight revalidation\'s answer', async () => {
    const schedule = morningSchedule();
    const school0 = gated('school=0', () => payload({ Asr: '16:16' }));
    const { h } = await load({ schedule, fetchRoutes: [school0.route, ['school=1', { status: 503 }]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    const saved = await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { school: 1 } });
    expect(saved.ok).toBe(false);
    expect(h.store.schedule).toEqual(schedule); // untouched by the failed save

    school0.release(); // the school=0 answer must not be stored under school=1
    await flush();
    expect(h.store.settings.school).toBe(1);
    expect(h.store.schedule).toEqual(schedule);
  });

  it('the day-rollover fetch drops its answer when the settings changed while it was in flight', async () => {
    const stale = { ...morningSchedule(), date: '2026-10-02' };
    const school0 = gated('school=0', () => payload({}));
    const { h } = await load({ schedule: stale, fetchRoutes: [school0.route, ['school=1', () => payload({ Asr: '17:05' })]] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { school: 1 } });
    school0.release();
    await flush();
    expect(h.store.schedule.prayers[2].time).toBe('05:05 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(h.store.schedule.prayers[2].ts);
  });

  it('a pause that ends during the re-fetch does not drop its answer', async () => {
    const schedule = morningSchedule();
    const paused = { active: true, prayer: 'Dhuhr', time: '12:50 PM', since: NOW - 5 * MIN, focus: false };
    const slow = gated('api.aladhan.com', () => payload({ Asr: '16:16' }));
    const { h, fetch } = await load({ schedule, paused, fetchRoutes: [slow.route] });
    const run = h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    await h.sendRuntimeMessage({ type: 'RESUME_NOW' }); // the user resumes mid-fetch
    slow.release();
    await run;
    await flush();
    expect(h.store.paused.active).toBe(false);
    expect(h.store.schedule.prayers[2].time).toBe('04:16 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts - MIN);
  });

  it('an answer that lands at or after T-30 is dropped, like a window that closed', async () => {
    const schedule = morningSchedule();
    const slow = gated('api.aladhan.com', () => payload({ Asr: '16:16' }));
    jest.setSystemTime(at(31));
    const { h } = await load({ schedule, fetchRoutes: [slow.route] });
    const run = h.fireAlarm(ALARM_TICK);
    await flush();
    jest.setSystemTime(at(30)); // the answer arrives exactly at T-30
    slow.release();
    await run;
    await flush();
    expect(h.store.schedule).toEqual(schedule);
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts);
    expect(h.alarms.has(ALARM_REVALIDATE_RETRY)).toBe(false);
  });

  // ---- the popup never hangs on a re-fetch ----
  it('passes a timeout signal on the re-fetch', async () => {
    const { h, fetch } = await load();
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(fetch.inits.at(-1).signal).toBeInstanceOf(AbortSignal);
  });

  it('opening the popup answers from storage when a re-fetch is slow, then applies it', async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'hrtime', 'performance'] });
    const schedule = morningSchedule();
    const slow = gated('api.aladhan.com', () => payload({ Asr: '16:16' }));
    const { h } = await load({ schedule, fetchRoutes: [slow.route] });

    let state;
    h.sendRuntimeMessage({ type: 'GET_STATE' }).then((s) => (state = s));
    await flush();
    expect(state).toBeUndefined(); // still waiting, briefly
    await jest.advanceTimersByTimeAsync(2500);
    await flush();
    expect(state.schedule).toEqual(schedule); // answered with the stored times

    slow.release();
    await flush();
    expect(h.store.schedule.prayers[2].time).toBe('04:16 PM');
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(schedule.prayers[2].ts - MIN); // re-armed in the background
  });

  // ---- answer validation ----
  it.each([
    ['an unreadable prayer time', () => payload({ Fajr: '--:--' })],
    ['a missing prayer time', () => payload({ Isha: undefined })],
    ['a 12-hour time', () => payload({ Asr: '4:16 PM' })],
    ['an out-of-range hour', () => payload({ Isha: '24:10' })],
    ['an out-of-range minute', () => payload({ Dhuhr: '12:60' })],
    ['text after the zone label', () => payload({ Asr: '16:16 (PDT) approx' })],
    ['a number instead of a string', () => payload({ Maghrib: 1845 })],
    ['an unreadable Sunrise', () => payload({ Sunrise: 'soon' })],
    ['an iso8601 time without its offset', () => payload({ Asr: '2026-10-03T16:16:00' })],
    ['an iso8601 time with an out-of-range hour', () => payload({ Isha: '2026-10-03T24:10:00-07:00' })],
    ['an iso8601 time with an out-of-range offset', () => payload({ Asr: '2026-10-03T16:16:00-15:00' })],
    ['iso8601 and plain times mixed', () => ({ ...payload({ Asr: '2026-10-03T16:16:00-07:00' }), __plain: true })],
    ['another timezone', () => payload({}, { meta: { timezone: 'America/Phoenix' } })],
    ['another day', () => aladhanPayload({ timings: TIMINGS, data: { date: { gregorian: { date: '04-10-2026' } } } })],
    ['no day at all', () => aladhanPayload({ timings: TIMINGS })],
  ])('refuses %s', async (_label, answer) => {
    const schedule = morningSchedule();
    const { h } = await load({ schedule, fetchRoutes: [['api.aladhan.com', answer]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(h.store.schedule).toEqual(schedule);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('revalidation failed'), expect.any(Error));
  });

  it('accepts times carrying a zone label, like "05:40 (PDT)"', async () => {
    const schedule = morningSchedule();
    const labelled = Object.fromEntries(Object.entries(TIMINGS).map(([k, v]) => [k, `${v} (PDT)`]));
    const { h } = await load({ schedule, fetchRoutes: [['api.aladhan.com', () => payload(labelled)]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(h.store.schedule).toEqual({ ...schedule, fetchedAt: NOW });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('accepts an answer without Sunrise (it is optional)', async () => {
    const schedule = morningSchedule();
    const { h } = await load({ schedule, fetchRoutes: [['api.aladhan.com', () => payload({ Sunrise: undefined, Asr: '16:16' })]] });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(h.store.schedule.prayers[2].time).toBe('04:16 PM');
    expect(h.store.schedule.sunrise).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('the daily fetch refuses an unreadable time instead of storing ts:null', async () => {
    const schedule = morningSchedule();
    const { h } = await load({ schedule, fetchRoutes: [['api.aladhan.com', () => payload({ Fajr: '--:--' })]] });
    const res = await h.sendRuntimeMessage({ type: 'REFRESH' });
    expect(res.ok).toBe(false);
    expect(h.store.schedule).toEqual(schedule);
  });
});

describe('a day-start fetch that keeps failing', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('fires Fajr once, not again and again, on the previous day\'s schedule', async () => {
    // Yesterday's (2026-10-02) schedule is all there is: every Aladhan request fails.
    const TZ = 'America/Los_Angeles';
    const yesterday = new Date(Date.parse('2026-10-02T19:00:00Z'));
    const five = { Fajr: '05:40 AM', Dhuhr: '12:50 PM', Asr: '04:17 PM', Maghrib: '06:45 PM', Isha: '07:58 PM' };
    const schedule = { date: '2026-10-02', prayers: buildPrayers(five, yesterday, TZ), sunrise: null, tz: TZ, fetchedAt: yesterday.getTime() };
    // Isha's fire rolled nextPrayer over to "today's" Fajr: yesterday's Fajr + 1 day.
    const fajr = schedule.prayers[0].ts + DAY_MS;
    jest.useFakeTimers({
      now: fajr,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
    });
    const { h } = await loadBackground({
      storage: { settings: DEFAULTS, schedule, paused: { active: false }, nextPrayer: { name: 'Fajr', time: '05:40 AM', ts: fajr }, lang: 'en' },
      fetchRoutes: [['api.aladhan.com', { status: 503 }]],
    });

    await h.fireAlarm(ALARM_PRAYER);
    await flush();
    // Drive the worker the way Chrome would: the periodic tick retries the day-start
    // fetch (and fails), and a prayer alarm armed for "now" fires ~30 s later
    // (Chrome's minimum alarm delay).
    for (let i = 0; i < 5; i++) {
      await h.fireAlarm(ALARM_TICK);
      await flush();
      const armed = h.alarms.get(ALARM_PRAYER);
      if (!armed || armed.when > Date.now() + 60e3) break;
      jest.setSystemTime(Math.max(Date.now() + 30e3, armed.when));
      await h.fireAlarm(ALARM_PRAYER);
      await flush();
    }

    expect(h.notifications).toHaveLength(1);
    expect(h.store.usage.totals.pauses).toBe(1);
    // The rest of today stays scheduled, at yesterday's times (a minute or two off
    // at most): Dhuhr is next, not tomorrow's Fajr.
    const today = (i) => schedule.prayers[i].ts + DAY_MS;
    expect(h.store.nextPrayer).toEqual({ name: 'Dhuhr', time: '12:50 PM', ts: today(1) });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(today(1));

    // Each of today's prayers fires once, on time, while the fetch keeps failing.
    for (const i of [1, 2, 3, 4]) {
      jest.setSystemTime(today(i));
      await h.fireAlarm(ALARM_PRAYER);
      await flush();
      await h.fireAlarm(ALARM_TICK);
      await flush();
    }
    expect(h.notifications.map((n) => n.id)).toEqual([0, 1, 2, 3, 4].map((i) => `adhan-${today(i)}`));
    expect(h.store.nextPrayer).toEqual({ name: 'Fajr', time: '05:40 AM', ts: fajr + DAY_MS });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(fajr + DAY_MS);
  });
});

describe('day-start fetch date: the location\'s, not this machine\'s', () => {
  // At NOW (04:05 UTC on Oct 4) this machine's date is Oct 3 or Oct 4, depending on
  // its timezone (UTC-12 to UTC+14). The chosen city, LOC, is one whose date then
  // differs from it — New York (00:05 Oct 4) on a machine still on Oct 3, Los
  // Angeles (21:05 Oct 3) on one already on Oct 4 — so these prove the location's
  // date is asked for on any host. OTHER, the other city, shares this machine's date.
  const NOW = Date.parse('2026-10-04T04:05:00Z');
  const MACHINE_DAY = ymd(new Date(NOW));
  const LOC = MACHINE_DAY === '2026-10-04' ? 'America/Los_Angeles' : 'America/New_York';
  const OTHER = LOC === 'America/New_York' ? 'America/Los_Angeles' : 'America/New_York';
  const LOC_DAY = ymdInTz(LOC, new Date(NOW));
  const CITY = { 'America/New_York': { city: 'New York', state: 'New York' }, 'America/Los_Angeles': { city: 'Los Angeles', state: 'California' } };
  const LOC_SETTINGS = { ...DEFAULTS, ...CITY[LOC] };
  const FIVE = { Fajr: '05:40 AM', Dhuhr: '12:50 PM', Asr: '04:17 PM', Maghrib: '06:45 PM', Isha: '07:58 PM' };
  const aladhanDay = (day) => day.split('-').reverse().join('-'); // 'YYYY-MM-DD' -> 'DD-MM-YYYY'
  const dayBefore = (day) => new Date(Date.parse(`${day}T12:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  const noonOf = (day, zone) => new Date(zonedToEpoch(...day.split('-').map(Number), 12, 0, zone));
  const aladhanCalls = (fetch) => fetch.calls.filter((u) => u.includes('api.aladhan.com'));
  const answerIn = (zone, day) => ['api.aladhan.com', (url) => aladhanPayload({ meta: { timezone: zone }, data: day ? { date: { gregorian: { date: day } } } : requestedDay(url) })];
  const scheduleFor = (zone, date) => ({ date, prayers: buildPrayers(FIVE, noonOf(date, zone), zone), sunrise: null, tz: zone, fetchedAt: NOW - 12 * 3600e3 });
  // Fajr 04:27 (aladhanPayload's) on `day` in `zone`.
  const fajrOn = (day, zone) => zonedToEpoch(...day.split('-').map(Number), 4, 27, zone);

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('the rollover asks for the location\'s today and stores it under that date', async () => {
    expect(LOC_DAY).not.toBe(MACHINE_DAY);
    const yesterday = scheduleFor(LOC, dayBefore(LOC_DAY));
    const { h, fetch } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: yesterday }, fetchRoutes: [answerIn(LOC)] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(aladhanCalls(fetch)[0]).toContain(`/timingsByCity/${aladhanDay(LOC_DAY)}?city=${encodeURIComponent(CITY[LOC].city)}`);
    expect(h.store.schedule.date).toBe(LOC_DAY);
    expect(h.store.schedule.tz).toBe(LOC);
    expect(h.store.schedule.prayers[0].ts).toBe(fajrOn(LOC_DAY, LOC));
  });

  it('Refresh asks for the location\'s today too', async () => {
    const today = scheduleFor(LOC, LOC_DAY);
    const { h, fetch } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: today }, fetchRoutes: [answerIn(LOC)] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(aladhanCalls(fetch)[0]).toContain(`/timingsByCity/${aladhanDay(LOC_DAY)}?`);
  });

  it('a calculation change asks for the location\'s today too', async () => {
    const today = scheduleFor(LOC, LOC_DAY);
    const { h, fetch } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: today }, fetchRoutes: [answerIn(LOC)] });
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { method: 3 } })).toEqual({ ok: true });
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(aladhanCalls(fetch)[0]).toContain(`/timingsByCity/${aladhanDay(LOC_DAY)}?`);
    expect(aladhanCalls(fetch)[0]).toContain('method=3');
    expect(h.store.schedule.date).toBe(LOC_DAY);
  });

  it('an extension update asks for the location\'s today too', async () => {
    const today = scheduleFor(LOC, LOC_DAY);
    const { h, fetch } = await loadBackground({
      storage: { settings: LOC_SETTINGS, schedule: today, paused: { active: false }, installedAt: 1, onboardingCompleted: true },
      fetchRoutes: [answerIn(LOC)],
    });
    await h.fireInstalled({ reason: 'update', previousVersion: '2.1.0' });
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(aladhanCalls(fetch)[0]).toContain(`/timingsByCity/${aladhanDay(LOC_DAY)}?`);
    expect(h.store.schedule.date).toBe(LOC_DAY);
  });

  it('the rollover refuses an answer for another date', async () => {
    const yesterday = scheduleFor(LOC, dayBefore(LOC_DAY));
    const { h } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: yesterday }, fetchRoutes: [answerIn(LOC, aladhanDay(MACHINE_DAY))] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(h.store.schedule).toEqual(yesterday);
    expect(warnSpy).toHaveBeenCalledWith('Adhan: tick failed', expect.any(Error));
  });

  it('a new city asks for this machine\'s date, then for the city\'s own today, and takes its timezone', async () => {
    const other = scheduleFor(OTHER, MACHINE_DAY);
    const { h, fetch } = await loadBackground({ storage: { settings: { ...DEFAULTS, ...CITY[OTHER] }, schedule: other }, fetchRoutes: [answerIn(LOC)] });
    const res = await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: CITY[LOC] });
    expect(res).toEqual({ ok: true });
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(aladhanCalls(fetch)[0]).toContain(`/timingsByCity/${aladhanDay(MACHINE_DAY)}?city=${encodeURIComponent(CITY[LOC].city)}`);
    expect(aladhanCalls(fetch)[1]).toContain(`/timingsByCity/${aladhanDay(LOC_DAY)}?city=${encodeURIComponent(CITY[LOC].city)}`);
    expect(h.store.schedule).toMatchObject({ tz: LOC, date: LOC_DAY });
    expect(h.store.schedule.prayers[0].ts).toBe(fajrOn(LOC_DAY, LOC)); // that day's own times
  });

  // The save to LOC failed, so the stored schedule is still OTHER's: the rollover
  // asks for OTHER's today, which is not LOC's.
  it('a rollover on a schedule left from an earlier city asks again for the new city\'s today', async () => {
    const other = scheduleFor(OTHER, dayBefore(MACHINE_DAY));
    const { h, fetch } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: other }, fetchRoutes: [answerIn(LOC)] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(aladhanCalls(fetch)[0]).toContain(`/timingsByCity/${aladhanDay(MACHINE_DAY)}?`); // OTHER's today
    expect(aladhanCalls(fetch)[1]).toContain(`/timingsByCity/${aladhanDay(LOC_DAY)}?`); // LOC's today
    expect(h.store.schedule.tz).toBe(LOC);
    expect(h.store.schedule.date).toBe(LOC_DAY);
    expect(h.store.schedule.prayers[0].ts).toBe(fajrOn(LOC_DAY, LOC)); // that day's times, on that day
    // Settled: the next tick does not fetch again.
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
  });

  it('...and takes the new city\'s answer at once when its today is the date asked for', async () => {
    jest.setSystemTime(Date.parse('2026-10-04T18:00:00Z')); // Oct 4 in both cities
    const other = scheduleFor(OTHER, '2026-10-03');
    const { h, fetch } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: other }, fetchRoutes: [answerIn(LOC)] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(aladhanCalls(fetch)[0]).toContain('/timingsByCity/04-10-2026?');
    expect(h.store.schedule).toMatchObject({ tz: LOC, date: '2026-10-04' });
    expect(h.store.schedule.prayers[0].ts).toBe(fajrOn('2026-10-04', LOC));
  });

  it('an answer that lands after midnight is stored as the day it was asked for', async () => {
    const day = dayBefore(LOC_DAY);
    const midnight = zonedToEpoch(...LOC_DAY.split('-').map(Number), 0, 0, LOC);
    jest.setSystemTime(midnight - 1000); // 23:59:59 on `day` there
    let release;
    const gate = new Promise((r) => (release = r));
    let n = 0;
    const route = ['api.aladhan.com', async (url) => (n++ === 0 && (await gate), aladhanPayload({ meta: { timezone: LOC }, data: requestedDay(url) }))];
    const { h, fetch } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: scheduleFor(LOC, day) }, fetchRoutes: [route] });
    const refreshed = h.sendRuntimeMessage({ type: 'REFRESH' });
    await flush();
    jest.setSystemTime(midnight + 1000);
    release();
    expect(await refreshed).toEqual({ ok: true });
    expect(aladhanCalls(fetch)[0]).toContain(`/timingsByCity/${aladhanDay(day)}?`);
    expect(h.store.schedule.date).toBe(day);
    expect(h.store.schedule.prayers[0].ts).toBe(fajrOn(day, LOC)); // not that day's times on the new day
    // So the next tick takes the new day's fetch.
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(aladhanCalls(fetch)[1]).toContain(`/timingsByCity/${aladhanDay(LOC_DAY)}?`);
    expect(h.store.schedule.date).toBe(LOC_DAY);
  });

  it('refuses the second answer when it is in yet another timezone', async () => {
    const other = scheduleFor(OTHER, dayBefore(MACHINE_DAY));
    let n = 0;
    const route = ['api.aladhan.com', (url) => aladhanPayload({ meta: { timezone: n++ === 0 ? LOC : 'Asia/Tokyo' }, data: requestedDay(url) })];
    const { h, fetch } = await loadBackground({ storage: { settings: LOC_SETTINGS, schedule: other }, fetchRoutes: [route] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(h.store.schedule).toEqual(other);
    expect(warnSpy).toHaveBeenCalledWith('Adhan: tick failed', expect.any(Error));
  });
});

describe("prayer instants come from Aladhan's UTC offsets, not this browser's tz data", () => {
  // Morocco moved to permanent +00 on 2026-09-20 (IANA tzdata 2026c); a browser
  // shipping older data still reads Africa/Casablanca as +01, and every prayer was
  // armed an hour early. British Columbia (2026b) and Alberta (2026c) stopped
  // falling back on 2026-11-01: an hour late there. simulateStaleTzData makes Intl
  // answer like such a browser on any CI runner.
  const NOW = Date.parse('2026-10-10T10:58:00Z'); // the report: 10:58, Saturday 10/10/2026
  const utc = (hm, day = '2026-10-10') => Date.parse(`${day}T${hm}:00Z`);
  // Aladhan's live answer for Casablanca on 2026-10-10 (iso8601=true: all +00:00).
  const CASA = { Fajr: '05:23', Sunrise: '06:31', Dhuhr: '12:17', Asr: '15:35', Sunset: '18:03', Maghrib: '18:03', Isha: '19:11' };
  const CASA_SETTINGS = { ...DEFAULTS, city: 'Casablanca', state: 'Casablanca-Settat', country: 'Morocco', method: 21 };
  const answer = (timings, timezone, isoOffset) => [
    'api.aladhan.com',
    (url) => aladhanPayload({ timings, meta: { timezone }, data: requestedDay(url), isoOffset }),
  ];
  const casaAnswer = answer(CASA, 'Africa/Casablanca', '+00:00');
  const aladhanCalls = (fetch) => fetch.calls.filter((u) => u.includes('api.aladhan.com'));
  // The schedule stored from that answer.
  const casaSchedule = (day = '2026-10-10') => ({
    date: day,
    prayers: PRAYER_ORDER.map((name) => ({ name, time: hhmmTo12h(CASA[name]), ts: utc(CASA[name], day), offsetMin: 0 })),
    sunrise: { time: hhmmTo12h(CASA.Sunrise), ts: utc(CASA.Sunrise, day), offsetMin: 0 },
    midnight: null, // CASA carries no Midnight
    tz: 'Africa/Casablanca',
    fetchedAt: NOW,
  });

  // Intl stays real under the fake clock: faking it would swap in a copy of the
  // native Intl taken before the stub, and the runner's own tz data would answer.
  const DO_NOT_FAKE = ['Intl', 'nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'];
  let restore;
  beforeEach(() => {
    restore = simulateStaleTzData();
    jest.useFakeTimers({ now: NOW, doNotFake: DO_NOT_FAKE });
    expect(tzOffsetMs(new Date(NOW), 'Africa/Casablanca')).toBe(3600e3); // the out-of-date reading is in force
  });
  afterEach(() => {
    jest.useRealTimers();
    restore();
  });
  // A failing Aladhan until `up()`.
  function flaky(route) {
    let ok = false;
    return { route: [route[0], (url) => (ok ? route[1](url) : { status: 503 })], up: () => (ok = true) };
  }

  it('Casablanca: each prayer is armed at its +00 time', async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: DEFAULTS }, fetchRoutes: [casaAnswer] });
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: CASA_SETTINGS })).toEqual({ ok: true });
    expect(aladhanCalls(fetch)[0]).toContain('city=Casablanca');
    expect(aladhanCalls(fetch)[0]).toMatch(/&iso8601=true$/);
    expect(h.store.schedule).toEqual(casaSchedule());
    // Dhuhr at 12:17 — not 11:17, where this browser's +01 would put it.
    expect(h.store.nextPrayer).toEqual({ name: 'Dhuhr', time: '12:17 PM', ts: utc('12:17') });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('12:17'));
  });

  it("the day rolls over at Casablanca's midnight, not an hour before it", async () => {
    jest.setSystemTime(Date.parse('2026-10-10T23:30:00Z')); // this browser alone reads 00:30 on the 11th
    const { h, fetch } = await loadBackground({ storage: { settings: CASA_SETTINGS, schedule: casaSchedule() }, fetchRoutes: [casaAnswer] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(0);
    expect(h.store.schedule.date).toBe('2026-10-10');
    jest.setSystemTime(Date.parse('2026-10-11T00:05:00Z'));
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(1);
    expect(aladhanCalls(fetch)[0]).toContain('/timingsByCity/11-10-2026?');
    expect(h.store.schedule).toMatchObject({ date: '2026-10-11', tz: 'Africa/Casablanca' });
    expect(h.store.schedule.prayers[0].ts).toBe(utc('05:23', '2026-10-11'));
    // The 10th's Isha stays with it: Aladhan's offset for the night before Fajr.
    expect(h.store.schedule.dayBefore).toEqual({ ts: utc('19:11'), offsetMin: 0 });
  });

  it('a pre-prayer re-check that moves a time keeps the day before\'s offset', async () => {
    jest.setSystemTime(utc('14:52')); // Asr (15:35) - 43 min
    const schedule = { ...casaSchedule(), fetchedAt: utc('06:00'), dayBefore: { ts: utc('19:11', '2026-10-09'), offsetMin: 0 } };
    const { h } = await loadBackground({
      storage: { settings: CASA_SETTINGS, schedule, nextPrayer: { name: 'Asr', time: '03:35 PM', ts: utc('15:35') }, paused: { active: false } },
      fetchRoutes: [answer({ ...CASA, Asr: '15:36' }, 'Africa/Casablanca', '+00:00')],
    });
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(h.store.schedule.prayers[2]).toEqual({ name: 'Asr', time: '03:36 PM', ts: utc('15:36'), offsetMin: 0 });
    expect(h.store.schedule.dayBefore).toEqual(schedule.dayBefore);
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('15:36'));
  });

  it("Refresh at 23:30 asks for Casablanca's today, the 10th", async () => {
    jest.setSystemTime(Date.parse('2026-10-10T23:30:00Z'));
    const { h, fetch } = await loadBackground({ storage: { settings: CASA_SETTINGS, schedule: casaSchedule() }, fetchRoutes: [casaAnswer] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(aladhanCalls(fetch)).toEqual([expect.stringContaining('/timingsByCity/10-10-2026?')]);
    expect(h.store.schedule.date).toBe('2026-10-10');
  });

  it('an update replaces the schedule an older version stored an hour early', async () => {
    // What 2.1.1 stored under this browser's +01: every ts an hour early, no offsets.
    const early = {
      ...casaSchedule(),
      prayers: casaSchedule().prayers.map(({ offsetMin, ...p }) => ({ ...p, ts: p.ts - 3600e3 })),
      sunrise: { time: '06:31 AM', ts: utc('06:31') - 3600e3 },
      fetchedAt: NOW - 3600e3,
    };
    const { h, fetch } = await loadBackground({
      storage: { settings: CASA_SETTINGS, schedule: early, nextPrayer: { name: 'Dhuhr', time: '12:17 PM', ts: utc('11:17') }, paused: { active: false }, installedAt: 1, onboardingCompleted: true },
      fetchRoutes: [casaAnswer],
    });
    await h.fireInstalled({ reason: 'update', previousVersion: '2.1.1' });
    await flush();
    expect(aladhanCalls(fetch)).toEqual([expect.stringContaining('/timingsByCity/10-10-2026?')]);
    expect(h.store.schedule.prayers.find((p) => p.name === 'Dhuhr')).toEqual({ name: 'Dhuhr', time: '12:17 PM', ts: utc('12:17'), offsetMin: 0 });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('12:17'));
  });

  it('...and when the update cannot reach Aladhan, the next tick fetches the day again', async () => {
    const early = { ...casaSchedule(), prayers: casaSchedule().prayers.map(({ offsetMin, ...p }) => ({ ...p, ts: p.ts - 3600e3 })), sunrise: null };
    const aladhan = flaky(casaAnswer);
    const { h, fetch } = await loadBackground({
      storage: { settings: CASA_SETTINGS, schedule: early, paused: { active: false }, installedAt: 1, onboardingCompleted: true },
      fetchRoutes: [aladhan.route],
    });
    await h.fireInstalled({ reason: 'update', previousVersion: '2.1.1' });
    await flush();
    expect(h.store.schedule).toEqual(early);
    expect(h.store.scheduleRefetch).toBe(true);
    aladhan.up();
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(h.store.schedule).toEqual({ ...casaSchedule(), fetchedAt: NOW });
    expect(h.store.scheduleRefetch).toBe(false);
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('12:17'));
    // Settled: the next tick does not fetch again.
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(2);
  });

  // [whose place it was, the day kept meanwhile]
  it.each([
    ['a city change', 'update', 'America/Los_Angeles'],
    // The install default's day is no other place's (see locationConfirmed).
    ['setup choosing the first', 'install', null],
  ])('a new city whose fetch failed is fetched on the next tick, not the next day: %s', async (_, reason, keptTz) => {
    let down = false;
    const route = [
      'api.aladhan.com',
      (url) => (down ? { status: 503 } : url.includes('city=Casablanca') ? casaAnswer[1](url) : aladhanPayload({ data: requestedDay(url) })),
    ];
    const { h } = await loadBackground({ storage: { settings: DEFAULTS }, fetchRoutes: [route] });
    await h.fireInstalled({ reason });
    await flush();
    expect(h.store.schedule.tz).toBe('America/Los_Angeles');
    // Casablanca is picked while Aladhan is down…
    down = true;
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: CASA_SETTINGS })).toMatchObject({ ok: false });
    expect(h.store.settings).toMatchObject({ city: 'Casablanca' });
    expect(h.store.schedule && h.store.schedule.tz).toBe(keptTz);
    // …and it is back for the next tick.
    down = false;
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(h.store.schedule).toMatchObject({ tz: 'Africa/Casablanca', date: '2026-10-10' });
    expect(h.store.nextPrayer).toMatchObject({ name: 'Dhuhr', ts: utc('12:17') });
    expect(h.store.scheduleRefetch).toBe(false);
  });

  it.each([
    ['Vancouver', 'America/Vancouver', '-07:00', 'British Columbia', { Fajr: '06:32', Sunrise: '08:02', Dhuhr: '12:56', Asr: '15:25', Maghrib: '17:49', Isha: '19:19' }, '19:56'],
    ['Edmonton', 'America/Edmonton', '-06:00', 'Alberta', { Fajr: '06:56', Sunrise: '08:36', Dhuhr: '13:18', Asr: '15:33', Maghrib: '17:59', Isha: '19:38' }, '19:18'],
  ])('%s keeps its permanent offset after 2026-11-01', async (city, zone, isoOffset, state, timings, dhuhrUtc) => {
    jest.setSystemTime(Date.parse('2026-11-02T18:00:00Z')); // late morning there
    const { h } = await loadBackground({ storage: { settings: DEFAULTS }, fetchRoutes: [answer(timings, zone, isoOffset)] });
    const settings = { city, state, country: 'Canada' };
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings })).toEqual({ ok: true });
    expect(h.store.schedule).toMatchObject({ date: '2026-11-02', tz: zone });
    // An hour earlier than this browser's falling-back rules would arm it.
    expect(h.store.nextPrayer).toMatchObject({ name: 'Dhuhr', ts: utc(dhuhrUtc, '2026-11-02') });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc(dhuhrUtc, '2026-11-02'));
  });

  // Kathmandu (+05:45): its time reads differently from this machine's on any CI runner.
  const ktm = () => ({
    ...casaSchedule(),
    tz: 'Asia/Kathmandu',
    prayers: casaSchedule().prayers.map((p) => ({ ...p, ts: epochAtOffset('2026-10-10', p.time.slice(0, 5), 345), offsetMin: 345 })),
    sunrise: null,
  });

  it("a dev test fire is labelled with the location's time", async () => {
    const { h } = await loadBackground({ storage: { settings: DEFAULTS, schedule: ktm() } });
    expect(await h.sendRuntimeMessage({ type: 'TEST_ADHAN', seconds: 30 })).toEqual({ ok: true });
    expect(h.store.nextPrayer).toMatchObject({ time: '04:43 PM', ts: NOW + 30e3, test: true }); // 10:58:30Z + 5:45
  });

  it("the onboarding pause demo is labelled with the location's time", async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['Intl', 'nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask'] });
    const { h } = await loadBackground({ storage: { settings: { ...DEFAULTS, adhanChime: false }, schedule: ktm() } });
    expect(await h.sendRuntimeMessage({ type: 'TEST_PAUSE_DEMO', prayer: 'Asr', seconds: 5 })).toEqual({ ok: true, prayer: 'Asr', time: '04:43 PM' });
    const shown = h.broadcasts.map((b) => b.message).filter((m) => m.type === 'PRAYER_NOW');
    expect(shown.map((m) => m.time)).toEqual(['04:43 PM', '04:43 PM']); // 10:58Z + 5:45, to both tabs
    jest.clearAllTimers();
  });

  it('an answer without offsets is still read in the zone through Intl, as before', async () => {
    const plain = ['api.aladhan.com', (url) => aladhanPayload({ timings: CASA, meta: { timezone: 'Africa/Casablanca' }, data: requestedDay(url), plain: true })];
    const { h } = await loadBackground({ storage: { settings: DEFAULTS }, fetchRoutes: [plain] });
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: CASA_SETTINGS })).toEqual({ ok: true });
    const dhuhr = h.store.schedule.prayers.find((p) => p.name === 'Dhuhr');
    expect(dhuhr).toEqual({ name: 'Dhuhr', time: '12:17 PM', ts: zonedToEpoch(2026, 10, 10, 12, 17, 'Africa/Casablanca') });
    expect(dhuhr.offsetMin).toBeUndefined();
  });
});

// At high latitudes in summer Isha comes past midnight: in Oslo on 21 June 2026 at
// 00:12, after Maghrib at 22:44; in Reykjavik Maghrib too. Aladhan dates such a
// time on the day asked for all the same (see tests/helpers/aladhan-live.js). It is
// stored on the night after that day, and that night stays the day's until it comes.
describe('a Maghrib or Isha past midnight (Oslo, Reykjavik, 21 June 2026)', () => {
  const OSLO = { ...DEFAULTS, city: 'Oslo', state: '', country: 'Norway', method: 3 };
  const oslo = (hm, day = '2026-06-21') => Date.parse(`${day}T${hm}:00+02:00`);
  const ISHA = oslo('00:12', '2026-06-22'); // the 21st's Isha
  const FAJR_22 = oslo('02:21', '2026-06-22');
  const aladhanCalls = (fetch) => fetch.calls.filter((u) => u.includes('api.aladhan.com'));
  const ishaOf = (schedule) => schedule.prayers.find((p) => p.name === 'Isha');
  // Aladhan answering each day with its live answer for that day (503 for others).
  const live = (days = OSLO_ISO, timezone = 'Europe/Oslo', extra = {}) => [
    'api.aladhan.com',
    (url) => {
      const timings = days[url.match(/\/(\d{2}-\d{2}-\d{4})\?/)[1]];
      return timings ? aladhanPayload({ timings, meta: { timezone }, data: requestedDay(url), ...extra }) : { status: 503 };
    },
  ];
  const stored = (fetchedAt = oslo('10:00')) => ({ ...OSLO_STORED_0621, fetchedAt });

  beforeEach(() => {
    jest.useFakeTimers({
      now: oslo('10:00'),
      doNotFake: ['Intl', 'nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("stores Oslo's 00:12 Isha on the night after the 21st, not before its Fajr", async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: OSLO }, fetchRoutes: [live()] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    // (this machine's date first when it is the 20th: see fetchSchedule)
    expect(aladhanCalls(fetch).at(-1)).toBe('https://api.aladhan.com/v1/timingsByCity/21-06-2026?city=Oslo&country=Norway&method=3&school=0&midnightMode=1&iso8601=true');
    expect(h.store.schedule).toEqual(stored());
    expect(ishaOf(h.store.schedule)).toEqual({ name: 'Isha', time: '12:12 AM', ts: ISHA, offsetMin: 120 });
    // In time order, Isha last, after Maghrib.
    const ts = h.store.schedule.prayers.map((p) => p.ts);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(h.store.nextPrayer).toEqual({ name: 'Dhuhr', time: '01:19 PM', ts: oslo('13:19') });
  });

  it('...from an answer without offsets too', async () => {
    const plain = ['api.aladhan.com', (url) => aladhanPayload({ timings: OSLO_PLAIN_0621, meta: { timezone: 'Europe/Oslo' }, data: requestedDay(url), plain: true })];
    const { h } = await loadBackground({ storage: { settings: OSLO }, fetchRoutes: [plain] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(h.store.schedule.date).toBe('2026-06-21');
    expect(h.store.schedule.prayers).toEqual(OSLO_STORED_0621.prayers.map(({ offsetMin, ...p }) => p));
    expect(ishaOf(h.store.schedule)).toEqual({ name: 'Isha', time: '12:12 AM', ts: ISHA });
  });

  it('keeps an Isha before midnight on the day (method 7: 23:56)', async () => {
    const { h } = await loadBackground({ storage: { settings: { ...OSLO, method: 7 } }, fetchRoutes: [live({ ...OSLO_ISO, '21-06-2026': OSLO_M7_0621 })] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(h.store.schedule.date).toBe('2026-06-21');
    expect(ishaOf(h.store.schedule)).toEqual({ name: 'Isha', time: '11:56 PM', ts: oslo('23:56'), offsetMin: 120 });
  });

  it("moves Reykjavik's 00:04 Maghrib with its 00:52 Isha onto the night after", async () => {
    const REYKJAVIK = { ...DEFAULTS, city: 'Reykjavik', state: '', country: 'Iceland', method: 3 };
    // The day before's schedule: the day-start fetch asks for the location's 21st.
    const prev = { date: '2026-06-20', prayers: [], sunrise: null, tz: 'Atlantic/Reykjavik', fetchedAt: oslo('10:00', '2026-06-20') };
    const { h } = await loadBackground({ storage: { settings: REYKJAVIK, schedule: prev }, fetchRoutes: [live({ '21-06-2026': REYKJAVIK_0621 }, 'Atlantic/Reykjavik')] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    const utc = (hm, day = '2026-06-21') => Date.parse(`${day}T${hm}:00Z`);
    expect(h.store.schedule).toMatchObject({ date: '2026-06-21', tz: 'Atlantic/Reykjavik', sunrise: { time: '02:55 AM', ts: utc('02:55') } });
    expect(h.store.schedule.prayers.map(({ name, time, ts }) => [name, time, ts])).toEqual([
      ['Fajr', '02:04 AM', utc('02:04')],
      ['Dhuhr', '01:30 PM', utc('13:30')],
      ['Asr', '06:22 PM', utc('18:22')],
      ['Maghrib', '12:04 AM', utc('00:04', '2026-06-22')],
      ['Isha', '12:52 AM', utc('00:52', '2026-06-22')],
    ]);
    // Islamic midnight (01:04) is placed after that moved Maghrib, on the 22nd too.
    expect(h.store.schedule.midnight).toEqual({ time: '01:04 AM', ts: utc('01:04', '2026-06-22'), offsetMin: 0 });
  });

  it('the popup sees tonight\'s Isha as upcoming and next, not tomorrow\'s, and it is markable once it has come', async () => {
    jest.setSystemTime(oslo('23:00')); // Maghrib (22:44) has come
    const { h, fetch } = await loadBackground({
      storage: { settings: OSLO, schedule: stored(), nextPrayer: { name: 'Isha', time: '12:12 AM', ts: ISHA }, paused: { active: false } },
      fetchRoutes: [live()],
    });
    const toggleIsha = () => h.sendRuntimeMessage({ type: 'TOGGLE_PRAYER', date: '2026-06-21', prayer: 'Isha' });
    let st = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    // The Isha row is not past, and the next prayer is that row's own instant: the
    // popup marks a past row (ts < now) "tomorrow" when it is the next prayer.
    expect(ishaOf(st.schedule).ts).toBe(ISHA);
    expect(ishaOf(st.schedule).ts).toBeGreaterThan(Date.now());
    expect(st.nextPrayer).toEqual({ name: 'Isha', time: '12:12 AM', ts: ISHA });
    expect(await toggleIsha()).toEqual({ ok: false, error: 'prayer time has not passed yet' });

    // Past midnight, the night is still the 21st's until its Isha has come.
    jest.setSystemTime(oslo('00:05', '2026-06-22'));
    st = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(aladhanCalls(fetch)).toHaveLength(0);
    expect(st.schedule.date).toBe('2026-06-21');
    expect(st.nextPrayer).toEqual({ name: 'Isha', time: '12:12 AM', ts: ISHA });
    expect(await toggleIsha()).toEqual({ ok: false, error: 'prayer time has not passed yet' });

    jest.setSystemTime(ISHA + 60e3);
    expect(await toggleIsha()).toEqual({ ok: true, prayerLog: { '2026-06-21': { Isha: true } } });
    // Then the 22nd is fetched, its Isha on the night after it.
    st = await h.sendRuntimeMessage({ type: 'GET_STATE' });
    expect(aladhanCalls(fetch)).toEqual(['https://api.aladhan.com/v1/timingsByCity/22-06-2026?city=Oslo&country=Norway&method=3&school=0&midnightMode=1&iso8601=true']);
    expect(st.schedule.date).toBe('2026-06-22');
    expect(ishaOf(st.schedule).ts).toBe(oslo('00:12', '2026-06-23'));
    expect(st.schedule.dayBefore).toEqual({ ts: ISHA, offsetMin: 120 });
    expect(st.nextPrayer).toEqual({ name: 'Fajr', time: '02:21 AM', ts: FAJR_22 });
  });

  it('fires Isha once, at 00:12, through the night\'s ticks, popup opens, a browser start and the day rollover', async () => {
    jest.setSystemTime(oslo('18:30'));
    const { h, chrome } = await loadBackground({
      storage: { settings: { ...OSLO, adhanChime: false }, schedule: stored(), nextPrayer: { name: 'Maghrib', time: '10:44 PM', ts: oslo('22:44') }, paused: { active: false }, lang: 'en' },
      fetchRoutes: [live()],
    });
    // Chrome's alarms: a periodic one first fires a period after it is created; a
    // one-shot one is gone once fired.
    const create = chrome.alarms.create;
    chrome.alarms.create = (name, o) => create(name, o.when == null ? { ...o, when: Date.now() + o.periodInMinutes * 60e3 } : o);
    const shown = [];
    const notify = chrome.notifications.create;
    chrome.notifications.create = (id, o) => (shown.push({ id, at: Date.now() }), notify(id, o));
    // Things that happen besides alarms, in time order: popup opens and a browser
    // start in the minutes between midnight and Isha, when the day used to roll over.
    const events = [
      [oslo('23:59'), () => h.sendRuntimeMessage({ type: 'GET_STATE' })],
      [oslo('00:01', '2026-06-22'), () => h.sendRuntimeMessage({ type: 'GET_STATE' })],
      [oslo('00:03', '2026-06-22'), () => h.fireStartup()],
      [oslo('00:11', '2026-06-22'), () => h.sendRuntimeMessage({ type: 'GET_STATE' })],
    ];
    await h.fireAlarm(ALARM_TICK);
    await flush();
    const end = oslo('03:00', '2026-06-22');
    for (let i = 0; i < 500; i++) {
      // The earliest alarm due (the prayer's first at a tie); the badge only redraws.
      let next = null;
      for (const [name, o] of h.alarms) {
        if (name === ALARM_BADGE) continue;
        if (!next || o.when < next.when || (o.when === next.when && name === ALARM_PRAYER)) next = { name, ...o };
      }
      if (events.length && events[0][0] < (next ? next.when : Infinity)) {
        const [when, run] = events.shift();
        jest.setSystemTime(when);
        await run();
        await flush();
        continue;
      }
      if (!next || next.when > end) break;
      jest.setSystemTime(Math.max(Date.now(), next.when));
      if (next.periodInMinutes) h.alarms.set(next.name, { periodInMinutes: next.periodInMinutes, when: next.when + next.periodInMinutes * 60e3 });
      else h.alarms.delete(next.name);
      await h.fireAlarm(next.name);
      await flush();
    }

    expect(shown).toEqual([
      { id: `adhan-${oslo('22:44')}`, at: oslo('22:44') },
      { id: `adhan-${ISHA}`, at: ISHA },
      { id: `adhan-${FAJR_22}`, at: FAJR_22 },
    ]);
    expect(h.notifications.map((n) => n.options.title)).toEqual(['Maghrib', 'Isha', 'Fajr'].map((p) => expect.stringContaining(p)));
    expect(h.store.usage.totals.pauses).toBe(3);
    // The 22nd was fetched once its night's Isha had come.
    expect(h.store.schedule).toMatchObject({ date: '2026-06-22', dayBefore: { ts: ISHA, offsetMin: 120 } });
    expect(h.store.nextPrayer).toEqual({ name: 'Dhuhr', time: '01:19 PM', ts: oslo('13:19', '2026-06-22') });
  });

  it('a Refresh or a calculation change after midnight re-reads the 21st, and its Isha still comes', async () => {
    jest.setSystemTime(oslo('00:05', '2026-06-22'));
    const m7 = ['method=7', (url) => aladhanPayload({ timings: OSLO_M7_0621, meta: { timezone: 'Europe/Oslo' }, data: requestedDay(url) })];
    const { h, fetch } = await loadBackground({
      storage: { settings: OSLO, schedule: stored(), nextPrayer: { name: 'Isha', time: '12:12 AM', ts: ISHA }, paused: { active: false } },
      fetchRoutes: [m7, live()],
    });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(aladhanCalls(fetch)).toEqual([expect.stringContaining('/timingsByCity/21-06-2026?')]);
    expect(h.store.schedule).toEqual(stored(Date.now()));
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(ISHA);
    // Method 7's Isha (23:56) has passed: the night's Isha keeps its time, as any
    // prayer a re-read would move across now.
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { method: 7 } })).toEqual({ ok: true });
    expect(aladhanCalls(fetch)[1]).toContain('/timingsByCity/21-06-2026?city=Oslo&country=Norway&method=7');
    expect(h.store.schedule.prayers.find((p) => p.name === 'Maghrib').ts).toBe(oslo('23:07'));
    expect(ishaOf(h.store.schedule)).toEqual(ishaOf(OSLO_STORED_0621));
    expect(h.store.nextPrayer).toEqual({ name: 'Isha', time: '12:12 AM', ts: ISHA });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(ISHA);
  });

  it('an update replaces an Isha an earlier version stored before the Fajr of its day, so it still comes tonight', async () => {
    jest.setSystemTime(oslo('23:00'));
    // What 2.1.4 stored: Isha at 00:12 on the 21st, and nextPrayer that Isha a day later.
    const early = { ...stored(), prayers: stored().prayers.map((p) => (p.name === 'Isha' ? { ...p, ts: oslo('00:12') } : p)) };
    const { h } = await loadBackground({
      storage: { settings: OSLO, schedule: early, nextPrayer: { name: 'Isha', time: '12:12 AM', ts: ISHA }, paused: { active: false }, installedAt: 1, onboardingCompleted: true },
      fetchRoutes: [live()],
    });
    await h.fireInstalled({ reason: 'update', previousVersion: '2.1.4' });
    await flush();
    expect(h.store.schedule).toEqual(stored(Date.now()));
    expect(h.store.nextPrayer).toEqual({ name: 'Isha', time: '12:12 AM', ts: ISHA });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(ISHA);
  });

  it.each([
    ['+3 moves it to 00:15 on its night', '00:12', 3, { time: '12:15 AM', ts: oslo('00:15', '2026-06-22'), adjustMin: 3 }],
    ['-5 moves 00:03 back to midnight at most, not across it', '00:03', -5, { time: '12:00 AM', ts: oslo('00:00', '2026-06-22'), adjustMin: -3 }],
  ])('a minute adjustment of an Isha past midnight: %s', async (_label, hm, min, isha) => {
    const day = { ...OSLO_ISO['21-06-2026'], Isha: `2026-06-21T${hm}:00+02:00` };
    const { h } = await loadBackground({ storage: { settings: { ...OSLO, adjustMinutes: { Isha: min } } }, fetchRoutes: [live({ ...OSLO_ISO, '21-06-2026': day })] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(ishaOf(h.store.schedule)).toEqual({ name: 'Isha', offsetMin: 120, ...isha });
  });
});

describe('per-prayer minute adjustments (±5, Settings)', () => {
  // Aladhan's answer for Casablanca on 2026-10-10 (+00:00), at 06:00Z.
  const NOW = Date.parse('2026-10-10T06:00:00Z');
  const utc = (hm) => Date.parse(`2026-10-10T${hm}:00Z`);
  const CASA = { Fajr: '05:23', Sunrise: '06:31', Dhuhr: '12:17', Asr: '15:35', Sunset: '18:03', Maghrib: '18:03', Isha: '19:11' };
  const CASA_SETTINGS = { ...DEFAULTS, city: 'Casablanca', state: 'Casablanca-Settat', country: 'Morocco', method: 21 };
  const ADJUSTED = { ...CASA_SETTINGS, adjustMinutes: { Fajr: 0, Dhuhr: 2, Asr: 0, Maghrib: -1, Isha: 3 } };
  const casa = (opts = {}) => ['api.aladhan.com', (url) => aladhanPayload({ timings: CASA, meta: { timezone: 'Africa/Casablanca' }, data: requestedDay(url), isoOffset: '+00:00', ...opts })];
  const aladhanCalls = (fetch) => fetch.calls.filter((u) => u.includes('api.aladhan.com'));
  const timeOf = (h, name) => h.store.schedule.prayers.find((p) => p.name === name);

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['Intl', 'nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['an answer with offsets', {}],
    // (read through Intl: a zone whose rules never changed, unlike Casablanca's)
    ['an answer without offsets', { plain: true, meta: { timezone: 'Africa/Abidjan' } }],
  ])('moves each prayer\'s time and instant alike (%s); Sunrise and the rest stay', async (_label, opts) => {
    const { h } = await loadBackground({ storage: { settings: ADJUSTED }, fetchRoutes: [casa(opts)] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(timeOf(h, 'Dhuhr')).toMatchObject({ time: '12:19 PM', ts: utc('12:19'), adjustMin: 2 });
    expect(timeOf(h, 'Maghrib')).toMatchObject({ time: '06:02 PM', ts: utc('18:02'), adjustMin: -1 });
    expect(timeOf(h, 'Isha')).toMatchObject({ time: '07:14 PM', ts: utc('19:14'), adjustMin: 3 });
    expect(timeOf(h, 'Asr')).toMatchObject({ time: '03:35 PM', ts: utc('15:35') });
    expect(timeOf(h, 'Asr').adjustMin).toBeUndefined();
    expect(h.store.schedule.sunrise).toMatchObject({ time: '06:31 AM', ts: utc('06:31') });
    // The Adhan itself fires at the adjusted moment.
    expect(h.store.nextPrayer).toEqual({ name: 'Dhuhr', time: '12:19 PM', ts: utc('12:19') });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('12:19'));
  });

  it('saving new adjustments re-reads the day with them, kept within ±5', async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: CASA_SETTINGS }, fetchRoutes: [casa()] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    // (two requests when this machine's date is not Casablanca's: see fetchSchedule)
    const fetched = aladhanCalls(fetch).length;
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { adjustMinutes: { Dhuhr: 9, Isha: '-2', Fajr: 'x' } } })).toEqual({ ok: true });
    expect(h.store.settings.adjustMinutes).toEqual({ Fajr: 0, Dhuhr: 5, Asr: 0, Maghrib: 0, Isha: -2 });
    expect(aladhanCalls(fetch)).toHaveLength(fetched + 1);
    expect(aladhanCalls(fetch).at(-1)).toContain('/timingsByCity/10-10-2026?');
    expect(timeOf(h, 'Dhuhr')).toMatchObject({ time: '12:22 PM', ts: utc('12:22'), adjustMin: 5 });
    expect(timeOf(h, 'Isha')).toMatchObject({ time: '07:09 PM', ts: utc('19:09'), adjustMin: -2 });
    // The same adjustments again: nothing to re-read.
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { adjustMinutes: { Dhuhr: 5, Isha: -2 } } })).toEqual({ ok: true });
    expect(aladhanCalls(fetch)).toHaveLength(fetched + 1);
  });

  it('a pre-prayer re-check applies them the same way, so an unchanged answer is unchanged', async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: ADJUSTED }, fetchRoutes: [casa()] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    const morning = h.store.schedule;
    const fetched = aladhanCalls(fetch).length;
    jest.setSystemTime(utc('18:02') - 43 * 60e3); // adjusted Maghrib - 43 min
    await h.fireAlarm(ALARM_REVALIDATE);
    await flush();
    expect(aladhanCalls(fetch)).toHaveLength(fetched + 1);
    expect(h.store.schedule).toEqual({ ...morning, fetchedAt: utc('18:02') - 43 * 60e3 });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('18:02'));
  });

  it('never moves a prayer across the day\'s midnight, where the next day takes over', async () => {
    const late = ['api.aladhan.com', (url) => aladhanPayload({ timings: { ...CASA, Fajr: '00:01', Isha: '23:58' }, meta: { timezone: 'Africa/Casablanca' }, data: requestedDay(url), isoOffset: '+00:00' })];
    const { h } = await loadBackground({ storage: { settings: { ...CASA_SETTINGS, adjustMinutes: { Fajr: -5, Isha: 5 } } }, fetchRoutes: [late] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(timeOf(h, 'Isha')).toMatchObject({ time: '11:59 PM', ts: utc('23:59'), adjustMin: 1 });
    expect(timeOf(h, 'Fajr')).toMatchObject({ time: '12:00 AM', ts: utc('00:00'), adjustMin: -1 });
  });

  it('saved just after a prayer, a later time does not bring it again today', async () => {
    const { h } = await loadBackground({ storage: { settings: CASA_SETTINGS }, fetchRoutes: [casa()] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    jest.setSystemTime(utc('12:18')); // Dhuhr (12:17) has just come
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { adjustMinutes: { Dhuhr: 3 } } })).toEqual({ ok: true });
    expect(timeOf(h, 'Dhuhr')).toEqual({ name: 'Dhuhr', time: '12:17 PM', ts: utc('12:17'), offsetMin: 0 }); // today's, kept
    expect(h.store.nextPrayer).toMatchObject({ name: 'Asr', ts: utc('15:35') });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('15:35'));
  });

  it('saved just before a prayer, an earlier time does not skip it today', async () => {
    const { h } = await loadBackground({ storage: { settings: CASA_SETTINGS }, fetchRoutes: [casa()] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    jest.setSystemTime(utc('12:16')); // Dhuhr (12:17) is a minute away; -3 would put it at 12:14
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { adjustMinutes: { Dhuhr: -3 } } })).toEqual({ ok: true });
    expect(h.store.nextPrayer).toMatchObject({ name: 'Dhuhr', ts: utc('12:17') });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(utc('12:17'));
  });

  it("applies them to the location's own day when this machine's date is another (Kiritimati, +14)", async () => {
    jest.setSystemTime(Date.parse('2026-10-10T12:00:00Z')); // 02:00 on the 11th there
    const kiri = ['api.aladhan.com', (url) => aladhanPayload({ timings: CASA, meta: { timezone: 'Pacific/Kiritimati' }, data: requestedDay(url), isoOffset: '+14:00' })];
    const { h } = await loadBackground({ storage: { settings: { ...ADJUSTED, city: 'Kiritimati', state: '', country: 'Kiribati' } }, fetchRoutes: [kiri] });
    await h.fireAlarm(ALARM_TICK);
    await flush();
    expect(h.store.schedule.date).toBe('2026-10-11');
    expect(timeOf(h, 'Dhuhr')).toMatchObject({ time: '12:19 PM', ts: Date.parse('2026-10-10T22:19:00Z'), adjustMin: 2 });
  });

  it('an answer fetched with the old adjustments is not stored once they change', async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const slow = ['api.aladhan.com', async (url) => (await gate, casa()[1](url))];
    const { h, chrome } = await loadBackground({ storage: { settings: CASA_SETTINGS }, fetchRoutes: [slow] });
    const refreshed = h.sendRuntimeMessage({ type: 'REFRESH' });
    await flush();
    await chrome.storage.local.set({ settings: ADJUSTED });
    release();
    await refreshed;
    await flush();
    expect(h.store.schedule).toBeUndefined();
  });
});

// Aladhan looks a place up by name with its own geocoder. It has answered 503
// ("Geocoding is temporarily unavailable") for every name it had not cached, and
// 400 ("Unable to geocode address: Cairo, Cairo Governorate, Egypt") for the names
// an English search stores for Cairo. The place's coordinates give the same times.
describe('when Aladhan cannot look the place up by name', () => {
  const NOW = Date.parse('2026-10-16T06:00:00Z');
  const CAIRO = { ...DEFAULTS, city: 'Cairo', state: 'Cairo Governorate', country: 'Egypt', lat: 30.06263, lon: 31.24967, method: 5 };
  const CAIRO_TIMES = { Fajr: '05:31', Sunrise: '06:56', Dhuhr: '12:41', Asr: '15:55', Sunset: '18:24', Maghrib: '18:24', Isha: '19:41' };
  // Cairo's stored day: Refresh asks for the location's today, whatever this machine's date.
  const at = (hm) => Date.parse(`2026-10-16T${hm}:00+03:00`);
  const CAIRO_DAY = {
    date: '2026-10-16',
    tz: 'Africa/Cairo',
    prayers: Object.entries({ Fajr: '05:31', Dhuhr: '12:41', Asr: '15:55', Maghrib: '18:24', Isha: '19:41' }).map(([name, hm]) => ({ name, time: hhmmTo12h(hm), ts: at(hm), offsetMin: 180 })),
    sunrise: { time: '06:56 AM', ts: at('06:56'), offsetMin: 180 },
    fetchedAt: NOW - 3600e3,
  };
  const aladhanCalls = (fetch) => fetch.calls.filter((u) => u.includes('api.aladhan.com'));
  const byName = (status) => ['/v1/timingsByCity/', { status }];
  const byCoords = (zone = 'Africa/Cairo', offset = '+03:00') => [
    '/v1/timings/',
    (url) => aladhanPayload({ timings: CAIRO_TIMES, meta: { timezone: zone }, data: requestedDay(url), isoOffset: offset }),
  ];

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['Intl', 'nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([400, 503])('asks for the same day by its coordinates after a %i, and keeps that answer', async (status) => {
    const { h, fetch } = await loadBackground({ storage: { settings: CAIRO, schedule: CAIRO_DAY }, fetchRoutes: [byName(status), byCoords()] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    const [first, second] = aladhanCalls(fetch);
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(first).toContain('/v1/timingsByCity/16-10-2026?city=Cairo&country=Egypt&method=5&school=0&midnightMode=1&state=Cairo%20Governorate&iso8601=true');
    expect(second).toBe('https://api.aladhan.com/v1/timings/16-10-2026?latitude=30.06263&longitude=31.24967&method=5&school=0&midnightMode=1&iso8601=true');
    expect(h.store.schedule).toMatchObject({ date: '2026-10-16', tz: 'Africa/Cairo' });
    expect(h.store.schedule.prayers.find((p) => p.name === 'Fajr')).toMatchObject({ time: '05:31 AM', ts: Date.parse('2026-10-16T02:31:00Z'), offsetMin: 180 });
    expect(h.store.nextPrayer).toMatchObject({ name: 'Dhuhr' });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('asking by its coordinates'));
  });

  it('fails as before when the coordinates fail too', async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: CAIRO, schedule: CAIRO_DAY }, fetchRoutes: [byName(400), ['/v1/timings/', { status: 503 }]] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: false, error: 'Aladhan 503' });
    expect(aladhanCalls(fetch)).toHaveLength(2);
    expect(h.store.schedule).toEqual(CAIRO_DAY); // kept
  });

  it('without saved coordinates, asks by name only and fails as before', async () => {
    const { lat, lon, ...noCoords } = CAIRO;
    const { h, fetch } = await loadBackground({ storage: { settings: noCoords, schedule: CAIRO_DAY }, fetchRoutes: [byName(400), byCoords()] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: false, error: 'Aladhan 400' });
    expect(aladhanCalls(fetch)).toHaveLength(1);
  });

  it("never asks by the welcome page's old placeholder coordinates (Makkah's, saved by a skipped setup)", async () => {
    const SKIPPED = { ...DEFAULTS, lat: 21.42, lon: 39.83 }; // Sunnyvale with Makkah's placeholder
    const { h, fetch } = await loadBackground({ storage: { settings: SKIPPED }, fetchRoutes: [byName(503), byCoords('Asia/Riyadh', '+03:00')] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: false, error: 'Aladhan 503' });
    expect(aladhanCalls(fetch).some((u) => u.includes('/v1/timings/'))).toBe(false);
    expect(h.store.schedule).toBeUndefined(); // not Riyadh's times
  });

  it('a place that shares its name with another (only the coordinates change) is fetched again', async () => {
    // Two "Springfield, Florida, United States" in Open-Meteo: told apart by coordinates alone.
    const SPRINGFIELD = { ...DEFAULTS, city: 'Springfield', state: 'Florida', country: 'United States', lat: 30.16, lon: -85.61 };
    const { h, fetch } = await loadBackground({ storage: { settings: SPRINGFIELD, schedule: CAIRO_DAY }, fetchRoutes: [byName(400), byCoords()] });
    const before = aladhanCalls(fetch).length;
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { lat: 30.2, lon: -85.68 } })).toEqual({ ok: true });
    expect(aladhanCalls(fetch).slice(before).some((u) => u.includes('latitude=30.2&longitude=-85.68'))).toBe(true);
  });

  it('asks a place with no country by its coordinates alone (Aladhan took a bare "Dakhla" for a place in India)', async () => {
    const DAKHLA = { ...DEFAULTS, city: 'Dakhla', state: '', country: '', lat: 23.68477, lon: -15.95798 };
    const { h, fetch } = await loadBackground({ storage: { settings: DAKHLA, schedule: CAIRO_DAY }, fetchRoutes: [byName(200), byCoords('Africa/El_Aaiun', '+00:00')] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(aladhanCalls(fetch).every((u) => u.includes('/v1/timings/') && u.includes('latitude=23.68477&longitude=-15.95798'))).toBe(true);
    expect(h.store.schedule.tz).toBe('Africa/El_Aaiun');
  });

  // Detected before detection rounded them: float32 noise, ten digits in a row, which
  // the outbound guard blocks as a phone number.
  it("asks by a detected place's coordinates rounded, which the outbound guard lets through", async () => {
    const DETECTED = { ...DEFAULTS, city: 'San Francisco', state: 'California', country: 'United States of America', lat: 37.790000915527344, lon: -122.4000015258789 };
    const { h, fetch } = await loadBackground({ storage: { settings: DETECTED, schedule: CAIRO_DAY }, fetchRoutes: [byName(503), byCoords('America/Los_Angeles', '-07:00')] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(aladhanCalls(fetch).some((u) => u.includes('/v1/timings/') && u.includes('latitude=37.79&longitude=-122.4&'))).toBe(true);
    expect(h.store.schedule.tz).toBe('America/Los_Angeles');
  });

  it('asks a place found by name by name only, as always', async () => {
    const { h, fetch } = await loadBackground({ storage: { settings: CAIRO, schedule: CAIRO_DAY }, fetchRoutes: [['/v1/timingsByCity/', byCoords()[1]], byCoords()] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(aladhanCalls(fetch).map((u) => u.includes('/v1/timingsByCity/'))).toEqual([true]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("asks the location's own day by coordinates too, without the name again (Kiritimati, +14)", async () => {
    // A new place: this machine's date is asked for first, then, when the answer says
    // it is another day there (unless this machine is in Kiritimati's), that day.
    jest.setSystemTime(Date.parse('2026-10-10T12:00:00Z')); // 02:00 on the 11th there
    const KIRI = { ...DEFAULTS, city: 'Kiritimati', state: '', country: 'Kiribati', lat: 1.87, lon: -157.4 };
    const { h, fetch } = await loadBackground({ storage: { settings: KIRI }, fetchRoutes: [byName(503), byCoords('Pacific/Kiritimati', '+14:00')] });
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    const calls = aladhanCalls(fetch).map((u) => [u.includes('/v1/timingsByCity/') ? 'name' : 'coords', u.match(/\/(\d{2}-\d{2}-\d{4})\?/)[1]]);
    expect(calls[0][0]).toBe('name');
    expect(calls.slice(1).map(([how]) => how)).toEqual(calls.slice(1).map(() => 'coords'));
    expect(calls[calls.length - 1]).toEqual(['coords', '11-10-2026']);
    expect(h.store.schedule).toMatchObject({ date: '2026-10-11', tz: 'Pacific/Kiritimati' });
  });

  it('a settings save to such a place succeeds, and later fetches ask by name first again', async () => {
    let nameFails = true;
    const name = ['/v1/timingsByCity/', (url) => (nameFails ? { status: 400 } : byCoords()[1](url))];
    const { h, fetch } = await loadBackground({ storage: { settings: DEFAULTS }, fetchRoutes: [name, byCoords()] });
    expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { city: 'Cairo', state: 'Cairo Governorate', country: 'Egypt', lat: 30.06263, lon: 31.24967 } })).toEqual({ ok: true });
    expect(h.store.schedule.tz).toBe('Africa/Cairo');
    nameFails = false; // Aladhan's geocoder is back
    const before = aladhanCalls(fetch).length;
    expect(await h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    expect(aladhanCalls(fetch).slice(before).map((u) => u.includes('/v1/timingsByCity/'))).toEqual([true]);
  });
});

// On a new install the worker stores its default place (Sunnyvale) and fetches its
// day. Nothing asked the user: at Sunnyvale's prayer times every tab's media paused,
// the chime played and the full-screen overlay came up, while the welcome page was
// still open, or after it was skipped or closed. Prayer alerts now wait for a place
// the user chose (`locationConfirmed`); a missing key (an older install) counts as
// chosen, so the suites above run as before.
describe('until the user chooses a place (locationConfirmed)', () => {
  const EN = JSON.parse(readFileSync(join(ROOT, 'locales', 'en.json'), 'utf8'));
  const AR = JSON.parse(readFileSync(join(ROOT, 'locales', 'ar.json'), 'utf8'));
  const PRAYER_ALARMS = [ALARM_PRAYER, ALARM_REVALIDATE, ALARM_REVALIDATE_RETRY, ALARM_BADGE];
  const armed = (h) => PRAYER_ALARMS.filter((name) => h.alarms.has(name));
  const CASABLANCA = { city: 'Casablanca', state: 'Casablanca-Settat', country: 'Morocco', lat: 33.59, lon: -7.62 };
  // Sunnyvale's day with its Dhuhr just reached and its Asr 3 h away, alerts off.
  async function unchosen({ storage = {}, uiLang, fetchRoutes } = {}) {
    const now = Date.now();
    const schedule = scheduleAround(now);
    return loadBackground({
      uiLang,
      fetchRoutes,
      storage: { settings: DEFAULTS, schedule, nextPrayer: { name: 'Dhuhr', time: '01:05 PM', ts: now - 1000 }, paused: { active: false }, locationConfirmed: false, lang: 'en', ...storage },
    });
  }

  // The popup guide's Test sends no label: the stored next prayer is the default's.
  it("turns down an unlabelled demo (the default's prayer), and runs the welcome page's labelled one", async () => {
    const { h } = await unchosen();
    expect(await h.sendRuntimeMessage({ type: 'TEST_PAUSE_DEMO', seconds: 10 })).toEqual({ ok: false, error: 'no_place' });
    expect(h.broadcasts.filter((b) => b.message.type === 'PRAYER_NOW')).toEqual([]);
    expect(await h.sendRuntimeMessage({ type: 'TEST_PAUSE_DEMO', seconds: 10, prayer: 'Isha', time: '07:52 PM' })).toMatchObject({ ok: true, prayer: 'Isha' });
    expect(h.broadcasts.filter((b) => b.message.type === 'PRAYER_NOW').length).toBeGreaterThan(0);
  });

  describe('install and update', () => {
    it('a new install has no place chosen: it fetches the default day but arms no prayer alarm', async () => {
      const { h, fetch } = await loadBackground();
      await h.fireInstalled({ reason: 'install' });
      await flush();
      expect(h.store.locationConfirmed).toBe(false);
      expect(h.store.onboardingCompleted).toBe(false);
      expect(fetch.calls.some((u) => u.includes('city=Sunnyvale'))).toBe(true); // shown, as before
      expect(h.store.nextPrayer).toBeTruthy();
      expect(armed(h)).toEqual([]);
      expect(h.alarms.has(ALARM_TICK)).toBe(true);
      expect(h.badge.text).toBe('');
      expect(h.title).toBe(EN.alerts_off_tooltip);
    });

    // [what the update finds stored, chosen]
    it.each([
      ['setup finished', { onboardingCompleted: true }, true],
      ['an install from before setup existed', {}, true],
      ['setup never finished, no place picked', { onboardingCompleted: false }, false],
      ["setup never finished, the old placeholder's coordinates", { onboardingCompleted: false, settings: { ...DEFAULTS, lat: 21.42, lon: 39.83 } }, false],
      ['setup never finished, a place picked in Settings', { onboardingCompleted: false, settings: { ...DEFAULTS, ...CASABLANCA } }, true],
    ])('an update: %s', async (_, stored, chosen) => {
      const { h } = await loadBackground({ storage: { settings: DEFAULTS, paused: { active: false }, installedAt: 1, ...stored } });
      await h.fireInstalled({ reason: 'update', previousVersion: '2.1.4' });
      await flush();
      expect(h.store.locationConfirmed).toBe(chosen);
      expect(h.alarms.has(ALARM_PRAYER)).toBe(chosen);
    });

    it.each([true, false])('an update keeps a stored answer (%s)', async (kept) => {
      const { h } = await loadBackground({ storage: { settings: DEFAULTS, onboardingCompleted: !kept, locationConfirmed: kept } });
      await h.fireInstalled({ reason: 'update', previousVersion: '2.1.5' });
      await flush();
      expect(h.store.locationConfirmed).toBe(kept);
    });
  });

  describe('nothing fires for the default place', () => {
    it('a tick clears every prayer alarm and keeps only itself', async () => {
      const { h } = await unchosen();
      for (const name of PRAYER_ALARMS) h.alarms.set(name, { when: Date.now() + 60e3 });
      await h.fireAlarm(ALARM_TICK);
      await flush();
      expect(armed(h)).toEqual([]);
      expect(h.alarms.has(ALARM_TICK)).toBe(true);
    });

    it('a prayer alarm that still fires pauses nothing, notifies nothing, plays nothing', async () => {
      const { h } = await unchosen();
      await h.fireAlarm(ALARM_PRAYER);
      await flush();
      expect(h.store.paused).toEqual({ active: false });
      expect(h.notifications).toEqual([]);
      expect(h.broadcasts).toEqual([]);
      expect(h.offscreenDoc).toBeNull(); // no chime
      expect(h.alarms.has(ALARM_RESUME)).toBe(false);
    });

    it("a tab's fallback pause is ignored: nothing stored, nothing broadcast", async () => {
      const { h } = await unchosen();
      expect(await h.sendRuntimeMessage({ type: 'PRAYER_FALLBACK', prayer: 'Dhuhr', time: '01:05 PM', focus: true })).toEqual({ ok: true });
      await flush();
      expect(h.store.paused).toEqual({ active: false });
      expect(h.broadcasts).toEqual([]);
      expect(h.alarms.has(ALARM_RESUME)).toBe(false);
    });

    it('a dev test fire still runs', async () => {
      const { h } = await unchosen();
      await h.sendRuntimeMessage({ type: 'TEST_ADHAN', seconds: 30 });
      expect(h.alarms.has(ALARM_PRAYER)).toBe(true);
      await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { adhanChime: false } }); // re-arms in between
      expect(h.alarms.has(ALARM_PRAYER)).toBe(true);
      h.store.nextPrayer.ts = Date.now();
      await h.fireAlarm(ALARM_PRAYER);
      await flush();
      expect(h.store.paused.active).toBe(true);
    });

    it('the badge shows no countdown, and the tooltip says how to turn alerts on, in the UI language', async () => {
      const { h } = await unchosen({ storage: { lang: 'ar' } });
      await h.fireAlarm(ALARM_BADGE);
      await flush();
      expect(h.badge.text).toBe('');
      expect(h.title).toBe(AR.alerts_off_tooltip);
    });

    it('GET_STATE says so', async () => {
      const { h } = await unchosen();
      expect(await h.sendRuntimeMessage({ type: 'GET_STATE' })).toMatchObject({ locationConfirmed: false });
      delete h.store.locationConfirmed; // an older install's
      expect(await h.sendRuntimeMessage({ type: 'GET_STATE' })).toMatchObject({ locationConfirmed: true });
    });

    it("no pre-prayer check in the window: the default place's times are not alerted", async () => {
      // Asr at T-40, Dhuhr 2 h ago (past its quiet period), the day fetched this morning.
      const now = Date.now();
      const schedule = scheduleAround(now);
      schedule.prayers[1].ts = now - 2 * 3600e3;
      schedule.prayers[2].ts = now + 40 * 60e3;
      schedule.fetchedAt = now - 8 * 3600e3;
      const { h, fetch } = await unchosen({ storage: { schedule, nextPrayer: { name: 'Asr', time: '04:56 PM', ts: now + 40 * 60e3 } } });
      await h.fireAlarm(ALARM_TICK);
      await flush();
      expect(fetch.calls.filter((u) => u.includes('api.aladhan.com'))).toEqual([]);
      expect(h.store.revalidateAttemptAt).toBeUndefined();
    });
  });

  describe('choosing a place turns alerts on', () => {
    it('a save with a place chooses it, fetches its day and arms its alarms', async () => {
      const { h } = await unchosen();
      expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { ...CASABLANCA, adhanChime: true } })).toEqual({ ok: true });
      await flush();
      expect(h.store.locationConfirmed).toBe(true);
      expect(h.store.settings).toMatchObject({ city: 'Casablanca' });
      expect(h.alarms.get(ALARM_PRAYER)).toEqual({ when: h.store.nextPrayer.ts });
      expect(h.alarms.has(ALARM_BADGE)).toBe(true);
      expect(h.title).not.toBe(EN.alerts_off_tooltip);
    });

    it.each(['SAVE_SETTINGS', 'PATCH_SETTINGS'])('%s without a place (a toggle) chooses nothing', async (type) => {
      const { h } = await unchosen();
      expect(await h.sendRuntimeMessage({ type, settings: { adhanChime: false, focusMode: false } })).toEqual({ ok: true });
      await flush();
      expect(h.store.settings.adhanChime).toBe(false);
      expect(h.store.locationConfirmed).toBe(false);
      expect(armed(h)).toEqual([]);
    });

    it('choosing the default place itself catches up no prayer that passed while alerts were off', async () => {
      // Its day is kept (nothing to fetch): Dhuhr, a second ago, is not fired.
      const { h, fetch } = await unchosen();
      const { city, state, country } = DEFAULTS;
      expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { city, state, country } })).toEqual({ ok: true });
      await flush();
      expect(fetch.calls.filter((u) => u.includes('api.aladhan.com'))).toEqual([]);
      expect(h.store.locationConfirmed).toBe(true);
      expect(h.store.nextPrayer.name).toBe('Asr');
      expect(h.alarms.get(ALARM_PRAYER).when).toBe(h.store.nextPrayer.ts);
    });

    it("another place whose times can't be fetched yet: nothing armed for the default's, until its own land", async () => {
      let down = true;
      const { h } = await unchosen({
        fetchRoutes: [['api.aladhan.com', (url) => (down ? { status: 503 } : aladhanPayload({ data: requestedDay(url), meta: { timezone: 'Africa/Casablanca' } }))]],
      });
      expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: CASABLANCA })).toMatchObject({ ok: false });
      await flush();
      expect(h.store).toMatchObject({ locationConfirmed: true, scheduleRefetch: true, schedule: null, nextPrayer: null });
      expect(armed(h)).toEqual([]);
      down = false; // the owed fetch, on the next tick
      await h.fireAlarm(ALARM_TICK);
      await flush();
      expect(h.store.scheduleRefetch).toBe(false);
      expect(h.store.schedule.tz).toBe('Africa/Casablanca');
      expect(h.alarms.get(ALARM_PRAYER)).toEqual({ when: h.store.nextPrayer.ts });
      expect(h.alarms.has(ALARM_BADGE)).toBe(true);
    });

    it("a tick that read the default's day just before that save stores nothing of it after", async () => {
      const { h } = await unchosen({ fetchRoutes: [['api.aladhan.com', () => ({ status: 503 })]] });
      // The tick's read lands between the save's own read and its write.
      const get = chrome.storage.local.get;
      chrome.storage.local.get = (keys, cb) => {
        const r = get(keys, cb);
        if (Array.isArray(keys) && keys.join() === 'schedule,locationConfirmed') queueMicrotask(() => h.fireAlarm(ALARM_TICK));
        return r;
      };
      expect(await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: CASABLANCA })).toMatchObject({ ok: false });
      await flush();
      expect(h.store).toMatchObject({ locationConfirmed: true, schedule: null, nextPrayer: null });
      expect(armed(h)).toEqual([]);
    });

    it("while that place's times are on their way, a tick or a popup open recomputes nothing from the default's", async () => {
      // Then they fail: no Sunnyvale prayer is left for the tabs or the alarms.
      let fail;
      const held = new Promise((resolve) => (fail = () => resolve({ status: 503 })));
      const { h } = await unchosen({ fetchRoutes: [['api.aladhan.com', () => held]] });
      const saved = h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: CASABLANCA });
      await flush();
      const state = h.sendRuntimeMessage({ type: 'GET_STATE' });
      await h.fireAlarm(ALARM_TICK);
      await flush();
      expect(h.store).toMatchObject({ locationConfirmed: true, schedule: null, nextPrayer: null });
      fail();
      expect(await saved).toMatchObject({ ok: false });
      expect(await state).toMatchObject({ nextPrayer: null });
      await flush();
      expect(h.store.nextPrayer).toBeNull();
      expect(armed(h)).toEqual([]);
    });

    it('the place on its way from setup, through the worker as the welcome page sends it', async () => {
      const { h } = await loadBackground();
      await h.fireInstalled({ reason: 'install' });
      await flush();
      expect(h.store.locationConfirmed).toBe(false);
      const { city, state, country, lat, lon, ...prefs } = { ...DEFAULTS, ...CASABLANCA };
      await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: prefs }); // Skip: no place
      expect(h.store.locationConfirmed).toBe(false);
      await h.sendRuntimeMessage({ type: 'SAVE_SETTINGS', settings: { ...prefs, city, state, country, lat, lon } });
      await flush();
      expect(h.store.locationConfirmed).toBe(true);
      expect(h.alarms.has(ALARM_PRAYER)).toBe(true);
    });
  });
});

// Islamic midnight: halfway between sunset and Fajr (Aladhan's midnightMode=1),
// where Isha's time ends for Ibn Baz. Shown like Sunrise: it arms nothing, and
// never costs the day its prayers.
describe('Islamic midnight (the end of Isha\'s time)', () => {
  const NOW = Date.parse('2026-12-19T09:00:00Z'); // 12:00 in Istanbul
  const IST = { ...DEFAULTS, city: 'Istanbul', state: '', country: 'Turkey', method: 13, school: 1 };
  // Aladhan's live answer for Istanbul on 2026-12-19 (method 13, school 1,
  // midnightMode=1): Midnight is 00:11 the next morning, 50 minutes before the
  // sunset-to-sunrise midpoint (01:01) it gives without midnightMode.
  const IST_TIMES = { Fajr: '06:45', Sunrise: '08:17', Dhuhr: '13:06', Asr: '16:01', Sunset: '17:45', Maghrib: '17:45', Isha: '19:12', Midnight: '00:11' };
  const at = (hm, day = '2026-12-19') => Date.parse(`${day}T${hm}:00+03:00`);
  const IST_DAY = {
    date: '2026-12-19',
    tz: 'Europe/Istanbul',
    prayers: PRAYER_ORDER.map((name) => ({ name, time: hhmmTo12h(IST_TIMES[name]), ts: at(IST_TIMES[name]), offsetMin: 180 })),
    sunrise: { time: '08:17 AM', ts: at('08:17'), offsetMin: 180 },
    fetchedAt: NOW - 3600e3,
  };
  const aladhanCalls = (fetch) => fetch.calls.filter((u) => u.includes('api.aladhan.com'));
  const answer = (timings = {}, extra = {}) => [
    'api.aladhan.com',
    (url) => aladhanPayload({ timings: { ...IST_TIMES, ...timings }, meta: { timezone: 'Europe/Istanbul' }, data: requestedDay(url), isoOffset: '+03:00', ...extra }),
  ];
  async function refresh(route, settings = IST) {
    const loaded = await loadBackground({ storage: { settings, schedule: IST_DAY }, fetchRoutes: [route] });
    expect(await loaded.h.sendRuntimeMessage({ type: 'REFRESH' })).toEqual({ ok: true });
    return loaded;
  }

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['Intl', 'nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('asks Aladhan for the midnight between sunset and Fajr (midnightMode=1)', async () => {
    const { fetch } = await refresh(answer());
    expect(aladhanCalls(fetch)).toEqual([
      'https://api.aladhan.com/v1/timingsByCity/19-12-2026?city=Istanbul&country=Turkey&method=13&school=1&midnightMode=1&iso8601=true',
    ]);
  });

  it.each([
    ['dated the next day, as Aladhan writes it', '2026-12-20T00:11:00+03:00'],
    ['dated the requested day', '00:11'], // the mock dates a plain time on the day asked for
  ])('keeps a Midnight past 00:00 on the night after the day (%s)', async (_label, midnight) => {
    const { h } = await refresh(answer({ Midnight: midnight }));
    expect(h.store.schedule.midnight).toEqual({ time: '12:11 AM', ts: at('00:11', '2026-12-20'), offsetMin: 180 });
  });

  it('keeps a Midnight before 00:00 on the day itself', async () => {
    const { h } = await refresh(answer({ Midnight: '23:26' }));
    expect(h.store.schedule.midnight).toEqual({ time: '11:26 PM', ts: at('23:26'), offsetMin: 180 });
  });

  it('reads Midnight from an answer without offsets too', async () => {
    const { h } = await refresh(answer({}, { plain: true }));
    expect(h.store.schedule.midnight).toEqual({ time: '12:11 AM', ts: at('00:11', '2026-12-20') });
  });

  it('is not moved by the prayer-time adjustments', async () => {
    const { h } = await refresh(answer(), { ...IST, adjustMinutes: { Fajr: -5, Dhuhr: 0, Asr: 0, Maghrib: 5, Isha: 5 } });
    expect(h.store.schedule.prayers.find((p) => p.name === 'Isha')).toMatchObject({ time: '07:17 PM', adjustMin: 5 });
    expect(h.store.schedule.midnight).toEqual({ time: '12:11 AM', ts: at('00:11', '2026-12-20'), offsetMin: 180 });
  });

  it.each([
    ['unreadable', '--:--'],
    ['an iso8601 time without its offset', '2026-12-20T00:11:00'],
    ['a plain time beside iso8601 ones', '00:11 (+03)'],
    ['missing', undefined],
  ])('leaves out a Midnight that is %s, and still stores the day', async (_label, midnight) => {
    const { h } = await refresh(answer({ Midnight: midnight, Asr: '16:02' }));
    expect(h.store.schedule.midnight).toBeNull();
    expect(h.store.schedule.prayers.find((p) => p.name === 'Asr').time).toBe('04:02 PM');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('arms nothing at Midnight: after Isha the next alarm is Fajr', async () => {
    jest.setSystemTime(at('21:00'));
    const { h } = await refresh(answer());
    expect(h.store.schedule.midnight.ts).toBe(at('00:11', '2026-12-20'));
    expect(h.store.nextPrayer).toEqual({ name: 'Fajr', time: '06:45 AM', ts: at('06:45', '2026-12-20') });
    expect(h.alarms.get(ALARM_PRAYER).when).toBe(at('06:45', '2026-12-20'));
  });
});
