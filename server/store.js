import { normalizeEvent, sortEvents } from './calendar.js';
import { buildWeather } from './weather.js';
import { snowDayOutlook, noSchoolOn } from './snowday.js';
import { houseExceptions, lightCount, climateSummary, sceneList, applianceStatus } from './house.js';

const CALENDAR_REFRESH_MS = 5 * 60e3;
const FORECAST_REFRESH_MS = 30 * 60e3;
const FORECAST_MIN_GAP_MS = 10 * 60e3;
const EMIT_DEBOUNCE_MS = 400;
const POLL_STATES_MS = 30e3; // only while the WebSocket isn't delivering live updates

/**
 * Keeps the latest HA data in memory and turns it into one snapshot the
 * tablet renders. Live entity states arrive over the WebSocket; calendars
 * and forecasts are polled because HA doesn't push them.
 */
const DONE_STATES = ['on', 'true', 'done', 'completed', 'yes'];
function isDone(st) {
  return !!st && DONE_STATES.includes(String(st.state).toLowerCase());
}

export class Store {
  constructor(config, source, { log = console, now = () => new Date() } = {}) {
    this.config = config;
    this.source = source;
    this.log = log;
    this.now = now;
    this.states = new Map();
    this.events = new Map(); // calendar entity -> normalized events
    this.calendarErrors = new Map();
    this.hourly = [];
    this.daily = [];
    this.hourlyLog = new Map(); // datetime -> hourly entry, kept ~36h so last night's snow still counts at 5 AM
    this.forecastAt = 0;
    this.connected = false;
    this.lastUpdate = null;
    this.listeners = new Set();
    this.emitTimer = null;
    this.timers = [];
    this.version = String(Date.now());
    this.cameraAlerts = new Map(); // camera entity -> { at, by }

    this.watched = new Set([
      ...config.calendars.map((c) => c.entity),
      ...config.scenes.map((s) => s.entity),
      ...config.house.map((h) => h.entity),
      ...(config.weather ? [config.weather.entity] : []),
      ...(config.climate ? [config.climate.entity] : []),
      ...config.appliances.flatMap((a) => [a.state, a.remaining].filter(Boolean)),
      ...config.cameras.flatMap((c) => c.triggers),
      ...config.tasks.map((t) => t.entity),
      ...(config.lights || []),
    ]);
  }

  isRelevant(id) {
    return this.watched.has(id) || (!this.config.lights && id.startsWith('light.'));
  }

  async start() {
    this.source.connect({
      onState: (id, st) => this.handleState(id, st),
      onStatus: (up) => {
        this.connected = up;
        if (up) this.refreshStates();
        this.scheduleEmit();
      },
    });
    await Promise.all([this.refreshStates(), this.refreshCalendars(), this.refreshForecast()]);
    this.timers.push(setInterval(() => this.refreshCalendars(), CALENDAR_REFRESH_MS));
    this.timers.push(setInterval(() => this.refreshForecast(), FORECAST_REFRESH_MS));
    this.timers.push(setInterval(() => { if (!this.connected) this.refreshStates(); }, POLL_STATES_MS));
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    clearTimeout(this.emitTimer);
  }

  handleState(id, st) {
    if (!this.isRelevant(id)) return;
    this.checkCameraTrigger(id, this.states.get(id), st);
    if (st) this.states.set(id, st);
    else this.states.delete(id);
    this.lastUpdate = this.now();

    // A calendar entity flips on/off as events start and end; a good moment to re-read it.
    if (id.startsWith('calendar.')) this.refreshCalendars([id]);
    if (this.config.weather && id === this.config.weather.entity
        && this.now().getTime() - this.forecastAt > FORECAST_MIN_GAP_MS) {
      this.refreshForecast();
    }
    this.scheduleEmit();
  }

  /**
   * A trigger fires when a binary_sensor turns on, or an event.* entity
   * records a new event (its state is the event's timestamp). Bulk state
   * reloads don't go through here, so a reconnect never pops the camera up.
   */
  checkCameraTrigger(id, prev, next) {
    if (!next) return;
    const fired = id.startsWith('event.')
      ? !!prev && next.state !== prev.state && next.state !== 'unavailable' && next.state !== 'unknown'
      : next.state === 'on' && (!prev || prev.state !== 'on');
    if (!fired) return;
    const by = (next.attributes && next.attributes.friendly_name) || id;
    for (const cam of this.config.cameras) {
      if (cam.triggers.includes(id)) this.cameraAlerts.set(cam.entity, { at: this.now().toISOString(), by });
    }
  }

  async cameraSnapshot(entity, width) {
    if (!this.config.cameras.some((c) => c.entity === entity)) {
      const err = new Error('Unknown camera');
      err.status = 404;
      throw err;
    }
    return this.source.cameraSnapshot(entity, width);
  }

  async refreshStates() {
    try {
      const all = await this.source.getStates();
      this.states.clear();
      for (const st of all) {
        if (this.isRelevant(st.entity_id)) this.states.set(st.entity_id, st);
      }
      this.lastUpdate = this.now();
      this.scheduleEmit();
    } catch (err) {
      this.log.error('Failed to load states:', err.message);
    }
  }

  async refreshCalendars(only) {
    const { start, end } = this.agendaRange();
    const cals = this.config.calendars.filter((c) => !only || only.includes(c.entity));
    await Promise.all(cals.map(async (cal) => {
      try {
        const raw = await this.source.getCalendarEvents(cal.entity, start, end);
        this.events.set(cal.entity, raw.map((e) => normalizeEvent(e, cal)).filter(Boolean));
        this.calendarErrors.delete(cal.entity);
      } catch (err) {
        // Keep showing the last good copy rather than blanking the agenda.
        this.calendarErrors.set(cal.entity, err.message);
        this.log.error(`Failed to load ${cal.entity}:`, err.message);
      }
    }));
    this.scheduleEmit();
  }

  async refreshForecast() {
    if (!this.config.weather) return;
    this.forecastAt = this.now().getTime();
    const entity = this.config.weather.entity;
    const [hourly, daily] = await Promise.allSettled([
      this.source.getForecast(entity, 'hourly'),
      this.source.getForecast(entity, 'daily'),
    ]);
    if (hourly.status === 'fulfilled') {
      this.hourly = hourly.value;
      const cutoff = this.now().getTime() - 36 * 3600e3;
      for (const h of this.hourly) this.hourlyLog.set(h.datetime, h);
      for (const k of this.hourlyLog.keys()) if (Date.parse(k) < cutoff) this.hourlyLog.delete(k);
    }
    else this.log.error('Hourly forecast failed:', hourly.reason.message);
    if (daily.status === 'fulfilled') this.daily = daily.value;
    else this.log.error('Daily forecast failed:', daily.reason.message);
    this.scheduleEmit();
  }

  /** From local midnight today through the end of the agenda window. */
  agendaRange() {
    const start = this.now();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + this.config.agendaDays);
    return { start, end };
  }

  snowDay(now) {
    const c = this.config;
    if (!c.snowDay || !c.weather) return null;
    const st = this.states.get(c.weather.entity);
    const a = (st && st.attributes) || {};
    const opts = c.snowDay;
    const schoolEvents = opts.schoolCalendar ? this.events.get(opts.schoolCalendar) : null;
    return snowDayOutlook({
      hourly: [...this.hourlyLog.values()].sort((x, y) => Date.parse(x.datetime) - Date.parse(y.datetime)),
      daily: this.daily,
      tempUnit: a.temperature_unit || '°F',
      precipUnit: a.precipitation_unit || 'in',
      now,
      opts,
      isNoSchool: (d) => !!schoolEvents && noSchoolOn(schoolEvents, d, opts.noSchoolKeywords),
    });
  }

  async activateScene(entity) {
    if (!this.config.scenes.some((s) => s.entity === entity)) {
      const err = new Error('Unknown scene');
      err.status = 404;
      throw err;
    }
    await this.source.turnOnScene(entity);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  scheduleEmit() {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      const snap = this.snapshot();
      for (const fn of this.listeners) fn(snap);
    }, EMIT_DEBOUNCE_MS);
    this.emitTimer.unref?.();
  }

  snapshot() {
    const c = this.config;
    const now = this.now();
    const events = sortEvents([...this.events.values()].flat());
    const scenes = sceneList(c.scenes, this.states);
    return {
      version: this.version,
      generatedAt: now.toISOString(),
      lastUpdate: this.lastUpdate ? this.lastUpdate.toISOString() : null,
      connected: this.connected,
      mock: c.mock,
      settings: { agendaDays: c.agendaDays, clock24h: c.clock24h, display: c.display },
      calendars: c.calendars.map((cal) => ({
        id: cal.entity,
        name: cal.name,
        color: cal.color,
        busyOnly: cal.busyOnly,
        headsUp: cal.headsUp,
        error: this.calendarErrors.has(cal.entity),
      })),
      events,
      weather: c.weather
        ? buildWeather(this.states.get(c.weather.entity), this.hourly, this.daily, now)
        : null,
      snowDay: this.snowDay(now),
      scenes: scenes.list,
      currentScene: scenes.current,
      lights: lightCount(c.lights, this.states),
      house: houseExceptions(c.house, this.states),
      houseTotal: c.house.length,
      climate: climateSummary(c.climate, this.states),
      appliances: applianceStatus(c.appliances, this.states, now),
      // The tablet decides which tasks are due right now (its own clock and time zone).
      tasks: c.tasks.map((t) => ({
        name: t.name, days: t.days, from: t.from, until: t.until,
        done: isDone(this.states.get(t.entity)),
      })),
      cameras: c.cameras.map((cam) => {
        const alert = this.cameraAlerts.get(cam.entity);
        const fresh = alert && now - new Date(alert.at) < cam.popupSeconds * 1000;
        return { entity: cam.entity, name: cam.name, popupSeconds: cam.popupSeconds, alert: fresh ? alert : null };
      }),
    };
  }
}
