// Error log: storing and grouping errors, browser reports, and the dashboard's
// authenticated view of the log. Synthetic data only.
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

const logUrl = new URL("../functions/error-log.js", import.meta.url).href;
const { recordError, handleBrowserReport, listErrors } = await import(logUrl);
const workerSource = await readFile(new URL("../functions/api/investments/[[path]].js", import.meta.url), "utf8");
const { onRequest } = await import(`data:text/javascript;base64,${Buffer.from(workerSource.replace("../../error-log.js", logUrl)).toString("base64")}`);

const quiet = console.error;
console.error = () => {};
const env = { INVESTMENTS_ACCESS_KEY: "device-access", INVESTMENTS_REVEAL_KEY: "open-values", INVESTMENTS_DB: await createD1() };

// The same fault with different numbers is one row with a count.
await recordError(env, { source: "api", message: "Timed out after 1200ms", path: "/api/investments/live?account=main" });
await recordError(env, { source: "api", message: "Timed out after 3400ms", path: "/api/investments/live?account=spouse" });
await recordError(env, { source: "api", error: new TypeError("x is undefined") });
let errors = await listErrors(env);
assert.equal(errors.length, 2);
const timeout = errors.find((item) => item.message.startsWith("Timed out"));
assert.equal(timeout.count, 2);
assert.equal(timeout.path, "/api/investments/live", "query strings are not stored");
assert.ok(errors.find((item) => item.message === "x is undefined").detail.includes("TypeError"));

// A logging failure never throws.
await recordError({ INVESTMENTS_DB: { batch: async () => { throw new Error("db down"); }, prepare: () => ({ bind: () => ({}) }) } }, { message: "ignored" });

// Browser reports: same origin only, size-limited, rate-limited per IP.
const report = (body, headers = {}) => handleBrowserReport(new Request("https://example.com/api/log", {
  method: "POST",
  headers: { "Content-Type": "text/plain", Origin: "https://example.com", "CF-Connecting-IP": "203.0.113.5", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
}), env);
assert.equal((await report({ reports: [{ message: "Boom", page: "/history.html?x=1#top", stack: "at foo" }] })).status, 204);
assert.equal((await report({ reports: [{ message: "Evil" }] }, { Origin: "https://evil.example" })).status, 403);
assert.equal((await report("x".repeat(20000))).status, 413);
assert.equal((await report("{not json")).status, 400);
errors = await listErrors(env);
const boom = errors.find((item) => item.source === "browser");
assert.equal(boom.message, "Boom");
assert.equal(boom.path, "/history.html");
assert.ok(!errors.some((item) => item.message === "Evil"));
for (let i = 0; i < 5; i += 1) {
  await report({ reports: Array.from({ length: 10 }, (_, n) => ({ message: `Flood ${i}-${n} ${"abcdefghij"[n]}` })) }, { "CF-Connecting-IP": "203.0.113.9" });
}
const flood = (await listErrors(env, { limit: 500 })).filter((item) => item.message.startsWith("Flood"));
assert.ok(flood.reduce((sum, item) => sum + item.count, 0) <= 30, "browser reports are rate limited");

// The log is only readable with an unlocked dashboard.
const call = (path, { method = "GET", cookie, reveal } = {}) => {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.1", "Content-Type": "application/json" });
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return onRequest({ request: new Request(`https://example.com/api/investments${path}`, { method, headers, body: method === "POST" ? JSON.stringify(path === "/session" ? { key: env.INVESTMENTS_ACCESS_KEY } : { password: env.INVESTMENTS_REVEAL_KEY }) : undefined }), env, waitUntil() {} });
};
assert.equal((await call("/errors")).status, 401);
const cookie = (await call("/session", { method: "POST" })).headers.get("Set-Cookie").split(";", 1)[0];
assert.equal((await call("/errors", { cookie })).status, 403);
const { token } = await (await call("/reveal", { method: "POST", cookie })).json();
const listed = await (await call("/errors", { cookie, reveal: token })).json();
assert.ok(listed.errors.some((item) => item.message === "Boom"));
const one = listed.errors[0].id;
const afterOne = await (await call(`/errors?id=${one}`, { method: "DELETE", cookie, reveal: token })).json();
assert.equal(afterOne.errors.length, listed.errors.length - 1);
const cleared = await (await call("/errors", { method: "DELETE", cookie, reveal: token })).json();
assert.equal(cleared.errors.length, 0);

console.error = quiet;
console.log("Error log checks passed.");
