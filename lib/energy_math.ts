'use strict';

/**
 * Pure helpers for turning the inverter's "today" counters into the
 * ever-increasing totals Homey Energy expects, for billing-cycle maths,
 * and for working out solar power on inverters that do not report it.
 * No Homey imports here, so this file can be unit tested with plain Node.
 */

export interface IAccumulator {
  total: number;            // kWh, only ever increases
  lastDaily: number | null; // last seen value of the daily counter
  lastDay: string | null;   // local date (YYYY-MM-DD) of that value
}

export interface IAccumulators {
  [name: string]: IAccumulator;
}

export interface IDaySnapshots {
  [day: string]: number; // total at the start of that local day
}

export interface IKeyValueItem {
  key: string | null;
  value: string;
  unit?: string;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Local calendar date as YYYY-MM-DD in the given IANA time zone. */
export function localDay(date: Date, timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const get = (t: string) => parts.find(p => p.type === t)?.value;
    const y = get('year'), m = get('month'), d = get('day');
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch (e) {
    // fall through to UTC
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Feed a daily counter (resets at midnight on the inverter) into a running total.
 * A drop is treated as the midnight reset only when the day changed or the
 * value at least halved; smaller drops are counter jitter and are ignored.
 */
export function accumulate(acc: IAccumulator | undefined, daily: number, day: string): IAccumulator {
  const a: IAccumulator = acc ? { ...acc } : { total: 0, lastDaily: null, lastDay: null };
  if (typeof daily !== 'number' || !isFinite(daily) || daily < 0) return a;

  if (a.lastDaily === null) {
    // first reading: start the total at what was already counted today
    a.total = round3(a.total + daily);
    a.lastDaily = daily;
    a.lastDay = day;
    return a;
  }

  if (daily >= a.lastDaily) {
    a.total = round3(a.total + (daily - a.lastDaily));
    a.lastDaily = daily;
    a.lastDay = day;
    return a;
  }

  const isReset = day !== a.lastDay || daily <= a.lastDaily * 0.5;
  if (isReset) {
    a.total = round3(a.total + daily);
    a.lastDaily = daily;
    a.lastDay = day;
  }
  return a;
}

/**
 * The day a counter reset belongs to, or null when `date` is not near midnight.
 * A reset at 23:57 starts the next day; one at 00:03 started the current day.
 */
export function resetDayFor(date: Date, timeZone?: string, windowMs = 2 * 3600 * 1000): string | null {
  const earlier = localDay(new Date(date.getTime() - windowMs), timeZone);
  const later = localDay(new Date(date.getTime() + windowMs), timeZone);
  return earlier === later ? null : later;
}

/**
 * Remember what the total was when each day began. Keeps `keep` days.
 * The day really starts when the inverter resets its daily counter, which can
 * be a few minutes either side of midnight on Homey's clock. A snapshot taken
 * at the date change is therefore provisional; a reset seen near midnight
 * (resetDay, from resetDayFor) sets the real one.
 */
export function snapshotDay(days: IDaySnapshots | undefined, day: string, before: IAccumulator | undefined, after: IAccumulator, daily: number, resetDay: string | null = null, keep = 400): IDaySnapshots {
  const d: IDaySnapshots = { ...(days || {}) };
  const valid = typeof daily === 'number' && isFinite(daily) && daily >= 0;

  if (valid) {
    const first = !before || before.lastDaily === null;
    const wasReset = !first && daily < (before as IAccumulator).lastDaily! && after.lastDaily === daily;
    const startOfCounter = round3(Math.max(0, after.total - daily));

    if (first) {
      d[day] = startOfCounter;
    } else if (wasReset && resetDay) {
      d[resetDay] = startOfCounter;
    }

    if (d[day] === undefined) {
      const sameDay = (before as IAccumulator).lastDay === day;
      d[day] = (sameDay || wasReset) ? startOfCounter : after.total;
    }
  }

  const keys = Object.keys(d).sort();
  while (keys.length > keep) delete d[keys.shift() as string];
  return d;
}

export function isDay(value: any): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

/**
 * kWh imported since the start of `cycleStart` (YYYY-MM-DD).
 * Uses the first recorded day on or after the start date, so a start date
 * can be entered after the fact. An empty or invalid date counts from the
 * first day on record; a future date gives 0.
 */
export function cycleEnergy(days: IDaySnapshots | undefined, total: number, cycleStart: any): number {
  const keys = Object.keys(days || {}).sort();
  if (!keys.length) return 0;
  let key: string | undefined = keys[0];
  if (isDay(cycleStart)) {
    const start = (cycleStart as string).trim();
    key = keys.find(k => k >= start);
    if (key === undefined) return 0;
  }
  return round3(Math.max(0, total - (days as IDaySnapshots)[key]));
}

/**
 * kWh imported from the start of `start` up to the start of `end` (both
 * YYYY-MM-DD), using the first recorded day on or after each. When `end` has
 * no snapshot yet, counts up to `total`.
 */
export function energyBetween(days: IDaySnapshots | undefined, total: number, start: string, end: string): number {
  const keys = Object.keys(days || {}).sort();
  const from = keys.find(k => k >= start);
  if (from === undefined || from >= end) return 0;
  const to = keys.find(k => k >= end);
  const endTotal = to === undefined ? total : (days as IDaySnapshots)[to];
  return round3(Math.max(0, endTotal - (days as IDaySnapshots)[from]));
}

/**
 * kWh imported on each recorded day, from the per-day snapshots. A finished
 * day is the difference to the next day's snapshot; `today` counts up to
 * `total`. A day followed by a gap in the records is left out, because the
 * energy up to the next snapshot belongs to several days.
 */
export function dailyEnergy(days: IDaySnapshots | undefined, total: number, today: string): { [day: string]: number } {
  const d = days || {};
  const out: { [day: string]: number } = {};
  for (const day of Object.keys(d)) {
    const next = d[addDays(day, 1)];
    let end: number | undefined;
    if (day === today) end = total;
    else if (day < today && typeof next === 'number') end = next;
    if (end === undefined || !isFinite(end)) continue;
    out[day] = round3(Math.max(0, end - d[day]));
  }
  return out;
}

/**
 * A date as YYYY-MM-DD, from YYYY-MM-DD or Homey's date picker (DD-MM-YYYY).
 * Returns null for anything that is not a real calendar date.
 */
export function toIsoDay(value: any): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  let y: number, mo: number, d: number;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(v);
    if (!m) return null;
    d = +m[1]; mo = +m[2]; y = +m[3];
  }
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** A YYYY-MM-DD day moved by `n` calendar days. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * The first day of the new cycle, from a date the user gives as either the
 * first day of the new cycle ('start') or the last day of the old one ('end').
 */
export function newCycleStart(date: any, which: string): string | null {
  const day = toIsoDay(date);
  if (!day) return null;
  return which === 'end' ? addDays(day, 1) : day;
}

export interface IBillCycle {
  start: string; // current cycle start, YYYY-MM-DD or ''
  next: string;  // planned next cycle start, YYYY-MM-DD or ''
}

/**
 * Move to the next billing cycle once its start date has come.
 * `closed` is set when a cycle actually ended (the new start is after the old
 * one); a new start on or before the old one is a correction, not a new cycle.
 * After a cycle ends, the next one is planned for the same day a month later
 * (meters are read on about the same day each month); the user corrects it
 * when a bill shows another date.
 */
export function rollBillCycle(cycle: IBillCycle, today: string): IBillCycle & { closed?: { start: string; end: string } } {
  const next = toIsoDay(cycle.next);
  const start = toIsoDay(cycle.start) || '';
  if (!next) return { start, next: '' };
  if (next > today) return { start, next };
  if (start && next > start) return { start: next, next: sameDayNextMonth(next), closed: { start, end: next } };
  return { start: next, next: '' };
}

/** Whole days from day `a` to day `b` (both YYYY-MM-DD); negative when `b` is earlier. */
export function daysBetween(a: string, b: string): number {
  const t = (day: string) => {
    const [y, m, d] = day.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((t(b) - t(a)) / 86400000);
}

/** The same day one month later, or the last day of that month when it is shorter (31 Jan gives 28 Feb). */
export function sameDayNextMonth(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const lastOfNext = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, lastOfNext))).toISOString().slice(0, 10);
}

/** How much of the local day has passed, from 0 to 1. */
export function dayFraction(date: Date, timeZone?: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
    const minutes = get('hour') * 60 + get('minute');
    if (isFinite(minutes)) return minutes / 1440;
  } catch (e) {
    // fall through to UTC
  }
  return (date.getUTCHours() * 60 + date.getUTCMinutes()) / 1440;
}

export interface IBillForecast {
  start: string;             // first day of the cycle
  end: string;               // first day of the next cycle
  endIsEstimate: boolean;    // true when no next date is planned: one month after the start
  cycleDays: number;
  elapsedDays: number;       // days of the cycle that have passed, with today's fraction
  daysLeft: number;
  perDay: number | null;     // average kWh per day, null until one full day is counted
  projected: number | null;  // kWh for the whole cycle at that average, null when not known
}

/**
 * Where the current billing cycle is heading. `energy` is the kWh counted so
 * far, `fraction` how much of today has passed. When records begin after the
 * cycle started (`countedFrom`), the daily average uses only the recorded days.
 * Returns null without a valid start date, or one in the future.
 */
export function billForecast(energy: number, start: any, next: any, today: string, fraction = 0, countedFrom?: string): IBillForecast | null {
  const s = toIsoDay(start);
  if (!s || s > today) return null;
  const n = toIsoDay(next);
  const planned = !!n && n > s;
  const end = planned ? (n as string) : sameDayNextMonth(s);
  const cycleDays = daysBetween(s, end);
  const part = Math.min(1, Math.max(0, fraction));
  const elapsedDays = round3(Math.min(cycleDays, daysBetween(s, today) + part));
  const from = countedFrom && isDay(countedFrom) && countedFrom > s ? countedFrom : s;
  const counted = daysBetween(from, today) + part;
  const known = counted >= 1 && isFinite(energy) && energy >= 0;
  return {
    start: s,
    end,
    endIsEstimate: !planned,
    cycleDays,
    elapsedDays,
    daysLeft: Math.max(0, daysBetween(today, end)),
    perDay: known ? round3(energy / counted) : null,
    projected: known && end > today ? round3(energy / counted * cycleDays) : null
  };
}

export function cost(kwh: number, rate: any): number {
  const r = typeof rate === 'number' ? rate : parseFloat(rate);
  if (!isFinite(r) || !isFinite(kwh)) return 0;
  return Math.round(kwh * r * 100) / 100;
}

const num = (item: IKeyValueItem | undefined): number => (item ? parseFloat(item.value) : NaN);

/**
 * Solar power in W from a device/latest data list.
 * 1. a total field, under the names different inverter families use;
 * 2. otherwise the sum of the per-string PV power fields;
 * 3. otherwise the energy balance: load - grid - battery.
 * Returns the value and which source was used, for diagnostics.
 */
export function solarPower(dataList: IKeyValueItem[], consumption: number, grid: number, battery: number): { value: number; source: string } {
  const totals = ['TotalSolarPower', 'TotalDCInputPower', 'TotalPVPower', 'PVTotalPower', 'DCTotalPower', 'TotalDCPower', 'SolarPower', 'PVPower'];
  for (const name of totals) {
    const v = num(dataList.find(i => i.key === name));
    if (isFinite(v)) return { value: v, source: name };
  }

  const stringPower = /^(DC\s*Power\s*PV\s*\d+|PV\s*\d+\s*Power|DC\s*\d+\s*Power|PV\s*Power\s*\d+)$/i;
  const strings = dataList.filter(i => i.key && stringPower.test(i.key)).map(num).filter(v => isFinite(v));
  if (strings.length) return { value: Math.round(strings.reduce((s, v) => s + v, 0) * 100) / 100, source: 'sum of PV strings' };

  if (isFinite(consumption) && isFinite(grid) && isFinite(battery)) {
    return { value: Math.max(0, Math.round(consumption - grid - battery)), source: 'energy balance' };
  }

  return { value: NaN, source: 'none' };
}

// ---------------------------------------------------------------------------
// A day's power profile and energy breakdown (the "energy day" widget)
// ---------------------------------------------------------------------------

/** One day's power readings as parallel arrays; `t` is minutes after local midnight. */
export interface IDayProfile {
  t: number[];
  solar: (number | null)[];   // W
  load: (number | null)[];    // W
  grid: (number | null)[];    // W, above 0: buying from the grid
  battery: (number | null)[]; // W, above 0: discharging
  soc: (number | null)[];     // %
}

/** A day's energy in kWh; null when not known. */
export interface IDayTotals {
  production: number | null;
  consumption: number | null;
  buy: number | null;
  sell: number | null;
  charge: number | null;
  discharge: number | null;
}

const numOrNull = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return isFinite(n) ? n : null;
};

/** Minutes after local midnight in the given time zone. */
export function minuteOfDay(date: Date, timeZone?: string): number {
  return Math.round(dayFraction(date, timeZone) * 1440);
}

/** The moment a DeyeCloud history row was recorded, or null. Accepts seconds or milliseconds. */
export function rowTime(row: any): Date | null {
  const raw = numOrNull(row?.dateTime ?? row?.timeStamp ?? row?.collectionTime ?? row?.lastUpdateTime);
  if (raw === null || raw <= 0) return null;
  return new Date(raw > 1e11 ? raw : raw * 1000);
}

/**
 * Watts of grid balance treated as nothing. The cloud's battery power
 * includes the inverter's own use, so at night home - solar - battery comes
 * out at about -80 W while the grid meter reads 0.
 */
export const GRID_DEADBAND = 100;

/**
 * Turn DeyeCloud's station history frames (one about every 5 minutes) into
 * the profile of one local day. Frames of other days are dropped.
 * Battery power is above 0 while discharging. Grid power comes from the
 * energy balance (home - solar - battery) when those are known, because the
 * cloud's own grid fields are not signed the same way on every inverter.
 */
export function profileFromFrames(rows: any[] | undefined, day: string, timeZone?: string): IDayProfile {
  const p: IDayProfile = { t: [], solar: [], load: [], grid: [], battery: [], soc: [] };
  const frames = (rows || [])
    .map(row => ({ row, when: rowTime(row) }))
    .filter(f => f.when && localDay(f.when, timeZone) === day)
    .sort((a, b) => (a.when as Date).getTime() - (b.when as Date).getTime());

  let lastMinute = -1;
  frames.forEach(({ row, when }) => {
    const minute = minuteOfDay(when as Date, timeZone);
    if (minute <= lastMinute) return; // two frames in the same minute: keep the first
    lastMinute = minute;

    const solar = numOrNull(row.generationPower);
    const load = numOrNull(row.consumptionPower);
    let battery = numOrNull(row.batteryPower);
    if (battery === null) {
      const charge = numOrNull(row.chargePower), discharge = numOrNull(row.dischargePower);
      if (charge !== null || discharge !== null) battery = Math.abs(discharge || 0) - Math.abs(charge || 0);
    }
    let grid: number | null;
    if (solar !== null && load !== null) {
      grid = Math.round(load - solar - (battery || 0));
      if (Math.abs(grid) < GRID_DEADBAND) grid = 0;
    } else grid = numOrNull(row.wirePower);

    p.t.push(minute);
    p.solar.push(solar);
    p.load.push(load);
    p.grid.push(grid);
    p.battery.push(battery);
    p.soc.push(numOrNull(row.batterySOC));
  });
  return p;
}

/**
 * Energy (kWh) under a day's power curves. Used when the cloud gives no day
 * totals. A gap longer than `maxGap` minutes counts as no power.
 */
export function integrateProfile(p: IDayProfile, maxGap = 20): IDayTotals {
  const sum = { production: 0, consumption: 0, buy: 0, sell: 0, charge: 0, discharge: 0 };
  const seen = { solar: false, load: false, grid: false, battery: false };
  const area = (a: number | null, b: number | null, hours: number, pick: (w: number) => number) => {
    if (a === null || b === null) return 0;
    return (pick(a) + pick(b)) / 2 * hours / 1000;
  };
  const pos = (w: number) => Math.max(0, w);
  const neg = (w: number) => Math.max(0, -w);

  for (let i = 0; i < p.t.length; i++) {
    if (p.solar[i] !== null) seen.solar = true;
    if (p.load[i] !== null) seen.load = true;
    if (p.grid[i] !== null) seen.grid = true;
    if (p.battery[i] !== null) seen.battery = true;
    if (i === 0) continue;
    const minutes = p.t[i] - p.t[i - 1];
    if (minutes <= 0 || minutes > maxGap) continue;
    const h = minutes / 60;
    sum.production += area(p.solar[i - 1], p.solar[i], h, pos);
    sum.consumption += area(p.load[i - 1], p.load[i], h, pos);
    sum.buy += area(p.grid[i - 1], p.grid[i], h, pos);
    sum.sell += area(p.grid[i - 1], p.grid[i], h, neg);
    sum.discharge += area(p.battery[i - 1], p.battery[i], h, pos);
    sum.charge += area(p.battery[i - 1], p.battery[i], h, neg);
  }

  const r = (v: number) => Math.round(v * 100) / 100;
  return {
    production: seen.solar ? r(sum.production) : null,
    consumption: seen.load ? r(sum.consumption) : null,
    buy: seen.grid ? r(sum.buy) : null,
    sell: seen.grid ? r(sum.sell) : null,
    charge: seen.battery ? r(sum.charge) : null,
    discharge: seen.battery ? r(sum.discharge) : null
  };
}

/** Day totals from a DeyeCloud daily history row (granularity 2); missing fields are null. */
export function totalsFromDayRow(row: any): IDayTotals {
  return {
    production: numOrNull(row?.generationValue),
    consumption: numOrNull(row?.consumptionValue),
    buy: numOrNull(row?.purchaseValue),
    sell: numOrNull(row?.gridValue),
    charge: numOrNull(row?.chargeValue),
    discharge: numOrNull(row?.dischargeValue)
  };
}

/** The first set of totals wins, field by field; later ones fill what is missing. */
export function mergeTotals(...sources: (Partial<IDayTotals> | null | undefined)[]): IDayTotals {
  const out: IDayTotals = { production: null, consumption: null, buy: null, sell: null, charge: null, discharge: null };
  (Object.keys(out) as (keyof IDayTotals)[]).forEach(key => {
    for (const s of sources) {
      const v = numOrNull(s?.[key]);
      if (v !== null && v >= 0) { out[key] = v; break; }
    }
  });
  return out;
}

export interface IShare { kwh: number; pct: number }

export interface IDayBreakdown {
  /** where the home's energy came from */
  consumption: { total: number; solar: IShare; battery: IShare; grid: IShare } | null;
  /** where the solar energy went */
  production: { total: number; home: IShare; battery: IShare; grid: IShare } | null;
  /** share of the home's energy that did not come from the grid, 0 to 100 */
  selfPowered: number | null;
}

/**
 * Split a day's totals into the two rings of the Deye app: what the home ran
 * on (solar, battery, grid) and where the solar went (home, battery, grid).
 * Solar used directly is what was made minus what was exported and stored.
 */
export function dayBreakdown(t: IDayTotals): IDayBreakdown {
  const r = (v: number) => Math.round(v * 100) / 100;
  const shares = (parts: number[]) => {
    const total = parts.reduce((a, b) => a + b, 0);
    // whole percentages that add up to 100: hand the rounding remainder to the largest parts
    const exact = parts.map(v => (total > 0 ? 100 * v / total : 0));
    const pct = exact.map(Math.floor);
    let left = total > 0 ? 100 - pct.reduce((a, b) => a + b, 0) : 0;
    exact.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac).forEach(({ i }) => { if (left > 0) { pct[i]++; left--; } });
    return { total: r(total), list: parts.map((v, i) => ({ kwh: r(v), pct: pct[i] })) };
  };

  const buy = t.buy || 0, sell = t.sell || 0, charge = t.charge || 0, discharge = t.discharge || 0;
  let direct: number | null = null;
  if (t.production !== null) direct = Math.max(0, t.production - sell - charge);
  else if (t.consumption !== null) direct = Math.max(0, t.consumption - buy - discharge);

  const out: IDayBreakdown = { consumption: null, production: null, selfPowered: null };
  if (direct === null) return out;

  const c = shares([direct, discharge, buy]);
  if (c.total > 0) {
    out.consumption = { total: c.total, solar: c.list[0], battery: c.list[1], grid: c.list[2] };
    out.selfPowered = 100 - c.list[2].pct;
  }
  const p = shares([direct, charge, sell]);
  if (p.total > 0) out.production = { total: p.total, home: p.list[0], battery: p.list[1], grid: p.list[2] };
  return out;
}

// ---------------------------------------------------------------------------
// Past billing cycles (the bill widget's month list)
// ---------------------------------------------------------------------------

/** The same day one month earlier, or the last day of that month when it is shorter (31 Mar gives 28 Feb). */
export function sameDayPrevMonth(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const lastOfPrev = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 2, Math.min(d, lastOfPrev))).toISOString().slice(0, 10);
}

/**
 * What is known about one past billing cycle. `end` is the first day of the
 * next cycle and identifies the record. Figures from the bill are optional;
 * `rate` is the rate set in the app when the cycle ended.
 */
export interface IBillRecord {
  start: string;
  end: string;
  billedKwh?: number | null;
  billedAmount?: number | null;
  rate?: number | null;
}

export interface ICycleRange { start: string; end: string; record?: IBillRecord }

/**
 * The past cycles, newest first, walking back from the current cycle's
 * start. A cycle's start comes from its record when there is one, else one
 * month before its end. Stops after `count` cycles, or at the cycle that
 * holds `earliest` (the first day any data can exist).
 */
export function pastCycleRanges(currentStart: string, records: IBillRecord[] | undefined, earliest: string | null, count = 12): ICycleRange[] {
  const out: ICycleRange[] = [];
  let end = toIsoDay(currentStart);
  if (!end) return out;
  const byEnd = new Map((records || []).filter(r => isDay(r?.end) && isDay(r?.start) && r.start < r.end).map(r => [r.end, r]));
  while (out.length < count) {
    if (earliest && end <= earliest) break;
    const record = byEnd.get(end);
    const start: string = record ? record.start : sameDayPrevMonth(end);
    out.push(record ? { start, end, record } : { start, end });
    end = start;
  }
  return out;
}

/** Keep the records of the given cycles only (the year shown), newest first. */
export function pruneRecords(records: IBillRecord[] | undefined, ranges: ICycleRange[]): IBillRecord[] {
  const ends = new Set(ranges.map(r => r.end));
  return (records || []).filter(r => ends.has(r.end)).sort((a, b) => (a.end < b.end ? 1 : -1));
}

/** Add or replace the record with the same end. */
export function upsertRecord(records: IBillRecord[] | undefined, rec: IBillRecord): IBillRecord[] {
  return [rec, ...(records || []).filter(r => r.end !== rec.end)].sort((a, b) => (a.end < b.end ? 1 : -1));
}

/**
 * Change the dates of a past cycle (identified by its current end). The
 * neighbours follow: the older cycle now ends on the new start, the newer
 * one starts on the new end. Returns the new records, or an error message.
 * `newerEnd` is the end of the next newer past cycle, or null when this is
 * the latest one (its end is the current cycle's start, changed by the caller).
 */
export function moveCycle(records: IBillRecord[] | undefined, ranges: ICycleRange[], end: string, newStart: string, newEnd: string, today: string): IBillRecord[] | string {
  const i = ranges.findIndex(r => r.end === end);
  if (i < 0) return 'That billing period is no longer in the list.';
  if (!isDay(newStart) || !isDay(newEnd)) return 'Enter both dates.';
  if (newStart >= newEnd) return 'The period must end after it starts.';
  if (newEnd > today) return 'A past period cannot end after today.';
  const older = ranges[i + 1], newer = ranges[i - 1];
  if (older && newStart <= older.start) return 'The period would swallow the one before it.';
  if (newer && newEnd >= newer.end) return 'The period would swallow the one after it.';

  const cur = ranges[i];
  let out = (records || []).filter(r => r.end !== cur.end);
  out.push({ ...(cur.record || {}), start: newStart, end: newEnd });
  if (older && newStart !== cur.start) {
    out = out.filter(r => r.end !== older.end);
    out.push({ ...(older.record || {}), start: older.start, end: newStart });
  }
  if (newer && newEnd !== cur.end) {
    out = out.map(r => (r.end === newer.end ? { ...r, start: newEnd } : r));
    if (!out.some(r => r.end === newer.end)) out.push({ start: newEnd, end: newer.end });
  }
  return out.sort((a, b) => (a.end < b.end ? 1 : -1));
}

export interface ICycleSummary {
  start: string;
  end: string;          // first day of the next cycle
  lastDay: string;      // last day of this cycle, as on the bill
  days: number;
  missingDays: number;  // days with no data from the app or the cloud
  kwh: number;          // grid energy the app knows of
  daily: (number | null)[]; // kWh per day, null when not known
  rate: number;
  rateFrom: 'bill' | 'cycle' | 'current';
  cost: number;         // the billed amount when known, else kWh (from the bill when known) x rate
  billedKwh: number | null;
  billedAmount: number | null;
}

const positive = (v: any): number | null => {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return isFinite(n) && n > 0 ? n : null;
};

/** Totals for one past cycle from per-day kWh. Days not in `daily` count as missing. */
export function summarizeCycle(range: ICycleRange, daily: { [day: string]: number | null | undefined }, currentRate: number): ICycleSummary {
  const days = daysBetween(range.start, range.end);
  const values: (number | null)[] = [];
  let kwh = 0, missing = 0;
  for (let i = 0; i < days; i++) {
    const v = daily[addDays(range.start, i)];
    if (typeof v === 'number' && isFinite(v) && v >= 0) { values.push(round3(v)); kwh += v; } else { values.push(null); missing++; }
  }
  const billedKwh = positive(range.record?.billedKwh);
  const billedAmount = positive(range.record?.billedAmount);
  let rate: number, rateFrom: ICycleSummary['rateFrom'];
  if (billedKwh && billedAmount) { rate = Math.round(billedAmount / billedKwh * 100) / 100; rateFrom = 'bill'; }
  else if (positive(range.record?.rate)) { rate = positive(range.record?.rate) as number; rateFrom = 'cycle'; }
  else { rate = currentRate || 0; rateFrom = 'current'; }
  kwh = round3(kwh);
  return {
    start: range.start,
    end: range.end,
    lastDay: addDays(range.end, -1),
    days,
    missingDays: missing,
    kwh,
    daily: values,
    rate,
    rateFrom,
    cost: billedAmount !== null ? billedAmount : cost(billedKwh ?? kwh, rate),
    billedKwh,
    billedAmount
  };
}

/** Grid kWh bought, kWh the home used and kWh the battery discharged, per local day, from DeyeCloud day rows (granularity 2). */
export function cloudDaysFromRows(rows: any[] | undefined, timeZone?: string): { [day: string]: [number | null, number | null, number | null] } {
  const out: { [day: string]: [number | null, number | null, number | null] } = {};
  (rows || []).forEach(r => {
    let day: string | null = null;
    const y = Number(r?.year), m = Number(r?.month), d = Number(r?.day);
    if (y > 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31) day = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    else {
      const when = rowTime(r);
      if (when) day = localDay(when, timeZone);
    }
    const t = totalsFromDayRow(r);
    const ok = (v: number | null) => (v !== null && v >= 0 ? v : null);
    if (day && (ok(t.buy) !== null || ok(t.consumption) !== null)) out[day] = [ok(t.buy), ok(t.consumption), ok(t.discharge)];
  });
  return out;
}

/** Where one day's home use came from, in kWh: the grid, the battery, solar directly. */
export function daySources(use: number | null | undefined, bought: number | null | undefined, discharged: number | null | undefined): { grid: number; battery: number; solar: number } | null {
  if (typeof use !== 'number' || !isFinite(use) || typeof bought !== 'number' || !isFinite(bought)) return null;
  const grid = Math.min(Math.max(0, bought), Math.max(0, use));
  const own = Math.max(0, use - grid);
  const battery = typeof discharged === 'number' && isFinite(discharged) ? Math.min(own, Math.max(0, discharged)) : 0;
  return { grid: round3(grid), battery: round3(battery), solar: round3(own - battery) };
}

export interface ISolarSavings {
  kwh: number;          // home use not bought from the grid
  cost: number;         // that energy at the cycle's rate
  share: number | null; // percent of the home's use
  missingDays: number;  // days without the home's use
  solarKwh: number;     // of kwh: used straight from the panels
  batteryKwh: number;   // of kwh: from the battery
  solarCost: number;
  batteryCost: number;
}

/**
 * What solar and the battery saved over some days: the home's use minus the
 * grid energy bought, priced at `rate`, split into the battery's discharge
 * and solar used directly (`daySources`). Days without both use and grid
 * figures are left out and counted as missing.
 */
export function solarSavings(days: string[], use: { [day: string]: number | null | undefined }, bought: { [day: string]: number | null | undefined }, rate: number, discharged: { [day: string]: number | null | undefined } = {}): ISolarSavings | null {
  let solar = 0, battery = 0, total = 0, missing = 0;
  days.forEach(day => {
    const src = daySources(use[day], bought[day], discharged[day]);
    if (!src) { missing++; return; }
    solar += src.solar;
    battery += src.battery;
    total += src.grid + src.solar + src.battery;
  });
  if (missing === days.length) return null;
  const kwh = round3(solar + battery);
  return {
    kwh,
    cost: cost(kwh, rate),
    share: total > 0 ? Math.round(kwh / total * 1000) / 10 : null,
    missingDays: missing,
    solarKwh: round3(solar),
    batteryKwh: round3(battery),
    solarCost: cost(solar, rate),
    batteryCost: cost(battery, rate)
  };
}

/** Every day from `start` up to (not including) `end`. */
export function daysOf(start: string, end: string): string[] {
  const out: string[] = [];
  for (let d = start; d < end; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Split the days into runs of consecutive days, each at most `max` long. */
export function dayRuns(days: string[], max = 30): { from: string; to: string }[] {
  const sorted = [...new Set(days)].sort();
  const runs: { from: string; to: string }[] = [];
  sorted.forEach(day => {
    const last = runs[runs.length - 1];
    if (last && addDays(last.to, 1) === day && daysBetween(last.from, day) < max) last.to = day;
    else runs.push({ from: day, to: day });
  });
  return runs;
}

// ---------------------------------------------------------------------------
// DeyeCloud token lifetime
// ---------------------------------------------------------------------------

/** When a JWT access token expires (ms since epoch), from its `exp` claim; null when unreadable. */
export function tokenExpiry(accessToken: any): number | null {
  if (typeof accessToken !== 'string') return null;
  const part = accessToken.replace(/^Bearer\s+/i, '').split('.')[1];
  if (!part) return null;
  try {
    const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    const exp = Number(json?.exp);
    return exp > 0 ? exp * 1000 : null;
  } catch (e) {
    return null;
  }
}

/** Renew when the token expires within `marginMs` (default 7 days). An unknown expiry is left alone. */
export function tokenNeedsRenewal(expiresAt: number | null, now: number, marginMs = 7 * 86400000): boolean {
  return expiresAt !== null && expiresAt - now < marginMs;
}

// ---------------------------------------------------------------------------
// Spare solar and system health (the "solar-advisor" widget), solar report
// ---------------------------------------------------------------------------

/** The inverter fields behind the spare solar and health figures; null when not reported. */
export interface IReadings {
  solar: number | null; load: number | null; battery: number | null; soc: number | null;
  pv1: number | null; pv2: number | null; pv1Volt: number | null; pv2Volt: number | null;
  output: number | null; rated: number | null; gridVoltage: number | null;
  chargeLimitA: number | null; batteryVoltage: number | null; capacityAh: number | null;
  charged: number | null; discharged: number | null;
  dcTemp: number | null; acTemp: number | null; batteryTemp: number | null;
}

export function readings(dataList: IKeyValueItem[]): IReadings {
  const get = (key: string): number | null => {
    const v = num((dataList || []).find(i => i.key === key));
    return isFinite(v) ? v : null;
  };
  const solar = solarPower(dataList || [], NaN, NaN, NaN).value;
  return {
    solar: isFinite(solar) ? solar : null,
    load: get('TotalConsumptionPower'), battery: get('BatteryPower'), soc: get('SOC'),
    pv1: get('DCPowerPV1'), pv2: get('DCPowerPV2'), pv1Volt: get('DCVoltagePV1'), pv2Volt: get('DCVoltagePV2'),
    output: get('InverterOutputPowerL1L2'), rated: get('RatedPower'), gridVoltage: get('GridVoltageL1L2'),
    chargeLimitA: get('ChargeCurrentLimit'), batteryVoltage: get('BatteryVoltage'), capacityAh: get('BatteryRatedCapacity'),
    charged: get('TotalChargeEnergy'), discharged: get('TotalDischargeEnergy'),
    dcTemp: get('DC Temperature'), acTemp: get('AC Temperature'), batteryTemp: get('Temperature- Battery')
  };
}

/** The most power the battery accepts now, in W. It steps down as the battery fills. */
export function chargeLimitW(r: IReadings): number | null {
  if (r.chargeLimitA === null) return null;
  return Math.round(r.chargeLimitA * (r.batteryVoltage || 53.5));
}

/**
 * Whether the inverter is holding solar back because the battery cannot take
 * more: it charges at the limit the battery set, or it is full while the
 * panels sit at a high voltage (near open circuit). An estimate: the inverter
 * does not report this. For systems that do not sell to the grid.
 */
export function solarHeldBack(r: IReadings, grid: number | null): boolean {
  if (r.solar === null || r.solar < 200 || r.soc === null || r.soc < 85) return false;
  if (grid !== null && grid < -200) return false; // the surplus is being sold
  const limit = chargeLimitW(r);
  const charging = r.battery === null ? 0 : -r.battery;
  if (limit !== null && r.chargeLimitA !== null && r.chargeLimitA <= 130 && limit > 0 && charging >= 0.9 * limit) return true;
  return r.soc >= 99 && Math.max(r.pv1Volt || 0, r.pv2Volt || 0) >= 370;
}

/** Sine of the sun's height above the horizon (below 0 at night). */
export function sunHeight(at: Date, lat: number, lng: number): number {
  const rad = Math.PI / 180;
  const day = at.getTime() / 86400000 - 10957.5; // days since 2000-01-01 12:00 UTC
  const g = (357.529 + 0.98560028 * day) * rad;
  const q = 280.459 + 0.98564736 * day;
  const l = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const e = 23.439 * rad;
  const dec = Math.asin(Math.sin(e) * Math.sin(l));
  const ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l)) / rad;
  const sidereal = 280.46061837 + 360.98564736629 * day;
  const hour = (sidereal + lng - ra) * rad;
  return Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(hour);
}

/** kWh that go into the battery per 100% of charge, losses included (51.2 V cells, about 7% lost while charging). */
export function chargeKwh(capacityAh: number | null): number | null {
  return capacityAh !== null && capacityAh > 0 ? capacityAh * 51.2 / 1000 / 0.93 : null;
}

/**
 * Minutes until the battery reaches `target` percent if the sky and the
 * home's use stay as they are, with solar following the sun's height.
 * 0 when it is there already, null when it will not get there today.
 */
export function minutesToLevel(o: { soc: number; target: number; kwh: number; solar: number; load: number; now: Date; lat: number; lng: number }): number | null {
  if (o.soc >= o.target) return 0;
  const height = sunHeight(o.now, o.lat, o.lng);
  if (height < 0.05) return null;
  let need = (o.target - o.soc) / 100 * o.kwh;
  for (let m = 0; m < 720; m += 5) {
    const h = sunHeight(new Date(o.now.getTime() + m * 60000), o.lat, o.lng);
    if (h <= 0) return null;
    need -= (o.solar * h / height - o.load) / 1000 * 5 / 60;
    if (need <= 0) return m + 5;
  }
  return null;
}

/** Whether the sun is at least `minutes` past its highest point today, and still up. */
export function pastPeak(now: Date, lat: number, lng: number, minutes: number): boolean {
  const before = sunHeight(new Date(now.getTime() - 2 * minutes * 60000), lat, lng);
  const h = sunHeight(now, lat, lng);
  return h > 0 && before >= h;
}

/** The highest charge (%) the battery will reach today at the present pace, solar following the sun's height. */
export function forecastPeakLevel(o: { soc: number; kwh: number; solar: number; load: number; now: Date; lat: number; lng: number }): number {
  const height = sunHeight(o.now, o.lat, o.lng);
  let soc = o.soc, best = o.soc;
  if (height < 0.05) return Math.round(best);
  for (let m = 0; m < 720; m += 5) {
    const h = sunHeight(new Date(o.now.getTime() + m * 60000), o.lat, o.lng);
    if (h <= 0) break;
    soc += (o.solar * h / height - o.load) / 1000 * 5 / 60 / o.kwh * 100;
    best = Math.max(best, soc);
  }
  return Math.round(Math.min(100, best));
}

const inKw = (w: number) => (Math.round(w / 100) / 10).toFixed(1);

/** Load (W) that can be added on solar alone without passing the inverter's rated power, with a 10% margin. */
export function roomForLoads(surplus: number | null, output: number | null, rated: number | null): number {
  const headroom = output !== null && rated ? rated * 0.9 - Math.max(0, output) : Infinity;
  return Math.max(0, Math.round(Math.min(surplus || 0, headroom)));
}

/** Average solar W per 10 minutes of a local day: { slot: W }. */
export interface ISlots { [slot: string]: number }

export const slotOf = (minute: number): number => Math.floor(minute / 10);

/**
 * A day's solar per 10 minutes from the inverter's history, leaving out the
 * slots in which solar was held back: those say nothing about the sun.
 */
export function daySlots(rows: { time?: any; itemList?: IKeyValueItem[] }[], timeZone?: string): ISlots {
  const sums: { [slot: string]: { sum: number; n: number; held: boolean } } = {};
  (rows || []).forEach(row => {
    const at = Number(row.time) * 1000;
    const items = row.itemList || [];
    const r = readings(items);
    if (!at || r.solar === null) return;
    const grid = num(items.find(i => i.key === 'TotalGridPower'));
    const s = (sums[slotOf(minuteOfDay(new Date(at), timeZone))] ??= { sum: 0, n: 0, held: false });
    s.sum += r.solar;
    s.n++;
    if (solarHeldBack(r, isFinite(grid) ? grid : null)) s.held = true;
  });
  const out: ISlots = {};
  Object.entries(sums).forEach(([slot, s]) => { if (!s.held && s.sum > 0) out[slot] = Math.round(s.sum / s.n); });
  return out;
}

/** What the panels make at this time of day under a clear sky: near the best of the recent days. Null with under 5 days. */
export function clearSkySolar(profile: { [day: string]: ISlots } | undefined, slot: number): number | null {
  const values = Object.values(profile || {}).map(d => d[slot]).filter(v => typeof v === 'number').sort((a, b) => b - a);
  // not the very best: that is often a flash of sun off a cloud's edge
  return values.length >= 5 ? values[Math.round((values.length - 1) * 0.15)] : null;
}

/** The usual share of a clear sky's solar, for when the last clear reading is long ago. */
export const USUAL_SKY = 0.72;

/**
 * What the panels could make now, while solar is held back: the clear-sky
 * figure times how clear it was before (`sky`, 0 to 1.1), which fades to the
 * usual share over about an hour and a half. Rough: replaying real days it
 * was 0.9 kW off after 10 minutes and 1.3 to 1.9 kW after half an hour or more.
 */
export function possibleSolar(clear: number, sky: number | null, minutesSince: number): number {
  const w = sky === null ? 0 : Math.exp(-Math.max(0, minutesSince) / 90);
  return Math.round((w * Math.min(1.1, sky || 0) + (1 - w) * USUAL_SKY) * clear);
}

/** How clear the sky is (0 to 1.1 of a clear sky) and when that was last seen. */
export interface ISky { value: number; at: number }

/**
 * Follow the sky with a new solar reading. Normally a 20-minute average, so
 * one cloud does not decide it. While solar is held back a reading only says
 * the sun gives at least that much: it can raise the estimate, never lower it.
 */
export function followSky(sky: ISky | null, solar: number, clear: number, held: boolean, at: number): ISky | null {
  const now = Math.min(1.1, solar / clear);
  if (held) return solar > possibleSolar(clear, sky && sky.value, sky ? (at - sky.at) / 60000 : 0) ? { value: now, at } : sky;
  const w = sky ? 1 - Math.exp(-Math.max(0, at - sky.at) / (20 * 60000)) : 1;
  return { value: (sky ? sky.value * (1 - w) : 0) + now * w, at };
}

/** Solar (W) left unmade while held back; null when the estimate finds none, as some is lost but not how much. */
export function unmadeSolar(solar: number, clear: number, sky: ISky | null, at: number): number | null {
  const possible = possibleSolar(clear, sky && sky.value, sky ? (at - sky.at) / 60000 : 0);
  const unmade = Math.round((possible - solar) / 100) * 100;
  return unmade >= 100 ? unmade : null;
}

/** The text of the 'heavy loads are fine now' alert. */
export function heavyLoadMessage(soc: number, room: number, held: boolean, spare: number | null = null): string {
  if (held) {
    const unused = spare !== null && spare >= 500 ? `about ${inKw(spare)} kW of solar is going unused` : 'solar is being held back';
    return `Battery ${Math.round(soc)}% and ${unused}. Good time for heavy loads: add an AC or the laundry, one at a time.`;
  }
  return `Battery ${Math.round(soc)}% and filling fast. Safe to run heavy loads: solar can carry about ${inKw(room)} kW more, like another AC.`;
}

/** The text of the 'battery will not fill today' reminder. */
export function saveBatteryMessage(soc: number, peak: number, load: number): string {
  const heading = peak > Math.round(soc) ? `on course for only about ${peak}% today` : 'and no longer filling';
  return `The sun is past its peak. Battery ${Math.round(soc)}%, ${heading}; the home is using ${inKw(load)} kW. Turn off an AC you don't need to save it for tonight.`;
}

export interface IStringSample { at: number; pv1: number; pv2: number }

/** Keep the samples of the last `minutes`. */
export function recentSamples<T extends { at: number }>(samples: T[], now: number, minutes: number): T[] {
  return samples.filter(s => s.at > now - minutes * 60000 && s.at <= now);
}

/**
 * How far the weaker PV string lies under the other, in percent, averaged
 * over the samples; null when they cover under 90 minutes or there is too
 * little sun to tell. Averaging keeps passing clouds from counting (over one
 * hour, clouds alone gave gaps up to 30% on the owner's system).
 */
export function stringGap(samples: IStringSample[]): number | null {
  if (samples.length < 5) return null;
  if (samples[samples.length - 1].at - samples[0].at < 90 * 60000) return null;
  const a = samples.reduce((s, x) => s + x.pv1, 0) / samples.length;
  const b = samples.reduce((s, x) => s + x.pv2, 0) / samples.length;
  if (a + b < 1500) return null;
  return Math.round((1 - Math.min(a, b) / Math.max(a, b)) * 100);
}

/** An on/off state with a margin, so a value hovering at the threshold does not flip it. */
export function latch(active: boolean, value: number, on: number, off: number): boolean {
  if (on >= off) return active ? value > off : value >= on;
  return active ? value < off : value <= on;
}

/** Lifetime battery figures: energy returned per energy put in (%), and full cycles so far. */
export function batteryWear(r: IReadings): { efficiency: number | null; cycles: number | null } {
  const usable = r.capacityAh ? r.capacityAh * 51.2 / 1000 : 0;
  return {
    // meaningless until the battery has been through a few cycles
    efficiency: r.charged && r.discharged && usable && r.charged > 5 * usable ? Math.round(r.discharged / r.charged * 1000) / 10 : null,
    cycles: r.discharged !== null && usable ? Math.round(r.discharged / usable) : null
  };
}

/** How good a day's solar is for the size of the system, from kWh per kW of panels. */
export function rateSolarDay(kwh: number, kwp: number | null | undefined): { perKw: number; rating: string } | null {
  if (!kwp || kwp <= 0 || !isFinite(kwh)) return null;
  const y = kwh / kwp;
  const rating = y >= 4.2 ? 'Excellent' : y >= 3.5 ? 'Very good' : y >= 2.8 ? 'Good' : y >= 2 ? 'Fair' : 'Low';
  return { perKw: Math.round(y * 100) / 100, rating };
}

/** Solar kWh made per local day, from DeyeCloud day rows (granularity 2). */
export function productionFromRows(rows: any[] | undefined, timeZone?: string): { [day: string]: number } {
  const out: { [day: string]: number } = {};
  (rows || []).forEach(r => {
    const y = Number(r?.year), m = Number(r?.month), d = Number(r?.day);
    const when = rowTime(r);
    const day = y > 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31
      ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
      : (when ? localDay(when, timeZone) : null);
    const made = totalsFromDayRow(r).production;
    if (day && made !== null && made >= 0) out[day] = made;
  });
  return out;
}
