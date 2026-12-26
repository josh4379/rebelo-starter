import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { createD1 } from "./d1-shim.mjs";

if (!crypto.subtle.timingSafeEqual) {
  crypto.subtle.timingSafeEqual = (left, right) => {
    const first = Buffer.from(left);
    const second = Buffer.from(right);
    return first.length === second.length && timingSafeEqual(first, second);
  };
}

const workerSource = await readFile(new URL("../functions/api/investments/[[path]].js", import.meta.url), "utf8");
const { onRequest } = await import(`data:text/javascript;base64,${Buffer.from(workerSource.replace("../../error-log.js", new URL("../functions/error-log.js", import.meta.url).href)).toString("base64")}`);
const env = { INVESTMENTS_ACCESS_KEY: "device-access", INVESTMENTS_REVEAL_KEY: "open-values", INVESTMENTS_DB: await createD1() };

let pending = [];
async function call(path, { method = "GET", body, cookie, reveal } = {}) {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.9" });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  const response = await onRequest({
    request: new Request(`https://example.com/api/investments${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }),
    env,
    waitUntil(promise) { pending.push(promise); },
  });
  await Promise.all(pending);
  pending = [];
  return response;
}

const cookie = (await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY } })).headers.get("Set-Cookie").split(";", 1)[0];
const { token } = await (await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie })).json();
const history = async (symbols) => (await call(`/history?symbols=${encodeURIComponent(symbols)}`, { cookie, reveal: token })).json();

// A fake Yahoo: SPL has a 4:1 split, GONE is delisted, everything else is flat.
const requests = [];
const periods = {};
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  assert.equal(url.hostname, "query2.finance.yahoo.com");
  const symbol = decodeURIComponent(url.pathname.split("/").pop());
  requests.push(symbol);
  periods[symbol] = Number(url.searchParams.get("period1"));
  if (symbol === "GONE") return new Response("{}", { status: 404 });
  const day = (date) => Date.parse(`${date}T14:30:00Z`) / 1000;
  return Response.json({ chart: { result: [{
    meta: { currency: symbol.endsWith(".L") ? "GBp" : "USD" },
    timestamp: [day("2024-03-01"), day("2024-03-04")],
    indicators: { quote: [{ close: [100, symbol === "GBPUSD=X" ? 1.25 : 110] }] },
    events: symbol === "SPL" ? { splits: { x: { date: day("2024-03-03"), numerator: 4, denominator: 1 } } } : undefined,
  }] } });
};

// Needs an unlocked dashboard.
assert.equal((await call("/history?symbols=SPL:USD:2024-03-01:2024-03-05", { cookie })).status, 403);

const first = await history("SPL:USD:2024-03-01:2024-03-05,GONE:USD:2024-03-01:2024-03-05,VUAG:GBP:2024-03-01:2024-03-05,BAD!:USD:2024-03-01:2024-03-05,CHF1:CHF:2024-03-01:2024-03-05");
assert.deepEqual(requests.sort(), ["GBPUSD=X", "GONE", "SPL", "VUAG.L"], "bad tickers and unsupported currencies are not fetched");
const spl = first.series.find((item) => item.symbol === "SPL");
assert.deepEqual(spl.tickers, ["SPL"]);
assert.deepEqual(spl.dates, ["2024-03-01", "2024-03-04"]);
assert.deepEqual(spl.splits, [{ date: "2024-03-03", ratio: 4 }]);
assert.equal(first.series.find((item) => item.symbol === "VUAG.L").currency, "GBp");
assert.ok(first.series.some((item) => item.symbol === "GBPUSD=X"));
assert.ok(!first.series.some((item) => item.symbol === "GONE"), "a delisted ticker has no series");
assert.equal(first.pending, 0);

// Cached: the closed range is served from D1 without asking Yahoo again,
// and a failed ticker is not retried for a week.
requests.length = 0;
const second = await history("SPL:USD:2024-03-01:2024-03-05,GONE:USD:2024-03-01:2024-03-05");
assert.deepEqual(requests, []);
assert.deepEqual(second.series.find((item) => item.symbol === "SPL").splits, [{ date: "2024-03-03", ratio: 4 }]);
assert.deepEqual(second.series.find((item) => item.symbol === "SPL").prices, [100, 110]);

// Only a few symbols are fetched per request; the rest are reported as pending.
requests.length = 0;
const many = Array.from({ length: 20 }, (_, index) => `T${index}:USD:2024-03-01:2024-03-05`).join(",");
const batch = await history(many);
assert.equal(requests.length, 12);
assert.equal(batch.pending, 8);
assert.equal((await history(many)).pending, 0);

// With `since`, only closes on or after that day come back (the page keeps the rest).
const recent = await (await call(`/history?symbols=${encodeURIComponent("SPL:USD:2024-03-01:2024-03-05")}&since=2024-03-02`, { cookie, reveal: token })).json();
assert.equal(recent.since, "2024-03-02");
assert.deepEqual(recent.series.find((item) => item.symbol === "SPL").dates, ["2024-03-04"]);
assert.deepEqual(recent.series.find((item) => item.symbol === "SPL").splits, [{ date: "2024-03-03", ratio: 4 }], "splits are always sent in full");

// VUAA trades in dollars in London, so it is looked up as VUAA.L.
requests.length = 0;
const vuaa = await history("VUAA:USD:2024-03-01:2024-03-05");
assert.ok(requests.includes("VUAA.L") && !requests.includes("VUAA"));
assert.deepEqual(vuaa.series.find((item) => item.symbol === "VUAA.L").tickers, ["VUAA"]);

// Market prices: fetched once, then served from D1 for a few minutes.
const market = async () => (await call(`/market?holdings=${encodeURIComponent("SPL:USD")}`, { cookie, reveal: token })).json();
requests.length = 0;
const firstMarket = await market();
assert.ok(requests.includes("VUAG.L"));
assert.deepEqual(firstMarket.series.find((item) => item.symbol === "VUAG.L").points.map((point) => point.date), ["2024-03-01", "2024-03-04"]);
requests.length = 0;
const cachedMarket = await market();
assert.ok(!requests.includes("VUAG.L"), "fresh benchmark prices come from D1");
assert.equal(cachedMarket.series.find((item) => item.symbol === "VUAG.L").source, "cached");
assert.equal(cachedMarket.series.find((item) => item.symbol === "VUAG.L").points.length, 2);
// Once stale, only the last week before the newest stored close is asked for, and merged with the rest.
await env.INVESTMENTS_DB.prepare("UPDATE market_prices SET fetched_at = ? WHERE symbol = ?").bind("2020-01-01T00:00:00.000Z", "VUAG.L").run();
requests.length = 0;
const toppedUp = await market();
assert.ok(requests.includes("VUAG.L"));
assert.equal(periods["VUAG.L"], Date.parse("2024-03-04T00:00:00Z") / 1000 - 7 * 86400);
assert.equal(toppedUp.series.find((item) => item.symbol === "VUAG.L").source, "live");
assert.deepEqual(toppedUp.series.find((item) => item.symbol === "VUAG.L").points.map((point) => point.date), ["2024-03-01", "2024-03-04"]);

console.log("Price history checks passed.");
