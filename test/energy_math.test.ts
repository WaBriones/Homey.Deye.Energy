import assert from 'assert';
import { dayBreakdown, integrateProfile, mergeTotals, minuteOfDay, profileFromFrames, totalsFromDayRow, billForecast, dailyEnergy, dayFraction, daysBetween, sameDayNextMonth, accumulate, cost, cycleEnergy, energyBetween, localDay, newCycleStart, resetDayFor, rollBillCycle, snapshotDay, sameDayPrevMonth, pastCycleRanges, pruneRecords, upsertRecord, moveCycle, summarizeCycle, cloudDaysFromRows, dayRuns, solarSavings, daysOf, daySources, tokenExpiry, tokenNeedsRenewal, readings, chargeLimitW, solarHeldBack, sunHeight, minutesToLevel, stringGap, pastPeak, forecastPeakLevel, roomForLoads, heavyLoadMessage, saveBatteryMessage, daySlots, clearSkySolar, possibleSolar, followSky, unmadeSolar, latch, batteryWear, rateSolarDay, productionFromRows, solarPower, toIsoDay, IAccumulator, IDaySnapshots } from '../lib/energy_math';

let n = 0;
const test = (name: string, fn: () => void) => { fn(); n++; console.log('ok  ' + name); };

test('localDay uses the given time zone', () => {
  const d = new Date('2026-11-15T17:30:00Z'); // 01:30 next day in Manila
  assert.strictEqual(localDay(d, 'Asia/Manila'), '2026-11-16');
  assert.strictEqual(localDay(d, 'UTC'), '2026-11-15');
});

test('accumulate: first reading seeds the total, then adds increases', () => {
  let a: IAccumulator | undefined;
  a = accumulate(a, 4.5, '2026-11-15');
  assert.strictEqual(a.total, 4.5);
  a = accumulate(a, 4.7, '2026-11-15');
  a = accumulate(a, 5.0, '2026-11-15');
  assert.strictEqual(a.total, 5.0);
});

test('accumulate: midnight reset keeps counting', () => {
  let a = accumulate(undefined, 6.3, '2026-11-15');
  a = accumulate(a, 0.1, '2026-11-16');
  a = accumulate(a, 1.4, '2026-11-16');
  assert.strictEqual(a.total, 7.7);
});

test('accumulate: reset from a low value on a new day', () => {
  let a = accumulate(undefined, 0.1, '2026-11-15');
  a = accumulate(a, 0, '2026-11-16');
  a = accumulate(a, 0.3, '2026-11-16');
  assert.strictEqual(a.total, 0.4);
});

test('accumulate: small same-day dips are ignored, not double counted', () => {
  let a = accumulate(undefined, 4.5, '2026-11-15');
  a = accumulate(a, 4.4, '2026-11-15');
  assert.strictEqual(a.total, 4.5);
  a = accumulate(a, 4.6, '2026-11-15');
  assert.strictEqual(a.total, 4.6);
});

test('accumulate: missing or invalid readings change nothing', () => {
  let a = accumulate(undefined, 2, '2026-11-15');
  a = accumulate(a, NaN, '2026-11-15');
  a = accumulate(a, -1, '2026-11-15');
  assert.strictEqual(a.total, 2);
  assert.strictEqual(accumulate(undefined, NaN, '2026-11-15').total, 0);
});

test('accumulate: a reset missed while offline is still counted when the value halves', () => {
  let a = accumulate(undefined, 8, '2026-11-15');
  a = accumulate(a, 2, '2026-11-15'); // same local day string but clearly a new counter
  assert.strictEqual(a.total, 10);
});

test('resetDayFor: only near midnight, and picks the day that is starting', () => {
  assert.strictEqual(resetDayFor(new Date('2026-11-15T15:57:00Z'), 'Asia/Manila'), '2026-11-16'); // 23:57 Manila
  assert.strictEqual(resetDayFor(new Date('2026-11-15T16:03:00Z'), 'Asia/Manila'), '2026-11-16'); // 00:03 Manila
  assert.strictEqual(resetDayFor(new Date('2026-11-15T07:00:00Z'), 'Asia/Manila'), null);         // 15:00 Manila
});

// run a sequence of [day, dailyCounter, resetDay] readings the way the device does
const run = (readings: [string, number, (string | null)?][], keep = 400) => {
  let acc: IAccumulator | undefined; let days: IDaySnapshots | undefined;
  for (const [day, daily, resetDay] of readings) {
    const before = acc;
    acc = accumulate(acc, daily, day);
    days = snapshotDay(days, day, before, acc, daily, resetDay ?? null, keep);
  }
  return { acc: acc as IAccumulator, days: days as IDaySnapshots };
};

test('snapshotDay: start-of-day totals across a normal midnight', () => {
  const r = run([['2026-11-15', 4.5], ['2026-11-15', 6.3], ['2026-11-16', 0.1, '2026-11-16'], ['2026-11-16', 1.4]]);
  assert.strictEqual(r.acc.total, 7.7);
  assert.deepStrictEqual(r.days, { '2026-11-15': 0, '2026-11-16': 6.3 });
  assert.strictEqual(cycleEnergy(r.days, r.acc.total, '2026-11-16'), 1.4);
  assert.strictEqual(cycleEnergy(r.days, r.acc.total, '2026-11-15'), 7.7);
});

test('snapshotDay: inverter resets a few minutes after the date changes', () => {
  const r = run([['2026-11-15', 6.3], ['2026-11-16', 6.4, '2026-11-16'], ['2026-11-16', 0.05, '2026-11-16'], ['2026-11-16', 1.0]]);
  assert.strictEqual(r.acc.total, 7.4);
  assert.deepStrictEqual(r.days, { '2026-11-15': 0, '2026-11-16': 6.4 });
  assert.strictEqual(cycleEnergy(r.days, r.acc.total, '2026-11-16'), 1);
});

test('snapshotDay: inverter resets a few minutes before the date changes', () => {
  const r = run([['2026-11-15', 6.3], ['2026-11-15', 0.02, '2026-11-16'], ['2026-11-16', 0.1, '2026-11-16'], ['2026-11-16', 1.0]]);
  assert.strictEqual(r.acc.total, 7.3);
  assert.deepStrictEqual(r.days, { '2026-11-15': 0, '2026-11-16': 6.3 });
  assert.strictEqual(cycleEnergy(r.days, r.acc.total, '2026-11-16'), 1);
});

test('snapshotDay: a counter glitch in the middle of the day does not move the day start', () => {
  const r = run([['2026-11-15', 8], ['2026-11-15', 2, null], ['2026-11-15', 3]]);
  assert.strictEqual(r.acc.total, 11);
  assert.deepStrictEqual(r.days, { '2026-11-15': 0 });
});

test('snapshotDay: a day with no import at all', () => {
  const r = run([['2026-11-15', 2], ['2026-11-16', 0, '2026-11-16'], ['2026-11-16', 0], ['2026-11-17', 0, '2026-11-17'], ['2026-11-17', 0.5]]);
  assert.strictEqual(r.acc.total, 2.5);
  assert.deepStrictEqual(r.days, { '2026-11-15': 0, '2026-11-16': 2, '2026-11-17': 2 });
});

test('snapshotDay: Homey was off over midnight', () => {
  const r = run([['2026-11-15', 6.3], ['2026-11-16', 1.5, null], ['2026-11-16', 2]]);
  assert.strictEqual(r.acc.total, 8.3);
  assert.strictEqual(cycleEnergy(r.days, r.acc.total, '2026-11-16'), 2);
});

test('snapshotDay: keeps only the most recent days', () => {
  const readings: [string, number][] = [];
  for (let i = 1; i <= 9; i++) readings.push([`2026-01-0${i}`, 1]);
  assert.deepStrictEqual(Object.keys(run(readings, 5).days), ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09']);
});

test('cycleEnergy counts from the start date, also when entered after the fact', () => {
  const days = { '2026-11-13': 100, '2026-11-14': 105, '2026-11-15': 112, '2026-11-16': 118.3 };
  assert.strictEqual(cycleEnergy(days, 120, '2026-11-15'), 8);
  assert.strictEqual(cycleEnergy(days, 120, '2026-11-13'), 20);
  assert.strictEqual(cycleEnergy(days, 120, '2026-11-01'), 20); // before records: from the first day on record
  assert.strictEqual(cycleEnergy(days, 120, '2026-12-01'), 0);  // future date
  assert.strictEqual(cycleEnergy(days, 120, ''), 20);
  assert.strictEqual(cycleEnergy(days, 120, 'next week'), 20);
  assert.strictEqual(cycleEnergy(undefined, 120, '2026-11-15'), 0);
});

test('cost multiplies and rounds to cents', () => {
  assert.strictEqual(cost(4.5, 15.551), 69.98);
  assert.strictEqual(cost(2.5, '15.551'), 38.88);
  assert.strictEqual(cost(4.5, undefined), 0);
});

test('solarPower prefers a total field', () => {
  const r = solarPower([{ key: 'TotalSolarPower', value: '1234.5' }, { key: 'DCPowerPV1', value: '600' }], 0, 0, 0);
  assert.deepStrictEqual(r, { value: 1234.5, source: 'TotalSolarPower' });
});

test('solarPower sums PV strings when there is no total', () => {
  const r = solarPower([{ key: 'DCPowerPV1', value: '600.5' }, { key: 'DCPowerPV2', value: '400' }, { key: 'DCVoltagePV1', value: '380' }, { key: 'BatteryPower', value: '-30' }], 0, 0, 0);
  assert.deepStrictEqual(r, { value: 1000.5, source: 'sum of PV strings' });
});

test('solarPower falls back to the energy balance', () => {
  // load 1639 W, 14 W from grid, battery charging at 30 W (negative = charging)
  const r = solarPower([{ key: 'TotalSolarPower', value: '' }, { key: 'SOC', value: '99' }], 1639, 14, -30);
  assert.deepStrictEqual(r, { value: 1655, source: 'energy balance' });
  // at night on battery the balance is zero, never negative
  assert.strictEqual(solarPower([], 1700, 0, 1733).value, 0);
  assert.ok(isNaN(solarPower([], NaN, 0, 0).value));
});

test('toIsoDay accepts YYYY-MM-DD and the Flow date picker format', () => {
  assert.strictEqual(toIsoDay('2026-12-14'), '2026-12-14');
  assert.strictEqual(toIsoDay('14-12-2026'), '2026-12-14');
  assert.strictEqual(toIsoDay(' 2026-12-14 '), '2026-12-14');
  assert.strictEqual(toIsoDay('2026-02-30'), null);
  assert.strictEqual(toIsoDay('14/12/2026'), null);
  assert.strictEqual(toIsoDay(''), null);
  assert.strictEqual(toIsoDay(undefined), null);
});

test('energyBetween counts from one cycle start to the next', () => {
  const days: IDaySnapshots = { '2026-11-16': 10, '2026-11-17': 12, '2026-12-14': 150, '2026-12-15': 155 };
  assert.strictEqual(energyBetween(days, 160, '2026-11-15', '2026-12-14'), 140); // start before records: first recorded day
  assert.strictEqual(energyBetween(days, 160, '2026-11-17', '2026-12-15'), 143);
  assert.strictEqual(energyBetween(days, 160, '2026-12-14', '2026-12-20'), 10); // end not recorded yet: up to now
  assert.strictEqual(energyBetween(days, 160, '2026-12-20', '2026-12-21'), 0);
  assert.strictEqual(energyBetween(undefined, 160, '2026-11-16', '2026-12-14'), 0);
});

test('rollBillCycle waits for a future date, then starts the new cycle', () => {
  const planned = { start: '2026-11-15', next: '2026-12-14' };
  assert.deepStrictEqual(rollBillCycle(planned, '2026-12-13'), planned);
  assert.deepStrictEqual(rollBillCycle(planned, '2026-12-14'), { start: '2026-12-14', next: '2027-01-14', closed: { start: '2026-11-15', end: '2026-12-14' } });
  // the date passed while Homey was off: still rolls over, from the planned date
  assert.deepStrictEqual(rollBillCycle(planned, '2026-12-16'), { start: '2026-12-14', next: '2027-01-14', closed: { start: '2026-11-15', end: '2026-12-14' } });
});

test('rollBillCycle: same-day start, corrections and empty values', () => {
  // the action with today's date starts the new cycle at once
  assert.deepStrictEqual(rollBillCycle({ start: '2026-11-15', next: '17-12-2026' }, '2026-12-17'), { start: '2026-12-17', next: '2027-01-17', closed: { start: '2026-11-15', end: '2026-12-17' } });
  // an earlier date corrects the current start, no cycle ended
  assert.deepStrictEqual(rollBillCycle({ start: '2026-11-16', next: '2026-11-15' }, '2026-11-20'), { start: '2026-11-15', next: '' });
  // no start known yet: just take the date
  assert.deepStrictEqual(rollBillCycle({ start: '', next: '2026-11-15' }, '2026-11-20'), { start: '2026-11-15', next: '' });
  // nothing planned, or an invalid date: keep the start, clear the plan
  assert.deepStrictEqual(rollBillCycle({ start: '2026-11-15', next: '' }, '2026-12-20'), { start: '2026-11-15', next: '' });
  assert.deepStrictEqual(rollBillCycle({ start: '2026-11-15', next: 'soon' }, '2026-12-20'), { start: '2026-11-15', next: '' });
  // the planned next date is clamped to the end of a shorter month
  assert.deepStrictEqual(rollBillCycle({ start: '2026-12-31', next: '2027-01-31' }, '2027-01-31').next, '2027-02-28');
});

test('newCycleStart: the date is the first day of the new cycle, or the last day of the old one', () => {
  assert.strictEqual(newCycleStart('14-12-2026', 'start'), '2026-12-14');
  assert.strictEqual(newCycleStart('14-12-2026', 'end'), '2026-12-15');
  assert.strictEqual(newCycleStart('2026-11-30', 'end'), '2026-12-01');
  assert.strictEqual(newCycleStart('31-12-2026', 'end'), '2027-01-01');
  assert.strictEqual(newCycleStart('28-02-2028', 'end'), '2028-02-29'); // leap year
  assert.strictEqual(newCycleStart('nope', 'end'), null);
});

test('daysBetween, sameDayNextMonth and dayFraction', () => {
  assert.strictEqual(daysBetween('2026-11-15', '2026-12-14'), 29);
  assert.strictEqual(daysBetween('2026-12-14', '2026-11-15'), -29);
  assert.strictEqual(daysBetween('2028-02-28', '2028-03-01'), 2); // leap year
  assert.strictEqual(sameDayNextMonth('2026-11-15'), '2026-12-15');
  assert.strictEqual(sameDayNextMonth('2026-12-15'), '2027-01-15');
  assert.strictEqual(sameDayNextMonth('2027-01-31'), '2027-02-28');
  assert.strictEqual(dayFraction(new Date('2026-11-15T22:00:00Z'), 'Asia/Manila'), 0.25); // 06:00 in Manila
  assert.strictEqual(dayFraction(new Date('2026-11-15T16:00:00Z'), 'Asia/Manila'), 0);    // midnight in Manila
});

test('billForecast projects the cycle from the daily average', () => {
  const f = billForecast(30, '2026-11-15', '2026-12-15', '2026-11-18', 0);
  assert.deepStrictEqual(f, { start: '2026-11-15', end: '2026-12-15', endIsEstimate: false, cycleDays: 30, elapsedDays: 3, daysLeft: 27, perDay: 10, projected: 300 });
  // half way through the fourth day
  assert.strictEqual(billForecast(35, '2026-11-15', '2026-12-15', '2026-11-18', 0.5)!.projected, 300);
});

test('billForecast: no planned date, first day, overdue and invalid dates', () => {
  // no next date planned: one month after the start, marked as an estimate
  const est = billForecast(30, '2026-11-15', '', '2026-11-18', 0)!;
  assert.strictEqual(est.end, '2026-12-15');
  assert.strictEqual(est.endIsEstimate, true);
  // a next date on or before the start is ignored
  assert.strictEqual(billForecast(30, '2026-11-15', '2026-11-10', '2026-11-18', 0)!.end, '2026-12-15');
  // less than one day counted: no average yet
  const first = billForecast(4, '2026-11-15', '', '2026-11-15', 0.5)!;
  assert.strictEqual(first.perDay, null);
  assert.strictEqual(first.projected, null);
  assert.strictEqual(first.elapsedDays, 0.5);
  // the cycle's end has passed: average known, no projection
  const late = billForecast(350, '2026-11-15', '', '2026-12-20', 0)!;
  assert.strictEqual(late.daysLeft, 0);
  assert.strictEqual(late.elapsedDays, 30);
  assert.strictEqual(late.perDay, 10);
  assert.strictEqual(late.projected, null);
  assert.strictEqual(billForecast(30, '', '', '2026-11-18'), null);
  assert.strictEqual(billForecast(30, '2026-12-01', '', '2026-11-18'), null);
});

test('billForecast: records that begin after the cycle started', () => {
  // cycle from the 15th, counting only since the 16th: 20 kWh in 2 days is 10 a day
  const f = billForecast(20, '2026-11-15', '2026-12-15', '2026-11-18', 0, '2026-11-16')!;
  assert.strictEqual(f.elapsedDays, 3);
  assert.strictEqual(f.perDay, 10);
  assert.strictEqual(f.projected, 300);
});

test('dailyEnergy: finished days and today so far', () => {
  const days: IDaySnapshots = { '2026-11-15': 10, '2026-11-16': 14.5, '2026-11-17': 20 };
  assert.deepStrictEqual(dailyEnergy(days, 22.25, '2026-11-17'), { '2026-11-15': 4.5, '2026-11-16': 5.5, '2026-11-17': 2.25 });
});

test('dailyEnergy: a day before a gap in the records is left out', () => {
  const days: IDaySnapshots = { '2026-11-10': 10, '2026-11-13': 30, '2026-11-14': 33 };
  assert.deepStrictEqual(dailyEnergy(days, 40, '2026-11-15'), { '2026-11-13': 3 });
  assert.deepStrictEqual(dailyEnergy(undefined, 40, '2026-11-15'), {});
});

test('profileFromFrames keeps one local day, sorts it, and works out grid power', () => {
  const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
  const rows = [
    { dateTime: at('2026-11-16T04:05:00Z'), generationPower: 3000, consumptionPower: 1000, batteryPower: -1500, batterySOC: 60 }, // 12:05 Manila
    { dateTime: at('2026-11-16T04:00:00Z'), generationPower: 2000, consumptionPower: 2500, batteryPower: 200, batterySOC: 59 },
    { dateTime: at('2026-11-15T15:00:00Z'), generationPower: 0, consumptionPower: 400, batteryPower: 400, batterySOC: 80 },     // 23:00 the day before
    { dateTime: at('2026-11-16T16:00:00Z'), generationPower: 0, consumptionPower: 400 }                                         // 00:00 the day after
  ];
  const p = profileFromFrames(rows, '2026-11-16', 'Asia/Manila');
  assert.deepStrictEqual(p.t, [720, 725]);
  assert.deepStrictEqual(p.solar, [2000, 3000]);
  assert.deepStrictEqual(p.grid, [300, -500]); // buying 300 W, then exporting 500 W
  assert.deepStrictEqual(p.battery, [200, -1500]);
  assert.deepStrictEqual(p.soc, [59, 60]);
  assert.strictEqual(minuteOfDay(new Date('2026-11-16T04:05:00Z'), 'Asia/Manila'), 725);
});

test('profileFromFrames: millisecond stamps, charge and discharge fields, nothing to read', () => {
  const p = profileFromFrames([{ timeStamp: Date.UTC(2026, 10, 16, 6, 0), generationPower: '1200', consumptionPower: '700', chargePower: 500, dischargePower: 0 }], '2026-11-16', 'UTC');
  assert.deepStrictEqual(p.t, [360]);
  assert.deepStrictEqual(p.battery, [-500]);
  assert.deepStrictEqual(p.grid, [0]);
  assert.deepStrictEqual(profileFromFrames(undefined, '2026-11-16', 'UTC').t, []);
});

test('profileFromFrames: a small grid balance is the inverter\'s own use, not grid power', () => {
  const rows = [
    { dateTime: Date.UTC(2026, 10, 16, 1, 0) / 1000, generationPower: 0, consumptionPower: 420, batteryPower: 500 },  // -80 W
    { dateTime: Date.UTC(2026, 10, 16, 1, 5) / 1000, generationPower: 0, consumptionPower: 600, batteryPower: 501 },  // +99 W
    { dateTime: Date.UTC(2026, 10, 16, 1, 10) / 1000, generationPower: 0, consumptionPower: 900, batteryPower: 500 }  // +400 W
  ];
  assert.deepStrictEqual(profileFromFrames(rows, '2026-11-16', 'UTC').grid, [0, 0, 400]);
});

test('integrateProfile adds up the energy and skips long gaps', () => {
  const p = {
    t: [0, 60, 120, 300],
    solar: [1000, 1000, 1000, 1000],
    load: [500, 500, 500, 500],
    grid: [1000, -1000, -1000, -1000],
    battery: [null, null, null, null],
    soc: [null, null, null, null]
  };
  const e = integrateProfile(p, 60);
  assert.strictEqual(e.production, 2);   // 1 kW for 2 hours; the 3 hour gap is skipped
  assert.strictEqual(e.consumption, 1);
  assert.strictEqual(e.buy, 0.5);        // first hour: the average of 1 kW bought and nothing bought
  assert.strictEqual(e.sell, 1.5);
  assert.strictEqual(e.charge, null);    // never reported
});

test('totalsFromDayRow and mergeTotals: first known value wins', () => {
  const cloud = totalsFromDayRow({ generationValue: 40.4, consumptionValue: '37', purchaseValue: null, gridValue: 0.09 });
  assert.strictEqual(cloud.consumption, 37);
  assert.strictEqual(cloud.buy, null);
  const merged = mergeTotals({ production: NaN as any, buy: 1.79 }, cloud, { production: 1, charge: 13.89, discharge: 8.79 });
  assert.deepStrictEqual(merged, { production: 40.4, consumption: 37, buy: 1.79, sell: 0.09, charge: 13.89, discharge: 8.79 });
});

test('dayBreakdown matches the Deye app rings', () => {
  const b = dayBreakdown({ production: 40.4, consumption: 37, buy: 1.79, sell: 0.09, charge: 13.89, discharge: 8.79 });
  assert.deepStrictEqual(b.consumption, { total: 37, solar: { kwh: 26.42, pct: 71 }, battery: { kwh: 8.79, pct: 24 }, grid: { kwh: 1.79, pct: 5 } });
  assert.deepStrictEqual(b.production, { total: 40.4, home: { kwh: 26.42, pct: 66 }, battery: { kwh: 13.89, pct: 34 }, grid: { kwh: 0.09, pct: 0 } });
  assert.strictEqual(b.selfPowered, 95);
});

test('dayBreakdown: no solar reported, and nothing known', () => {
  const b = dayBreakdown({ production: null, consumption: 10, buy: 4, sell: null, charge: null, discharge: 1 });
  assert.strictEqual(b.consumption?.solar.kwh, 5);
  assert.strictEqual(b.selfPowered, 60);
  assert.strictEqual(b.production?.total, 5);
  const none = dayBreakdown({ production: null, consumption: null, buy: null, sell: null, charge: null, discharge: null });
  assert.deepStrictEqual(none, { consumption: null, production: null, selfPowered: null });
});

test('sameDayPrevMonth clamps to shorter months', () => {
  assert.strictEqual(sameDayPrevMonth('2026-12-13'), '2026-11-13');
  assert.strictEqual(sameDayPrevMonth('2027-01-13'), '2026-12-13');
  assert.strictEqual(sameDayPrevMonth('2027-03-31'), '2027-02-28');
});

test('pastCycleRanges walks back a month at a time, records win, stops at the first data', () => {
  const r = pastCycleRanges('2026-12-13', [{ start: '2026-10-12', end: '2026-11-13' }], '2026-09-25', 12);
  assert.deepStrictEqual(r.map(c => [c.start, c.end]), [['2026-11-13', '2026-12-13'], ['2026-10-12', '2026-11-13'], ['2026-09-12', '2026-10-12']]);
  assert.strictEqual(pastCycleRanges('2026-12-13', [], null, 12).length, 12);
  assert.deepStrictEqual(pastCycleRanges('', [], null), []);
});

test('pruneRecords keeps the shown year, upsertRecord replaces by end', () => {
  const ranges = pastCycleRanges('2026-12-13', [], null, 2);
  const kept = pruneRecords([{ start: '2025-01-01', end: '2025-02-01' }, { start: '2026-11-13', end: '2026-12-13', billedKwh: 65 }], ranges);
  assert.deepStrictEqual(kept, [{ start: '2026-11-13', end: '2026-12-13', billedKwh: 65 }]);
  const up = upsertRecord(kept, { start: '2026-11-13', end: '2026-12-13', billedKwh: 66 });
  assert.strictEqual(up.length, 1);
  assert.strictEqual(up[0].billedKwh, 66);
});

test('moveCycle moves the neighbours and checks the dates', () => {
  const ranges = pastCycleRanges('2026-12-13', [], null, 3); // Nov13-Dec13, Oct13-Nov13, Sep13-Oct13
  const moved = moveCycle([], ranges, '2026-11-13', '2026-10-12', '2026-11-14', '2026-12-17') as any[];
  const again = pastCycleRanges('2026-12-13', moved, null, 3);
  assert.deepStrictEqual(again.map(c => [c.start, c.end]), [['2026-11-14', '2026-12-13'], ['2026-10-12', '2026-11-14'], ['2026-09-13', '2026-10-12']]);
  assert.strictEqual(typeof moveCycle([], ranges, '2026-11-13', '2026-11-13', '2026-11-13', '2026-12-17'), 'string');
  assert.strictEqual(typeof moveCycle([], ranges, '2026-11-13', '2026-09-01', '2026-11-13', '2026-12-17'), 'string');
  assert.strictEqual(typeof moveCycle([], ranges, '2026-12-13', '2026-11-13', '2026-12-20', '2026-12-17'), 'string');
});

test('summarizeCycle: missing days, billed figures win, then the cycle rate', () => {
  const range = { start: '2026-11-13', end: '2026-11-16' };
  const s = summarizeCycle(range, { '2026-11-13': 2, '2026-11-15': 3.5 }, 15);
  assert.deepStrictEqual([s.days, s.missingDays, s.kwh, s.daily, s.cost, s.rateFrom, s.lastDay], [3, 1, 5.5, [2, null, 3.5], 82.5, 'current', '2026-11-15']);
  const billed = summarizeCycle({ ...range, record: { ...range, billedKwh: 65, billedAmount: 1031.4 } }, {}, 15);
  assert.deepStrictEqual([billed.cost, billed.rate, billed.rateFrom], [1031.4, 15.87, 'bill']);
  const recorded = summarizeCycle({ ...range, record: { ...range, rate: 15.61 } }, { '2026-11-13': 1 }, 15);
  assert.deepStrictEqual([recorded.cost, recorded.rateFrom], [15.61, 'cycle']);
  const kwhOnly = summarizeCycle({ ...range, record: { ...range, billedKwh: 10, rate: 15 } }, { '2026-11-13': 1 }, 20);
  assert.strictEqual(kwhOnly.cost, 150);
});

test('cloudDaysFromRows reads date fields or time stamps; dayRuns groups days', () => {
  const days = cloudDaysFromRows([{ year: 2026, month: 11, day: 13, purchaseValue: '5.2', consumptionValue: 30 }, { timeStamp: Date.UTC(2026, 10, 13, 18), purchaseValue: 4 }, { year: 2026, month: 11, day: 15 }], 'Asia/Manila');
  assert.deepStrictEqual(days, { '2026-11-13': [5.2, 30, null], '2026-11-14': [4, null, null] });
  assert.deepStrictEqual(dayRuns(['2026-11-03', '2026-11-01', '2026-11-02', '2026-11-05'], 2), [{ from: '2026-11-01', to: '2026-11-02' }, { from: '2026-11-03', to: '2026-11-03' }, { from: '2026-11-05', to: '2026-11-05' }]);
});

test('tokenExpiry reads the exp claim; tokenNeedsRenewal within 7 days', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1799998815 })).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.' + payload + '.sig';
  assert.strictEqual(tokenExpiry(jwt), 1799998815000);
  assert.strictEqual(tokenExpiry('Bearer ' + jwt), 1799998815000);
  assert.strictEqual(tokenExpiry('nonsense'), null);
  assert.strictEqual(tokenExpiry(undefined), null);
  assert.strictEqual(tokenNeedsRenewal(1799998815000, 1799998815000 - 8 * 86400000), false);
  assert.strictEqual(tokenNeedsRenewal(1799998815000, 1799998815000 - 6 * 86400000), true);
  assert.strictEqual(tokenNeedsRenewal(null, Date.now()), false);
});

test('solarSavings: home use minus grid, priced; missing days left out', () => {
  const days = daysOf('2026-11-13', '2026-11-16');
  assert.deepStrictEqual(days, ['2026-11-13', '2026-11-14', '2026-11-15']);
  const s = solarSavings(days, { '2026-11-13': 30, '2026-11-14': 20 }, { '2026-11-13': 5, '2026-11-14': 25, '2026-11-15': 1 }, 10, { '2026-11-13': 8 });
  assert.deepStrictEqual(s, { kwh: 25, cost: 250, share: 50, missingDays: 1, solarKwh: 17, batteryKwh: 8, solarCost: 170, batteryCost: 80 });
  assert.strictEqual(solarSavings(days, {}, {}, 10), null);
});

test('daySources splits home use into grid, battery and solar', () => {
  assert.deepStrictEqual(daySources(34.6, 13.5, 6.1), { grid: 13.5, battery: 6.1, solar: 15 });
  // the battery cannot cover more than the grid left over
  assert.deepStrictEqual(daySources(10, 4, 9), { grid: 4, battery: 6, solar: 0 });
  // discharge unknown: all of the rest counts as solar
  assert.deepStrictEqual(daySources(10, 4, null), { grid: 4, battery: 0, solar: 6 });
  assert.strictEqual(daySources(null, 4, 1), null);
});

// figures from the owner's inverter, December 2026
const fields = (o: { [key: string]: number }) => readings(Object.entries({ BatteryVoltage: 54, BatteryRatedCapacity: 628, ...o }).map(([key, value]) => ({ key, value: String(value), unit: '' })));

test('readings: missing fields are null, not NaN', () => {
  const r = readings([{ key: 'SOC', value: '68', unit: '%' }] as any);
  assert.strictEqual(r.soc, 68);
  assert.strictEqual(r.pv1, null);
  assert.strictEqual(r.solar, null);
  assert.strictEqual(chargeLimitW(r), null);
});

test('solarHeldBack: charging at the battery limit, or full with high panel voltage', () => {
  const at = (soc: number, limit: number, v: number, solar: number, battery: number, grid = 0) =>
    solarHeldBack(fields({ SOC: soc, ChargeCurrentLimit: limit, DCVoltagePV1: v, DCVoltagePV2: v, TotalDCInputPower: solar, BatteryPower: battery }), grid);
  assert.strictEqual(at(93, 62, 378, 3799, -3350), true);
  assert.strictEqual(at(100, 15, 388, 2639, -39), true);
  assert.strictEqual(at(68, 251, 330, 7767, -3578), false);  // plain sunny noon
  assert.strictEqual(at(93, 125, 338, 5838, -3193), false);  // nearly full, still taking all of it
  assert.strictEqual(at(63, 251, 388, 5284, 69), false);     // high voltage, battery has room
  assert.strictEqual(at(100, 15, 399, 0, 500), false);       // no sun
  assert.strictEqual(at(100, 15, 388, 6000, -39, -3000), false); // surplus is sold
});

test('sunHeight: Manila at solar noon near the solstice, and at night', () => {
  assert.ok(Math.abs(sunHeight(new Date('2026-12-22T03:55:00Z'), 14.45, 121.02) - 0.789) < 0.005);
  assert.ok(sunHeight(new Date('2026-12-22T15:55:00Z'), 14.45, 121.02) < 0);
});

test('minutesToLevel: there already, on the way, and not today', () => {
  const base = { target: 90, kwh: 34.6, load: 500, lat: 14.45, lng: 121.02, now: new Date('2026-12-19T04:00:00Z') };
  assert.strictEqual(minutesToLevel({ ...base, soc: 92, solar: 7000 }), 0);
  const m = minutesToLevel({ ...base, soc: 66, solar: 7400 }) as number;  // that day it took 73 minutes
  assert.ok(m >= 65 && m <= 85, String(m));
  assert.strictEqual(minutesToLevel({ ...base, soc: 40, solar: 1500 }), null);
  assert.strictEqual(minutesToLevel({ ...base, soc: 40, solar: 0, now: new Date('2026-12-19T14:00:00Z') }), null);
});

test('stringGap needs 90 minutes and enough sun', () => {
  const s = (n: number, a: number, b: number) => Array.from({ length: n }, (_, i) => ({ at: i * 5 * 60000, pv1: a, pv2: b }));
  assert.strictEqual(stringGap(s(10, 3000, 1500)), null);
  assert.strictEqual(stringGap(s(24, 3000, 1500)), 50);
  assert.strictEqual(stringGap(s(24, 400, 200)), null);
});

test('pastPeak: solar noon in Manila on 22 December is about 11:54', () => {
  const at = (t: string) => pastPeak(new Date(`2026-12-22T${t}:00+08:00`), 14.45, 121.02, 75);
  assert.strictEqual(at('11:00'), false);
  assert.strictEqual(at('13:00'), false);
  assert.strictEqual(at('13:15'), true);
  assert.strictEqual(at('20:00'), false);
});

test('forecastPeakLevel: rises with spare solar, stays put without', () => {
  const base = { soc: 60, kwh: 34.6, load: 2500, now: new Date('2026-12-22T13:15:00+08:00'), lat: 14.45, lng: 121.02 };
  assert.strictEqual(forecastPeakLevel({ ...base, solar: 2000 }), 60);
  const some = forecastPeakLevel({ ...base, solar: 5000 });
  assert.ok(some > 65 && some < 80, String(some));
  assert.strictEqual(forecastPeakLevel({ ...base, soc: 90, solar: 8000 }), 100);
});

test('roomForLoads and the alert texts', () => {
  assert.strictEqual(roomForLoads(5300, 2200, 8000), 5000);  // the inverter is the limit
  assert.strictEqual(roomForLoads(1500, 2200, 8000), 1500);
  assert.strictEqual(roomForLoads(3000, 7500, 8000), 0);
  assert.ok(heavyLoadMessage(81, 5000, false).includes('about 5.0 kW more'));
  assert.ok(saveBatteryMessage(62, 70, 2600).includes('only about 70% today'));
  assert.ok(saveBatteryMessage(62, 62, 2600).includes('no longer filling'));
});

test('daySlots averages 10 minutes and leaves out held-back slots', () => {
  const row = (t: string, o: { [key: string]: number }) => ({ time: String(Date.parse(`2026-12-20T${t}:00+08:00`) / 1000), itemList: Object.entries(o).map(([key, value]) => ({ key, value: String(value), unit: '' })) });
  const free = { SOC: 60, ChargeCurrentLimit: 251, BatteryPower: -3000, DCVoltagePV1: 335 };
  assert.deepStrictEqual(daySlots([
    row('10:01', { ...free, TotalDCInputPower: 5000 }), row('10:07', { ...free, TotalDCInputPower: 6000 }),
    row('11:31', { SOC: 100, ChargeCurrentLimit: 15, BatteryPower: -39, DCVoltagePV1: 388, TotalDCInputPower: 2639 })
  ], 'Asia/Manila'), { 60: 5500 });
});

test('clearSkySolar and possibleSolar', () => {
  const days: { [day: string]: { [slot: string]: number } } = {};
  [9900, 7800, 7700, 7600, 7500, 5000, 3000].forEach((w, i) => { days['2026-12-1' + i] = { 72: w }; });
  assert.strictEqual(clearSkySolar(days, 72), 7800);  // not the 9900 flash
  assert.strictEqual(clearSkySolar(days, 60), null);
  assert.strictEqual(possibleSolar(7800, 1, 0), 7800);
  assert.strictEqual(possibleSolar(7800, null, 0), 5616);
  assert.ok(Math.abs(possibleSolar(7800, 1, 600) - 5616) < 10);
});

test('followSky and unmadeSolar: strong solar while held back counts (25 December 2026)', () => {
  const min = 60000, clear = 8500;
  let sky = followSky(null, 2612, clear, false, 0);          // 12:10, cloudy
  sky = followSky(sky, 9201, clear, true, 3 * min);          // held back, the sun is out
  assert.strictEqual(unmadeSolar(9201, clear, sky, 3 * min), null); // some, not 0
  sky = followSky(sky, 8561, clear, true, 9 * min);
  const before = sky;
  sky = followSky(sky, 4788, clear, true, 12 * min);         // the battery halved its limit
  assert.strictEqual(sky, before);                           // a held back reading never lowers it
  const unmade = unmadeSolar(4788, clear, sky, 12 * min);
  assert.ok(unmade !== null && unmade >= 3300 && unmade <= 4600, String(unmade));
  sky = followSky(sky, 2929, clear, false, 15 * min);        // cloud again
  assert.ok(sky && before && sky.value < before.value);
});

test('latch has a margin both ways', () => {
  assert.strictEqual(latch(false, 90, 90, 80), true);
  assert.strictEqual(latch(true, 85, 90, 80), true);
  assert.strictEqual(latch(true, 79, 90, 80), false);
  assert.strictEqual(latch(false, 206, 207, 210), true);
  assert.strictEqual(latch(true, 209, 207, 210), true);
  assert.strictEqual(latch(true, 211, 207, 210), false);
});

test('batteryWear and rateSolarDay', () => {
  assert.deepStrictEqual(batteryWear(fields({ TotalChargeEnergy: 2202.2, TotalDischargeEnergy: 2018.6 })), { efficiency: 91.7, cycles: 63 });
  assert.strictEqual(batteryWear(fields({ TotalChargeEnergy: 20, TotalDischargeEnergy: 5 })).efficiency, null);
  assert.deepStrictEqual(rateSolarDay(41.9, 11.25), { perKw: 3.72, rating: 'Very good' });
  assert.strictEqual(rateSolarDay(5.1, 11.25)?.rating, 'Low');
  assert.strictEqual(rateSolarDay(5.1, 0), null);
});

test('productionFromRows reads date fields', () => {
  assert.deepStrictEqual(productionFromRows([{ year: 2026, month: 12, day: 12, generationValue: 43.9 }, { year: 2026, month: 12, day: 13 }]), { '2026-12-12': 43.9 });
});

console.log(`\n${n} tests passed`);
