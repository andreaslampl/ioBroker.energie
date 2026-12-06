'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const utils = require('@iobroker/adapter-core');
const { pluggedValue, cleanConfig, inputs, convert, snapshot, Day, History, Surplus, Charger, MODES, hpRunning, dateKey, HotWater, HW_REASONS, Bill, parseDayMonth } = require('./lib/model');
const { FlowServer } = require('./lib/server');

const TICK_MS = 2000;

/** {key: {x, y}} for pv, grid, battery, house, c_<consumer id>; numbers within the drawing */
function cleanPositions(pos) {
    const out = {};
    for (const [k, v] of Object.entries(pos && typeof pos === 'object' ? pos : {})) {
        if (/^(pv|grid|battery|house|c_[\w]{1,40})$/.test(k) && v && Number.isFinite(v.x) && Number.isFinite(v.y)) {
            out[k] = { x: Math.max(-300, Math.min(700, Math.round(v.x))), y: Math.max(-300, Math.min(700, Math.round(v.y))) };
        }
    }
    return out;
}
const SAVE_MS = 5 * 60000;

function localAddress() {
    for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) {
            if (a.family === 'IPv4' && !a.internal) {
                return a.address;
            }
        }
    }
    return '127.0.0.1';
}

const kwh = (en, de) => ({ type: 'number', role: 'value.energy', unit: 'kWh', read: true, write: false, name: { en, de } });
/** value from the settings ("4", "true", "Normal") as number / boolean / text */
function typed(v) {
    const t = String(v).trim();
    if (t === 'true' || t === 'false') {
        return t === 'true';
    }
    return t !== '' && Number.isFinite(Number(t)) ? Number(t) : t;
}

const watt = (en, de) => ({ type: 'number', role: 'value.power', unit: 'W', read: true, write: false, name: { en, de } });
const pct = (en, de) => ({ type: 'number', role: 'value', unit: '%', read: true, write: false, name: { en, de } });

/** today.* / yesterday.* */
const DAY_STATES = {
    pv: kwh('PV generated', 'PV erzeugt'),
    house: kwh('Consumed', 'Verbraucht'),
    import: kwh('Grid import', 'Netzbezug'),
    export: kwh('Grid export', 'Eingespeist'),
    charge: kwh('Battery charged', 'Batterie geladen'),
    discharge: kwh('Battery discharged', 'Batterie entladen'),
    autarky: pct('Autarky', 'Autarkie'),
    selfUse: pct('Self consumption', 'Eigenverbrauch'),
};

/** grid import 1.8.0 from a JSON text of a meter reader (keys 1.8.0, 1_8_0, 1-0:1.8.0, 1-0:1.8.0*255), else null */
function billJsonImport(text) {
    let o;
    try {
        o = JSON.parse(text);
    } catch {
        return null;
    }
    const walk = (x, depth) => {
        if (!x || typeof x !== 'object' || depth > 3) {
            return null;
        }
        for (const [k, v] of Object.entries(x)) {
            if (/^(1-0:)?1[._]8[._]0(\*255)?$/.test(k)) {
                const n = Number(typeof v === 'object' && v ? v.value : String(v).replace(',', '.'));
                if (Number.isFinite(n)) {
                    return n;
                }
            }
        }
        for (const v of Object.values(x)) {
            const r = walk(v, depth + 1);
            if (r !== null) {
                return r;
            }
        }
        return null;
    };
    return walk(o, 0);
}

class Energie extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'energie' });
        this.raw = new Map(); // state id -> raw value
        this.meta = new Map(); // state id -> {unit, exists}
        this.written = new Map(); // own state -> last value written
        this.wb = { mode: 'pv', current: null, plugged: null, sent: undefined, sentAt: 0, res: null, hp: null, carSoc: null, urgent: false };
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        await this.setState('info.connection', false, true);
        this.cfg = cleanConfig(this.config);
        this.dir0 = this.dataDir || utils.getAbsoluteInstanceDataDir(this);
        this.cfg.view.pos = this.loadPositions();
        this.inputs = inputs(this.cfg);
        this.dir = this.dataDir || utils.getAbsoluteInstanceDataDir(this);
        fs.mkdirSync(this.dir, { recursive: true });
        this.file = path.join(this.dir, 'energie.json');
        this.load();
        this.surplus = new Surplus(this.cfg.surplus);

        await this.createObjects();
        for (const input of this.inputs) {
            const obj = await this.getForeignObjectAsync(input.id).catch(() => null);
            this.meta.set(input.id, { unit: (obj && obj.common && obj.common.unit) || '', exists: Boolean(obj) });
            if (!obj) {
                this.log.warn(`Data point ${input.id} (${input.label}) does not exist`);
            }
            await this.subscribeForeignStatesAsync(input.id);
            const st = await this.getForeignStateAsync(input.id).catch(() => null);
            this.raw.set(input.id, st ? st.val : null);
        }
        if (!this.inputs.length) {
            this.log.warn('No data points configured yet - open the instance settings');
        }
        if (this.cfg.wallbox) {
            await this.startWallbox();
        }
        if (this.cfg.hotwater) {
            await this.startHotWater();
        }
        if (this.cfg.bill) {
            await this.startBill();
        } else if (this.config.billUse) {
            // ticked but not usable: say what is missing (otherwise SmartView only shows "nicht eingeschaltet")
            const miss = [];
            if (!parseDayMonth(this.config.billStart)) {
                miss.push(`Beginn "${this.config.billStart || ''}" (Format TT.MM., z. B. 01.03.)`);
            }
            if (!(Number(this.config.billForecast) > 0)) {
                miss.push('Prognose in kWh');
            }
            this.log.warn(`Jahresabrechnung ist angehakt, aber es fehlt: ${miss.join(', ')}`);
        }

        const port = Number(this.config.port) || 8101;
        const key = String(this.config.accessKey || '').trim();
        this.server = new FlowServer({
            accessKey: key,
            log: this.log,
            adapter: { live: () => this.live(), day: date => this.dayData(date), check: () => this.check(), setPositions: pos => this.setPositions(pos) },
        });
        try {
            await this.server.listen(port);
        } catch (err) {
            this.log.error(`Cannot open port ${port}: ${err.message}. Choose another port in the settings.`);
        }
        const host = String(this.config.publicHost || '').trim() || localAddress();
        const q = key ? `?key=${encodeURIComponent(key)}` : '';
        await this.setState('info.url', `http://${host}:${port}/flow${q}`, true);
        this.log.info(`Energy flow: http://${host}:${port}/flow - values check: http://${host}:${port}/check (${this.inputs.length} data point(s))`);

        await this.tick();
        this.timer = setInterval(() => this.tick().catch(err => this.log.warn(`Update: ${err.message}`)), TICK_MS);
        this.saveTimer = setInterval(() => this.save(), SAVE_MS);
    }

    // ---------------- wallbox (surplus charging) ----------------

    async startWallbox() {
        const w = this.cfg.wallbox;
        this.charger = new Charger(w);
        const st = await this.getStateAsync('wallbox.mode');
        this.wb.mode = st && MODES[st.val] ? st.val : w.mode;
        await this.setState('wallbox.mode', this.wb.mode, true);
        this.subscribeStates('wallbox.mode');
        // switchable while running (SmartView, VIS, scripts); at every start they take the instance settings
        this.wb.hpRule = w.hpUse;
        this.wb.peak = w.peakUse ? w.peak : 0;
        await this.setState('wallbox.hpPriority', this.wb.hpRule, true);
        await this.setState('wallbox.peakLimit', this.wb.peak / 1000, true);
        this.subscribeStates('wallbox.hpPriority');
        this.subscribeStates('wallbox.peakLimit');
        for (const [key, id] of [
            ['current', w.current],
            ['plugged', w.plugged],
            ['hp', w.hp],
            ['carSoc', w.carSoc],
        ]) {
            if (id) {
                if (key === 'hp') {
                    const obj = await this.getForeignObjectAsync(id).catch(() => null);
                    this.wb.hpObj = (obj && obj.common) || {};
                }
                await this.subscribeForeignStatesAsync(id);
                const s = await this.getForeignStateAsync(id).catch(() => null);
                this.wbValue(key, s ? s.val : null);
            }
        }
        if (!w.current) {
            this.log.warn('Wallbox: no data point for the charging current - the wallbox is only shown, not controlled');
        }
        this.log.info(`Wallbox ${w.name}: mode ${MODES[this.wb.mode]}, ${w.phases}-phase, ${w.min}-${w.max} A, starts from ${((w.min * w.volt * w.phases) / 1000).toFixed(1)} kW surplus`);
    }

    wbValue(key, val) {
        if (key === 'hp') {
            const run = hpRunning(this.cfg.wallbox, val, this.wb.hpObj);
            if (run !== this.wb.hp && run !== null) {
                this.log.info(`Wallbox: heat pump ${run ? 'runs' : 'off'} (${val})`);
            }
            this.wb.hp = run;
        } else if (key === 'carSoc') {
            const n = Number(val);
            this.wb.carSoc = val === null || val === undefined || val === '' || !Number.isFinite(n) ? null : Math.round(n * this.cfg.wallbox.carSocScale * 10) / 10;
        } else if (key === 'plugged') {
            this.wb.plugged = pluggedValue(val);
        } else {
            const n = Number(val);
            this.wb.current = val === null || val === undefined || !Number.isFinite(n) ? null : n;
        }
    }

    /** mode from ioBroker / SmartView: key (pv) or text (PV, Schnell) */
    async setMode(val) {
        const v = String(val ?? '').trim().toLowerCase();
        const mode = Object.keys(MODES).find(k => k === v || MODES[k].toLowerCase() === v);
        if (!mode) {
            this.log.warn(`Wallbox: unknown mode "${val}" (${Object.keys(MODES).join(', ')})`);
            await this.setState('wallbox.mode', this.wb.mode, true);
            return;
        }
        if (mode !== this.wb.mode) {
            this.log.info(`Wallbox: mode ${MODES[mode]}`);
        }
        this.wb.mode = mode;
        this.wb.sentAt = 0; // a new mode may write at once
        await this.setState('wallbox.mode', mode, true);
        await this.tick();
    }

    async controlWallbox(s) {
        const w = this.cfg.wallbox;
        const res = this.charger.update(s, { mode: this.wb.mode, plugged: this.wb.plugged, heatpump: this.wb.hp, carSoc: this.wb.carSoc, hpRule: this.wb.hpRule, peak: this.wb.peak });
        if (res.urgent !== this.wb.urgent) {
            this.wb.urgent = res.urgent;
            if (res.urgent) {
                this.log.info(`Wallbox: car at ${this.wb.carSoc} % would not reach ${w.target} % by ${w.ready} - charging with at least ${w.min} A despite heat pump / import limit`);
            }
        }
        await this.put('wallbox.urgent', res.urgent);
        if (w.carSoc) {
            await this.put('wallbox.carSoc', this.wb.carSoc);
        }
        this.wb.res = res;
        await this.put('wallbox.status', res.status);
        await this.put('wallbox.available', res.available);
        await this.put('wallbox.target', res.amps);
        if (res.amps === null || !w.current) {
            this.wb.sent = undefined;
            return;
        }
        const since = s.ts - this.wb.sentAt;
        const changed = res.amps !== this.wb.sent;
        // pausing/starting at once, other changes at most every 10 s; repeat when the wallbox shows something else
        // less (pause, import limit, heat pump) at once; more at most every 10 s, the car needs time to follow
        const due = since >= w.minWrite || res.amps === 0 || !this.wb.sent || res.amps < this.wb.sent;
        const drift = this.wb.current !== null && Math.abs(this.wb.current - res.amps) >= 0.5 && since >= 30000;
        if ((changed && due) || drift) {
            this.wb.sent = res.amps;
            this.wb.sentAt = s.ts;
            this.log.debug(`Wallbox: ${res.amps} A (${res.status}, available ${res.available} W)`);
            await this.setForeignStateAsync(w.current, res.amps, false);
            if (w.enable) {
                await this.setForeignStateAsync(w.enable, res.amps > 0, false);
            }
        }
    }

    // ---------------- hot water (heat pump: Automatik <-> Normal) ----------------

    async startHotWater() {
        const c = this.cfg.hotwater;
        this.hw = new HotWater(c, this.hwSaved || {});
        this.hwState = { temp: null, mode: undefined, sent: null, sentAt: 0, repeatAt: 0, manual: false };
        const act = await this.getStateAsync('hotwater.active');
        this.hwState.active = act && act.val !== null && act.val !== undefined ? act.val === true || act.val === 'true' || act.val === 1 : true;
        await this.setState('hotwater.active', this.hwState.active, true);
        await this.setState('hotwater.chargeNow', false, true);
        this.subscribeStates('hotwater.active');
        this.subscribeStates('hotwater.chargeNow');
        for (const id of [c.temp, c.mode]) {
            if (!(await this.getForeignObjectAsync(id).catch(() => null))) {
                this.log.warn(`Warmwasser: Datenpunkt ${id} gibt es nicht`);
            }
            await this.subscribeForeignStatesAsync(id);
            const st = await this.getForeignStateAsync(id).catch(() => null);
            this.hwValue(id, st ? st.val : null);
        }
        this.log.info(`Warmwasser: Regelung ${this.hwState.active ? 'an' : 'aus'}, nachladen unter ${c.start} °C bis ${c.target} °C` +
            (c.surplusUse ? `, mit Überschuss ab ${c.surplusW} W bis ${c.surplusMax} °C` : '') + (c.latest ? `, spätestens ${c.latest}` : '') +
            (this.hw.charging ? ` - lädt noch (${HW_REASONS[this.hw.reason]})` : ''));
    }

    hwValue(id, val) {
        const c = this.cfg.hotwater;
        if (id === c.temp) {
            const n = Number(String(val ?? '').replace(',', '.'));
            this.hwState.temp = val === null || val === undefined || val === '' || !Number.isFinite(n) ? null : n;
        }
        if (id === c.mode) {
            this.hwState.mode = val;
        }
    }

    async controlHotWater(s) {
        const c = this.cfg.hotwater;
        const h = this.hwState;
        const was = this.hw.charging;
        const res = this.hw.update(s, { temp: h.temp, active: h.active, manual: h.manual });
        if (h.manual) {
            h.manual = false;
            await this.setState('hotwater.chargeNow', false, true);
        }
        if (!was && res.charge) {
            this.log.info(`Warmwasser: lädt (${HW_REASONS[res.reason]}) - Boiler ${h.temp ?? '?'} °C, Überschuss ${res.avail} W`);
        }
        if (res.finished) {
            this.log.info(`Warmwasser: fertig (${h.temp} °C) - wieder Automatik`);
        } else if (res.timeout) {
            this.log.warn(`Warmwasser: ${res.status} - Ziel nicht erreicht (Boiler ${h.temp} °C), wieder Automatik`);
        } else if (res.lost) {
            this.log.info(`Warmwasser: Überschuss weg (Boiler ${h.temp} °C) - wieder Automatik`);
        }
        await this.put('hotwater.charging', res.charge);
        await this.put('hotwater.reason', res.charge ? HW_REASONS[res.reason] : '');
        await this.put('hotwater.status', res.status);
        await this.put('hotwater.temp', h.temp);
        this.hwRes = res;
        // what the heat pump should be set to: Normal while charging, Automatik after it (nothing while switched off)
        const want = res.charge ? 'normal' : h.active || res.stopped ? 'auto' : null;
        if (h.sent === null) {
            // first tick after the start: do not touch a heat pump in Automatik, only make sure a running charge is on Normal
            h.sent = res.charge ? null : want;
        }
        if (!want) {
            h.sent = null;
            return;
        }
        const value = typed(want === 'normal' ? c.valNormal : c.valAuto);
        const shows = h.mode !== undefined && String(h.mode).trim() === String(value);
        if (want !== h.sent) {
            h.sent = want;
            h.sentAt = h.repeatAt = s.ts;
            this.save();
            if (!shows) {
                this.log.debug(`Warmwasser: ${c.mode} = ${value}`);
                await this.setForeignStateAsync(c.mode, value, false);
            }
            return;
        }
        // the heat pump did not take it (or someone switched it): repeat after 2 min, at most every 5 min;
        // "Automatik" only within 10 min after the charge, later a manual change is left alone
        const late = s.ts - h.sentAt >= 120000 && s.ts - h.repeatAt >= 300000;
        if (!shows && h.mode !== undefined && late && (want === 'normal' || s.ts - h.sentAt < 600000)) {
            h.repeatAt = s.ts;
            this.log.warn(`Warmwasser: Wärmepumpe zeigt ${h.mode} statt ${value} - sende nochmal`);
            await this.setForeignStateAsync(c.mode, value, false);
        }
    }

    // ---------------- own arrangement of the symbols (positions.json) ----------------

    loadPositions() {
        try {
            return cleanPositions(JSON.parse(fs.readFileSync(path.join(this.dir0, 'positions.json'), 'utf8')));
        } catch {
            return {};
        }
    }

    setPositions(pos) {
        const clean = cleanPositions(pos);
        fs.mkdirSync(this.dir0, { recursive: true });
        fs.writeFileSync(path.join(this.dir0, 'positions.json'), JSON.stringify(clean));
        this.cfg.view.pos = clean;
        this.log.info(`Arrangement saved (${Object.keys(clean).length} symbol(s) moved)`);
        this.tick().catch(() => {});
        return clean;
    }

    // ---------------- billing year ----------------

    async startBill() {
        const b = this.cfg.bill;
        this.bill = new Bill(b, this.billSaved);
        this.billMeter = null;
        if (b.meter) {
            const obj = await this.getForeignObjectAsync(b.meter).catch(() => null);
            if (!obj) {
                this.log.warn(`Jahresabrechnung: Zähler-Datenpunkt ${b.meter} gibt es nicht - es wird der gemessene Netzbezug verwendet`);
            }
            // a meter in Wh with factor 1 is read as kWh
            this.billUnit = (obj && obj.common && obj.common.unit) || '';
            await this.subscribeForeignStatesAsync(b.meter);
            const st = await this.getForeignStateAsync(b.meter).catch(() => null);
            this.billMeterValue(st ? st.val : null);
        }
        this.log.info(
            `Jahresabrechnung: ab ${String(b.start.d).padStart(2, '0')}.${String(b.start.m).padStart(2, '0')}., Prognose ${b.forecast} kWh, ` +
                `${b.meter ? `Zähler ${b.meter}` : 'gemessener Netzbezug'}`,
        );
    }

    billMeterValue(val) {
        // readers like SHRDZM publish one JSON text with all OBIS values ({"1.8.0": "12345678", ...} in Wh)
        let fromJson = false;
        if (typeof val === 'string' && val.trim().startsWith('{')) {
            const v = billJsonImport(val);
            if (v === null) {
                if (!this.billJsonWarned) {
                    this.billJsonWarned = true;
                    this.log.warn(`Jahresabrechnung: im Zähler-Datenpunkt ${this.cfg.bill.meter} steht JSON ohne 1.8.0 - bitte den Datenpunkt mit dem Bezug (1.8.0) wählen`);
                }
                return;
            }
            if (!this.billJsonInfo) {
                this.billJsonInfo = true;
                this.log.info(`Jahresabrechnung: Zählerstand 1.8.0 aus dem JSON gelesen (${v}${this.cfg.bill.meterScale === 1 && !/^kwh$/i.test(this.billUnit || '') ? ' Wh' : ''})`);
            }
            val = v;
            fromJson = true;
        }
        const n = typeof val === 'number' ? val : Number(String(val === null || val === undefined ? '' : val).replace(',', '.'));
        if (val === null || val === undefined || val === '' || !Number.isFinite(n) || n <= 0) {
            return;
        }
        // JSON from a reader: Wh (SHRDZM) unless the object says kWh
        const wh = (fromJson ? !/^kwh$/i.test(this.billUnit || '') : /^wh$/i.test(this.billUnit || '')) && this.cfg.bill.meterScale === 1;
        this.billMeter = wh ? n / 1000 : n * this.cfg.bill.meterScale;
    }

    async updateBill(now = Date.now()) {
        if (!this.bill) {
            return;
        }
        const r = this.bill.update({ now, days: this.history.days, today: this.day ? this.day.summary().import : 0, meter: this.billMeter });
        this.billRes = r;
        const m = r.money || {};
        await this.put('bill.period', `${r.from.split('-').reverse().join('.')} – ${r.to.split('-').reverse().join('.')}`);
        await this.put('bill.used', r.used);
        await this.put('bill.expected', r.expected);
        await this.put('bill.forecast', r.forecast);
        await this.put('bill.projection', r.projection);
        await this.put('bill.diff', r.diff);
        await this.put('bill.diffPct', r.diffPct);
        await this.put('bill.coverage', r.coverage);
        await this.put('bill.status', r.status);
        await this.put('bill.profile', `${r.profile} · ${r.source}`);
        if (this.cfg.bill.price > 0) {
            await this.put('bill.costSoFar', m.costSoFar ?? null);
            await this.put('bill.paidSoFar', m.paidSoFar ?? null);
            await this.put('bill.costProjected', m.costProjected ?? null);
            await this.put('bill.result', m.result ?? null);
            await this.put('bill.fitInstallment', m.fitInstallment ?? null);
        }
        if (r.warn) {
            this.log.info(`Jahresabrechnung: ${r.warn}`);
            await this.billNotify(r.warn);
            this.save();
        }
    }

    /** message to the target data point: JSON {title, text} for smartview.N.push.message, else the text */
    async billNotify(text) {
        const target = this.cfg.bill.notify;
        if (!target) {
            return;
        }
        const title = 'Stromverbrauch über Plan';
        const val = /^smartview\.\d+\.push\.message$/.test(target) ? JSON.stringify({ title, text }) : `${title}: ${text}`;
        try {
            await this.setForeignStateAsync(target, val, false);
        } catch (err) {
            this.log.warn(`Jahresabrechnung: Nachricht an ${target} nicht möglich: ${err.message}`);
        }
    }

    // ---------------- persistence ----------------

    load() {
        let data = {};
        try {
            data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch {
            // first start
        }
        this.history = new History(data.history);
        this.hwSaved = data.hotwater || {};
        this.billSaved = data.bill || {};
        const today = dateKey(Date.now());
        const day = data.day && data.day.date ? new Day(data.day.date, data.day) : null;
        if (day && day.date === today) {
            this.day = day;
        } else {
            if (day) {
                // the adapter was stopped over midnight
                this.history.setDay(day.summary());
            }
            this.day = new Day(today);
        }
    }

    save() {
        try {
            fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ day: this.day, history: this.history, hotwater: this.hw ? this.hw.saved() : undefined, bill: this.bill ? this.bill.saved() : undefined }));
            fs.renameSync(`${this.file}.tmp`, this.file);
        } catch (err) {
            this.log.warn(`Cannot save ${this.file}: ${err.message}`);
        }
    }

    // ---------------- objects ----------------

    async createObjects() {
        const channel = async (id, de, en) => this.extendObject(id, { type: 'channel', common: { name: { en, de } }, native: {} });
        const state = async (id, common) => this.extendObject(id, { type: 'state', common, native: {} });
        await channel('power', 'Leistung jetzt', 'Power now');
        await state('power.pv', watt('PV power', 'PV-Leistung'));
        await state('power.grid', watt('Grid (+ import / - export)', 'Netz (+ Bezug / - Einspeisung)'));
        await state('power.import', watt('Grid import', 'Netzbezug'));
        await state('power.export', watt('Grid export', 'Einspeisung'));
        await state('power.house', watt('House consumption', 'Hausverbrauch'));
        if (this.cfg.battery) {
            await state('power.battery', watt('Battery (+ charging / - discharging)', 'Batterie (+ laden / - entladen)'));
            await state('power.soc', { ...pct('Battery charge level', 'Batterie-Ladestand'), role: 'value.battery' });
        }
        for (const [folder, de, en] of [
            ['today', 'Heute', 'Today'],
            ['yesterday', 'Gestern', 'Yesterday'],
        ]) {
            await channel(folder, de, en);
            for (const [k, common] of Object.entries(DAY_STATES)) {
                await state(`${folder}.${k}`, common);
            }
        }
        await channel('surplus', 'Überschuss', 'Surplus');
        await state('surplus.power', watt('Surplus power', 'Überschuss-Leistung'));
        await state('surplus.active', {
            type: 'boolean',
            role: 'indicator',
            read: true,
            write: false,
            name: { en: 'Surplus available (thresholds and delay from the settings)', de: 'Überschuss vorhanden (Schwellen und Verzögerung aus den Einstellungen)' },
        });
        if (this.cfg.wallbox) {
            await channel('wallbox', this.cfg.wallbox.name, this.cfg.wallbox.name);
            await state('wallbox.mode', {
                type: 'string',
                role: 'level.mode',
                read: true,
                write: true,
                states: MODES,
                name: { en: 'Charging mode', de: 'Lademodus' },
            });
            await state('wallbox.status', { type: 'string', role: 'text', read: true, write: false, name: { en: 'Charging control', de: 'Laderegelung' } });
            await state('wallbox.target', { type: 'number', role: 'value.current', unit: 'A', read: true, write: false, name: { en: 'Charging current set', de: 'Vorgegebener Ladestrom' } });
            await state('wallbox.available', watt('Power available for the car', 'Leistung fürs Auto verfügbar'));
            await state('wallbox.carSoc', { ...pct('Charge level of the car (after the factor)', 'Akkustand des Autos (nach dem Faktor)'), role: 'value.battery' });
            await state('wallbox.hpPriority', {
                type: 'boolean',
                role: 'switch.enable',
                read: true,
                write: true,
                name: { en: 'Heat pump first (car paused / minimum current while it runs)', de: 'Wärmepumpe hat Vorrang (Auto pausiert / Mindeststrom, solange sie läuft)' },
            });
            await state('wallbox.peakLimit', {
                type: 'number',
                role: 'level.power',
                unit: 'kW',
                min: 0,
                max: 100,
                read: true,
                write: true,
                name: { en: 'Grid import at most incl. car (kW, 0 = off)', de: 'Netzbezug höchstens inkl. Auto (kW, 0 = aus)' },
            });
            await state('wallbox.urgent', {
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
                name: { en: 'Car would not be ready in time - charges despite heat pump / limit', de: 'Auto würde nicht rechtzeitig voll – lädt trotz Wärmepumpe / Grenze' },
            });
        }
        if (this.cfg.hotwater) {
            await channel('hotwater', 'Warmwasser', 'Hot water');
            await state('hotwater.active', {
                type: 'boolean',
                role: 'switch.enable',
                read: true,
                write: true,
                name: { en: 'Hot water control on (off = the heat pump stays as it is)', de: 'Warmwasser-Regelung an (aus = Wärmepumpe bleibt wie sie ist)' },
            });
            await state('hotwater.chargeNow', { type: 'boolean', role: 'button', read: false, write: true, name: { en: 'Charge hot water now (up to the target)', de: 'Warmwasser jetzt laden (bis zum Ziel)' } });
            await state('hotwater.charging', { type: 'boolean', role: 'indicator.working', read: true, write: false, name: { en: 'Charging (heat pump on Normal)', de: 'Lädt (Wärmepumpe auf Normal)' } });
            await state('hotwater.reason', { type: 'string', role: 'text', read: true, write: false, name: { en: 'Why it charges', de: 'Warum es lädt' } });
            await state('hotwater.status', { type: 'string', role: 'text', read: true, write: false, name: { en: 'Hot water control', de: 'Warmwasser-Regelung' } });
            await state('hotwater.temp', { type: 'number', role: 'value.temperature', unit: '°C', read: true, write: false, name: { en: 'Boiler temperature', de: 'Boilertemperatur' } });
        }
        if (this.cfg.bill) {
            await channel('bill', 'Jahresabrechnung', 'Billing year');
            const b = this.cfg.bill;
            await state('bill.period', { type: 'string', role: 'text', read: true, write: false, name: { en: 'Billing year', de: 'Abrechnungsjahr' } });
            await state('bill.used', kwh('Grid import since the start of the billing year', 'Netzbezug seit Beginn des Abrechnungsjahres'));
            await state('bill.expected', kwh('Expected by today (forecast, seasonal)', 'Bis heute erwartet (Prognose, nach Jahreszeit)'));
            await state('bill.forecast', kwh('Forecast of the supplier for the year', 'Prognose des Lieferanten fürs Jahr'));
            await state('bill.projection', kwh('Projection for the whole year', 'Hochrechnung fürs ganze Jahr'));
            await state('bill.diff', kwh('Projection minus forecast', 'Hochrechnung minus Prognose'));
            await state('bill.diffPct', pct('Above (+) / below (-) plan', 'Über (+) / unter (-) Plan'));
            await state('bill.coverage', pct('Share of the time with data', 'Anteil der Zeit mit Daten'));
            await state('bill.status', { type: 'string', role: 'text', read: true, write: false, name: { en: 'Billing year summary', de: 'Jahresabrechnung Zusammenfassung' } });
            await state('bill.profile', { type: 'string', role: 'text', read: true, write: false, name: { en: 'Profile and source used', de: 'Verwendetes Profil und Quelle' } });
            const money = (en, de) => ({ type: 'number', role: 'value', unit: '€', read: true, write: false, name: { en, de } });
            if (b.price > 0) {
                await state('bill.costSoFar', money('Cost so far (energy + share of the fee)', 'Kosten bisher (Energie + Anteil Grundgebühr)'));
                await state('bill.paidSoFar', money('Partial payments so far', 'Teilbeträge bisher bezahlt'));
                await state('bill.costProjected', money('Projected cost of the year', 'Hochgerechnete Jahreskosten'));
                await state('bill.result', money('Expected credit (+) / back payment (-)', 'Erwartetes Guthaben (+) / Nachzahlung (-)'));
                await state('bill.fitInstallment', money('Partial payment that would fit', 'Passender Teilbetrag'));
            } else {
                for (const id of ['costSoFar', 'paidSoFar', 'costProjected', 'result', 'fitInstallment']) {
                    await this.delObjectAsync(`bill.${id}`).catch(() => {});
                }
            }
        } else {
            await this.delObjectAsync('bill', { recursive: true }).catch(() => {});
        }
        await state('live', { type: 'string', role: 'json', read: true, write: false, name: { en: 'Live values (JSON, for SmartView)', de: 'Live-Werte (JSON, für SmartView)' } });
        // consumers: own folder per consumer; old ones are removed
        const ids = new Set(this.cfg.consumers.map(c => c.id));
        const objs = await this.getAdapterObjectsAsync();
        for (const id of Object.keys(objs)) {
            const m = new RegExp(`^${this.namespace.replace('.', '\\.')}\\.consumers\\.([^.]+)`).exec(id);
            if (m && !ids.has(m[1])) {
                await this.delObjectAsync(id).catch(() => {});
            }
        }
        if (this.cfg.consumers.length) {
            await channel('consumers', 'Verbraucher', 'Consumers');
        }
        for (const c of this.cfg.consumers) {
            await channel(`consumers.${c.id}`, c.name, c.name);
            await state(`consumers.${c.id}.power`, watt(`${c.name} power`, `${c.name} Leistung`));
            await state(`consumers.${c.id}.today`, kwh(`${c.name} today`, `${c.name} heute`));
        }
    }

    async put(id, val) {
        if (this.written.get(id) === val) {
            return;
        }
        this.written.set(id, val);
        await this.setState(id, val, true);
    }

    // ---------------- values ----------------

    value(id) {
        const input = this.inputs.find(i => i.id === id);
        const meta = this.meta.get(id) || {};
        return input ? convert(this.raw.get(id), input, meta.unit) : null;
    }

    onStateChange(id, state) {
        if (this.meta.has(id)) {
            this.raw.set(id, state ? state.val : null);
        }
        const hw = this.cfg && this.cfg.hotwater;
        if (hw && this.hwState) {
            if (id === hw.temp || id === hw.mode) {
                this.hwValue(id, state ? state.val : null);
            }
            if (id === `${this.namespace}.hotwater.active` && state && !state.ack) {
                this.hwState.active = state.val === true || state.val === 1 || state.val === 'true';
                this.log.info(`Warmwasser: Regelung ${this.hwState.active ? 'an' : 'aus'}`);
                this.setState('hotwater.active', this.hwState.active, true).catch(() => {});
            }
            if (id === `${this.namespace}.hotwater.chargeNow` && state && !state.ack && (state.val === true || state.val === 1 || state.val === 'true')) {
                if (this.hwState.active) {
                    this.hwState.manual = true;
                    this.log.info('Warmwasser: jetzt laden (von Hand)');
                    this.tick().catch(() => {});
                } else {
                    this.log.warn('Warmwasser: Regelung ist aus - "jetzt laden" ignoriert');
                    this.setState('hotwater.chargeNow', false, true).catch(() => {});
                }
            }
        }
        if (this.cfg && this.cfg.bill && this.bill && id === this.cfg.bill.meter) {
            this.billMeterValue(state ? state.val : null);
        }
        const w = this.cfg && this.cfg.wallbox;
        if (!w) {
            return;
        }
        if (id === `${this.namespace}.wallbox.mode` && state && !state.ack) {
            this.setMode(state.val).catch(err => this.log.warn(`Wallbox: ${err.message}`));
        }
        if (id === `${this.namespace}.wallbox.hpPriority` && state && !state.ack) {
            this.wb.hpRule = state.val === true || state.val === 1 || state.val === 'true';
            this.log.info(`Wallbox: heat pump first ${this.wb.hpRule ? 'on' : 'off'}`);
            this.setState('wallbox.hpPriority', this.wb.hpRule, true).catch(() => {});
        }
        if (id === `${this.namespace}.wallbox.peakLimit` && state && !state.ack) {
            const kw = Math.max(0, Math.min(100, Number(String(state.val).replace(',', '.')) || 0));
            this.wb.peak = kw * 1000;
            this.log.info(`Wallbox: import limit ${kw ? kw + ' kW' : 'off'}`);
            this.setState('wallbox.peakLimit', kw, true).catch(() => {});
        }
        if (id === w.current) {
            this.wbValue('current', state ? state.val : null);
        }
        if (id === w.plugged) {
            this.wbValue('plugged', state ? state.val : null);
        }
        if (id === w.hp) {
            this.wbValue('hp', state ? state.val : null);
        }
        if (id === w.carSoc) {
            this.wbValue('carSoc', state ? state.val : null);
        }
    }

    async tick() {
        const s = snapshot(this.cfg, id => this.value(id));
        if (dateKey(s.ts) !== this.day.date) {
            await this.newDay(s.ts);
        } else if (this.prev) {
            this.day.add(this.prev, s);
        }
        this.prev = s;
        this.history.add(s);
        this.sur = this.surplus.update(s);
        this.last = s;

        await this.put('power.pv', s.pv);
        await this.put('power.grid', s.grid === null ? null : s.grid);
        await this.put('power.import', s.import);
        await this.put('power.export', s.export);
        await this.put('power.house', s.house);
        if (this.cfg.battery) {
            await this.put('power.battery', s.battery);
            await this.put('power.soc', s.soc);
        }
        const t = this.day.summary();
        for (const k of Object.keys(DAY_STATES)) {
            await this.put(`today.${k}`, t[k]);
        }
        for (const c of s.consumers) {
            await this.put(`consumers.${c.id}.power`, c.w);
            await this.put(`consumers.${c.id}.today`, t.consumers[c.id] || 0);
        }
        await this.put('surplus.power', this.sur.power);
        await this.put('surplus.active', this.sur.active);
        if (this.charger) {
            await this.controlWallbox(s);
        }
        if (this.hw) {
            await this.controlHotWater(s);
        }
        if (this.bill && (!this.billAt || s.ts - this.billAt >= 60000)) {
            this.billAt = s.ts;
            await this.updateBill(s.ts);
        }
        await this.put('info.connection', this.inputs.length > 0 && s.missing.length === 0);
        const live = this.live();
        await this.put('live', JSON.stringify(live));
        if (this.server) {
            this.server.push(live);
        }
    }

    async newDay(ts) {
        const summary = this.day.summary();
        this.history.flush();
        this.history.setDay(summary);
        for (const k of Object.keys(DAY_STATES)) {
            await this.put(`yesterday.${k}`, summary[k]);
        }
        this.day = new Day(dateKey(ts));
        this.prev = null;
        this.billAt = 0;
        this.save();
        this.log.info(`Day ${summary.date}: PV ${summary.pv} kWh, consumed ${summary.house} kWh, import ${summary.import} kWh, export ${summary.export} kWh, autarky ${summary.autarky ?? '-'} %`);
    }

    live() {
        const w = this.cfg.wallbox;
        const r = this.wb.res;
        const wallbox = w
            ? { name: w.name, consumer: w.consumer, heatpump: this.wb.hp, urgent: Boolean(r && r.urgent), mode: this.wb.mode, modes: MODES, status: r ? r.status : '', amps: r ? r.amps : null, available: r ? r.available : null, plugged: this.wb.plugged, current: this.wb.current }
            : null;
        const hw = this.hwRes ? { charging: this.hwRes.charge, reason: this.hwRes.charge ? HW_REASONS[this.hwRes.reason] : '', status: this.hwRes.status, temp: this.hwRes.temp } : null;
        let s = this.last || null;
        // the car's charge level at the wallbox symbol (option, default on)
        if (s && w && w.showSoc && w.consumer && this.wb.carSoc !== null && this.wb.carSoc !== undefined) {
            const soc = Math.max(0, Math.min(100, Math.round(this.wb.carSoc)));
            s = { ...s, consumers: (s.consumers || []).map(c => (c.id === w.consumer ? { ...c, soc } : c)) };
        }
        const b = this.billRes;
        const bill = b ? { used: b.used, expected: b.expected, forecast: b.forecast, projection: b.projection, diffPct: b.diffPct, result: b.money ? b.money.result : null, status: b.status, ready: b.ready } : null;
        return { s, today: this.day ? this.day.summary() : null, surplus: this.sur || null, view: this.cfg.view, wallbox, hotwater: hw, bill };
    }

    /** chart data of a day (today when no date) */
    dayData(date) {
        const today = this.day.date;
        const d = this.history.day(date || today);
        if (d.date === today) {
            d.summary = this.day.summary();
            if (!d.dates.includes(today)) {
                d.dates.push(today);
            }
        }
        return d;
    }

    async check() {
        const desc = i => {
            if (i.unit === 'raw') {
                return i.scale !== 1 ? `Faktor ${String(i.scale).replace('.', ',')}` : '–';
            }
            const meta = this.meta.get(i.id) || {};
            const parts = [i.unit === 'auto' ? `Einheit automatisch (${/^kw$/i.test(meta.unit) ? 'kW' : 'W'}${meta.unit ? ' vom Objekt' : ''})` : `Einheit ${i.unit}`];
            if (i.scale !== 1) {
                parts.push(`Faktor ${String(i.scale).replace('.', ',')}`);
            }
            if (i.signed) {
                parts.push(`Vorzeichen ${i.signed} Bit`);
            }
            if (i.invert) {
                parts.push('umgekehrt');
            }
            return parts.join(' · ');
        };
        return {
            inputs: this.inputs.map(i => {
                const meta = this.meta.get(i.id) || {};
                const raw = this.raw.get(i.id);
                return { id: i.id, label: i.label, exists: meta.exists !== false, objUnit: meta.unit || '', raw: raw === undefined ? null : raw, unit: i.unit, setting: desc(i), value: this.value(i.id) };
            }),
            s: this.last || snapshot(this.cfg, id => this.value(id)),
            houseMeasured: Boolean(this.cfg.house),
            surplus: this.sur || { power: 0, active: false },
        };
    }

    /** SmartView asks: live {} -> live values, day {date} -> chart data */
    onMessage(obj) {
        if (!obj || !obj.command || !obj.callback) {
            return;
        }
        let res;
        if (obj.command === 'live') {
            res = this.live();
        } else if (obj.command === 'day') {
            const date = obj.message && obj.message.date;
            res = this.dayData(/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : null);
        } else {
            res = { error: `unknown command ${obj.command}` };
        }
        this.sendTo(obj.from, obj.command, res, obj.callback);
    }

    async onUnload(callback) {
        try {
            clearInterval(this.timer);
            clearInterval(this.saveTimer);
            if (this.day) {
                this.save();
            }
            if (this.server) {
                await this.server.close();
            }
            await this.setState('info.connection', false, true);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = options => new Energie(options);
} else {
    new Energie();
}
