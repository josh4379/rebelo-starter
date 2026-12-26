// The parts of the Tesla API that act on the car or keep it connected: lock and
// Sentry commands, the Sentry schedule, sign-in renewal and the endpoint
// allow-list. A pretend car decodes what it is sent. Synthetic data only.
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { createD1 } from "./d1-shim.mjs";
import { onRequest } from "../functions/api/investments/[[path]].js";
import { onTeslaRequest, checkTeslaUpdates, teslaFleetRequest } from "../functions/api/tesla.js";

if (!crypto.subtle.timingSafeEqual) {
  crypto.subtle.timingSafeEqual = (left, right) => {
    const first = Buffer.from(left);
    const second = Buffer.from(right);
    return first.length === second.length && timingSafeEqual(first, second);
  };
}

const VIN = "5YJ3E1EA1NF000001";
const clientPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
const carPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", clientPair.privateKey)).toString("base64");
const env = {
  INVESTMENTS_ACCESS_KEY: "device-access",
  INVESTMENTS_REVEAL_KEY: "open-values",
  TESLA_CLIENT_ID: "tesla-client-id",
  TESLA_CLIENT_SECRET: "tesla-client-secret",
  TESLA_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----`,
  INVESTMENTS_DB: await createD1(),
};

const requestTo = (handler) => (path, { method = "GET", body, cookie, reveal } = {}) => {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.30" });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return handler({ request: new Request(`https://example.com${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, waitUntil() {} });
};
const investments = requestTo(onRequest);
const tesla = requestTo(onTeslaRequest);

// Protobuf, just enough to be the car.
const varint = (value) => {
  const out = [];
  let left = value;
  do {
    out.push((left % 128) + (left >= 128 ? 128 : 0));
    left = Math.floor(left / 128);
  } while (left > 0);
  return Buffer.from(out);
};
const field = (number, bytes) => Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
const number = (id, value) => Buffer.concat([varint(id * 8), varint(value)]);
function decode(bytes) {
  const fields = {};
  let at = 0;
  const read = () => {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = bytes[at];
      at += 1;
      value += (byte & 127) * scale;
      scale *= 128;
      if (byte < 128) return value;
    }
  };
  while (at < bytes.length) {
    const tag = read();
    const type = tag % 8;
    if (type === 0) fields[tag >> 3] = read();
    else {
      const size = type === 2 ? read() : type === 5 ? 4 : 8;
      fields[tag >> 3] = bytes.subarray(at, at + size);
      at += size;
    }
  }
  return fields;
}
const clock = Buffer.from([4 * 8 + 5, 0, 0, 0, 0]);
clock.writeUInt32LE(1000, 1);
const sessionInfo = Buffer.concat([
  number(1, 41),
  field(2, Buffer.from(await crypto.subtle.exportKey("raw", carPair.publicKey))),
  field(3, Buffer.alloc(16, 7)),
  clock,
  number(5, 0),
]);

// The pretend Tesla: a car, its account and its sign-in server.
const sent = []; // commands the car received
const tokens = []; // bearer token of each Fleet API call
const tokenRequests = [];
let tokenStatus = 200;
const realFetch = globalThis.fetch;
const realNow = Date.now;
let nowMs = Date.parse("2026-01-15T12:00:00Z");
Date.now = () => nowMs;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.hostname === "auth.tesla.com") {
    tokenRequests.push(Object.fromEntries(new URLSearchParams(init.body)));
    if (tokenStatus !== 200) return Response.json({ error: "login_required" }, { status: tokenStatus });
    const n = tokenRequests.length;
    return Response.json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 28800 });
  }
  assert.equal(url.hostname, "fleet-api.prd.eu.vn.cloud.tesla.com");
  tokens.push(new Headers(init.headers).get("Authorization"));
  if (url.pathname.endsWith("/signed_command")) {
    const message = decode(Buffer.from(JSON.parse(init.body).routable_message, "base64"));
    if (!message[10]) return Response.json({ response: field(15, sessionInfo).toString("base64") });
    const domain = decode(message[6])[1];
    sent.push({ domain, action: [...message[10]] });
    // CarServer.Response, action status OK. The security domain answers with an empty message.
    const answer = domain === 3 ? field(10, field(1, number(1, 0))) : field(6, number(1, domain));
    return Response.json({ response: answer.toString("base64") });
  }
  // Asleep: nothing here should need more than the vehicle list.
  if (url.pathname === "/api/1/vehicles") return Response.json({ response: [{ vin: VIN, display_name: "Test car", state: "asleep" }] });
  throw new Error(`Unexpected fetch ${url}`);
};

const setting = async (key) => (await env.INVESTMENTS_DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first())?.value;
const save = (key, value) => env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").bind(key, value).run();

try {
  await save("tesla_access_token", "access-0");
  await save("tesla_refresh_token", "refresh-0");
  await save("tesla_token_expires_at", String(nowMs + 8 * 3600000));
  await save("tesla_region", "https://fleet-api.prd.eu.vn.cloud.tesla.com");
  await save("tesla_vin", VIN);
  await save("tesla_vehicle_cache", JSON.stringify({ vehicle: { vin: VIN, state: "asleep", charge: {}, climate: {}, drive: {}, stateInfo: { locked: false, sentryMode: false } } }));

  const cookie = (await investments("/api/investments/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY } })).headers.get("Set-Cookie").split(";", 1)[0];
  const { token: reveal } = await (await investments("/api/investments/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie })).json();
  const post = (path, body, auth = { cookie, reveal }) => tesla(`/api/tesla${path}`, { method: "POST", body, ...auth });

  // Lock, unlock and Sentry: each sends exactly its own command, to the right
  // part of the car, and only from an unlocked session. The bytes are Tesla's:
  // RKE_ACTION_LOCK is 1 and UNLOCK 0; Sentry is vehicle action 30.
  const SECURITY = 2;
  const INFOTAINMENT = 3;
  const commands = [
    ["/security/lock", { locked: true }, { domain: SECURITY, action: [0x10, 1] }, (info) => info.locked === true],
    ["/security/lock", { locked: false }, { domain: SECURITY, action: [0x10, 0] }, (info) => info.locked === false],
    ["/security/sentry", { on: true }, { domain: INFOTAINMENT, action: [0x12, 5, 0xf2, 1, 2, 8, 1] }, (info) => info.sentryMode === true],
    ["/security/sentry", { on: false }, { domain: INFOTAINMENT, action: [0x12, 3, 0xf2, 1, 0] }, (info) => info.sentryMode === false],
  ];
  for (const [path, body, expected, shown] of commands) {
    const label = `${path} ${JSON.stringify(body)}`;
    sent.length = 0;
    assert.equal((await post(path, body, {})).status, 401, label);
    assert.equal((await post(path, body, { cookie })).status, 403, label);
    assert.equal((await post(path, { locked: "yes", on: "yes" })).status, 400, label);
    assert.deepEqual(sent, [], `${label}: nothing sent when refused`);
    const response = await post(path, body);
    assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
    assert.deepEqual(sent, [expected], label);
    assert.ok(shown((await response.json()).vehicle.stateInfo), `${label}: the page is told the new state`);
  }

  // Sentry schedule: times are checked before they are saved.
  assert.equal((await post("/security/sentry-schedule", { enabled: true, start: "21:00", end: "06:30" }, { cookie })).status, 403);
  for (const [start, end] of [["24:00", "06:30"], ["21:00", "6.30"], ["", "06:30"], ["21:00", "21:00"]]) {
    assert.equal((await post("/security/sentry-schedule", { enabled: true, start, end })).status, 400, `${start} to ${end}`);
  }
  assert.equal(await setting("tesla_sentry_schedule"), undefined);

  // Runs at UK time in summer and winter, once per change.
  const on = commands[2][2];
  const off = commands[3][2];
  const cronAt = async (time) => {
    nowMs = Date.parse(time);
    await save("tesla_token_expires_at", String(nowMs + 8 * 3600000));
    sent.length = 0;
    await checkTeslaUpdates(env);
    return [...sent];
  };
  assert.equal((await post("/security/sentry-schedule", { enabled: true, start: "21:00", end: "06:30", repeat: "daily" })).status, 200);
  assert.deepEqual(await cronAt("2026-01-15T20:59:00Z"), [], "not before its time");
  assert.deepEqual(await cronAt("2026-01-15T21:00:05Z"), [on]);
  assert.deepEqual(await cronAt("2026-01-15T21:00:50Z"), [], "once in the minute");
  assert.deepEqual(await cronAt("2026-01-16T06:30:00Z"), [off]);
  assert.deepEqual(await cronAt("2026-07-01T20:00:00Z"), [on], "21:00 in British Summer Time");
  assert.deepEqual(await cronAt("2026-07-01T21:00:00Z"), [], "22:00 in British Summer Time");
  assert.deepEqual(await cronAt("2026-07-02T05:30:00Z"), [off]);
  assert.ok(await setting("tesla_sentry_schedule"), "a daily schedule stays");
  // "Once" ends after switching off; turning a schedule off stops it.
  await post("/security/sentry-schedule", { enabled: true, start: "21:00", end: "06:30", repeat: "once" });
  assert.deepEqual(await cronAt("2026-07-02T20:00:00Z"), [on]);
  assert.deepEqual(await cronAt("2026-07-03T05:30:00Z"), [off]);
  assert.deepEqual(await cronAt("2026-07-03T20:00:00Z"), []);
  await post("/security/sentry-schedule", { enabled: true, start: "21:00", end: "06:30", repeat: "daily" });
  await post("/security/sentry-schedule", { enabled: false });
  assert.deepEqual(await cronAt("2026-07-04T20:00:00Z"), []);

  // Sign-in renewal: an expired token is swapped for a new pair, which is kept.
  assert.equal(tokenRequests.length, 0, "a token still in date isn't renewed");
  await save("tesla_token_expires_at", String(nowMs - 1000));
  tokens.length = 0;
  assert.equal((await tesla("/api/tesla/vehicle?refresh=1", { cookie, reveal })).status, 200);
  assert.deepEqual(tokenRequests, [{ grant_type: "refresh_token", client_id: "tesla-client-id", client_secret: "tesla-client-secret", refresh_token: "refresh-0" }]);
  assert.deepEqual([...new Set(tokens)], ["Bearer access-1"]);
  assert.equal(await setting("tesla_access_token"), "access-1");
  assert.equal(await setting("tesla_refresh_token"), "refresh-1", "Tesla's refresh tokens work once, so the new one must be kept");
  assert.equal(Number(await setting("tesla_token_expires_at")), nowMs + 28800000);
  await tesla("/api/tesla/vehicle?refresh=1", { cookie, reveal });
  assert.equal(tokenRequests.length, 1, "the new token is used until it expires");
  // Tesla being down doesn't lose the sign-in.
  await save("tesla_token_expires_at", String(nowMs - 1000));
  tokenStatus = 503;
  tokens.length = 0;
  await tesla("/api/tesla/vehicle?refresh=1", { cookie, reveal });
  assert.equal(tokenRequests.length, 2);
  assert.deepEqual(tokens, [], "an expired token is never sent");
  assert.equal(await setting("tesla_refresh_token"), "refresh-1");

  // Only listed endpoints can ever be called.
  for (const [method, path] of [
    ["POST", `/api/1/vehicles/${VIN}/command/door_unlock`],
    ["POST", `/api/1/vehicles/${VIN}/command/remote_start_drive`],
    ["DELETE", `/api/1/vehicles/${VIN}/fleet_telemetry_config`],
    ["POST", `/api/1/vehicles/${VIN}/vehicle_data`],
    ["GET", `/api/1/vehicles/${VIN}/../../users/me`],
  ]) {
    await assert.rejects(teslaFleetRequest(env, { method, path, token: "access-1" }), (error) => error.status === 403, `${method} ${path}`);
  }
  assert.deepEqual(tokens, [], "refused before anything is sent");
} finally {
  globalThis.fetch = realFetch;
  Date.now = realNow;
}

console.log("Tesla lock, Sentry, sign-in renewal and allow-list checks passed.");
