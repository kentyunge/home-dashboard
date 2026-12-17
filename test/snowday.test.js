import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snowDayOutlook, nextSchoolDay, noSchoolOn, SNOW_DAY_DEFAULTS } from '../server/snowday.js';

// Local-time dates so these pass in any TZ. Dec 2026: 16 Wed, 17 Thu, 18 Fri, 19 Sat, 21 Mon.
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m);
const opts = { ...SNOW_DAY_DEFAULTS };

/** Hourly entries from (day d1, hour h1) for n hours, with fields from fn(hourOfDay). */
function hours(d1, h1, n, fn) {
  return Array.from({ length: n }, (_, i) => {
    const t = at(d1, h1 + i);
    return { datetime: t.toISOString(), ...fn(t.getHours()) };
  });
}
const dry = () => ({ condition: 'cloudy', temperature: 30, precipitation: 0 });

test('nextSchoolDay: tomorrow in the evening, today before the decision time, skips weekends', () => {
  assert.equal(nextSchoolDay(at(16, 19), opts).getDate(), 17);
  assert.equal(nextSchoolDay(at(17, 5, 30), opts).getDate(), 17);
  assert.equal(nextSchoolDay(at(17, 6, 0), opts).getDate(), 18);
  assert.equal(nextSchoolDay(at(18, 15), opts).getDate(), 21); // Friday afternoon -> Monday
  assert.equal(nextSchoolDay(at(16, 19), opts, (d) => d === '2026-12-17').getDate(), 18);
});

test('no snow or ice forecast -> nothing shown', () => {
  assert.equal(snowDayOutlook({ hourly: hours(16, 12, 30, dry), now: at(16, 12), opts }), null);
});

test('about 4 inches overnight at 25°F is a good chance; most of it before buses adds weight', () => {
  // 0.03 in liquid/hour × 12:1 ≈ 0.36 in snow/hour, 9 PM–8 AM ≈ 4 in
  const hourly = hours(16, 12, 30, (h) => (h >= 21 || h < 8
    ? { condition: 'snowy', temperature: 25, precipitation: 0.03 } : dry()));
  const o = snowDayOutlook({ hourly, now: at(16, 15), opts });
  assert.equal(o.date, '2026-12-17');
  assert.ok(o.chance >= 60 && o.chance <= 80, `chance ${o.chance}`);
  assert.ok(o.snowLow >= 2 && o.snowHigh <= 6, `${o.snowLow}-${o.snowHigh}`);
  assert.equal(o.ice, false);
  assert.equal(o.basis, 'hourly');
});

test('a dusting is shown with a low chance', () => {
  const hourly = hours(16, 12, 30, (h) => (h === 23 || h === 0
    ? { condition: 'snowy', temperature: 30, precipitation: 0.03 } : dry()));
  const o = snowDayOutlook({ hourly, now: at(16, 15), opts });
  assert.ok(o.chance <= 10, `chance ${o.chance}`);
});

test('freezing rain counts as ice and pushes the chance up', () => {
  const hourly = hours(16, 12, 30, (h) => (h >= 3 && h < 7
    ? { condition: 'rainy', temperature: 30, precipitation: 0.05 } : dry()));
  const o = snowDayOutlook({ hourly, now: at(16, 15), opts });
  assert.equal(o.ice, true);
  assert.ok(o.chance >= 75, `chance ${o.chance}`);
});

test('rain above freezing is ignored', () => {
  const hourly = hours(16, 12, 30, () => ({ condition: 'rainy', temperature: 40, precipitation: 0.1 }));
  assert.equal(snowDayOutlook({ hourly, now: at(16, 15), opts }), null);
});

test('sensitivity scales the chance; metric units convert', () => {
  const hourly = hours(16, 12, 30, (h) => (h >= 21 || h < 8
    ? { condition: 'snowy', temperature: 25, precipitation: 0.015 } : dry()));
  const base = snowDayOutlook({ hourly, now: at(16, 15), opts }).chance;
  const eager = snowDayOutlook({ hourly, now: at(16, 15), opts: { ...opts, sensitivity: 2 } }).chance;
  const tough = snowDayOutlook({ hourly, now: at(16, 15), opts: { ...opts, sensitivity: 0.5 } }).chance;
  assert.ok(eager > base && base > tough, `${tough} < ${base} < ${eager}`);

  const metric = hourly.map((x) => ({ ...x, temperature: (x.temperature - 32) * 5 / 9, precipitation: x.precipitation * 25.4 }));
  const m = snowDayOutlook({ hourly: metric, tempUnit: '°C', precipUnit: 'mm', now: at(16, 15), opts });
  assert.equal(m.unit, 'cm');
  assert.equal(m.chance, base);
});

test('falls back to the daily forecast when hourly does not reach the morning', () => {
  const daily = [
    { datetime: at(16, 12).toISOString(), condition: 'snowy', temperature: 28, templow: 20, precipitation: 0.4 },
    { datetime: at(17, 12).toISOString(), condition: 'snowy', temperature: 27, templow: 18, precipitation: 0.4 },
  ];
  const o = snowDayOutlook({ hourly: [], daily, now: at(16, 10), opts });
  assert.equal(o.basis, 'daily');
  assert.ok(o.chance >= 40, `chance ${o.chance}`);
});

test('noSchoolOn matches all-day "no school" style events', () => {
  const events = [{ allDay: true, start: '2026-12-21', end: '2027-01-02', title: 'Winter Break' }];
  assert.equal(noSchoolOn(events, '2026-12-22'), true);
  assert.equal(noSchoolOn(events, '2026-12-18'), false);
  assert.equal(noSchoolOn([{ allDay: false, start: '2026-12-22T10:00:00Z', end: '2026-12-22T11:00:00Z', title: 'No school meeting' }], '2026-12-22'), false);
});
