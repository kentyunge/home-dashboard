/**
 * Snow day outlook: a heuristic chance that school closes on the next
 * school morning, from the hourly (or, failing that, daily) forecast.
 *
 * There is no official signal to read, so this mirrors what snow-day
 * calculators do: estimate snow and ice that fall between the afternoon
 * before and the morning commute, weight snow that lands right before
 * buses run, add a little for extreme cold, then scale by how readily the
 * district closes (`sensitivity`). It is an estimate, not a prediction
 * trained on the district's history.
 */

const DAY_CODES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const RAINY = ['rainy', 'pouring', 'lightning-rainy'];
const ICY = ['snowy-rainy', 'hail'];

// Expected inches of snow -> base chance (%), interpolated between points.
const SNOW_CURVE = [[0, 0], [0.5, 3], [1, 10], [2, 25], [3, 40], [4, 55], [6, 75], [8, 87], [12, 95]];

export const SNOW_DAY_DEFAULTS = {
  schoolDays: ['mon', 'tue', 'wed', 'thu', 'fri'],
  decisionTime: '06:00', // after this on a school day, look at the next one
  sensitivity: 1, // >1: district closes more readily; <1: less
  schoolCalendar: null, // calendar.* with "No School" style all-day events
  noSchoolKeywords: ['no school', 'break', 'holiday', 'vacation', 'closed', 'teacher workday', 'in-service', 'inservice', 'recess'],
};

/**
 * @param {object} p
 * @param {object[]} p.hourly  HA hourly forecast (may include past hours)
 * @param {object[]} p.daily   HA daily forecast
 * @param {string} p.tempUnit  '°F' | '°C'
 * @param {string} p.precipUnit 'in' | 'mm'
 * @param {Date} p.now
 * @param {object} p.opts      SNOW_DAY_DEFAULTS shape
 * @param {(ymd: string) => boolean} [p.isNoSchool]
 * @returns {null | {date, chance, snowLow, snowHigh, unit, ice, basis}}
 */
export function snowDayOutlook({ hourly = [], daily = [], tempUnit = '°F', precipUnit = 'in', now = new Date(), opts = SNOW_DAY_DEFAULTS, isNoSchool = () => false }) {
  const target = nextSchoolDay(now, opts, isNoSchool);
  if (!target) return null;

  const start = new Date(target);
  start.setHours(-9, 0, 0, 0); // 3 PM the day before
  const end = new Date(target);
  end.setHours(9, 0, 0, 0); // through the morning commute
  const morningFrom = new Date(target).setHours(2, 0, 0, 0);
  const morningTo = new Date(target).setHours(8, 0, 0, 0);

  const toF = (t) => (typeof t !== 'number' ? null : tempUnit.includes('C') ? t * 9 / 5 + 32 : t);
  const toIn = (p) => (typeof p !== 'number' ? null : precipUnit === 'mm' ? p / 25.4 : p);

  const hours = hourly.filter((h) => {
    const t = new Date(h.datetime).getTime();
    return t >= start.getTime() && t < end.getTime();
  });
  const hourlyCovers = hours.some((h) => new Date(h.datetime).getTime() >= morningFrom);

  let snow = 0;
  let morningSnow = 0;
  let iceHours = 0;
  let iceLiquid = 0;
  let minT = Infinity;
  let basis = 'hourly';

  if (hourlyCovers) {
    for (const h of hours) {
      const t = toF(h.temperature);
      if (t != null) minT = Math.min(minT, t);
      const liquid = liquidFor(h, toIn(h.precipitation));
      if (!liquid) continue;
      const at = new Date(h.datetime).getTime();
      if (ICY.includes(h.condition) || (RAINY.includes(h.condition) && t != null && t <= 32)) {
        iceHours++;
        iceLiquid += liquid;
      } else if (h.condition === 'snowy' || (t != null && t <= 33)) {
        const inches = liquid * snowRatio(t);
        snow += inches;
        if (at >= morningFrom && at < morningTo) morningSnow += inches;
      }
    }
  } else {
    // Daily fallback: half of the day before's precipitation, half of the school day's.
    basis = 'daily';
    const days = [addDays(target, -1), target];
    for (const [i, day] of days.entries()) {
      const d = (daily || []).find((x) => sameDay(new Date(x.datetime), day));
      if (!d) continue;
      const lo = toF(d.templow ?? d.temperature);
      if (lo != null) minT = Math.min(minT, lo);
      const liquid = liquidFor(d, toIn(d.precipitation), 0.3) * 0.5;
      if (!liquid) continue;
      if (ICY.includes(d.condition)) {
        iceHours += 2;
        iceLiquid += liquid;
      } else if (d.condition === 'snowy' || (lo != null && lo <= 30)) {
        const inches = liquid * snowRatio(lo);
        snow += inches;
        if (i === 1) morningSnow += inches;
      }
    }
  }

  if (snow < 0.3 && iceHours === 0) return null;

  let pts = interpolate(SNOW_CURVE, snow);
  if (iceHours > 0) pts = Math.max(pts, 20 + 15 * Math.min(iceHours, 4));
  if (iceLiquid >= 0.1) pts = Math.max(pts, 75);
  if (morningSnow >= 1) pts += 10;
  if (minT <= 0) pts += 10;
  else if (minT <= 10 && snow >= 1) pts += 5;
  pts = Math.min(pts, 99) / 100;

  const sens = typeof opts.sensitivity === 'number' && opts.sensitivity > 0 ? opts.sensitivity : 1;
  let chance = 100 * (1 - (1 - pts) ** sens);
  chance = Math.max(0, Math.min(95, Math.round(chance / 5) * 5));

  const metric = tempUnit.includes('C') || precipUnit === 'mm';
  const k = metric ? 2.54 : 1;
  return {
    date: ymd(target),
    chance,
    snowLow: Math.floor(snow * 0.7 * k),
    snowHigh: Math.max(1, Math.ceil(snow * 1.3 * k)),
    unit: metric ? 'cm' : 'in',
    ice: iceHours > 0,
    basis,
  };
}

/** The next school morning whose closing decision hasn't been made yet. */
export function nextSchoolDay(now, opts, isNoSchool = () => false) {
  const [dh, dm] = String(opts.decisionTime || '06:00').split(':').map(Number);
  const days = opts.schoolDays && opts.schoolDays.length ? opts.schoolDays : SNOW_DAY_DEFAULTS.schoolDays;
  for (let i = 0; i < 4; i++) {
    const day = addDays(startOfDay(now), i);
    if (!days.includes(DAY_CODES[day.getDay()])) continue;
    if (i === 0) {
      const decided = new Date(day);
      decided.setHours(dh, dm || 0, 0, 0);
      if (now >= decided) continue;
    }
    if (isNoSchool(ymd(day))) continue;
    return day;
  }
  return null; // e.g. a long weekend beyond the forecast's useful range
}

/** True when `events` has an all-day "no school"-style event covering ymd. */
export function noSchoolOn(events, ymdStr, keywords = SNOW_DAY_DEFAULTS.noSchoolKeywords) {
  return (events || []).some((e) => e.allDay && e.start <= ymdStr && e.end > ymdStr
    && keywords.some((k) => e.title.toLowerCase().includes(k)));
}

// Liquid inches for one forecast period. Uses the amount when the provider
// gives one; otherwise a modest guess from the condition and probability.
function liquidFor(p, amountIn, perPeriodGuess = 0.04) {
  if (amountIn != null) return amountIn > 0 ? amountIn : 0;
  const wet = p.condition === 'snowy' || ICY.includes(p.condition) || RAINY.includes(p.condition);
  if (!wet) return 0;
  const prob = typeof p.precipitation_probability === 'number' ? p.precipitation_probability / 100 : 0.7;
  return perPeriodGuess * prob;
}

// Inches of snow per inch of liquid: colder air makes fluffier snow.
function snowRatio(tempF) {
  if (tempF == null) return 10;
  if (tempF <= 15) return 15;
  if (tempF <= 25) return 12;
  if (tempF <= 31) return 10;
  return 8;
}

function interpolate(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i];
    if (x <= x1) {
      const [x0, y0] = points[i - 1];
      return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  return points[points.length - 1][1];
}

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function addDays(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
