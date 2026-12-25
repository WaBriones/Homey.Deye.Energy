# Deye Energy for Homey: project notes

Homey Pro app (SDK v3, TypeScript, Homey Compose). A fork of
[Deye Solar Systems](https://github.com/heszegi/com.heszi.deye) 1.4.7 by
Andras Heszegi, GPL-3.0. App ID `com.briones.deye`. Default branch `develop`.

## Why this fork exists

The original app could not give a complete Homey Energy tab for the owner's
inverter:

- "Station" data source: live watts work, but the solar and battery kWh
  counters never update, and there is no grid meter.
- "Device" data source: kWh counters work, but solar power came back empty,
  because the code read one field (`TotalSolarPower`) that this inverter does
  not report.

## What was changed

- `lib/energy_math.ts`: pure helpers, no Homey imports. Running totals from
  the inverter's daily counters, per-day snapshots, billing-cycle energy,
  cost, and solar power with fallbacks (total field, then sum of PV strings,
  then load - grid - battery).
- `drivers/deye_station/devices/deyeStationInverter.ts`: in Device mode the
  inverter is the home's grid meter (`measure_power` = grid power,
  `meter_power.imported` / `meter_power.exported`, `energy.cumulative`).
  Adds `daily_cost`, `bill_cycle_energy`, `bill_cycle_cost`. Settings:
  `electricityRate`, `currency`, `billCycleStart` (YYYY-MM-DD, may be entered
  after the fact). Flow tokens are cleaned so a missing field is 0, not NaN.
  The `reportedFields` label setting lists the fields the inverter sends.
- Solar panel and battery devices take running totals from the inverter
  device instead of the daily counters.
- `lib/deye_api.ts`: when the DeyeCloud account belongs to an organisation
  (company), `login()` requests the token for that company; without it such
  accounts list no stations. API errors include DeyeCloud's response.
- Bill cycles roll over by themselves. Setting `nextBillCycleStart`
  (YYYY-MM-DD) holds the first day of the next cycle; on that day the app
  starts the new cycle, fires the Flow trigger "Bill cycle ended" (kWh,
  cost, rate and dates of the ended cycle) and sets `nextBillCycleStart` to
  the same day next month (`sameDayNextMonth`; since 1.0.1, before that it
  was cleared). The Flow
  action "Set the bill cycle date" takes a date as either the first day of
  the new cycle or the last day of the current one; today or earlier starts
  the new cycle at once, a later date is stored in `nextBillCycleStart`.
  Helpers: `toIsoDay`, `addDays`, `newCycleStart`, `energyBetween`,
  `rollBillCycle`.
- Dashboard widgets in `widgets/`: `energy-flow` (animated diagram of solar,
  grid, battery and home power, with today's totals) and `bill-cycle` (bill
  so far, forecast for the cycle, optional budget). Each `public/index.html`
  is self-contained; `api.js` returns `app.getDashboardData()`, which comes
  from the first inverter's `getDashboardData()`. The inverter pushes the
  same data as the realtime event `deye_update` after every poll, and the
  widgets also refetch every minute. The forecast maths is `billForecast`
  in `lib/energy_math.ts`. Two more widgets use the same data:
  `cost-calendar` (a month of days, each with its grid cost, coloured from
  green to red against the average day; from `calendar` in the dashboard
  data, built by `dailyEnergy` from `importedByDay`; every day is priced at
  the current rate) and `solar-scene` (a house under a sky that follows the
  clock, with the sun's glow, lit windows, the grid line and a liquid
  battery driven by the live values). The preview PNGs (1024x1024) are screenshots of
  the widgets with sample data.
- Widget `energy-day` (2026-11-17): one chosen day. A date picker (previous
  and next day buttons, native date input), the day's power profile (solar,
  home, optional battery and grid; battery level on its own small scale
  below) and two rings (what the home ran on, where the solar went). No flow
  diagram (removed 2026-11-18 as too crowded): the live flow is the separate
  `energy-flow` widget, always today. While the chart is scrubbed, the
  series chips show that moment's watts (names hidden so the row does not
  wrap) and the tooltip shows the time and battery level; "Replay the day"
  sweeps that moment through the whole day. A new day slides in, the lines
  draw themselves, the ring segments sweep in one after another, the
  centre and table numbers count up, then the rings glow softly and a light
  orbits them now and then (all off with the widget's Animations setting). Its
  `api.js` adds `POST /day` with body `{ date: 'YYYY-MM-DD' }` (a query string
  on the widget's path did not reach the app on the owner's Homey), served by `app.getDayHistory()`
  and the inverter's `getDayHistory()`, which reads DeyeCloud
  `/v1.0/station/history` (granularity 1: frames about every 5 minutes;
  granularity 2: day totals) through `getStationHistory` in
  `lib/deye_api.ts`. Day totals come, field by field, from today's inverter
  counters, then the cloud's day row, then the area under the profile. Grid
  power in the profile is the balance home - solar - battery. Past days are
  cached in memory (`dayCache`), today for 4 minutes. Helpers:
  `profileFromFrames`, `integrateProfile`, `totalsFromDayRow`, `mergeTotals`,
  `dayBreakdown`.
- Past bills (1.0.1): the `bill-cycle` widget has a period dropdown: this
  cycle, then up to 12 past cycles, newest first. A past cycle shows its
  total (the billed amount when entered, else kWh x rate), daily bars, how
  the app's count compares with the bill, and the change from the previous
  bill; "Add bill details" edits its dates, billed kWh and amount. Cycles
  come from `pastCycleRanges`: walking back from `billCycleStart`, a stored
  record (store `billHistory`, keyed by `end`, the first day of the next
  cycle) gives the start, else one month earlier (`sameDayPrevMonth`); it
  stops at the station's `startOperatingTime`. Moving a cycle's dates moves
  its neighbours (`moveCycle`); moving the latest one's end changes
  `billCycleStart`. A rollover stores a record with the rate at that time.
  Per-day kWh: the app's own day snapshots first, else DeyeCloud day totals
  (granularity 2, `cloudDaysFromRows`, `dayRuns` of at most 30 days), kept
  in store `cloudDayTotals` as [grid kWh bought, home kWh used, battery kWh
  discharged] for every finished day of the year shown (null = asked, no
  row; older shapes, 1.0.1's `cloudDays` and 1.0.3's two-value entries,
  are dropped and read again).
- Solar savings (1.0.3): per cycle and for the current one,
  `solarSavings` = home use - grid bought, priced at the cycle's rate
  (`solar` in each cycle, `current.solar`; today's use is live from the
  inverter). Shown as a yellow pill in the bill widget. Since 1.0.4 each cycle also has
  `use` (home kWh per day), since 1.0.5 `battery` (kWh per day) and the
  split of the savings (`solarKwh`, `batteryKwh`, costs). `daySources`
  splits a day's use: grid = bought, battery = discharge up to what the
  grid left, solar = the rest. The past-bill chart stacks grid (blue),
  battery (green) and solar (amber) per day, with a legend, a kWh scale (`niceMax`)
  and tap-a-day figures; before, it showed only grid kWh with no legend. Checked on the
  owner's Homey: home use per bill matches their pre-solar Meralco usage.
- Rate from the bill (1.0.4): saving the amount and kWh of the latest past
  cycle (the one ending at `billCycleStart`) in the bill widget sets
  `electricityRate` to amount / kWh. (1.0.3 asked first with a "Use it"
  prompt; the owner found it noise.)
- `test/energy_math.test.ts`: unit tests, run with `npm test`.

Accumulators and day snapshots live in the inverter device's store
(`accumulators`, `importedByDay`).

## Status

- Compiles, passes `homey app validate --level publish`, 60 unit tests pass.
- Past bills (1.0.1) checked only in a browser with a mocked Homey. The
  DeyeCloud day totals over a multi-day range (granularity 2) are NOT yet
  seen on the real Homey: check `GET /api/app/com.briones.deye/bills`.
- `energy-day` date picker fix (2026-11-26: date in the POST body, the label
  follows the tap at once) was only checked in a browser with a mocked
  Homey, NOT yet on the owner's Homey.
- `energy-day` was installed on the owner's Homey on 2026-11-18 and its
  DeyeCloud history call returned a real profile for today. The day's
  figures are NOT yet checked against the Deye app. On that first day the
  grid line sat at about -0.08 kW all night while the live grid power was
  0 W: the cloud's battery power seems to exceed home consumption by the
  inverter's own use, so the balance showed a small false export. Fixed
  with `GRID_DEADBAND` (100 W): a smaller balance counts as 0, at the cost
  of hiding real grid power under 100 W in the profile. The field
  names (`dateTime`, `generationPower`, `consumptionPower`, `batteryPower`,
  `batterySOC`, `generationValue`, `purchaseValue`, `gridValue`,
  `chargeValue`, `dischargeValue`), the sign of `batteryPower` (assumed
  below 0 while charging) and the date format come from other people's
  projects, because developer.deyecloud.com was not reachable from the
  session. First thing to check on the real Homey: compare one day with the
  Deye app (37.00 kWh used and 40.40 kWh made on the owner's screenshot).
- `cost-calendar` and `solar-scene` (2026-11-17) were only checked as
  still screenshots with sample data. They are installed on the owner's
  Homey, but NOT yet seen on a real dashboard, and their animations have
  not been watched running.
- The widgets are installed on the owner's Homey (2026-11-16) and were
  checked in a desktop browser with sample data, but NOT yet seen on a real
  Homey dashboard.
- Verified on the owner's Homey Pro on 2026-11-16: pairing (all three
  devices, data centre "Europe, Africa, or the Asia-Pacific"), live data,
  Energy roles and cost. Run it there with `npx homey app run --remote`.
- Solar power comes from the inverter's `TotalDCInputPower` field.
- NOT yet verified: the daily kWh figures against the Deye app over a full
  day, and a real bill-cycle rollover.

## Next steps

1. At the end of a day, compare the daily kWh figures (grid import and
   export, solar, battery charge and discharge) with the Deye app. An
   upstream report (issue #38 there) describes kWh values a factor 10 low
   on another model.
2. First real bill arrived 2026-12-16 and the cycle was rolled over. The
   utility's billing period runs from the day after one meter reading to
   the reading day, so the cycle start is the day after the reading. The
   app only started part way into that period, so its count could not be
   compared directly; the missing days looked plausible. Compare the next
   full cycle with the next bill before considering any correction factor.
3. Possible improvement: the inverter also reports cumulative counters
   (`CumulativeEnergyPurchased`, `CumulativeGridFeedIn`,
   `TotalActiveProduction`, `TotalChargeEnergy`, `TotalDischargeEnergy`).
   Using them instead of summing the daily counters would survive missed
   polls. Check first that they only increase and match the daily figures.
4. Once the kWh figures are verified, make sure the owner's old setup is
   gone so Energy does not count twice: the Deye Solar Systems devices and
   the virtual "Grid Meter" device (Device Capabilities app). The old Flows
   ("Grid meter: add up grid energy", the two "Grid cost" Flows) were
   already gone on 2026-11-16; one Logic variable remains to check.

- DeyeCloud token (1.0.1): kept in the inverter's device store (`token`),
  not its settings, which any Homey API client with device read access can
  see. `loadToken()` moves a token left in the settings by an older version
  and clears it there; the repair login calls `saveToken()`. The repair
  "update" step used to save `{ settings, station }`; it now saves
  `{ station }`. Renewal (1.0.2): DeyeCloud's API docs
  (Swagger at eu1-developer.deyecloud.com/v2/api-docs) have no endpoint that
  takes the refresh token; a token (about 60 days) can only be replaced by
  logging in again. Pairing and the repair login therefore keep `login`
  (`email`, `passwordHash` = SHA-256 of the password, never the password)
  in the store. Each poll, `renewTokenIfNeeded` logs in again with it in the
  token's last 7 days (from the JWT `exp`, `tokenExpiry`) or once it has
  expired; a failure retries after an hour. Without a stored login (paired
  before 1.0.2) it sends one Homey notification a week ahead asking for a
  repair login. App Web API: `GET /token` (expiry, `canRenew`, no secrets),
  `POST /token/renew` (renew now, for testing).

- Inverter readings (2026-12-22): App Web API `GET /inverter` returns every
  field the inverter reports now; `?date=YYYY-MM-DD` returns that day's PV
  string profile (about every 3 minutes) from DeyeCloud `/v1.0/device/history`.
  That call needs `endAt` even for granularity 1 (the docs say optional) and
  refuses 10 measure points ("list too long"), so they are asked three at a
  time and merged by time. Checked on the owner's Homey. Read-only.

- Spare solar and health (1.1.0, 2026-12-22): `updateAdvice()` in the inverter
  device runs after each new reading (Device mode only), sets the capabilities
  `measure_solar_spare`, `battery_minutes_to_90`, `solar_held_back`,
  `measure_pv1_power`, `measure_pv2_power`, `inverter_load`,
  `measure_grid_voltage`, `battery_charge_limit`, `battery_efficiency`,
  `battery_cycles`, starts the triggers `solar_going_to_waste` and
  `pv_strings_differ` (each at most once a day, store `alertDays`),
  `grid_voltage_out_of_range` and `inverter_load_high` (limits in the settings),
  and fills `advisor` in the dashboard data for the `solar-advisor` widget.
  Estimates, not reported by the inverter: `solarHeldBack` (the battery's
  `ChargeCurrentLimit` steps 251, 125, 62, 31, 15 A as it fills; charging at
  that limit, or full with the panels at 370 V or more, means held back) and
  `minutesToLevel` (last 30 minutes' solar and load, solar following the sun's
  height). Backtested on 11 to 22 December 2026: held back matched the days the
  battery filled; the time to 90% was within minutes under a steady sky and
  rough on cloudy days. `stringGap` averages two hours: one hour gave gaps up to
  30% from clouds alone. Minutes held back per day: store `heldBackByDay`,
  counted from 1.1.0 on.
- Solar view in `cost-calendar` (1.1.0): tabs Grid cost and Solar. Solar days
  come from `getSolarReport()` (DeyeCloud day totals, store `productionByDay`,
  today live), rated by kWh per kW of installed panels (`rateSolarDay`). A low
  day can also mean a full battery and an empty house, not little sun.
- App Web API `GET /dashboard` and `GET /solar` return what the widgets show.
- The widgets were checked in a browser with real data; the 1.1.0 triggers by
  replaying real days, NOT yet by a real daytime Flow.
- A widget without both preview PNGs makes `homey app build` stop half way: do
  not install `.homeybuild` after a failed validate or build (it took the app
  down for a few minutes on 2026-12-22).

- Solar alerts (1.2.0, 2026-12-22): trigger `battery_will_not_fill` (from 75
  minutes past the sun's peak, when `forecastPeakLevel` is under the setting
  `batteryEnough`, 80%; replaying 11 to 22 December it fired on 4 days, all of
  which stayed under 80%). It and `solar_going_to_waste` carry a ready-made
  `message` token; `room` is the load that fits on spare solar within 90% of
  the inverter's rated power. `POST /alerts/test` with `{ which: 'waste' |
  'short' }` starts either trigger with sample figures. The owner's Homey has a
  push Flow for each; in a standard Flow made over the API a trigger token is
  written `[[message]]`.

- Spare solar (1.2.1, 2026-12-23): the owner's definition is solar beyond the
  home AND the battery's charging, so it is 0 while the battery takes it all.
  `spareSolar()` = sold to the grid + while held back, `possibleSolar` minus
  what is made. `possibleSolar` = clear-sky solar for that 10-minute slot
  (`clearSkySolar`, from store `sunProfile`: the last 14 finished days, held-back
  slots left out, one missing day read per poll; needs 5 days) times how clear
  the sky was before. An estimate, 1 to 2 kW off with moving clouds. What the
  home leaves over is `surplus`; heavy-load advice uses that, since a load takes
  it from the battery. `advisor.profileDays` shows how many days are in.
  1.2.3: `followSky()` also raises the sky estimate from readings while held
  back (never lowers it), and an estimate of nothing gives null ("Some" in the
  widget), not 0.

- Tablet mode (1.2.4, 2026-12-25): the Homey app kept crashing on the owner's
  iPad with only `energy-flow`, `solar-advisor` and `energy-day` on screen.
  Suspected, not proven: endless animations with SVG `drop-shadow` filters. When
  the screen's short side is 700 px or more, `<html>` gets the class `tablet`,
  which turns those off (the flow dots move in steps). In desktop Chromium this
  cut CPU time by about 80%. Phones are unchanged.

## Conventions

- `env.json` holds the DeyeCloud App ID and App Secret. It is git-ignored;
  never commit it or print its values. `env.example.json` is the template.
- Keep maths in `lib/energy_math.ts` and cover it with tests.
- Keep the original developer credited (`contributors` in the manifest,
  README) and the licence GPL-3.0.
- Homey Energy needs totals that only increase; never write a counter that
  resets daily into a `meter_power` capability.
