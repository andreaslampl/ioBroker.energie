# ioBroker.energie

ioBroker adapter: energy flow (PV, grid, battery, house, consumers) from data points of any adapter,
day values, day chart, surplus signal. Owner wanted "like energiefluss but better and simpler", open for
all manufacturers (Modbus values need factor/sign), shown in SmartView and VIS-2.

## Layout

- `lib/model.js` – pure logic: `cleanConfig()` (PV table, grid single/split, battery, house, consumers
  table, surplus), `inputs()`, `convert()` (Modbus sign 16/32 bit, factor, unit auto = kW/MW from the object),
  `snapshot()` (grid > 0 import, battery > 0 charging, house computed = pv + grid - battery when not measured,
  `missing` names), `Day` (Wh by trapezoid between 2 s ticks, gaps > 5 min skipped; autarky, selfUse),
  `History` (5-min averages, 8 days; daily summaries, 400 days), `Surplus` (on/off thresholds + delay).
- `main.js` – subscribes the inputs, tick every 2 s -> states (written only on change), `live` JSON state,
  SSE push; energie.json in the instance data dir (saved every 5 min + unload; day restored if same date,
  else summarised into history); midnight -> yesterday.*. Messages `live` / `day {date}` (for SmartView).
- `lib/server.js` – `/flow` (+ `?view`, `?theme`, `?bg=transparent`), `/check` (raw value, setting, result),
  `/api/live`, `/api/day`, `/api/check`, `/events` (SSE); optional access key (cookie `en_key`).
- `www/render.js` – `EnergyView` (flow SVG built once then updated, dots = dashed stroke animation, speed
  by power; stats cards; day chart with touch/hover). Copied into ioBroker.smartview - keep in sync.
- `test/` – `node --test`; fake adapter-core in `test/fake.js`. Page checked with Playwright in the scratchpad.

## Status

- 0.1.0: built generic; owner's inverter/battery not known yet. Not yet tested on the owner's ioBroker.
- 0.1.1 field: owner found no place to enter the PV value (the PV table only shows a + button) -> own field
  `pvState` (+ pvUnit/pvScale/pvSigned/pvInvert), table renamed `pvMore`; old `pv` table still read.
  jsonConfig validated against ioBroker/json-config schemas/jsonConfig.json (ajv).
- 0.2.0: owner asked for animated lines and round/square/own symbols. Lines were animated already, but the
  CSS stopped them under prefers-reduced-motion (likely Windows animation effects off on the touch PC) ->
  `view` {shape, line dots|dash|solid, anim on (default)|auto|off, icons} in cfg + `live.view`;
  `flow.update(s, view)`; square = rect with rx, SOC ring via pathLength=100. More icons (model `ICONS` = render).
- 0.2.1: owner wanted to flip the sign on every data point -> `invert` is part of `conv()` and applied in
  `convert()` (not in snapshot); checkboxes gridInvert/batteryInvert/houseInvert added.
- 0.2.2 field: consumer dots ran towards the house (consumer paths were drawn house->consumer but animated
  'reverse'); owner then ticked "umgekehrt" and got 0 W (negative consumption is clamped). Now every path
  runs node->house, direction normal = towards the house.
- 0.2.3 field: long consumer names were cut off at the edges -> `labelLines()` (two lines over 13 chars),
  consumers spread 120 px apart up to 280, viewBox widened by the estimated label width (6.4 px/char).
- 0.3.0: owner wanted to move the symbols freely -> `view.pos` {key: {x, y}} from positions.json (data dir,
  `cleanPositions()`), POST /api/positions; render.js `flow.edit(on, cb)` drags nodes (5 px raster, viewBox
  frozen while dragging), viewBox computed from all node positions; /flow "Anordnen" bar (not with ?view or
  bg=transparent). SmartView shows the arrangement via `live.view`.

- 0.4.0: owner's wallbox (Siemens VersiCharge 3, 3-phase, VW ID.4) allows only one Modbus client, so far evcc.
  Owner wanted an own wallbox adapter (ioBroker.versicharge) + surplus charging here + SmartView tile.
  Config `wb*` -> `cfg.wallbox` (its power becomes consumer `wallbox`, or the consumer with the same data point);
  model `Charger` (modes off/pv/minpv/fast/manual; available = -grid + car power + battery (only min(0, battery)
  below `wbSocMin`); pv: onDelay/offDelay, `wbImport` tolerated); main `controlWallbox()` writes `wbCurrent`
  (ack false) on change, at most every 10 s (pause/start at once), again after 30 s if the wallbox shows another
  value; `wallbox.mode` (keys or German texts), `live.wallbox`. Not yet tested on the real system.

- 0.5.0: owner's grid tariff will charge by power peaks; the wallbox is before the inverter's meter (so the car does
  not drain the house battery) and was missing from house consumption. `wbOutside` -> snapshot adds the wallbox
  consumer's power to grid (and to a measured house; a computed house includes it via grid). Charger `update()` =
  `base()` (surplus logic as before) then limits: heat pump (`wbHp` bool or power > `wbHpOn` W, kW by object unit;
  `wbHpAction` pause|min|none), import limit `wbPeak` kW incl. car (amps = (peak - (grid - car)) / perAmp; below
  min -> pause, restart only after onDelay via `peakAt`), `urgent()` (car SOC `wbCarSoc`, `wbCapacity`, `wbTarget`,
  `wbReady` HH:MM; minimum-current time at 90 % efficiency + 15 min >= time left) overrides both with min current.
  `wallbox.urgent` state, `live.wallbox.heatpump/urgent`. Not yet tested on the real system.
- 0.5.1: owner's heat pump is the Ochsner (ioBroker.ochsner-web2com), "Wärmeerzeuger Status" 0 = Standby -> `wbHpKind`
  auto|power|status + `wbHpOff` (numbers or texts, matched against the value and its common.states text);
  model `hpRunning(w, val, common)`. Must stay generic (Dimplex and others).
- Car SOC for "ready by": the VersiCharge (AC) has no SOC register. VW retired the classic VW ID login (2026-06-01);
  Tibber not available to the owner (Austria). Owner set up the EU Data Act portal request; vw-connect connects again
  (SOC was expected under vw-connect.0.<VIN>.statuseudata.battery_state_report.soc, every 15 min while the car is active).
  First owner dataset: battery_state_report only had charge_rate_unit; candidates `statuseudata.value` = 212 ("battery
  level HV battery") and `energy_contents.current_energy_content.physical_value` = 274; app showed 50 % ~2 h later
  while charging -> not decided yet. 0.5.2: `wbCarSocScale` factor, result in state `wallbox.carSoc`.
  Resolved: owner uses `vw-connect.0.<VIN>.statuseudata.battery_level_HV.value` (later read 39 = the app's %), factor 1.
  Owner's heat pump setting: Ochsner "Wärmeerzeuger Status", kind status, off at 0;3;8 (first entered 1 = Heizbetrieb
  as if it were "runs at" - the label "Aus bei Werten" was misread).

- 0.6.0: owner asked: consumers' source in the flow, adjustable animation speed, house colored by source. Consumers
  and wallbox `from` house|pv|grid|battery (display only; snapshot passes it; render: non-house sources drawn with
  `curve()` = quadratic bezier bending away from the house); `view.speed` factor 0.25-4 (`animSpeed`, duration =
  speed(w) / factor); `view.houseColor` + `houseWarn` W: house class src-green (< 50 W import) / src-orange
  (<= houseWarn) / src-red. Copied to SmartView energy-view.js.

- 0.6.1: owner asked whether a reserve is kept below the import limit (e.g. 12 kW, heat pump + car) -> `wbPeakReserve`
  (default 500 W) subtracted from the limit; controlWallbox writes a lower current at once (higher still every 10 s).

- 0.6.2: owner asked for lines from other (own) consumers -> `from` 'consumer' + `fromName` (consumers table / `wbFromName`),
  `linkConsumers()` resolves by name or id to 'c_<id>' (unknown/itself -> house; loops broken at the first consumer
  found in the loop); render needs nothing new (node key lookup + `curve()`).

- 0.7.0: owner found the heat pump / limit settings confusing and wanted them switchable -> checkboxes `wbHpUse`
  (default true; older `wbHpAction` 'none' = off) and `wbPeakUse` (default true), select only pause|min, labels
  reworded; runtime states `wallbox.hpPriority` (bool) / `wallbox.peakLimit` (kW, 0 = off) set from the settings at
  every start, passed to `Charger.update()` as `hpRule` / `peak` (W) overriding the config.

- 0.7.1: owner wanted the pause choice explained / an option where the car keeps the rest up to the limit ->
  `wbHpAction` 'limit' (heat pump rule does nothing itself, the import limit decides), help text on the select.

- 0.7.2: owner: 'rest up to the limit' should only be choosable with the limit ticked -> select option `hidden`
  "!data.wbPeakUse || !(data.wbPeak > 0)" (jsonConfig selectOption.hidden; not checked in the real admin), and
  Charger falls back to the minimum current ('nolimit') when the action is 'limit' but no limit is active.

- 0.8.0: owner had a Blockly script (hot water on Automatik, Normal when the boiler drops below X until warm, back to
  Automatik) and asked for it with surplus / "by time X anyway" -> put here (not in SmartView, which only shows):
  `cleanHotWater()` (hwUse + hwMode + hwTemp), model `HotWater` (reasons cold/surplus/latest/manual; surplus = export
  (+ charge if hwBattery) >= hwSurplusW for hwOnDelay, up to hwSurplusMax, ends after hwOffDelay with import+discharge >
  hwImport unless below start; latest only if no charge finished today (`doneDate`) and below target - hyst; maxTime),
  state saved in energie.json (`saved()`); main `controlHotWater()` writes valNormal / valAuto (typed) only on changes,
  nothing at start unless a charge is running, repeats after 2 min (max every 5 min; Automatik only within 10 min);
  states hotwater.active/chargeNow/charging/reason/status/temp, `live.hotwater`. Not yet tested with the real Ochsner
  (mode codes for the hot water circuit unknown - defaults 1 Automatik / 4 Normal from the heating circuits).

- 0.8.1: owner's FoxESS-made wallbox (Elite Charger app) connects via OCPP to the ioBroker ocpp adapter (connector status text,
  chargeLimit with chargeLimitType A, transactionActive) -> `pluggedValue()` accepts OCPP status texts for `wbPlugged`.

- 0.9.0: owner asked for the car's percent at the wallbox as an option -> `wbShowSoc` (default true, cfg.wallbox.showSoc); main
  `live()` adds `soc` to the wallbox consumer of `s` (only when carSoc is known); render.js: every consumer node has an
  `.ef-soc` ring (dasharray 0 = invisible), label "Name · 63 %", soc presence is part of the shape key (label restored).
  Copied to SmartView energy-view.js.

- 0.9.1: owner asked whether the day values follow the chosen day without SmartView -> /flow: statsBox title + `EnergyView.stats`
  from `day.summary` for past days (live only while today is shown); the small dayStats line under the chart is gone.
  Field: confirmed by the owner ("Funktioniert wie immer Perfekt").

- 0.10.0 billing year (owner asked for the idea below): `cleanBill()` (billUse, billStart DD.MM., billForecast kWh, billKind
  household|heatpump|flat + billPv, billOwn, optional billMeter (1.8.0, Wh by object unit, billMeterScale) + billMeterStart, billPrice,
  billFee, billInstallment(s), billWarnPct, billNotify), model `Bill`: per-day weights by month (`BILL_PROFILES` x `PV_SHARE` - rough
  guide values; `ownProfile()` from History.days once every month has >= 20 days), expected = forecast x weight share of the counted
  days, ratio used/expected -> projection; meter base: settings value (applied when changed) > reading at the change of year (adapter
  running within 2 days) > first reading + measured import of the days before; without meter only recorded days count (coverage);
  ready from 2 % of the forecast; money (cost, paid, result + credit / - back payment, fitting installment); warn once above warnPct,
  re-armed 3 points below; saved in energie.json `bill`. main `updateBill()` every 60 s -> `bill.*`, `billNotify()` (JSON {title, text}
  for smartview.N.push.message), live.bill. Unit + adapter tests. Not yet on the owner's ioBroker / smart meter reader.
- 0.10.1 field: SmartView showed "nicht eingeschaltet" although the owner ticked it - cleanBill() returned null silently (most likely
  the start was entered with a year, e.g. 01.03.2025, or the forecast was empty). parseDayMonth accepts a year / 1.3 / 1-3, main warns
  what is missing when billUse is ticked. Cause not confirmed.
- 0.10.1 field log: owner's settings start 01.01., forecast 9522 kWh, meter `mqtt.0.SHRDZM.<id>.<id>.sensor` = SHRDZM reader via MQTT,
  whose sensor topic is one JSON text with all OBIS values -> 0.10.2 `billJsonImport()` (keys 1.8.0 / 1_8_0 / 1-0:1.8.0(*255), nested
  up to 3 levels, {value}), Wh unless the object unit is kWh (with factor 1), info log once / warn once when 1.8.0 is missing.
  Exact SHRDZM payload of the owner not seen yet.
- Idea (24.11., owner, built in 0.10.0): billing-year check against the supplier's forecast - settings: billing start date,
  forecast kWh (from the annual bill, based on last year), optional monthly partial payment + price; states: used since
  start, expected by today (seasonal: own History months once a year exists, else a typical profile - heat pump = winter
  heavy, linear would warn wrongly in winter), projection to the end, difference in kWh / EUR; push via SmartView when
  the projection exceeds the forecast by X %. Supplier APIs: none known for Austria; the exact counter would be the smart
  meter (1.8.0 / 2.8.0 via the customer interface / IR reader), else the grid import measured here.
  Owner has such a reader module; must stay optional (meter reading data point if set, else measured grid import).

## Conventions

- UI texts and README in German, code and comments in English.
- Bump `version` in both `package.json` and `io-package.json` and add a `news` entry.
- Install on the ioBroker host: `iobroker url https://github.com/andreaslampl/ioBroker.energie`.
- Run `npm test` before committing.
- Don't put the owner's IP addresses in the repository (use x.x.x.x / 192.168.1.x examples).
