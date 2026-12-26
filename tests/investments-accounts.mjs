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

const db = await createD1();
const env = {
  INVESTMENTS_ACCESS_KEY: "device-access",
  INVESTMENTS_REVEAL_KEY: "open-values",
  INVESTMENTS_DB: db,
  T212_API_KEY: "main-key",
  T212_API_SECRET: "main-secret",
};

async function call(path, { method = "GET", body, cookie, reveal } = {}) {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.7" });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return onRequest({ request: new Request(`https://example.com/api/investments${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, waitUntil() {} });
}
const cookie = (await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY } })).headers.get("Set-Cookie").split(";", 1)[0];
const { token } = await (await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie })).json();
const authed = (path, options = {}) => call(path, { ...options, cookie, reveal: token });

const basic = (key, secret) => `Basic ${btoa(`${key}:${secret}`)}`;
const outbound = [];
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const authorization = new Headers(init.headers || {}).get("Authorization");
  outbound.push({ url, method: init.method || "GET", authorization });
  if (url.endsWith("/equity/account/summary")) {
    return Response.json({ currency: "GBP", cash: { availableToTrade: 500, reservedForOrders: 0, inPies: 0 }, investments: {} });
  }
  if (url.endsWith("/equity/positions")) {
    return Response.json([
      { instrument: { ticker: "AAPL_US_EQ", name: "Apple", currency: "USD" }, quantity: 2, quantityInPies: 0, currentPrice: 150, walletImpact: { currentValue: 240, totalCost: 160 } },
    ]);
  }
  throw new Error(`Unexpected fetch ${url}`);
};

// Single-user starter exposes only the main account.
const first = await (await authed("")).json();
assert.deepEqual(first.accounts.map((item) => [item.id, item.configured]), [["main", true]]);

// Unknown account names are rejected.
assert.equal((await authed("/live?account=nobody")).status, 400);

// Live data uses the main Trading 212 credentials.
const mainLive = await (await authed("/live")).json();
assert.equal(mainLive.summary.cash, 500);
assert.deepEqual(mainLive.positions.map((item) => [item.ticker, item.quantity]), [["AAPL", 2]]);
assert.equal(outbound.at(-1).authorization, basic("main-key", "main-secret"));

// Savings pot can be saved and cleared.
assert.equal((await authed("/savings", { method: "POST", body: { balance: 1500, rate: 0.045 } })).status, 200);
const withSavings = await (await authed("")).json();
assert.equal(withSavings.settings.savings_balance, "1500");
assert.equal(withSavings.settings.savings_rate, "0.045");

assert.equal((await authed("/savings", { method: "POST", body: { balance: "", rate: "" } })).status, 200);
const clearedSavings = await (await authed("")).json();
assert.equal(clearedSavings.settings.savings_balance, undefined);

console.log("Single-account and savings checks passed.");
