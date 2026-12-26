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
const workerUrl = `data:text/javascript;base64,${Buffer.from(workerSource.replace("../../error-log.js", new URL("../functions/error-log.js", import.meta.url).href)).toString("base64")}`;
const { onRequest } = await import(workerUrl);

const env = {
  INVESTMENTS_ACCESS_KEY: "device-access",
  INVESTMENTS_REVEAL_KEY: "open-values",
  INVESTMENTS_DB: await createD1(),
};

async function call(path, { method = "GET", body, cookie, reveal, environment = env, ip = "203.0.113.1" } = {}) {
  const headers = new Headers({ "CF-Connecting-IP": ip });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return onRequest({
    request: new Request(`https://example.com/api/investments${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
    env: environment,
    waitUntil() {},
  });
}

assert.equal((await call("/session", { method: "POST", body: { key: "wrong" } })).status, 401);

const sessionResponse = await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY } });
assert.equal(sessionResponse.status, 200);
const cookie = sessionResponse.headers.get("Set-Cookie").split(";", 1)[0];

assert.equal((await call("/session")).status, 401);
assert.equal((await call("/session", { cookie })).status, 200);
assert.equal((await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY } })).status, 401);
assert.equal((await call("/reveal", { method: "POST", body: { password: "wrong" }, cookie })).status, 403);

const revealResponse = await call("/reveal", {
  method: "POST",
  body: { password: env.INVESTMENTS_REVEAL_KEY },
  cookie,
});
assert.equal(revealResponse.status, 200);
const { token } = await revealResponse.json();
assert.ok(token);

assert.equal((await call("", { cookie })).status, 403);
assert.equal((await call("", { cookie, reveal: `${token}x` })).status, 403);
assert.equal((await call("", { cookie, reveal: token })).status, 200);

const unconfiguredEnv = { ...env, INVESTMENTS_REVEAL_KEY: "" };
assert.equal((await call("/reveal", {
  method: "POST",
  body: { password: "anything" },
  cookie,
  environment: unconfiguredEnv,
})).status, 503);

// Brute-force protection: five failures from one client lock it out, even for the right key.
for (let attempt = 0; attempt < 5; attempt += 1) {
  assert.equal((await call("/session", { method: "POST", body: { key: "guess" }, ip: "198.51.100.7" })).status, 401);
}
assert.equal((await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY }, ip: "198.51.100.7" })).status, 429);
assert.equal((await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY }, ip: "198.51.100.8" })).status, 200);
for (let attempt = 0; attempt < 5; attempt += 1) {
  assert.equal((await call("/reveal", { method: "POST", body: { password: "guess" }, cookie, ip: "198.51.100.9" })).status, 403);
}
assert.equal((await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie, ip: "198.51.100.9" })).status, 429);

// Bearer access keys are no longer accepted; only the HttpOnly session cookie is.
const bearer = new Headers({ Authorization: `Bearer ${env.INVESTMENTS_ACCESS_KEY}`, "X-Investments-Reveal": token });
assert.equal((await onRequest({ request: new Request("https://example.com/api/investments", { headers: bearer }), env, waitUntil() {} })).status, 401);

// Sign out all devices: every earlier session and unlock token stops working,
// while the device that asked gets a fresh pair and stays in.
const other = (await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY }, ip: "198.51.100.20" })).headers.get("Set-Cookie").split(";", 1)[0];
assert.equal((await call("", { cookie: other, reveal: token })).status, 200);
assert.equal((await call("/signout-all", { method: "POST", cookie })).status, 403, "needs an unlocked dashboard");
const realNow = Date.now;
Date.now = () => realNow() + 2000;
const signedOut = await call("/signout-all", { method: "POST", cookie, reveal: token });
assert.equal(signedOut.status, 200);
const freshCookie = signedOut.headers.get("Set-Cookie").split(";", 1)[0];
const freshToken = (await signedOut.json()).token;
Date.now = () => realNow() + 3000;
assert.equal((await call("", { cookie: other, reveal: token })).status, 401);
assert.equal((await call("", { cookie, reveal: freshToken })).status, 401);
assert.equal((await call("", { cookie: freshCookie, reveal: token })).status, 403);
assert.equal((await call("/session", { cookie })).status, 401);
assert.equal((await call("", { cookie: freshCookie, reveal: freshToken })).status, 200);
Date.now = realNow;

console.log("Investment access and reveal gates passed.");
