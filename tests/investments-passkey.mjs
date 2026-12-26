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

const ORIGIN = "https://example.com";
const env = { INVESTMENTS_ACCESS_KEY: "device-access", INVESTMENTS_REVEAL_KEY: "open-values", INVESTMENTS_DB: await createD1() };

async function call(path, { method = "GET", body, cookie, reveal, ip = "203.0.113.20" } = {}) {
  const headers = new Headers({ "CF-Connecting-IP": ip });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return onRequest({
    request: new Request(`${ORIGIN}/api/investments${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }),
    env,
    waitUntil() {},
  });
}

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

// IEEE P1363 r||s -> DER, as real authenticators return.
function rawToDer(raw) {
  const integer = (bytes) => {
    let value = bytes;
    while (value.length > 1 && value[0] === 0 && !(value[1] & 0x80)) value = value.slice(1);
    if (value[0] & 0x80) value = concat(new Uint8Array([0]), value);
    return concat(new Uint8Array([0x02, value.length]), value);
  };
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

// A software authenticator for one ECDSA P-256 passkey.
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const credentialId = crypto.getRandomValues(new Uint8Array(32));
const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
let counter = 0;

async function authData({ rpId = "example.com", flags = 0x05, attested = false } = {}) {
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, counter);
  const base = concat(await sha256(new TextEncoder().encode(rpId)), new Uint8Array([attested ? flags | 0x40 : flags]), count);
  if (!attested) return base;
  return concat(base, new Uint8Array(16), new Uint8Array([0, credentialId.length]), credentialId, new Uint8Array([0xa0]));
}

const clientData = (type, challenge, origin = ORIGIN) => new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

async function assertion(challenge, overrides = {}) {
  counter += 1;
  const authenticatorData = await authData(overrides);
  const clientDataJSON = clientData("webauthn.get", challenge, overrides.origin);
  const signed = concat(authenticatorData, await sha256(clientDataJSON));
  const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, signed));
  return {
    id: b64url(credentialId),
    clientDataJSON: b64url(overrides.clientDataJSON || clientDataJSON),
    authenticatorData: b64url(authenticatorData),
    signature: b64url(overrides.signature || rawToDer(raw)),
  };
}

// Session + password reveal, as on first use.
const cookie = (await call("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY } })).headers.get("Set-Cookie").split(";", 1)[0];
assert.equal((await (await call("/session", { cookie })).json()).passkeys, 0);
const { token } = await (await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie })).json();

// Registration needs an unlocked dashboard.
assert.equal((await call("/passkey/register-options", { method: "POST", cookie })).status, 403);
const registerOptions = await (await call("/passkey/register-options", { method: "POST", cookie, reveal: token })).json();
assert.equal(registerOptions.rp.id, "example.com");
assert.equal(registerOptions.authenticatorSelection.userVerification, "required");

const registration = {
  id: b64url(credentialId),
  clientDataJSON: b64url(clientData("webauthn.create", registerOptions.challenge)),
  authenticatorData: b64url(await authData({ attested: true })),
  publicKey: b64url(spki),
  publicKeyAlgorithm: -7,
  transports: ["internal", "hybrid"],
};
const registered = await call("/passkey/register", { method: "POST", body: registration, cookie, reveal: token });
assert.equal(registered.status, 200, await registered.clone().text());
assert.equal((await registered.json()).passkeys, 1);
// The same registration challenge cannot be used twice.
assert.equal((await call("/passkey/register", { method: "POST", body: registration, cookie, reveal: token })).status, 400);
assert.equal((await (await call("/session", { cookie })).json()).passkeys, 1);

// A passkey is the way in on any device: login needs no device session, and
// the options never list passkey IDs (the browser offers discoverable ones).
const openOptions = await call("/passkey/login-options", { method: "POST" });
assert.equal(openOptions.status, 200);
assert.deepEqual((await openOptions.json()).allowCredentials, []);
const loginOptions = async () => (await (await call("/passkey/login-options", { method: "POST" })).json()).challenge;

// A valid Face ID assertion on a new device (no cookie) returns a reveal token
// and signs the device in, which together open the data.
const good = await assertion(await loginOptions());
const login = await call("/passkey/login", { method: "POST", body: good });
assert.equal(login.status, 200, await login.clone().text());
const passkeyCookie = login.headers.get("Set-Cookie");
assert.match(passkeyCookie, /HttpOnly; Secure; SameSite=Strict/);
const passkeyToken = (await login.json()).token;
assert.equal((await call("", { cookie: passkeyCookie.split(";", 1)[0], reveal: passkeyToken })).status, 200);
// The token alone, without the device session, still opens nothing.
assert.equal((await call("", { reveal: passkeyToken })).status, 401);
// The reveal password still needs the device session (it is the setup path with the access key).
assert.equal((await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY } })).status, 401);

// Replaying the same assertion fails: its challenge is gone.
assert.equal((await call("/passkey/login", { method: "POST", body: good, cookie })).status, 403);

// Tampered or foreign assertions fail.
const ip = "198.51.100.40";
const attempt = async (overrides) => (await call("/passkey/login", { method: "POST", body: await assertion(await loginOptions(), overrides), cookie, ip })).status;
assert.equal(await attempt({ origin: "https://evil.example" }), 403);
assert.equal(await attempt({ rpId: "evil.example" }), 403);
assert.equal(await attempt({ flags: 0x01 }), 403, "user verification is required");
assert.equal(await attempt({ signature: rawToDer(crypto.getRandomValues(new Uint8Array(64))) }), 403);
// Five failures lock passkey and password unlocking for that client.
assert.equal(await attempt({ signature: rawToDer(crypto.getRandomValues(new Uint8Array(64))) }), 403);
assert.equal((await call("/passkey/login", { method: "POST", body: await assertion(await loginOptions()), cookie, ip })).status, 429);
assert.equal((await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie, ip })).status, 429);

// Strangers can't lock the owner out of passkey sign-in: failed password
// guesses from many clients (the global lockout) don't block passkeys...
for (let n = 0; n < 30; n += 1) await call("/reveal", { method: "POST", body: { password: "guess" }, cookie, ip: `192.0.2.${n + 1}` });
assert.equal((await call("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie, ip: "203.0.113.77" })).status, 429, "password path keeps its global lockout");
const fresh = await call("/passkey/login", { method: "POST", body: await assertion(await loginOptions()), ip: "203.0.113.77" });
assert.equal(fresh.status, 200, await fresh.clone().text());
// ...and open sign-in challenges are capped per client, not across everyone.
for (let n = 0; n < 10; n += 1) assert.equal((await call("/passkey/login-options", { method: "POST", ip: "192.0.2.200" })).status, 200);
assert.equal((await call("/passkey/login-options", { method: "POST", ip: "192.0.2.200" })).status, 429);
assert.equal((await call("/passkey/login-options", { method: "POST", ip: "203.0.113.78" })).status, 200);

// Removing passkeys needs an unlocked dashboard.
assert.equal((await call("/passkey", { method: "DELETE", cookie })).status, 403);
assert.equal((await (await call("/passkey", { method: "DELETE", cookie, reveal: token })).json()).passkeys, 0);
// A removed passkey no longer signs in.
assert.equal((await call("/passkey/login", { method: "POST", body: await assertion(await loginOptions()) })).status, 403);

console.log("Passkey registration and unlock checks passed.");
