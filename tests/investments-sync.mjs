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
const { onRequest, finishPendingSync } = await import(`data:text/javascript;base64,${Buffer.from(workerSource.replace("../../error-log.js", new URL("../functions/error-log.js", import.meta.url).href)).toString("base64")}`);

// The clock starts at a fixed day so the stored history below is always days
// old, not years (a gap of over a year is pulled in a year at a time).
const RealDate = Date;
const clockOffset = RealDate.parse("2026-02-10T12:00:00Z") - RealDate.now();
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [RealDate.now() + clockOffset])); }
  static now() { return RealDate.now() + clockOffset; }
};

const db = await createD1();
const env = {
  INVESTMENTS_ACCESS_KEY: "device-access",
  INVESTMENTS_REVEAL_KEY: "open-values",
  INVESTMENTS_DB: db,
  T212_API_KEY: "test-key",
  T212_API_SECRET: "test-secret",
};

async function call(path, { method = "GET", body, cookie, reveal } = {}) {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.5" });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return onRequest({
    request: new Request(`https://example.com/api/investments${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }),
    env,
    waitUntil() {},
  });
}

const cookie = (await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY } })).headers.get("Set-Cookie").split(";", 1)[0];
const { token } = await (await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie })).json();
const authed = (path, options = {}) => call(path, { ...options, cookie, reveal: token });

const HEADER = "Action,Time (UTC),ISIN,Ticker,Name,ID,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total),Currency conversion fee,Currency (Currency conversion fee)";
const csv = (...lines) => [HEADER, ...lines].join("\n");

// Existing history (originally from CSV statements) up to 31 Jan.
db.raw.prepare("INSERT INTO imports (filename, coverage_start, coverage_end, source, row_count, inserted_count) VALUES ('seed.csv', '2026-01-01', '2026-01-31', 'Trading 212', 2, 2)").run();
db.raw.prepare(`INSERT INTO transactions (id, action, time_utc, ticker, name, shares, price, price_currency, total, total_currency)
  VALUES ('D1', 'Deposit', '2026-01-02T09:00:00.000Z', '', '', NULL, NULL, '', 1000, 'GBP'),
         ('B1', 'Limit buy', '2026-01-05T15:00:00.000Z', 'ACME', 'Acme', 10, 50, 'USD', 400.6, 'GBP')`).run();

// Manual CSV uploads are gone: Trading 212 history only arrives through the API.
assert.equal((await authed("/import", { method: "POST", body: { filename: "x.csv", csv: "Action,Time (UTC)" } })).status, 404);

// Trading 212 API: record every outbound request to check credentials only go to Trading 212.
const outbound = [];
// The export overlaps stored history: B1 again, B1 under a different ID, a new limit sell and card spending.
const exportCsv = csv(
  "Limit buy,2026-01-05 15:00:00,US0000000001,ACME,Acme,B1,10,50.00,USD,1.25,,,400.60,GBP,0.60,GBP",
  "Limit buy,2026-01-05 15:00:00,US0000000001,ACME,Acme,DIFFERENT-ID,10,50.00,USD,1.25,,,400.60,GBP,0.60,GBP",
  "Limit sell,2026-02-03 15:00:00,US0000000001,ACME,Acme,S1,4,60.00,USD,1.25,,,191.70,GBP,0.30,GBP",
  "Card debit,2026-02-06 12:00:00,,,,C1,,,,,,,-20.00,GBP,,",
);
let reportStatus = "Processing";
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const authorization = new Headers(init.headers || {}).get("Authorization");
  outbound.push({ url, method: init.method || "GET", authorization });
  const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  if (url === "https://live.trading212.com/api/v0/equity/history/exports" && init.method === "POST") {
    const body = JSON.parse(init.body);
    assert.equal(body.timeFrom, "2026-01-31T00:00:00Z");
    assert.deepEqual(body.dataIncluded, { includeDividends: true, includeInterest: true, includeOrders: true, includeTransactions: true });
    return reply({ reportId: 4242 });
  }
  if (url === "https://live.trading212.com/api/v0/equity/history/exports") {
    return reply([{ reportId: 4242, status: reportStatus, downloadLink: reportStatus === "Finished" ? "https://exports.example.com/signed/report.csv?sig=abc" : null }]);
  }
  if (url.startsWith("https://exports.example.com/")) return new Response(exportCsv, { status: 200 });
  if (url === "https://live.trading212.com/api/v0/equity/account/summary") {
    return reply({ id: 99887766, currency: "GBP", totalValue: 1100, cash: { availableToTrade: 790.10, reservedForOrders: 0, inPies: 0 }, investments: { currentValue: 310, totalCost: 240, realizedProfitLoss: 31, unrealizedProfitLoss: 70 } });
  }
  if (url === "https://live.trading212.com/api/v0/equity/positions") {
    return reply([{ instrument: { ticker: "ACME_US_EQ", name: "Acme", currency: "USD", isin: "US0000000001" }, quantity: 6, currentPrice: 64.5, averagePricePaid: 50, walletImpact: { currency: "GBP", currentValue: 310, totalCost: 240, unrealizedProfitLoss: 70 } }]);
  }
  throw new Error(`Unexpected fetch ${url}`);
};

const requested = await (await authed("/sync", { method: "POST", body: {} })).json();
assert.equal(requested.status, "pending");

// Polling inside a minute does not hit Trading 212 again (its list endpoint allows 1 request a minute).
const callsBefore = outbound.length;
assert.equal((await (await authed("/sync", { method: "POST", body: {} })).json()).status, "pending");
assert.equal(outbound.length, callsBefore);

const ageCheck = () => db.raw.prepare("UPDATE settings SET value = '0' WHERE key = 't212_export_checked_at'").run();
ageCheck();
assert.equal((await (await authed("/sync", { method: "POST", body: {} })).json()).status, "pending");
reportStatus = "Finished";
ageCheck();
const imported = await (await authed("/sync", { method: "POST", body: {} })).json();
assert.equal(imported.status, "imported");
assert.equal(imported.inserted, 1);
assert.equal(imported.duplicates, 2);
assert.deepEqual(imported.skipped, { "Card debit": 1 });
assert.equal((await (await authed("/sync", { method: "POST", body: {} })).json()).status, "current");

const t212Calls = outbound.filter((item) => item.url.startsWith("https://live.trading212.com/"));
assert.ok(t212Calls.every((item) => item.authorization === `Basic ${btoa("test-key:test-secret")}`));
assert.ok(outbound.filter((item) => item.url.startsWith("https://exports.example.com/")).every((item) => item.authorization === null));

const portfolio = await (await authed("")).json();
assert.equal(portfolio.transactions.filter((row) => !row.id.startsWith("reconcile-")).length, 3);
const apiImport = portfolio.imports.find((item) => item.source === "Trading 212 API");
assert.equal(apiImport.coverage_start, "2026-01-31");
const serialised = JSON.stringify(portfolio);
for (const secret of ["test-key", "test-secret", "exports.example.com"]) assert.ok(!serialised.includes(secret), `${secret} leaked`);

const liveResponse = await authed("/live");
const live = await liveResponse.json();
assert.equal(live.positions[0].ticker, "ACME");
assert.equal(live.positions[0].valueGbp, 310);
assert.equal(live.summary.cash, 790.10);
const liveText = JSON.stringify(live);
assert.ok(!liveText.includes("99887766"), "account ID leaked");
assert.ok(!liveText.includes("test-key"));

// Overlapping refreshes (two devices, or a resumed app) call Trading 212 once:
// it allows one account summary per 5 seconds per account.
db.raw.prepare("DELETE FROM t212_cache").run();
outbound.length = 0;
const together = await Promise.all([1, 2, 3].map(async () => (await authed("/live")).json()));
assert.equal(outbound.filter((item) => item.url.endsWith("/equity/account/summary")).length, 1);
assert.ok(together.every((item) => item.summary?.cash === 790.10 && !item.error));

// A rate-limited refresh soon after a good one serves that copy without a warning.
const workingFetch = globalThis.fetch;
globalThis.fetch = async () => new Response("slow down", { status: 429 });
db.raw.prepare("UPDATE t212_cache SET fetched_at = ? WHERE cache_key = 'live'").run(Date.now() - 60000);
db.raw.prepare("DELETE FROM t212_cache WHERE cache_key = 'live-claim:main'").run();
const limited = await (await authed("/live")).json();
assert.equal(limited.error, undefined);
assert.equal(limited.stale, true);
assert.equal(limited.summary.cash, 790.10);
// A long outage still says so.
db.raw.prepare("UPDATE t212_cache SET fetched_at = ? WHERE cache_key = 'live'").run(Date.now() - 60 * 60000);
db.raw.prepare("DELETE FROM t212_cache WHERE cache_key = 'live-claim:main'").run();
assert.equal((await (await authed("/live")).json()).error, "Trading 212 rate limit reached. Try again shortly.");
globalThis.fetch = workingFetch;

// Pasted credentials with stray whitespace still produce a valid header.
env.T212_API_KEY = " test-key\n";
env.T212_API_SECRET = "test-secret \n";
outbound.length = 0;
db.raw.prepare("DELETE FROM t212_cache").run();
await authed("/live");
assert.equal(outbound.at(-1).authorization, `Basic ${btoa("test-key:test-secret")}`);

// Network failures become a readable message instead of a 500.
globalThis.fetch = async () => { throw new TypeError("Network connection lost."); };
db.raw.prepare("DELETE FROM t212_cache").run();
const unreachable = await authed("/live");
assert.equal(unreachable.status, 200);
assert.match((await unreachable.json()).error, /^Could not reach Trading 212\. \(TypeError: Network connection lost\.\)$/);

// Errors from Trading 212 are mapped to fixed messages.
globalThis.fetch = async () => new Response("internal detail", { status: 401 });
db.raw.prepare("DELETE FROM t212_cache").run();
const failed = await (await authed("/live")).json();
assert.equal(failed.error, "Trading 212 rejected the API key. Check the key and secret.");

// Without reveal the new endpoints are closed.
assert.equal((await call("/live", { cookie })).status, 403);
assert.equal((await call("/sync", { method: "POST", body: {}, cookie })).status, 403);

// Only the read-only allow-list ever reaches Trading 212.
const allowed = new Set(["GET /equity/account/summary", "GET /equity/positions", "GET /equity/history/exports", "POST /equity/history/exports"]);
for (const item of t212Calls) assert.ok(allowed.has(`${item.method} ${item.url.replace("https://live.trading212.com/api/v0", "")}`), `${item.method} ${item.url}`);
// Orders are never referenced, and pies only ever read (to leave one pie out).
assert.ok(/T212_ALLOWED\.has/.test(workerSource) && !/equity\/orders/.test(workerSource), "order endpoints referenced");
assert.ok(!/"(POST|PUT|DELETE|PATCH) \/equity\/pies/.test(workerSource) && !/pies\/\{id\}\/duplicate/.test(workerSource), "pie write endpoints referenced");

// The Worker's timer only finishes an export that is already pending; it never starts one.
db.raw.prepare("DELETE FROM settings WHERE key = 't212_export_id'").run();
assert.equal(await finishPendingSync(env), null);
assert.equal(await finishPendingSync({ ...env, T212_API_KEY: "" }), null);

console.log("Import, Trading 212 sync and live data checks passed.");
