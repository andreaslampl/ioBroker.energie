'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Bill, cleanBill, billPeriod, parseDayMonth, ownProfile, dateKey } = require('../lib/model');

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
/** daily imports from `from` (inclusive) to `to` (exclusive) with kWh per month (index 0 = January) */
function days(from, to, perMonth) {
    const out = {};
    for (let t = from; t < to; t += 86400000) {
        const d = new Date(t);
        out[dateKey(t)] = { date: dateKey(t), import: perMonth[d.getMonth()] };
    }
    return out;
}

test('bill: settings, period over new year, day/month parsing', () => {
    assert.deepEqual(parseDayMonth('01.03.'), { d: 1, m: 3 });
    assert.deepEqual(parseDayMonth('29.2'), { d: 29, m: 2 });
    assert.equal(parseDayMonth('31.04.'), null);
    assert.equal(parseDayMonth('x'), null);
    assert.equal(cleanBill({ billUse: true, billStart: '01.03.' }), null, 'no forecast');
    assert.equal(cleanBill({ billUse: false, billStart: '01.03.', billForecast: 4500 }), null);
    const c = cleanBill({ billUse: true, billStart: '1.3', billForecast: '4500', billInstallments: 11, billMeterStart: '' });
    assert.equal(c.forecast, 4500);
    assert.equal(c.installments, 11);
    assert.equal(c.meterStart, null);
    const p = billPeriod(at(2026, 1, 15), { d: 1, m: 3 });
    assert.equal(dateKey(p.from.getTime()), '2025-03-01');
    assert.equal(dateKey(p.to.getTime()), '2026-03-01');
    assert.equal(dateKey(billPeriod(at(2026, 3, 1, 0), { d: 1, m: 3 }).from.getTime()), '2026-03-01');
});

test('bill: measured import exactly like the profile = in plan; 10 % more = projection +10 % and a message once', () => {
    const cfg = cleanBill({ billUse: true, billStart: '01.01.', billForecast: 3650, billKind: 'flat', billWarnPct: 8 });
    // flat profile: 10 kWh a day = 3650 a year
    const now = at(2026, 4, 11, 0); // 100 days recorded
    const d = days(at(2026, 1, 1, 0), at(2026, 4, 11, 0), Array(12).fill(10));
    const bill = new Bill(cfg);
    let r = bill.update({ now, days: d, today: 0 });
    assert.equal(r.source, 'gemessener Netzbezug');
    assert.equal(r.used, 1000);
    assert.ok(Math.abs(r.expected - 1000) < 0.5, r.expected);
    assert.ok(Math.abs(r.diffPct) < 0.1);
    assert.equal(r.warn, null);
    assert.match(r.status, /genau im Plan/);
    const more = days(at(2026, 1, 1, 0), at(2026, 4, 11, 0), Array(12).fill(11));
    r = bill.update({ now, days: more, today: 0 });
    assert.ok(Math.abs(r.diffPct - 10) < 0.1, r.diffPct);
    assert.ok(Math.abs(r.projection - 4015) < 1, r.projection);
    assert.match(r.warn, /10 % über Plan/);
    assert.equal(bill.update({ now, days: more, today: 0 }).warn, null, 'only once');
    // back below warn - 3, then above again -> new message
    bill.update({ now, days: d, today: 0 });
    assert.match(bill.update({ now, days: more, today: 0 }).warn, /über Plan/);
});

test('bill: heat pump profile - winter import is no reason to warn; gaps only compare the recorded days', () => {
    const cfg = cleanBill({ billUse: true, billStart: '01.09.', billForecast: 5000, billKind: 'heatpump', billWarnPct: 10 });
    const bill = new Bill(cfg);
    // a year that follows the heat pump profile exactly: Sept..Jan recorded
    const w = [1.75, 1.5, 1.25, 0.85, 0.55, 0.45, 0.45, 0.45, 0.55, 0.95, 1.35, 1.7];
    const year = w.reduce((a, v, i) => a + v * new Date(2025, i + 1, 0).getDate(), 0);
    const perDay = w.map(v => (v * 5000) / year);
    const d = days(at(2025, 9, 1, 0), at(2026, 2, 1, 0), perDay);
    const r = bill.update({ now: at(2026, 2, 1, 0), days: d, today: 0 });
    assert.ok(Math.abs(r.diffPct) < 1, r.diffPct);
    assert.ok(r.used > 5000 * (153 / 365), 'winter months use more than the time share');
    // October missing (adapter off): still in plan, coverage < 100
    const gap = Object.fromEntries(Object.entries(d).filter(([k]) => !k.startsWith('2025-10')));
    const g = bill.update({ now: at(2026, 2, 1, 0), days: gap, today: 0 });
    assert.ok(Math.abs(g.diffPct) < 1, g.diffPct);
    assert.ok(g.coverage < 90, g.coverage);
    assert.match(g.status, /aufgezeichnet/);
});

test('bill: meter reading from the settings, money, too early', () => {
    const cfg = cleanBill({ billUse: true, billStart: '01.01.', billForecast: 3650, billKind: 'flat', billMeter: 'x', billMeterStart: 20000, billPrice: 0.3, billFee: 120, billInstallment: 100, billInstallments: 12 });
    const bill = new Bill(cfg);
    // 2 days in: too early
    let r = bill.update({ now: at(2026, 1, 3, 0), days: {}, meter: 20020 });
    assert.equal(r.ready, false);
    assert.match(r.status, /Noch zu wenig Daten/);
    // 1 April 0:00 = 90 days, meter says 990 kWh = 11/day
    r = bill.update({ now: at(2026, 4, 1, 0), days: {}, meter: 20990 });
    assert.equal(r.source, 'Zähler');
    assert.equal(r.coverage, 100);
    assert.equal(r.used, 990);
    assert.ok(Math.abs(r.diffPct - 10) < 0.2, r.diffPct);
    // 4015 kWh * 0.30 + 120 = 1324.5; paid 12 * 100 = 1200 -> about 125 back payment
    assert.equal(r.money.costProjected, 1325);
    assert.equal(r.money.result, -125);
    assert.equal(r.money.fitInstallment, 111);
    assert.equal(r.money.paidSoFar, 400, 'January to April');
    assert.match(r.status, /Nachzahlung/);
});

test('bill: meter without start reading - first reading plus the measured import before; new year starts at the meter', () => {
    const cfg = cleanBill({ billUse: true, billStart: '01.01.', billForecast: 3650, billKind: 'flat', billMeter: 'x' });
    const bill = new Bill(cfg);
    const before = days(at(2026, 1, 1, 0), at(2026, 2, 1, 0), Array(12).fill(10)); // 310 kWh measured in January
    let r = bill.update({ now: at(2026, 2, 1, 0), days: before, meter: 50000 });
    assert.equal(r.used, 310);
    r = bill.update({ now: at(2026, 3, 1, 0), days: before, meter: 50280 });
    assert.equal(r.used, 590);
    // the saved state survives a restart
    const again = new Bill(cfg, JSON.parse(JSON.stringify(bill.saved())));
    assert.equal(again.update({ now: at(2026, 3, 1, 0), days: before, meter: 50280 }).used, 590);
    // over new year the adapter runs: reading at the change = start of the new year
    r = again.update({ now: at(2027, 1, 1, 0, 5), days: before, meter: 53650 });
    assert.equal(r.from, '2027-01-01');
    assert.equal(r.used, 0);
    r = again.update({ now: at(2027, 1, 20, 0), days: before, meter: 53840 });
    assert.equal(r.used, 190);
});

test('bill: own profile only with a full year', () => {
    const d = days(at(2025, 1, 1, 0), at(2025, 12, 1, 0), Array(12).fill(5));
    assert.equal(ownProfile(d), null, 'December missing');
    const full = days(at(2025, 1, 1, 0), at(2026, 1, 1, 0), [9, 8, 6, 4, 2, 0, 0, 1, 3, 5, 7, 9]);
    const p = ownProfile(full);
    assert.equal(p.length, 12);
    assert.equal(p[0], 9);
    assert.ok(p[5] > 0, 'an empty month still gets a share');
    const cfg = cleanBill({ billUse: true, billStart: '01.01.', billForecast: 1000, billKind: 'heatpump' });
    assert.match(new Bill(cfg).weights(full).label, /eigene Werte/);
    assert.match(new Bill({ ...cfg, own: false }).weights(full).label, /typisch mit Wärmepumpe/);
});

test('bill: start date may carry a year (copied from the bill)', () => {
    const { parseDayMonth } = require('../lib/model');
    assert.deepStrictEqual(parseDayMonth('01.03.2025'), { d: 1, m: 3 });
    assert.deepStrictEqual(parseDayMonth('1.3'), { d: 1, m: 3 });
    assert.strictEqual(parseDayMonth('31.02.'), null);
});
