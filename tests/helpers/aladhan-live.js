// Aladhan's live answers (timingsByCity, school=0, midnightMode=1 as the worker
// asks), as fetched for these tests and kept verbatim. Each time carries the day
// asked for, even one past midnight: in Oslo (method 3) Isha comes at 00:12, after
// Maghrib at 22:44, yet it is dated on the day asked for, while Midnight is dated
// on the next day. In Reykjavik Maghrib (00:04) and Isha (00:52) are both past
// midnight. With method 7 Oslo's Isha (23:56) comes before midnight.

// method=3&school=0&midnightMode=1&iso8601=true, by Aladhan's DD-MM-YYYY date.
export const OSLO_ISO = {
  '20-06-2026': { Fajr: '2026-06-20T02:21:00+02:00', Sunrise: '2026-06-20T03:54:00+02:00', Dhuhr: '2026-06-20T13:19:00+02:00', Asr: '2026-06-20T18:00:00+02:00', Sunset: '2026-06-20T22:44:00+02:00', Maghrib: '2026-06-20T22:44:00+02:00', Isha: '2026-06-20T00:11:00+02:00', Imsak: '2026-06-20T02:11:00+02:00', Midnight: '2026-06-21T00:32:00+02:00', Firstthird: '2026-06-20T23:56:00+02:00', Lastthird: '2026-06-21T01:08:00+02:00' },
  '21-06-2026': { Fajr: '2026-06-21T02:21:00+02:00', Sunrise: '2026-06-21T03:54:00+02:00', Dhuhr: '2026-06-21T13:19:00+02:00', Asr: '2026-06-21T18:00:00+02:00', Sunset: '2026-06-21T22:44:00+02:00', Maghrib: '2026-06-21T22:44:00+02:00', Isha: '2026-06-21T00:12:00+02:00', Imsak: '2026-06-21T02:11:00+02:00', Midnight: '2026-06-22T00:32:00+02:00', Firstthird: '2026-06-21T23:56:00+02:00', Lastthird: '2026-06-22T01:08:00+02:00' },
  '22-06-2026': { Fajr: '2026-06-22T02:21:00+02:00', Sunrise: '2026-06-22T03:54:00+02:00', Dhuhr: '2026-06-22T13:19:00+02:00', Asr: '2026-06-22T18:01:00+02:00', Sunset: '2026-06-22T22:44:00+02:00', Maghrib: '2026-06-22T22:44:00+02:00', Isha: '2026-06-22T00:12:00+02:00', Imsak: '2026-06-22T02:11:00+02:00', Midnight: '2026-06-23T00:32:00+02:00', Firstthird: '2026-06-22T23:56:00+02:00', Lastthird: '2026-06-23T01:09:00+02:00' },
};

// method=3&school=0&midnightMode=1 without iso8601: the same 21 June, as plain 'HH:MM'.
export const OSLO_PLAIN_0621 = { Fajr: '02:21', Sunrise: '03:54', Dhuhr: '13:19', Asr: '18:00', Sunset: '22:44', Maghrib: '22:44', Isha: '00:12', Imsak: '02:11', Midnight: '00:32', Firstthird: '23:56', Lastthird: '01:08' };

// Oslo, method=7&school=0&midnightMode=1&iso8601=true, 21 June 2026: Isha before midnight.
export const OSLO_M7_0621 = { Fajr: '2026-06-21T02:22:00+02:00', Sunrise: '2026-06-21T03:54:00+02:00', Dhuhr: '2026-06-21T13:19:00+02:00', Asr: '2026-06-21T18:00:00+02:00', Sunset: '2026-06-21T22:44:00+02:00', Maghrib: '2026-06-21T23:07:00+02:00', Isha: '2026-06-21T23:56:00+02:00', Imsak: '2026-06-21T02:12:00+02:00', Midnight: '2026-06-22T00:33:00+02:00', Firstthird: '2026-06-21T23:57:00+02:00', Lastthird: '2026-06-22T01:10:00+02:00' };

// Reykjavik, method=3&school=0&midnightMode=1&iso8601=true, 21 June 2026 (Atlantic/Reykjavik, +00:00).
export const REYKJAVIK_0621 = { Fajr: '2026-06-21T02:04:00+00:00', Sunrise: '2026-06-21T02:55:00+00:00', Dhuhr: '2026-06-21T13:30:00+00:00', Asr: '2026-06-21T18:22:00+00:00', Sunset: '2026-06-21T00:04:00+00:00', Maghrib: '2026-06-21T00:04:00+00:00', Isha: '2026-06-21T00:52:00+00:00', Imsak: '2026-06-21T01:54:00+00:00', Midnight: '2026-06-22T01:04:00+00:00', Firstthird: '2026-06-21T00:44:00+00:00', Lastthird: '2026-06-22T01:24:00+00:00' };

// The schedule the worker stores from OSLO_ISO['21-06-2026'] (without fetchedAt):
// Isha on the night after the 21st, at 00:12 on the 22nd, and Islamic midnight after
// it at 00:32.
const at = (iso) => Date.parse(iso);
export const OSLO_STORED_0621 = {
  date: '2026-06-21',
  prayers: [
    { name: 'Fajr', time: '02:21 AM', ts: at('2026-06-21T02:21:00+02:00'), offsetMin: 120 },
    { name: 'Dhuhr', time: '01:19 PM', ts: at('2026-06-21T13:19:00+02:00'), offsetMin: 120 },
    { name: 'Asr', time: '06:00 PM', ts: at('2026-06-21T18:00:00+02:00'), offsetMin: 120 },
    { name: 'Maghrib', time: '10:44 PM', ts: at('2026-06-21T22:44:00+02:00'), offsetMin: 120 },
    { name: 'Isha', time: '12:12 AM', ts: at('2026-06-22T00:12:00+02:00'), offsetMin: 120 },
  ],
  sunrise: { time: '03:54 AM', ts: at('2026-06-21T03:54:00+02:00'), offsetMin: 120 },
  midnight: { time: '12:32 AM', ts: at('2026-06-22T00:32:00+02:00'), offsetMin: 120 },
  tz: 'Europe/Oslo',
};
