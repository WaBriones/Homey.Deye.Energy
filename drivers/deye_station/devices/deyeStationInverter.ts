import DeyeApp from '../../../app';
import { BATTERY_MODE_CONTROL, BATTERY_PARAMETER, DATA_CENTER, DAYS_OF_WEEK, ENERGY_PATTERN, IDeyeDeviceLatestData, IDeyeDeviceLatestKeyValue, IDeyeStationLatestData, IDeyeStationWithDevice, IDeyeToken, ON_OFF, WORK_MODE } from '../../../lib/deye_api';
import DeyeStationDevice, { ICapabilityList } from '../device';
import { IKeyValue } from '../driver';
import { IDayTotals, addDays, dayBreakdown, integrateProfile, mergeTotals, minuteOfDay, profileFromFrames, rowTime, totalsFromDayRow, IAccumulators, IDaySnapshots, accumulate, billForecast, cost, dailyEnergy, cycleEnergy, dayFraction, energyBetween, localDay, toIsoDay, newCycleStart, resetDayFor, rollBillCycle, snapshotDay, solarPower, IBillRecord, pastCycleRanges, pruneRecords, upsertRecord, moveCycle, summarizeCycle, cloudDaysFromRows, dayRuns, isDay, solarSavings, daysOf, daySources, tokenExpiry, tokenNeedsRenewal, IReadings, IStringSample, readings, chargeLimitW, solarHeldBack, chargeKwh, minutesToLevel, recentSamples, stringGap, pastPeak, forecastPeakLevel, roomForLoads, heavyLoadMessage, saveBatteryMessage, ISlots, slotOf, daySlots, clearSkySolar, possibleSolar, latch, sunHeight, batteryWear, rateSolarDay, productionFromRows } from '../../../lib/energy_math';

export enum LatestDataSource {
  STATION = 'station',
  DEVICE = 'device'
}

export interface ILatestData {
  type: LatestDataSource;
  lastUpdateTime: number;
  dataTokens: {
    measure_battery: number;
    measure_battery_power: number;
    measure_battery_temperature: number;
    measure_ac_temperature: number;
    measure_consumption_power: number;
    measure_grid_power: number;
    measure_solar_power: number;
    rawJSON: string;
  },
  dailyTokens?: {
    daily_production: number;
    daily_consumption: number;
    daily_sell: number;
    daily_buy: number;
    daily_charge: number;
    daily_discharge: number;
  },
  totals?: {
    imported: number;
    exported: number;
    production: number;
    charged: number;
    discharged: number;
  },
  grid_available?: boolean;
  solar_production: boolean;
  battery_charging: boolean;
  grid_feeding: boolean;
  readings?: IReadings;
};

export default class DeyeStationInverter extends DeyeStationDevice {
  api = (this.homey.app as DeyeApp).api;
  apiError = 0;

  dataCenter!: DATA_CENTER;
  token!: IDeyeToken;
  station!: IDeyeStationWithDevice;
  normalPollInterval!: number;
  minimumPollInterval!: number;
  latestDataSource!: LatestDataSource;
  lastData!: ILatestData;
  polling?: NodeJS.Timeout;
  electricityRate = 0;
  currency = '';
  billCycleStart = '';
  nextBillCycleStart = '';
  reportedFields = '';
  dayCache = new Map<string, { at: number; data: IKeyValue }>();
  historyPending?: Promise<IKeyValue>;
  renewRetryAt = 0;
  cloudRetryAt = 0;
  samples: { at: number; solar: number; load: number }[] = [];
  stringSamples: IStringSample[] = [];
  advice: IKeyValue | null = null;
  sky: { value: number; at: number } | null = null; // how clear it is, 0 to 1.1 of a clear sky
  profilePending = false;
  profileRetryAt = 0;
  loadHigh = false;
  voltageLow = false;
  voltageHigh = false;
  solarReportPending?: Promise<IKeyValue>;
  solarRetryAt = 0;

  override async onInit() {
    super.onInit();

    this.dataCenter = this.getSetting('dataCenter');
    this.token = await this.loadToken();
    this.station = this.getSetting('station');
    this.normalPollInterval = this.getSetting('normalPollInterval');
    this.minimumPollInterval = this.getSetting('minimumPollInterval');
    this.latestDataSource = this.getSetting('latestDataSource');
    this.electricityRate = this.getSetting('electricityRate') || 0;
    this.currency = this.getSetting('currency') || '';
    this.billCycleStart = this.getSetting('billCycleStart') || '';
    this.nextBillCycleStart = this.getSetting('nextBillCycleStart') || '';

    await this.setupCapabilites(
      [],
      [
        { id: 'grid_feeding' },
        { id: 'solar_production'},
        { id: 'battery_charging' },
        { id: 'measure_battery' },
        { id: 'measure_battery_power' },
        { id: 'measure_battery_temperature' },
        { id: 'measure_ac_temperature' },
        { id: 'measure_solar_power' },
        { id: 'measure_consumption_power' },
        { id: 'measure_grid_power' },
        { id: 'owner' },
        { id: 'address' },
      ]
    );
    await this.updateCapabilites();

    const validateStringValues = (value: any): string => {
      return value.toString() === value ? value : this.homey.__('device.inverter.unknown_value');
    }

    this.setAvailableCapabilityValue('address', validateStringValues(this.station.locationAddress));
    this.setAvailableCapabilityValue('owner', validateStringValues(this.station.name));

    if(this.station.deviceTotal > 0 && this.station.deviceListItems.length){
      this.setAvailableCapabilityValue('inverter_sn', validateStringValues(this.station.deviceListItems[0].deviceSn));
    }else{
      this.setAvailableCapabilityValue('inverter_sn', this.homey.__('device.inverter.no_device_sn'));
    }

    this.pollLatest();
  }

  /**
   * The DeyeCloud token lives in the device store, which only this app can
   * read. Devices paired before 1.0.1 kept it in the settings, which anyone
   * who can read Homey's devices can see: move it over and clear it there.
   */
  async loadToken(): Promise<IDeyeToken> {
    const old = this.getSetting('token') as IDeyeToken | null;
    let token = this.getStoreValue('token') as IDeyeToken | null;
    if (old && old.accessToken) {
      if (!token) token = old;
      await this.setStoreValue('token', token);
      await this.setSettings({ token: null }).catch(this.error);
      this.log('Moved the DeyeCloud token from the settings to the device store');
    }
    return token as IDeyeToken;
  }

  /** Keep a new DeyeCloud token (after a repair login or a renewal). */
  async saveToken(token: IDeyeToken) {
    this.token = token;
    await this.setStoreValue('token', token);
  }

  /** Keep the login (email and SHA-256 of the password, never the password) so the token can be renewed. */
  async saveLogin(email: string, passwordHash: string) {
    await this.setStoreValue('login', { email, passwordHash });
  }

  /** Whether the token can renew itself, and until when it is valid. No secrets. */
  tokenStatus(): IKeyValue {
    const expiresAt = tokenExpiry(this.token?.accessToken);
    const login = this.getStoreValue('login');
    return {
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      canRenew: !!(login?.email && login?.passwordHash),
      tokenInSettings: !!this.getSetting('token')
    };
  }

  /** Log in again now with the stored login (for testing renewal). */
  async renewTokenNow(): Promise<IKeyValue> {
    this.renewRetryAt = 0;
    const before = this.tokenStatus().expiresAt;
    await this.renewTokenIfNeeded(true);
    const after = this.tokenStatus();
    return { ...after, renewed: !!after.expiresAt && after.expiresAt !== before };
  }

  /**
   * DeyeCloud tokens last about 60 days and cannot be refreshed, so log in
   * again with the stored login in the token's last week (or once it has
   * expired). Without a stored login (paired before 1.0.1), tell the owner
   * once, a week ahead, to sign in through Repair.
   */
  async renewTokenIfNeeded(force = false) {
    const expiresAt = tokenExpiry(this.token?.accessToken);
    if (!force && !tokenNeedsRenewal(expiresAt, Date.now())) return;
    if (Date.now() < this.renewRetryAt) return;

    const login = this.getStoreValue('login') as { email: string; passwordHash: string } | null;
    if (!login?.email || !login?.passwordHash) {
      if (expiresAt && this.getStoreValue('renewWarned') !== expiresAt) {
        await this.setStoreValue('renewWarned', expiresAt);
        const when = new Date(expiresAt).toLocaleString('en-GB', { timeZone: this.homey.clock.getTimezone(), dateStyle: 'medium', timeStyle: 'short' });
        await this.homey.notifications.createNotification({
          excerpt: `☀️ Deye Energy: the DeyeCloud login of **${this.getName()}** runs out on ${when}. Open the device, choose Repair and sign in once; after that it renews itself.`
        }).catch(this.error);
      }
      return;
    }

    try {
      const token = await this.api.loginWithHash(this.dataCenter, login.email, login.passwordHash);
      await this.saveToken(token);
      const next = tokenExpiry(token.accessToken);
      this.log('Renewed the DeyeCloud token' + (next ? `, valid until ${new Date(next).toISOString()}` : ''));
    } catch (err: any) {
      this.renewRetryAt = Date.now() + 60 * 60 * 1000; // try again in an hour
      this.log('Renewing the DeyeCloud token failed: ', err?.message || err);
    }
  }

  override async onSettings({oldSettings, newSettings, changedKeys}: { oldSettings: IKeyValue; newSettings: IKeyValue; changedKeys: IKeyValue; }): Promise<string | void> {
    super.onSettings({oldSettings, newSettings, changedKeys});

    this.normalPollInterval = newSettings.normalPollInterval as number;
    this.minimumPollInterval = newSettings.minimumPollInterval as number;
    this.latestDataSource = newSettings.latestDataSource as LatestDataSource;
    this.electricityRate = (newSettings.electricityRate as number) || 0;
    this.currency = (newSettings.currency as string) || '';
    this.billCycleStart = (newSettings.billCycleStart as string) || '';
    this.nextBillCycleStart = (newSettings.nextBillCycleStart as string) || '';

    await this.updateCapabilites();

    const pollKeys = ['latestDataSource', 'normalPollInterval', 'minimumPollInterval'];
    if ((changedKeys as unknown as string[]).some(k => pollKeys.includes(k))) {
      this.pollLatest();
    } else {
      this.updateEnergyCapabilities(this.lastData);
    }

    // A next-cycle date of today or earlier applies at once. Settings are only
    // saved after onSettings returns, so roll over just after that.
    if ((changedKeys as unknown as string[]).includes('nextBillCycleStart')) {
      this.homey.setTimeout(() => this.applyBillCycle().catch(this.error), 1000);
    }
  }

  /**
   * Flow action: the date is the first day of the new billing cycle ('start')
   * or the last day of the current one ('end'). A new cycle starting today or
   * earlier starts now; a later one starts by itself on that day.
   */
  async startBillCycle(date: string, which: string) {
    const day = newCycleStart(date, which);
    if (!day) throw new Error(`Not a valid date: ${date}`);
    this.nextBillCycleStart = day;
    await this.setSettings({ nextBillCycleStart: day });
    await this.applyBillCycle();
  }

  /** Start the planned next billing cycle once its date has come, and report the one that ended. */
  async applyBillCycle() {
    const today = localDay(new Date(), this.homey.clock.getTimezone());
    const r = rollBillCycle({ start: this.billCycleStart, next: this.nextBillCycleStart }, today);
    if (r.start === this.billCycleStart && r.next === this.nextBillCycleStart) return;

    const total = this.lastData?.totals?.imported;
    if (r.closed && total === undefined) return; // no data yet; the next poll tries again

    this.billCycleStart = r.start;
    this.nextBillCycleStart = r.next;
    await this.setSettings({ billCycleStart: r.start, nextBillCycleStart: r.next });

    if (r.closed) {
      const records = upsertRecord(this.getStoreValue('billHistory'), { start: r.closed.start, end: r.closed.end, rate: this.electricityRate || null });
      await this.setStoreValue('billHistory', records).catch(this.error);
      const energy = energyBetween(this.getStoreValue('importedByDay'), total as number, r.closed.start, r.closed.end);
      this.log(`Bill cycle ${r.closed.start} to ${r.closed.end} ended: ${energy} kWh`);
      await this.driver.billCycleEnded_card.trigger(this, {
        energy,
        cost: cost(energy, this.electricityRate),
        rate: this.electricityRate,
        start: r.closed.start,
        end: r.closed.end
      }, {}).catch(this.error);
    }

    this.updateEnergyCapabilities(this.lastData);
  }

  override async onDeleted() {
    this.homey.clearTimeout(this.polling);
    this.driver.disableChildDevices(this);
  }

  async updateCapabilites(){
    const deviceOnlyCapabilites: ICapabilityList[] = [
      { id: 'daily_production' }, 
      { id: 'daily_consumption' },
      { id: 'daily_buy' },
      { id: 'daily_sell' },
      { id: 'grid_available' },
      // Grid meter: these make the inverter the home's meter in Homey Energy
      { id: 'measure_power', options: {
        title: { en: this.homey.__('device.inverter.measure_power') },
        icon: '/drivers/deye_station/assets/grid_power.svg'
      }},
      { id: 'meter_power.imported', options: {
        title: { en: this.homey.__('device.inverter.meter_power.imported') },
        icon: '/drivers/deye_station/assets/daily_buy.svg'
      }},
      { id: 'meter_power.exported', options: {
        title: { en: this.homey.__('device.inverter.meter_power.exported') },
        icon: '/drivers/deye_station/assets/daily_sell.svg'
      }},
      { id: 'daily_cost' },
      { id: 'bill_cycle_energy' },
      { id: 'bill_cycle_cost' },
      // spare solar and system health
      { id: 'measure_solar_spare' },
      { id: 'battery_minutes_to_90' },
      { id: 'solar_held_back' },
      { id: 'measure_pv1_power' },
      { id: 'measure_pv2_power' },
      { id: 'inverter_load' },
      { id: 'measure_grid_voltage' },
      { id: 'battery_charge_limit' },
      { id: 'battery_efficiency' },
      { id: 'battery_cycles' }
    ];

    if(this.latestDataSource === LatestDataSource.DEVICE){
      await this.setupCapabilites([], deviceOnlyCapabilites);
      await this.setEnergy({
        cumulative: true,
        cumulativeImportedCapability: 'meter_power.imported',
        cumulativeExportedCapability: 'meter_power.exported'
      }).catch(this.error);
      await this.updateCurrencyUnits();
    }else{
      await this.setupCapabilites(deviceOnlyCapabilites, []);
      await this.setEnergy({}).catch(this.error);
    }
  }

  async updateCurrencyUnits() {
    for (const id of ['daily_cost', 'bill_cycle_cost']) {
      if (!this.hasCapability(id)) continue;
      try {
        const current = this.getCapabilityOptions(id) as IKeyValue;
        if (current?.units?.en === this.currency) continue;
      } catch (e) {
        // no options set yet
      }
      await this.setCapabilityOptions(id, { units: { en: this.currency } }).catch(this.error);
    }
  }

  /**
   * Turn the inverter's daily counters into running totals, keep a snapshot
   * per day, and work out today's cost and the billing-cycle figures.
   */
  updateEnergyTotals(latest: ILatestData) {
    if (latest.type !== LatestDataSource.DEVICE || !latest.dailyTokens) return;

    const day = localDay(new Date(), this.homey.clock.getTimezone());
    const acc: IAccumulators = { ...(this.getStoreValue('accumulators') || {}) };
    const daily = latest.dailyTokens;

    const importedBefore = acc.imported;
    acc.imported = accumulate(acc.imported, daily.daily_buy, day);
    acc.exported = accumulate(acc.exported, daily.daily_sell, day);
    acc.production = accumulate(acc.production, daily.daily_production, day);
    acc.charged = accumulate(acc.charged, daily.daily_charge, day);
    acc.discharged = accumulate(acc.discharged, daily.daily_discharge, day);
    this.setStoreValue('accumulators', acc).catch(this.error);

    const days: IDaySnapshots = snapshotDay(this.getStoreValue('importedByDay'), day, importedBefore, acc.imported, daily.daily_buy, resetDayFor(new Date(), this.homey.clock.getTimezone()));
    this.setStoreValue('importedByDay', days).catch(this.error);

    latest.totals = {
      imported: acc.imported.total,
      exported: acc.exported.total,
      production: acc.production.total,
      charged: acc.charged.total,
      discharged: acc.discharged.total
    };
  }

  updateEnergyCapabilities(latest?: ILatestData) {
    if (!latest || latest.type !== LatestDataSource.DEVICE || !latest.totals || !latest.dailyTokens) return;

    const cycle = cycleEnergy(this.getStoreValue('importedByDay'), latest.totals.imported, this.billCycleStart);

    this.setAvailableCapabilityValue('measure_power', latest.dataTokens.measure_grid_power);
    this.setAvailableCapabilityValue('meter_power.imported', latest.totals.imported);
    this.setAvailableCapabilityValue('meter_power.exported', latest.totals.exported);
    this.setAvailableCapabilityValue('daily_cost', cost(latest.dailyTokens.daily_buy, this.electricityRate));
    this.setAvailableCapabilityValue('bill_cycle_energy', cycle);
    this.setAvailableCapabilityValue('bill_cycle_cost', cost(cycle, this.electricityRate));
  }

  /** Everything the dashboard widgets show, as plain numbers (null when not reported). */
  getDashboardData(): IKeyValue {
    const d = this.lastData;
    if (!d) return { ready: false, name: this.getName() };

    const num = (v: any) => (typeof v === 'number' && isFinite(v) ? v : null);
    const data: IKeyValue = {
      ready: true,
      name: this.getName(),
      updated: d.lastUpdateTime,
      currency: this.currency,
      rate: num(this.electricityRate) || 0,
      power: {
        solar: num(d.dataTokens.measure_solar_power),
        grid: num(d.dataTokens.measure_grid_power),       // above 0: buying from the grid
        battery: num(d.dataTokens.measure_battery_power), // above 0: discharging
        load: num(d.dataTokens.measure_consumption_power)
      },
      soc: num(d.dataTokens.measure_battery),
      gridAvailable: d.grid_available ?? null,
      today: null,
      bill: null,
      calendar: null,
      advisor: d.type === LatestDataSource.DEVICE ? this.advice : null
    };

    if (d.type === LatestDataSource.DEVICE && d.dailyTokens && d.totals) {
      data.today = {
        production: num(d.dailyTokens.daily_production),
        consumption: num(d.dailyTokens.daily_consumption),
        buy: num(d.dailyTokens.daily_buy),
        sell: num(d.dailyTokens.daily_sell),
        cost: cost(d.dailyTokens.daily_buy, this.electricityRate)
      };

      const days: IDaySnapshots | undefined = this.getStoreValue('importedByDay');
      const firstDay = Object.keys(days || {}).sort()[0];
      const timeZone = this.homey.clock.getTimezone();
      const now = new Date();
      const energy = cycleEnergy(days, d.totals.imported, this.billCycleStart);
      const forecast = billForecast(energy, toIsoDay(this.billCycleStart) || firstDay, this.nextBillCycleStart, localDay(now, timeZone), dayFraction(now, timeZone), firstDay);
      data.bill = {
        energy,
        cost: cost(energy, this.electricityRate),
        forecast: forecast && {
          ...forecast,
          perDayCost: forecast.perDay === null ? null : cost(forecast.perDay, this.electricityRate),
          projectedCost: forecast.projected === null ? null : cost(forecast.projected, this.electricityRate)
        }
      };

      // per-day grid energy and cost for the calendar widget: { day: [kWh, cost] }
      const today = localDay(now, timeZone);
      const perDay: IKeyValue = {};
      Object.entries(dailyEnergy(days, d.totals.imported, today)).forEach(([day, kwh]) => {
        perDay[day] = [kwh, cost(kwh, this.electricityRate)];
      });
      data.calendar = { today, days: perDay, cycleStart: toIsoDay(this.billCycleStart) };
    }

    return data;
  }

  /**
   * Spare solar, time until the battery is nearly full, whether solar is held
   * back, and the health checks: work them out, set the capabilities and
   * start the Flows.
   */
  updateAdvice(latest: ILatestData) {
    const r = latest.readings;
    if (!r) return;
    const at = latest.lastUpdateTime * 1000;
    const grid = isFinite(latest.dataTokens.measure_grid_power) ? latest.dataTokens.measure_grid_power : null;
    const today = localDay(new Date(at), this.homey.clock.getTimezone());

    if (r.solar !== null && r.load !== null) this.samples = recentSamples([...this.samples, { at, solar: r.solar, load: r.load }], at, 30);
    if (r.pv1 !== null && r.pv2 !== null) this.stringSamples = recentSamples([...this.stringSamples, { at, pv1: r.pv1, pv2: r.pv2 }], at, 120);

    // what the home leaves over; as long as the battery takes it, none of it is spare
    const surplus = r.solar !== null && r.load !== null ? Math.max(0, Math.round(r.solar - r.load)) : null;
    const held = solarHeldBack(r, grid);
    const spare = this.spareSolar(r, grid, held, at);
    const toBattery = r.battery === null ? null : Math.max(0, Math.round(-r.battery));
    const limit = chargeLimitW(r);
    const load = r.output !== null && r.rated ? Math.max(0, Math.round(r.output / r.rated * 100)) : null;
    const wear = batteryWear(r);

    // half an hour's average, so one cloud does not swing the estimate
    let minutes: number | null = null;
    let peak: number | null = null;
    let meanLoad = 0;
    const kwh = chargeKwh(r.capacityAh);
    const lat = Number(this.station?.locationLat), lng = Number(this.station?.locationLng);
    if (r.soc !== null && kwh && this.samples.length && isFinite(lat) && isFinite(lng)) {
      const mean = (k: 'solar' | 'load') => this.samples.reduce((s, x) => s + x[k], 0) / this.samples.length;
      const now = { soc: r.soc, kwh, solar: mean('solar'), load: mean('load'), now: new Date(at), lat, lng };
      meanLoad = now.load;
      minutes = minutesToLevel({ ...now, target: 90 });
      // from 75 minutes past the sun's peak until the last low sun, when turning things off still helps
      const window = pastPeak(now.now, lat, lng, 75) && sunHeight(now.now, lat, lng) > 0.25;
      if (window && this.samples.length >= 3) peak = forecastPeakLevel(now);
    }
    if (peak !== null && peak < (this.getSetting('batteryEnough') ?? 80) && !held && r.soc !== null) {
      const soc = r.soc, best = peak;
      this.oncePerDay('short', today, () => this.driver.batteryShort_card.trigger(this, { message: saveBatteryMessage(soc, best, meanLoad), battery: soc, forecast: best, load: Math.round(meanLoad) }, {}));
    }

    if (held) this.countHeldBack(today, at);

    this.setAvailableCapabilityValue('measure_pv1_power', r.pv1);
    this.setAvailableCapabilityValue('measure_pv2_power', r.pv2);
    if (this.hasCapability('measure_solar_spare')) this.setCapabilityValue('measure_solar_spare', spare).catch(this.error); // null: not known yet
    this.setAvailableCapabilityValue('solar_held_back', held);
    this.setAvailableCapabilityValue('inverter_load', load);
    this.setAvailableCapabilityValue('measure_grid_voltage', r.gridVoltage);
    this.setAvailableCapabilityValue('battery_charge_limit', limit);
    this.setAvailableCapabilityValue('battery_efficiency', wear.efficiency);
    this.setAvailableCapabilityValue('battery_cycles', wear.cycles);
    // null clears it: the battery will not get there today
    if (this.hasCapability('battery_minutes_to_90')) this.setCapabilityValue('battery_minutes_to_90', minutes).catch(this.error);

    // Flow triggers
    const gap = stringGap(this.stringSamples);
    const lead = this.getSetting('wasteLeadMinutes') ?? 45;
    const sunny = r.solar !== null && r.solar > 500;
    const room = roomForLoads((surplus || 0) + (held ? spare || 0 : 0), r.output, r.rated);
    if (sunny && r.soc !== null && (held || (minutes !== null && minutes <= lead && room >= 1000))) {
      const message = heavyLoadMessage(r.soc, room, held, spare);
      this.oncePerDay('waste', today, () => this.driver.solarWaste_card.trigger(this, { message, room, spare: spare || 0, battery: r.soc || 0, minutes: minutes || 0 }, {}));
    }
    if (gap !== null && gap >= 25) {
      this.oncePerDay('strings', today, () => this.driver.stringsDiffer_card.trigger(this, { pv1: r.pv1 || 0, pv2: r.pv2 || 0, gap }, {}));
    }

    const low = this.getSetting('gridVoltageLow') ?? 207;
    const high = this.getSetting('gridVoltageHigh') ?? 253;
    const volts = r.gridVoltage !== null && r.gridVoltage > 50 ? r.gridVoltage : null; // else a power cut
    if (volts !== null) {
      const wasLow = this.voltageLow, wasHigh = this.voltageHigh;
      this.voltageLow = latch(wasLow, volts, low, low + 3);
      this.voltageHigh = latch(wasHigh, volts, high, high - 3);
      if ((this.voltageLow && !wasLow) || (this.voltageHigh && !wasHigh)) {
        this.driver.gridVoltage_card.trigger(this, { voltage: volts, problem: this.voltageLow ? 'low' : 'high' }, {}).catch(this.error);
      }
    }
    const loadMax = this.getSetting('inverterLoadHigh') ?? 90;
    if (load !== null) {
      const was = this.loadHigh;
      this.loadHigh = latch(was, load, loadMax, loadMax - 10);
      if (this.loadHigh && !was) this.driver.inverterLoad_card.trigger(this, { load, power: r.output || 0 }, {}).catch(this.error);
    }

    let state = 'night';
    if (r.solar !== null && r.solar > 100) {
      if (held) state = 'held';
      else if ((surplus || 0) >= 1000 && minutes !== null && minutes <= 90) state = 'good';
      else if ((surplus || 0) >= 200) state = 'filling';
      else state = 'used';
    }

    this.advice = {
      profileDays: Object.keys(this.getStoreValue('sunProfile') || {}).length,
      state, surplus, toBattery, spare, held, minutes,
      reachAt: minutes ? at + minutes * 60000 : null,
      heldToday: Math.round((this.getStoreValue('heldBackByDay') || {})[today] || 0),
      strings: { pv1: r.pv1, pv2: r.pv2, gap, warn: gap !== null && gap >= 25 },
      battery: { limit, temp: r.batteryTemp, ...wear, warn: r.batteryTemp !== null && (r.batteryTemp >= 45 || r.batteryTemp <= 3) },
      inverter: { load, power: r.output, rated: r.rated, temp: Math.max(r.dcTemp ?? -99, r.acTemp ?? -99), warn: this.loadHigh || Math.max(r.dcTemp ?? 0, r.acTemp ?? 0) >= 80 },
      grid: { voltage: volts, low, high, outage: latest.grid_available === false, warn: latest.grid_available === false || this.voltageLow || this.voltageHigh }
    };
  }

  /**
   * Solar that neither the home nor the battery takes, in W: what is sold to
   * the grid, plus an estimate of what the inverter leaves unmade while it
   * holds solar back. Null when held back with too few days to compare with.
   */
  spareSolar(r: IReadings, grid: number | null, held: boolean, at: number): number | null {
    if (r.solar === null) return null;
    const sold = grid !== null && grid < -100 ? Math.round(-grid) : 0;
    const timeZone = this.homey.clock.getTimezone();
    const clear = clearSkySolar(this.getStoreValue('sunProfile') || undefined, slotOf(minuteOfDay(new Date(at), timeZone)));
    if (!held) {
      if (clear && clear > 500) {
        const now = Math.min(1.1, r.solar / clear);
        // follow the sky over about 20 minutes, so one cloud does not decide it
        const w = this.sky ? 1 - Math.exp(-Math.max(0, at - this.sky.at) / (20 * 60000)) : 1;
        this.sky = { value: (this.sky ? this.sky.value * (1 - w) : 0) + now * w, at };
      }
      return sold;
    }
    if (clear === null) return null;
    const possible = possibleSolar(clear, this.sky && this.sky.value, this.sky ? (at - this.sky.at) / 60000 : 0);
    return sold + Math.max(0, Math.round((possible - r.solar) / 100) * 100);
  }

  /**
   * Keep the solar profile of the last 14 finished days, to know what a clear
   * sky gives at each time of day. Reads at most one missing day per poll.
   */
  async updateSunProfile() {
    if (this.profilePending || Date.now() < this.profileRetryAt || this.latestDataSource !== LatestDataSource.DEVICE) return;
    const timeZone = this.homey.clock.getTimezone();
    // until 3 am yesterday's history may still be incomplete
    const newest = localDay(new Date(Date.now() - 27 * 3600000), timeZone);
    const profile: { [day: string]: ISlots } = { ...(this.getStoreValue('sunProfile') || {}) };
    const wanted = daysOf(addDays(newest, -13), addDays(newest, 1));
    const missing = wanted.filter(day => !(day in profile)).pop();
    if (!missing) return;

    this.profilePending = true;
    try {
      const points = ['TotalDCInputPower', 'TotalGridPower', 'BatteryPower', 'SOC', 'ChargeCurrentLimit', 'DCVoltagePV1', 'DCVoltagePV2'];
      profile[missing] = daySlots(await this.dayReadings(missing, points), timeZone);
      Object.keys(profile).forEach(day => { if (!wanted.includes(day)) delete profile[day]; });
      await this.setStoreValue('sunProfile', profile);
    } catch (err: any) {
      this.profileRetryAt = Date.now() + 30 * 60 * 1000;
      this.log('Solar profile: reading ' + missing + ' failed: ', err?.message || err);
    } finally {
      this.profilePending = false;
    }
  }

  /** Start one of the two solar alerts now with sample figures, to try out a Flow. */
  async testAlert(which: any): Promise<IKeyValue> {
    if (which === 'waste') {
      const tokens = { message: 'Test: ' + heavyLoadMessage(81, 4700, false), room: 4700, spare: 0, battery: 81, minutes: 40 };
      await this.driver.solarWaste_card.trigger(this, tokens, {});
      return tokens;
    }
    if (which === 'short') {
      const tokens = { message: 'Test: ' + saveBatteryMessage(58, 64, 2300), battery: 58, forecast: 64, load: 2300 };
      await this.driver.batteryShort_card.trigger(this, tokens, {});
      return tokens;
    }
    throw new Error("which must be 'waste' or 'short'");
  }

  /** Run a trigger at most once a day, also across app restarts. */
  oncePerDay(key: string, day: string, run: () => Promise<any>) {
    const sent = this.getStoreValue('alertDays') || {};
    if (sent[key] === day) return;
    this.setStoreValue('alertDays', { ...sent, [key]: day }).catch(this.error);
    run().catch(this.error);
  }

  /** Add the time since the previous reading to the day's minutes of held-back solar. */
  countHeldBack(day: string, at: number) {
    const before = (this.lastData?.lastUpdateTime || 0) * 1000;
    if (!before || at <= before) return;
    const days: { [day: string]: number } = { ...(this.getStoreValue('heldBackByDay') || {}) };
    days[day] = (days[day] || 0) + Math.min(10, (at - before) / 60000);
    const oldest = addDays(day, -400);
    Object.keys(days).forEach(k => { if (k < oldest) delete days[k]; });
    this.setStoreValue('heldBackByDay', days).catch(this.error);
  }

  /** Solar kWh per day for the past year, for the calendar widget's solar view. */
  getSolarReport(): Promise<IKeyValue> {
    if (!this.solarReportPending) {
      this.solarReportPending = this.buildSolarReport().finally(() => { this.solarReportPending = undefined; });
    }
    return this.solarReportPending;
  }

  async buildSolarReport(): Promise<IKeyValue> {
    const timeZone = this.homey.clock.getTimezone();
    const now = new Date();
    const today = localDay(now, timeZone);
    const start = this.stationStartDay();
    const yearAgo = addDays(today, -365);
    const oldest = start && start > yearAgo ? start : yearAgo;

    // finished days from DeyeCloud, read once and kept; null = asked, no row
    const stored: { [day: string]: number | null } = { ...(this.getStoreValue('productionByDay') || {}) };
    Object.keys(stored).forEach(day => { if (day < oldest) delete stored[day]; });
    const wanted = daysOf(oldest, today).filter(day => !(day in stored));
    const fresh: { [day: string]: number } = {};
    let cloudError: string | null = null;
    if (wanted.length && Date.now() >= this.solarRetryAt) {
      // the cloud may still be adding to yesterday's total just after midnight
      const settled = localDay(new Date(now.getTime() - 27 * 3600000), timeZone);
      for (const run of dayRuns(wanted, 30)) {
        try {
          const got = productionFromRows(await this.api.getStationHistory(this.dataCenter, this.token, this.station.id, 2, run.from, addDays(run.to, 1)), timeZone);
          daysOf(run.from, addDays(run.to, 1)).forEach(day => {
            if (got[day] !== undefined) fresh[day] = got[day];
            if (day <= settled) stored[day] = got[day] ?? null;
          });
        } catch (err: any) {
          cloudError = err?.message || String(err);
          this.solarRetryAt = Date.now() + 10 * 60 * 1000;
          this.log('Solar report: DeyeCloud day totals failed: ', cloudError);
          break;
        }
      }
      await this.setStoreValue('productionByDay', stored).catch(this.error);
    }

    const made: { [day: string]: number } = {};
    Object.entries(stored).forEach(([day, v]) => { if (v !== null) made[day] = v; });
    Object.assign(made, fresh);
    const live = this.lastData?.dailyTokens?.daily_production;
    if (typeof live === 'number' && isFinite(live)) made[today] = live;

    const kwp = Number(this.station?.installedCapacity) || null;
    const held: { [day: string]: number } = this.getStoreValue('heldBackByDay') || {};
    const days: IKeyValue = {};
    Object.entries(made).forEach(([day, kwh]) => {
      const rate = rateSolarDay(kwh, kwp);
      days[day] = { kwh, perKw: rate?.perKw ?? null, rating: rate?.rating ?? null, held: Math.round(held[day] || 0) };
    });
    return { ready: true, today, kwp, days, cloudError };
  }

  /**
   * One day for the "energy day" widget: the power profile, the day's kWh
   * and how they split up. Read from DeyeCloud's station history, so days
   * from before this app was installed work too. Past days are kept in
   * memory; today is refreshed every few minutes.
   */
  async getDayHistory(date?: any): Promise<IKeyValue> {
    const timeZone = this.station?.regionTimezone || this.homey.clock.getTimezone();
    const now = new Date();
    const today = localDay(now, timeZone);
    let day = toIsoDay(date) || today;
    if (day > today) day = today;
    const isToday = day === today;

    const cached = this.dayCache.get(day);
    if (cached && (!isToday || Date.now() - cached.at < 4 * 60 * 1000)) return cached.data;

    const next = addDays(day, 1);
    const [frames, dayRows] = await Promise.all([
      this.api.getStationHistory(this.dataCenter, this.token, this.station.id, 1, day, next),
      this.api.getStationHistory(this.dataCenter, this.token, this.station.id, 2, day, next).catch(err => {
        this.log('Day totals not available: ', err?.message);
        return [] as any[];
      })
    ]);

    const profile = profileFromFrames(frames, day, timeZone);

    // the row of this day: by its date fields, else by its time stamp, else the only row
    const [y, m, d] = day.split('-').map(Number);
    const dayRow = dayRows.find(r => Number(r?.year) === y && Number(r?.month) === m && Number(r?.day) === d)
      || dayRows.find(r => { const when = rowTime(r); return !!when && localDay(when, timeZone) === day; })
      || (dayRows.length === 1 ? dayRows[0] : undefined);

    // today's counters straight from the inverter are the freshest
    let live: Partial<IDayTotals> | null = null;
    const tokens = this.lastData?.dailyTokens;
    if (isToday && tokens) {
      live = {
        production: tokens.daily_production,
        consumption: tokens.daily_consumption,
        buy: tokens.daily_buy,
        sell: tokens.daily_sell,
        charge: tokens.daily_charge,
        discharge: tokens.daily_discharge
      };
    }
    const totals = mergeTotals(live, totalsFromDayRow(dayRow), integrateProfile(profile));

    const data: IKeyValue = {
      ready: true,
      day,
      today,
      nowMinute: isToday ? minuteOfDay(now, timeZone) : null,
      currency: this.currency,
      rate: this.electricityRate || 0,
      cost: totals.buy === null ? null : cost(totals.buy, this.electricityRate),
      profile,
      totals,
      breakdown: dayBreakdown(totals)
    };

    this.dayCache.set(day, { at: Date.now(), data });
    if (this.dayCache.size > 45) this.dayCache.delete(this.dayCache.keys().next().value as string);
    return data;
  }

  /** The first day DeyeCloud can have data for, from the station's start of operation. */
  stationStartDay(): string | null {
    const t = Number(this.station?.startOperatingTime);
    return t > 0 ? localDay(new Date(t * 1000), this.homey.clock.getTimezone()) : null;
  }

  /**
   * The past year of billing cycles for the bill widget, newest first. Days
   * the app recorded itself come from its day snapshots; the rest (before the
   * app was installed, or while it was not running) are read once from
   * DeyeCloud's day totals and kept in the store.
   */
  getBillHistory(): Promise<IKeyValue> {
    if (!this.historyPending) {
      this.historyPending = this.buildBillHistory().finally(() => { this.historyPending = undefined; });
    }
    return this.historyPending;
  }

  async buildBillHistory(): Promise<IKeyValue> {
    const timeZone = this.homey.clock.getTimezone();
    const today = localDay(new Date(), timeZone);
    const snapshots: IDaySnapshots | undefined = this.getStoreValue('importedByDay');
    const firstAppDay = Object.keys(snapshots || {}).sort()[0];
    const current = toIsoDay(this.billCycleStart) || firstAppDay || today;
    const earliest = this.stationStartDay();
    const ranges = pastCycleRanges(current, this.getStoreValue('billHistory'), earliest, 12);

    const total = this.lastData?.totals?.imported;
    const appDays = typeof total === 'number' ? dailyEnergy(snapshots, total, today) : {};

    // DeyeCloud day totals [grid kWh bought, home kWh used, battery kWh discharged] per finished
    // day; null = asked, no row. (1.0.1 kept only the grid kWh under 'cloudDays', 1.0.3 had no
    // discharge: both are dropped and read again.)
    if (this.getStoreValue('cloudDays') !== null && this.getStoreValue('cloudDays') !== undefined) {
      await this.unsetStoreValue('cloudDays').catch(this.error);
    }
    const cloud: { [day: string]: [number | null, number | null, number | null] | null } = {};
    Object.entries(this.getStoreValue('cloudDayTotals') || {}).forEach(([day, v]: [string, any]) => {
      if (v === null || (Array.isArray(v) && v.length >= 3)) cloud[day] = v;
    });

    const oldest = ranges.length ? ranges[ranges.length - 1].start : current;
    const wanted = daysOf(oldest, today).filter(day => !(earliest && day < earliest) && !(day in cloud));

    let cloudError: string | null = null;
    if (wanted.length && Date.now() >= this.cloudRetryAt) {
      for (const run of dayRuns(wanted, 30)) {
        try {
          const rows = await this.api.getStationHistory(this.dataCenter, this.token, this.station.id, 2, run.from, addDays(run.to, 1));
          const got = cloudDaysFromRows(rows, timeZone);
          daysOf(run.from, addDays(run.to, 1)).forEach(day => { cloud[day] = got[day] ?? null; });
        } catch (err: any) {
          cloudError = err?.message || String(err);
          this.cloudRetryAt = Date.now() + 10 * 60 * 1000;
          this.log('Bill history: DeyeCloud day totals failed: ', cloudError);
          break;
        }
      }
    }

    // clean up: keep only the year shown
    Object.keys(cloud).forEach(day => { if (day < oldest) delete cloud[day]; });
    await this.setStoreValue('cloudDayTotals', cloud).catch(this.error);
    const records = pruneRecords(this.getStoreValue('billHistory'), ranges);
    await this.setStoreValue('billHistory', records).catch(this.error);

    // grid kWh: the app's own count first, the cloud's for days the app did not see
    const bought: { [day: string]: number | null } = {};
    const used: { [day: string]: number | null } = {};
    const discharged: { [day: string]: number | null } = {};
    Object.entries(cloud).forEach(([day, v]) => { if (v) { bought[day] = v[0]; used[day] = v[1]; discharged[day] = v[2]; } });
    Object.assign(bought, appDays);
    // today, live from the inverter
    const tokens = this.lastData?.dailyTokens;
    if (tokens && isFinite(tokens.daily_consumption)) used[today] = tokens.daily_consumption;
    if (tokens && isFinite(tokens.daily_discharge)) discharged[today] = tokens.daily_discharge;
    const round = (v: number | null | undefined) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 1000) / 1000 : null);

    const cycles = pastCycleRanges(current, records, earliest, 12).map(r => {
      const summary = summarizeCycle(r, bought, this.electricityRate);
      const days = daysOf(r.start, r.end);
      const use = days.map(day => round(used[day]));
      const battery = days.map(day => daySources(used[day], bought[day], discharged[day])?.battery ?? null);
      return { ...summary, use, battery, solar: solarSavings(days, used, bought, summary.rate, discharged) };
    });

    return {
      ready: true,
      today,
      currency: this.currency,
      rate: this.electricityRate || 0,
      current: {
        start: current,
        next: toIsoDay(this.nextBillCycleStart),
        solar: solarSavings(daysOf(current, addDays(today, 1)), used, bought, this.electricityRate || 0, discharged)
      },
      earliest,
      cloudError,
      cycles
    };
  }

  /**
   * Save what the bill says about a past cycle, and optionally move its dates.
   * `end` identifies the cycle (its current end, the first day of the next one).
   */
  async saveBill(body: IKeyValue): Promise<IKeyValue> {
    const timeZone = this.homey.clock.getTimezone();
    const today = localDay(new Date(), timeZone);
    const end = toIsoDay(body?.end);
    if (!end) throw new Error('Which billing period? (end is missing)');
    const current = toIsoDay(this.billCycleStart);
    if (!current) throw new Error('Set the billing cycle start date first.');
    const ranges = pastCycleRanges(current, this.getStoreValue('billHistory'), this.stationStartDay(), 12);
    const cycle = ranges.find(r => r.end === end);
    if (!cycle) throw new Error('That billing period is no longer in the list.');

    const newStart = toIsoDay(body.start) || cycle.start;
    // the form gives the last day of the period, as on the bill
    const lastDay = toIsoDay(body.lastDay);
    const newEnd = lastDay ? addDays(lastDay, 1) : end;
    const amountOrNull = (v: any) => {
      if (v === null || v === undefined || v === '') return null;
      const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
      if (!isFinite(n) || n < 0) throw new Error(`Not a number: ${v}`);
      return n;
    };
    const billedKwh = amountOrNull(body.billedKwh);
    const billedAmount = amountOrNull(body.billedAmount);

    let records = this.getStoreValue('billHistory') as IBillRecord[] | undefined;
    if (newStart !== cycle.start || newEnd !== cycle.end) {
      const latest = ranges[0].end === end;
      if (latest && this.nextBillCycleStart && isDay(this.nextBillCycleStart) && newEnd >= this.nextBillCycleStart) {
        throw new Error('The period would run into the next planned cycle.');
      }
      const moved = moveCycle(records, ranges, end, newStart, newEnd, today);
      if (typeof moved === 'string') throw new Error(moved);
      records = moved;
      if (latest && newEnd !== end) {
        // the latest past cycle ends where the current one starts
        this.billCycleStart = newEnd;
        await this.setSettings({ billCycleStart: newEnd });
        this.updateEnergyCapabilities(this.lastData);
      }
    }
    const rec = (records || []).find(r => r.end === newEnd) || { start: newStart, end: newEnd };
    records = upsertRecord(records, {
      ...rec,
      start: newStart,
      end: newEnd,
      billedKwh: 'billedKwh' in body ? billedKwh : (rec.billedKwh ?? null),
      billedAmount: 'billedAmount' in body ? billedAmount : (rec.billedAmount ?? null)
    });
    await this.setStoreValue('billHistory', records);

    // the latest bill's rate (amount / kWh) is the best guess for the current cycle
    const saved = records.find(r => r.end === newEnd) as IBillRecord;
    const isLatest = newEnd === toIsoDay(this.billCycleStart);
    if (isLatest && saved.billedKwh && saved.billedAmount && saved.billedKwh > 0) {
      const rate = Math.round(saved.billedAmount / saved.billedKwh * 100) / 100;
      if (Math.abs(rate - (this.electricityRate || 0)) >= 0.005) {
        this.electricityRate = rate;
        await this.setSettings({ electricityRate: rate });
        this.log(`Rate set from the latest bill: ${rate}`);
        this.updateEnergyCapabilities(this.lastData);
      }
    }

    this.emitDashboard();
    return this.getBillHistory();
  }

  emitDashboard() {
    try {
      (this.homey.app as DeyeApp).emitDashboard(this);
    } catch (e) {
      this.error(e);
    }
  }

  /** Show which fields the inverter reports, in the device's settings, to help support new models. */
  updateReportedFields(data: IDeyeDeviceLatestData, solarSource: string) {
    const fields = `Solar power from: ${solarSource}. Fields: ` + data.dataList.map(i => i.key).filter(k => !!k).join(', ');
    if (fields === this.reportedFields) return;
    this.reportedFields = fields;
    this.log(fields);
    this.setSettings({ reportedFields: fields }).catch(this.error);
  }

  async pollLatest() {
    this.homey.clearTimeout(this.polling);

    let latest: ILatestData;

    // an expired token fails every call: renew first (does nothing until its last week)
    const expired = (tokenExpiry(this.token?.accessToken) ?? Infinity) <= Date.now();
    await this.renewTokenIfNeeded(expired).catch(this.error);

    try {
      latest = this.latestDataSource === LatestDataSource.DEVICE ? 
        this.getLatestDataFromDevice(await this.api.getDeviceLatest(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn)) :
        this.getLatestDataFromStation(await this.api.getStationLatest(this.dataCenter, this.token, this.station.id));
      
      this.apiError = 0;
      this.setAvailable();
    } catch (err) {
      this.log('Get latest error: ', err);
      this.log('Data center: ', this.dataCenter);
      this.log('Latest Data source: ', this.latestDataSource);
      this.log('Debug station data: ', JSON.stringify(this.station));
  
      if (++this.apiError < 61) {
        const pollDelay = this.minimumPollInterval * this.apiError;
        this.polling = this.homey.setTimeout(this.pollLatest.bind(this), pollDelay * 1000);

        if(this.apiError > 2){
          this.setUnavailable(this.homey.__('device.inverter.retrie',{delay: pollDelay, count: this.apiError}));
        }
      } else {
        this.log('Reached max number of API call tries!');
        this.setUnavailable(this.homey.__('device.inverter.max_retries_reached'));
      }
      
      return;
    }

    if (!this.lastData || this.lastData.lastUpdateTime < latest.lastUpdateTime) {
      this.setAvailableCapabilityValue('grid_available', latest.grid_available);
      this.setAvailableCapabilityValue('solar_production', latest.solar_production);
      this.setAvailableCapabilityValue('battery_charging', latest.battery_charging);
      this.setAvailableCapabilityValue('grid_feeding', latest.grid_feeding);

      Object.entries(latest.dataTokens).forEach(capability => this.setAvailableCapabilityValue(capability[0], capability[1]));
      this.driver.measuredDataUpdated_card.trigger(this, this.cleanTokens(latest.dataTokens), {}).catch(this.error);

      if (latest.type === LatestDataSource.DEVICE && latest.dailyTokens) {
        Object.entries(latest.dailyTokens).forEach(capability => this.setAvailableCapabilityValue(capability[0], capability[1]));
        this.driver.dailyDataUpdated_card.trigger(this, this.cleanTokens(latest.dailyTokens), {}).catch(this.error);

        this.updateEnergyTotals(latest);
        this.updateEnergyCapabilities(latest);
        this.updateAdvice(latest);
      }

      this.lastData = latest;

      this.driver.updateChildDevices(this);
    }

    this.applyBillCycle().catch(this.error).then(() => this.emitDashboard());
    this.updateSunProfile().catch(this.error);

    const tillNext = (latest.lastUpdateTime + this.normalPollInterval) - Math.floor(Date.now() / 1000);
    const pollDelay = (tillNext <= 0 ? this.minimumPollInterval : tillNext);
    this.polling = this.homey.setTimeout(this.pollLatest.bind(this), pollDelay * 1000);
  }

  /** Flow tokens must be real numbers: a field the inverter does not report becomes 0 instead of breaking the Flow. */
  cleanTokens<T extends IKeyValue>(tokens: T): T {
    const clean: IKeyValue = {};
    Object.entries(tokens).forEach(([key, value]) => {
      clean[key] = (typeof value === 'number' && !isFinite(value)) ? 0 : value;
    });
    return clean as T;
  }

  getLatestDataFromStation(data: IDeyeStationLatestData): ILatestData {
    const validateNumberValues = (value: any): number => {
      return isNaN(value) ? NaN : value;
    }

    const latest: ILatestData = {
      type: LatestDataSource.STATION,
      lastUpdateTime: data.lastUpdateTime,
      dataTokens: {
        measure_battery: validateNumberValues(data.batterySOC),
        measure_battery_power: validateNumberValues(data.batteryPower),
        measure_consumption_power: validateNumberValues(data.consumptionPower),
        measure_grid_power: validateNumberValues(data.wirePower),
        measure_solar_power: validateNumberValues(data.generationPower)
      }
    } as ILatestData;

    latest.solar_production = latest.dataTokens.measure_solar_power > 0;
    latest.battery_charging = data.chargePower < 0 && latest.dataTokens.measure_battery < 99;
    latest.grid_feeding = latest.dataTokens.measure_grid_power < 0;

    return latest;
  }

  /** One day of the given inverter fields, about every 3 minutes. */
  async dayReadings(date: string, points: string[]): Promise<{ time: string; itemList: any[] }[]> {
    // DeyeCloud refuses a long field list ("list too long"): ask three at a time, merge by time
    const byTime: Record<string, any[]> = {};
    for (let i = 0; i < points.length; i += 3) {
      const rows = await this.api.getDeviceHistory(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, date, points.slice(i, i + 3));
      rows.forEach(row => { (byTime[row.time ?? row.collectionTime] ??= []).push(...(row.itemList ?? [])); });
    }
    return Object.keys(byTime).sort().map(time => ({ time, itemList: byTime[time] }));
  }

  /** Raw inverter fields from DeyeCloud, for the App Web API. No serial number or token. */
  async getInverterReadings(date?: string) {
    if (date !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date must be YYYY-MM-DD');
      const points = ['DCVoltagePV1', 'DCVoltagePV2', 'DCCurrentPV1', 'DCCurrentPV2',
        'DCPowerPV1', 'DCPowerPV2', 'DCPowerPV3', 'TotalDCInputPower', 'BatteryPower', 'SOC',
        'TotalConsumptionPower', 'TotalGridPower', 'InverterOutputPowerL1L2', 'GridVoltageL1L2', 'ChargeCurrentLimit'];
      return { date, dataList: await this.dayReadings(date, points) };
    }
    const data = await this.api.getDeviceLatest(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn);
    return { collectionTime: data.collectionTime, dataList: data.dataList };
  }

  getLatestDataFromDevice(data: IDeyeDeviceLatestData): ILatestData {
    const getDeviceLatestKeyValue = (data:IDeyeDeviceLatestData, key: string): IDeyeDeviceLatestKeyValue<number> => {
      const keyValue = data.dataList.find(item => item.key === key) || {key: key, value: '', unit: ''};
      return {...keyValue, value: parseFloat(keyValue.value)};
    }

    const latest = {
      type: LatestDataSource.DEVICE,
      lastUpdateTime: data.collectionTime,
      dataTokens: {
        measure_battery: getDeviceLatestKeyValue(data, "SOC").value,
        measure_battery_power: getDeviceLatestKeyValue(data, "BatteryPower").value,
        measure_battery_temperature: getDeviceLatestKeyValue(data, "Temperature- Battery").value,
        measure_ac_temperature: getDeviceLatestKeyValue(data, "AC Temperature").value,
        measure_consumption_power: getDeviceLatestKeyValue(data, "TotalConsumptionPower").value,
        measure_grid_power: getDeviceLatestKeyValue(data, "TotalGridPower").value,
        measure_solar_power: NaN,
        rawJSON: JSON.stringify(data)
      },
      dailyTokens: {
        daily_production: getDeviceLatestKeyValue(data, "DailyActiveProduction").value,
        daily_consumption: getDeviceLatestKeyValue(data, "DailyConsumption").value,
        daily_sell: getDeviceLatestKeyValue(data, "DailyGridFeedIn").value,
        daily_buy: getDeviceLatestKeyValue(data, "DailyEnergyPurchased").value,
        daily_charge: getDeviceLatestKeyValue(data, "DailyChargingEnergy").value,
        daily_discharge: getDeviceLatestKeyValue(data, "DailyDischargingEnergy").value
      }
    } as ILatestData;

    const solar = solarPower(data.dataList, latest.dataTokens.measure_consumption_power, latest.dataTokens.measure_grid_power, latest.dataTokens.measure_battery_power);
    latest.dataTokens.measure_solar_power = solar.value;
    this.updateReportedFields(data, solar.source);

    latest.readings = readings(data.dataList);

    latest.grid_available = getDeviceLatestKeyValue(data, "GridFrequency").value > 0;
    latest.solar_production = latest.dataTokens.measure_solar_power > 0;
    latest.battery_charging = latest.dataTokens.measure_battery_power < 0 && latest.dataTokens.measure_battery < 99;
    latest.grid_feeding = latest.dataTokens.measure_grid_power < 0;

    return latest;
  }

  // Solar Sell

  async setMaxSellPower(value: number) {
    return this.api.setMaxSellPower(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, value);
  }

  async setSolarSell(value: ON_OFF) {
    return this.api.setSolarSell(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, value);
  }

  // Work Mode

  async setWorkMode(value: WORK_MODE) {
    return this.api.setWorkMode(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, value);
  }

  // Energy Pattern

  async setEnergyPattern(value: ENERGY_PATTERN) {
    return this.api.setEnergyPattern(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, value);
  }

  // Peak Shaving

  async setGridPeakShaving(action: ON_OFF, power: number) {
    return this.api.setGridPeakShaving(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, action, power);
  }

  // Time Of Use

  async setTimeOfUseAction(days: (DAYS_OF_WEEK | 'NEVER')[]) {
    let action = ON_OFF.ON;
    if(days.includes('NEVER')){
      action = ON_OFF.OFF;
      days = days.filter(d => d !== 'NEVER');
    }
    return this.api.setTimeOufUseAction(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, action, days as DAYS_OF_WEEK[]);
  }
  
  async setTimeUseSettingItems(timeslot: string[], onoff_grid: ON_OFF, onoff_gen: ON_OFF, power: number, soc: number) {
    const current = await this.api.getTimeOfUse(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn);

    timeslot.forEach(t => {
      current.timeUseSettingItems[parseInt(t)] = {
        ...current.timeUseSettingItems[parseInt(t)],
        enableGridCharge: onoff_grid === ON_OFF.ON,
        enableGeneration: onoff_gen === ON_OFF.ON,
        power,
        soc
      };
    });
    current.timeUseSettingItems.forEach(item => item.time = item.time.slice(0, 2) + ':' + item.time.slice(2, 4)); // API wants HH:MM format

    const ret = await this.api.setTimeUseSettingItems(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, current.timeUseSettingItems);
    await new Promise(resolve => setTimeout(resolve, 5000)); // Wait 5 seconds to let the inverter process the new settings
    return ret;
  }

  // Battery Mode Controls

  async setBatteryGridCharge(value: ON_OFF) {
    return this.api.setBatteryModeControl(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, BATTERY_MODE_CONTROL.GRID_CHARGE, value);
  }
  
  async setBatteryGenCharge(value: ON_OFF) {
    return this.api.setBatteryModeControl(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, BATTERY_MODE_CONTROL.GEN_CHARGE, value);
  }

  // Battery Paramters

  async setBatteryMaxDischargeCurrent(value: number) {
    return this.api.setBatteryParamater(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, BATTERY_PARAMETER.MAX_DISCHARGE_CURRENT, value);
  }

  async setBatteryMaxChargeCurrent(value: number) {
    return this.api.setBatteryParamater(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, BATTERY_PARAMETER.MAX_CHARGE_CURRENT, value);
  }

  async setBatteryLow(value: number) {
    return this.api.setBatteryParamater(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, BATTERY_PARAMETER.BATT_LOW, value);
  }

  async setBatteryGridChargeCurrent(value: number) {
    return this.api.setBatteryParamater(this.dataCenter, this.token, this.station.deviceListItems[0].deviceSn, BATTERY_PARAMETER.GRID_CHARGE_AMPERE, value);
  }
}
