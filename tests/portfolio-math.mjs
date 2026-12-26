import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const P = require("../investments/portfolio.js");

const close = (actual, expected, message, tolerance = 0.005) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} != ${expected}`);
let seq = 0;
const tx = (action, time, fields = {}) => ({ id: `r${String(seq += 1).padStart(4, "0")}`, action, time_utc: `${time}.000Z`, ticker: "", name: "", ...fields });
const trade = (action, time, ticker, shares, price, total, extra = {}) => tx(action, time, { ticker, name: ticker, shares, price, price_currency: "USD", total, ...extra });
const NOW = Date.parse("2026-10-13T12:00:00Z");
const market = (prices) => ({
  series: [
    { symbol: "GBPUSD=X", currency: "USD", points: [{ date: "2026-10-12", price: 1.25 }] },
    { symbol: "VUAG.L", currency: "GBP", points: [{ date: "2020-01-01", price: 50 }, { date: "2026-10-12", price: 100 }] },
    ...Object.entries(prices).map(([symbol, price]) => ({ symbol, currency: "USD", points: [{ date: "2026-10-12", price }] })),
  ],
});

// 1. FX fees count against results: T212's Result (-2) ignores the £1 fees, cash says -4.
{
  const model = P.build({
    transactions: [
      trade("Market buy", "2024-01-02T15:00:00", "FEE", 10, 12.5, 101, { conversion_fee: 1 }),
      trade("Market sell", "2024-02-02T15:00:00", "FEE", 10, 12.25, 97, { conversion_fee: 1, result: -2 }),
    ],
    market: market({}),
    now: NOW,
  });
  const fee = model.positions[0];
  close(fee.realisedNet, -4, "realised includes fees");
  close(fee.t212Result, -2, "T212 result kept for reference");
  close(model.realised, -4, "all-time realised");
}

// 2. Partial sale: realised stays in all-time, current view is unrealised only.
{
  const model = P.build({
    transactions: [
      tx("Deposit", "2024-01-01T09:00:00", { total: 2000 }),
      trade("Market buy", "2024-01-02T15:00:00", "AAA", 10, 125, 1000),
      trade("Market sell", "2025-01-02T15:00:00", "AAA", 5, 250, 1000),
      tx("Interest on cash", "2025-06-01T00:00:00", { total: 12 }),
    ],
    market: market({ AAA: 312.5 }),
    now: NOW,
  });
  const aaa = model.positions[0];
  close(aaa.realisedNet, 500, "average-cost realised gain");
  close(aaa.continuityCost, 500, "remaining cost basis");
  close(aaa.marketValue, 1250, "5 shares × $312.50 / 1.25");
  close(model.views.current.gain, 750, "current view is unrealised only");
  close(model.views.current.capital, 500, "current basis is cost of shares still held");
  close(model.views.current.returnPct, 1.5, "current return");
  close(model.views.all.gain, 500 + 750 + 12, "all time = realised + unrealised + interest");
  close(model.views.all.realised, 512, "realised includes interest");
  close(model.views.all.unrealised, 750, "all-time unrealised");
  assert.equal(model.checks.find((check) => check.id === "ledger").ok, true);
  // Current-view benchmark: £500 of remaining cost bought VUAG at 50, now 100.
  close(model.views.current.benchmarkGain, 500, "current benchmark gain");
}

// 3. Linked round trip: the sale gain stays unrealised and recycled cash is not new capital.
{
  const settings = { tesla_transfer_start: "2026-08-10T00:00:00Z", tesla_transfer_end: "2026-08-12T23:59:59Z" };
  const model = P.build({
    settings,
    transactions: [
      trade("Market buy", "2024-03-01T15:00:00", "TSLA", 10, 125, 1000),
      trade("Market sell", "2026-08-10T12:00:00", "TSLA", 10, 375, 3000, { result: 2000 }),
      trade("Market buy", "2026-08-10T12:01:00", "SPCX", 30, 125, 3000),
      trade("Market sell", "2026-08-11T20:00:00", "SPCX", 30, 116.67, 2900, { result: -100 }),
      trade("Market buy", "2026-08-11T20:01:00", "TSLA", 9.5, 381.58, 2900),
      trade("Market buy", "2026-08-12T05:00:00", "TSLA", 0.5, 375, 150),
    ],
    market: market({ TSLA: 500 }),
    now: NOW,
  });
  const tsla = model.positions.find((p) => p.ticker === "TSLA");
  const spcx = model.positions.find((p) => p.ticker === "SPCX");
  close(tsla.shares, 10, "Tesla shares after round trip");
  close(tsla.linkedGain, 2000, "linked gain");
  close(tsla.realisedNet, 0, "linked gain is not realised");
  // Original £1,000 plus the £50 topped up beyond the £3,000 proceeds.
  close(tsla.continuityCost, 1050, "continuity cost");
  close(tsla.unrealised, 4000 - 1050, "unrealised measured from original cost");
  close(tsla.invested, 1050, "recycled proceeds are not new capital");
  close(spcx.realisedNet, -100, "SpaceX loss stays realised");
  close(tsla.total, tsla.flowTotal, "Tesla result equals its cash flows");
  close(model.views.all.gain, 2950 - 100, "all time");
  close(model.views.current.gain, 2950, "current");
  close(tsla.lots.reduce((sum, lot) => sum + lot.amount, 0), 1050, "lots sum to continuity cost");
}

// 4. Splits: pre-2020 and pre-2022 Tesla shares are restated to today's share count.
{
  const rows = P.prepare([
    trade("Market buy", "2020-08-28T13:00:00", "TSLA", 1, 2250, 1700),
    trade("Market buy", "2021-06-01T13:00:00", "TSLA", 1, 600, 430),
    trade("Market buy", "2022-09-01T13:00:00", "TSLA", 1, 270, 230),
  ]);
  assert.deepEqual(rows.map((row) => row.shares), [15, 3, 1]);
  close(rows[0].price, 150, "split-adjusted price");
}

// 5. Action classification covers limit/stop orders and dividend variants.
{
  assert.equal(P.classify("Limit buy"), "buy");
  assert.equal(P.classify("Stop limit sell"), "sell");
  assert.equal(P.classify("Dividend (Dividend manufactured payment)"), "dividend");
  assert.equal(P.classify("Card debit"), "other");
}

// 6. Coverage spots gaps between statements and missing recent activity.
{
  const info = P.coverage([
    { coverage_start: "2024-01-01", coverage_end: "2024-06-30" },
    { coverage_start: "2024-08-01", coverage_end: "2026-09-01" },
  ], NOW);
  assert.deepEqual(info.gaps, [{ start: "2024-07-01", end: "2024-07-31" }]);
  assert.equal(info.staleFrom, "2026-09-02");
}

// 7. Crypto realised results add up across every crypto report, not just the latest.
{
  const model = P.build({
    crypto: {
      reports: [{ id: "k1", tax_year: "2024-25" }, { id: "k2", tax_year: "2025-26" }],
      assetResults: [
        { report_id: "k1", symbol: "BTC", net_gbp: 100, cost_gbp: 400, proceeds_gbp: 500 },
        { report_id: "k2", symbol: "ETH", net_gbp: -30, cost_gbp: 200, proceeds_gbp: 170 },
      ],
      cashFlows: [],
    },
    market: market({}),
    now: NOW,
  });
  close(model.crypto.realised, 70, "crypto across reports");
  close(model.views.all.realised, 70, "crypto in all-time realised");
}

// 8. Live Trading 212 data: prices come from the account and holdings are reconciled.
{
  const transactions = [trade("Market buy", "2025-01-02T15:00:00", "AAA", 4, 125, 400)];
  const live = { summary: { cash: 0 }, positions: [{ ticker: "AAA", quantity: 4, currentPrice: 150, valueGbp: 480 }] };
  const model = P.build({ transactions, live, market: market({ AAA: 1 }), now: NOW });
  close(model.positions[0].marketValue, 480, "valued from Trading 212");
  assert.equal(model.positions[0].priceSource, "trading212");
  assert.equal(model.checks.find((check) => check.id === "holdings").ok, true);
  const mismatch = P.build({ transactions, live: { positions: [{ ...live.positions[0], quantity: 5 }] }, market: market({}), now: NOW });
  assert.equal(mismatch.checks.find((check) => check.id === "holdings").ok, false);
  const simulated = P.build({ transactions, live, overrides: new Map([["AAA", 300]]), market: market({}), now: NOW });
  close(simulated.positions[0].marketValue, 960, "simulated price uses the live FX rate");
}

// 9. XIRR sanity: doubling in one year is +100%.
close(P.xirr([{ time: Date.parse("2024-01-01"), amount: -100 }, { time: Date.parse("2024-12-31T06:00:00Z"), amount: 200 }]), 1, "xirr", 0.01);

// 10. Cash: interest earns on the balance before each daily payment, and rates
// are AERs: (1 + interest ÷ balance)^365 − 1.
{
  const rows = [tx("Deposit", "2026-08-01T10:00:00", { total: 3650 })];
  // August at 4% a year on £3,650 (£0.40 a day), then £1,825 is invested and
  // the rate drops to 3% from 1 October.
  for (let day = 2; day <= 31; day += 1) rows.push(tx("Interest on cash", `2026-08-${String(day).padStart(2, "0")}T02:00:00`, { total: 0.4 }));
  rows.push(trade("Market buy", "2026-09-01T15:00:00", "CSH", 10, 182.5, 1825));
  for (let day = 2; day <= 30; day += 1) rows.push(tx("Interest on cash", `2026-09-${String(day).padStart(2, "0")}T02:00:00`, { total: 0.2 }));
  for (let day = 1; day <= 12; day += 1) rows.push(tx("Interest on cash", `2026-10-${String(day).padStart(2, "0")}T02:00:00`, { total: 0.15 }));
  const model = P.build({ transactions: rows, market: market({ CSH: 228.125 }), now: NOW });
  const c = model.cashDetail;
  close(c.interestTotal, 30 * 0.4 + 29 * 0.2 + 12 * 0.15, "interest total");
  close(model.cash, 3650 - 1825 + c.interestTotal, "cash includes interest");
  assert.deepEqual(c.monthly.map((m) => m.month), ["2026-08", "2026-09", "2026-10"]);
  const aer = (simple) => Math.pow(1 + simple / 365, 365) - 1;
  close(c.monthly[0].rate, aer(0.04), "August AER", 0.0005);
  close(c.monthly[2].rate, aer(0.03), "October AER", 0.0005);
  // The current rate follows the latest days only, so October's change shows at once.
  close(c.currentRate, aer(0.03), "current AER", 0.0005);
  close(c.dailyRate * (3650 - 1825), 0.15, "daily interest at the current rate", 0.002);
  assert.equal(c.taxYearStart, "2026-04-06");
  close(c.interestTaxYear, c.interestTotal, "all interest is in this tax year");
  close(c.interestLast30, 0.2 * 17 + 0.15 * 12, "last 30 days");
  assert.equal(P.taxYearStart(Date.parse("2026-04-05T23:00:00Z")), Date.UTC(2025, 3, 6));
  // One odd day (cash moved mid-day) doesn't move the rate.
  const odd = [...rows, tx("Interest on cash", "2026-10-13T02:00:00", { total: 0.9 })];
  close(P.cashModel(P.prepare(odd), NOW).currentRate, c.currentRate, "odd day ignored", 0.00001);
  // No interest yet: no rate.
  assert.equal(P.cashModel([], NOW).currentRate, null);
}

// 11. Value history: cash + shares at each day's close in GBP, with split dates
// putting old share counts on the same basis as split-adjusted closes.
{
  const rows = P.prepare([
    tx("Deposit", "2024-03-01T09:00:00", { total: 1000 }),
    trade("Market buy", "2024-03-01T15:00:00", "SPL", 2, 400, 640),
    trade("Market buy", "2024-03-02T15:00:00", "GONE", 10, 10, 80),
    tx("Deposit", "2024-03-04T09:00:00", { total: 100 }),
    tx("Interest on cash", "2024-03-05T02:00:00", { total: 1 }),
  ]);
  const history = { series: [
    // A 4:1 split on 3 March: closes before it are already divided by 4 by Yahoo.
    { symbol: "SPL", tickers: ["SPL"], currency: "USD", splits: [{ date: "2024-03-03", ratio: 4 }], dates: ["2024-03-01", "2024-03-04"], prices: [100, 110] },
    { symbol: "GBPUSD=X", tickers: [], currency: "USD", splits: [], dates: ["2024-03-01"], prices: [1.25] },
    { symbol: "VUAG.L", tickers: ["PNC"], currency: "GBp", splits: [], dates: ["2024-03-01"], prices: [5000] },
  ] };
  const h = P.valueHistory(rows, history, { now: Date.parse("2024-03-05T12:00:00Z") });
  assert.deepEqual(h.dates, ["2024-03-01", "2024-03-02", "2024-03-03", "2024-03-04", "2024-03-05"]);
  // 1 March: £360 cash + 8 post-split shares × $100 / 1.25 = £640.
  close(h.values[0], 360 + 640, "day one");
  // 2 March: GONE has no prices, so it is valued at its trade price (£8 a share).
  close(h.values[1], 280 + 640 + 80, "fallback to trade price");
  assert.deepEqual(h.approximate, ["GONE"]);
  // Weekend carries Friday's close; Monday: 8 × $110 / 1.25 = £704, plus £100 paid in.
  close(h.values[3], 380 + 704 + 80, "after the split and a deposit");
  assert.deepEqual(h.paidIn, [1000, 1000, 1000, 1100, 1100]);
  close(h.values[4], 381 + 704 + 80, "interest adds to cash");
  // Over the period: +£164 of gain on £1,000, with the deposit not counted as gain.
  const r = P.periodReturn(h, "2024-03-01");
  close(r.gain, 1165 - 1000 - 100, "period gain excludes deposits");
  assert.ok(r.pct > 0.06 && r.pct < 0.07, `period pct ${r.pct}`);
  // Shares alone: value without cash, and money put into shares (buys less sales).
  close(h.holdings[0], 640, "share value on day one");
  close(h.holdings[3], 704 + 80, "share value after the split");
  assert.deepEqual(h.invested.map((v) => Math.round(v)), [640, 720, 720, 720, 720]);
  const shares = P.periodReturn({ dates: h.dates, values: h.holdings, paidIn: h.invested }, "2024-03-01");
  close(shares.gain, 784 - 640 - 80, "gain on shares excludes money put in");
  // Pence prices are divided by 100.
  const pence = P.valueHistory(P.prepare([tx("Deposit", "2024-03-01T09:00:00", { total: 100 }), trade("Market buy", "2024-03-01T15:00:00", "PNC", 2, 50, 100, { price_currency: "GBX" })]), history, { now: Date.parse("2024-03-01T18:00:00Z") });
  close(pence.values[0], 2 * 50, "GBp closes are pence");
}


// Each sale keeps its own result against the average cost at the time.
{
  const model = P.build({
    transactions: [
      trade("Market buy", "2024-01-02T15:00:00", "AVG", 10, 12.5, 100),
      trade("Market buy", "2024-02-02T15:00:00", "AVG", 10, 25, 200),
      trade("Market sell", "2024-03-02T15:00:00", "AVG", 10, 22.5, 180),
    ],
    market: market({ AVG: 20 }),
    now: NOW,
  });
  const sale = model.rows.find((row) => row.kind === "sell");
  close(sale.saleCost, 150, "sale cost is the average cost of the shares sold");
  close(sale.saleGain, 30, "sale result");
  assert.equal(model.rows.find((row) => row.kind === "buy").saleGain, undefined);
}

// Linked switches: built-in SpaceX ↔ Tesla switches, saved links and unlinking.
{
  const rows = P.prepare([
    trade("Market sell", "2026-12-07T14:34:00", "SPCX", 20, 125, 2000),
    trade("Market buy", "2026-12-07T14:34:10", "TSLA", 5, 400, 2000),
    trade("Market buy", "2026-12-08T10:00:00", "VUAG", 1, 100, 100, { price_currency: "GBP" }),
    trade("Market sell", "2026-12-09T10:00:00", "VUAG", 1, 110, 110, { price_currency: "GBP" }),
  ]);
  const [sell, buy, vuag, vuagSale] = rows;
  const links = P.tradeLinks(rows, {});
  assert.equal(links.length, 1, "built-in switch is linked");
  assert.deepEqual(links[0].sells, [sell]);
  assert.deepEqual(links[0].buys, [buy]);
  // Tesla 400 → 440 (+10%), SpaceX would have gone 100 → 90 (−10%).
  const r = P.switchResult(links[0], (ticker) => ({ TSLA: 440, SPCX: 90 })[ticker]);
  close(r.boughtNow, 2200, "bought shares now");
  close(r.soldNow, 1800, "sold shares if kept");
  close(r.gain, 400, "switch result");
  close(r.pct, 0.2, "switch result as a share of the money switched");
  close(r.boughtPct, 0.1, "bought leg");
  close(r.soldPct, -0.1, "sold leg");
  assert.equal(P.switchResult(links[0], (ticker) => (ticker === "TSLA" ? 440 : null)), null, "a missing price, no result");

  const unlinked = JSON.stringify([[P.tradeKey(buy), P.tradeKey(sell)]]);
  assert.equal(P.tradeLinks(rows, { unlinked_trades: unlinked }).length, 0, "an unlinked switch stays off");
  const saved = P.tradeLinks(rows, { linked_trades: JSON.stringify([[P.tradeKey(vuag), P.tradeKey(vuagSale)]]) });
  assert.equal(saved.length, 2, "saved link plus the built-in one");
  assert.ok(saved.some((link) => link.buys[0] === vuag && link.sells[0] === vuagSale));
  // A trade sits in one switch; a switch needs a sale and a buy.
  assert.equal(P.tradeLinks(rows, { linked_trades: JSON.stringify([[P.tradeKey(vuag), P.tradeKey(buy)]]) }).length, 1);
  assert.equal(P.tradeLinks(rows, { linked_trades: "not json" }).length, 1);
  // A saved switch of several trades.
  const big = P.tradeLinks(rows, { linked_trades: JSON.stringify([[P.tradeKey(sell), P.tradeKey(buy), P.tradeKey(vuag)]]) });
  assert.equal(big.length, 1);
  assert.equal(big[0].buys.length, 2);

  // The August round trip: one Tesla sale split over two SpaceX buys, then
  // SpaceX → Tesla. A Tesla buy a week after a later SpaceX sale isn't linked.
  const trip = P.prepare([
    trade("Market sell", "2026-08-10T13:09:00", "TSLA", 225.47, 330.23, 55060.18),
    trade("Market buy", "2026-08-10T13:10:00", "SPCX", 146.25, 139.09, 15087.21),
    trade("Market buy", "2026-08-10T13:10:01", "SPCX", 387.5, 139.09, 39972.79),
    trade("Market buy", "2026-08-11T09:00:00", "SPCX", 1, 139, 100),
    trade("Market sell", "2026-08-11T20:00:00", "SPCX", 534.75, 116.67, 50000),
    trade("Market buy", "2026-08-12T14:30:00", "TSLA", 180, 300, 50000),
    trade("Market sell", "2026-09-01T12:00:00", "SPCX", 1, 100, 80),
    trade("Market buy", "2026-09-09T12:00:00", "TSLA", 1, 300, 240),
  ]);
  const tripLinks = P.tradeLinks(trip, {});
  assert.equal(tripLinks.length, 2, "both legs of the round trip are linked");
  const out = tripLinks.find((link) => link.sells[0].ticker === "TSLA");
  assert.deepEqual(out.buys, [trip[1], trip[2]], "one sale spread over both buys, and no more once the money is used");
  const back = tripLinks.find((link) => link.sells[0].ticker === "SPCX");
  assert.deepEqual(back.buys, [trip[5]]);
  assert.ok(!tripLinks.some((link) => link.sells.includes(trip[6])), "a buy a week later isn't a switch");
  // Money in and out differ: each side is judged on its own money.
  const split = P.switchResult(out, (ticker) => ({ TSLA: 300, SPCX: 150 })[ticker]);
  close(split.cost, 55060, "both buys count");
  close(split.gain, (533.75 * 150 - 55060) - (225.47 * 300 - 55060.18), "split switch result");
}

console.log("Portfolio maths checks passed.");
