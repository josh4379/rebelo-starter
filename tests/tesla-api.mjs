import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { createD1 } from "./d1-shim.mjs";
import { onRequest } from "../functions/api/investments/[[path]].js";
import {
  onTeslaRequest,
  checkTeslaUpdates,
  buildCompositorUrl,
  normalizeVehicleData,
  isUpdateAvailable,
  hasAssistedDriving,
  parseNotATeslaAppNotes,
  sameReleaseBranch,
  isLaterSameBranchUpdate,
  deduplicatePointUpdateNotes,
  formatUpdateMessage,
  recordPositionAndDrive,
  applyTelemetrySignals,
  computeFsdStats,
} from "../functions/api/tesla.js";
import {
  encodeScheduleUpdateAction,
  encodeCancelUpdateAction,
  encodeClimatePowerAction,
  encodeClimateTempAction,
  buildMetadataTlv,
  parseSessionInfo,
} from "../functions/api/tesla-vcp.js";

if (!crypto.subtle.timingSafeEqual) {
  crypto.subtle.timingSafeEqual = (left, right) => {
    const first = Buffer.from(left);
    const second = Buffer.from(right);
    return first.length === second.length && timingSafeEqual(first, second);
  };
}

// Tesla reports the two since-reset counters independently. Missing is not zero.
{
  const sample = (vehicle, second, values) => applyTelemetrySignals(vehicle, "test-car",
    Object.entries(values).map(([key, value]) => ({ key, value: { doubleValue: value } })),
    `2026-01-01T00:00:0${second}Z`).vehicle;
  let car = sample(null, 1, { MilesSinceReset: 30 });
  assert.equal(computeFsdStats(car), null);
  car = sample(car, 2, { SelfDrivingMilesSinceReset: 10 });
  assert.deepEqual(computeFsdStats(car), {
    period: "sinceReset", percent: 33.3, fsdMiles: 10, manualMiles: 20, totalMiles: 30,
  });
  car = sample(car, 4, { MilesSinceReset: 15 });
  car = sample(car, 3, { SelfDrivingMilesSinceReset: 11 });
  assert.equal(computeFsdStats(car), null);
  car = sample(car, 5, { SelfDrivingMilesSinceReset: 0 });
  assert.equal(computeFsdStats(car).percent, 0);
  assert.equal(computeFsdStats(sample(car, 6, { SelfDrivingMilesSinceReset: 16 })), null);
  assert.equal(computeFsdStats(sample(car, 6, { MilesSinceReset: 0 })), null);
}

// 1. Pure unit tests: buildCompositorUrl -------------------------------------

{
  assert.equal(buildCompositorUrl(null), null);
  assert.equal(buildCompositorUrl({}), null);

  const m3Front = new URL(buildCompositorUrl({
    car_type: "model3",
    exterior_color: "PearlWhite",
    wheel_type: "Photon18",
  }, "front"));
  assert.equal(m3Front.origin + m3Front.pathname, "https://static-assets.tesla.com/v1/compositor/");
  assert.equal(m3Front.searchParams.get("model"), "m3");
  assert.equal(m3Front.searchParams.get("view"), "STUD_3QTR");
  assert.equal(m3Front.searchParams.get("size"), "1440");
  assert.equal(m3Front.searchParams.get("bkba_opt"), "1");
  assert.ok(m3Front.searchParams.get("options").includes("PPSW"));
  assert.ok(m3Front.searchParams.get("options").includes("W38B"));

  const m3NoWheel = new URL(buildCompositorUrl({
    car_type: "model3",
    exterior_color: "PearlWhite",
  }, "front"));
  assert.ok(m3NoWheel.searchParams.get("options").includes("W38B"));

  const mySide = new URL(buildCompositorUrl({
    car_type: "modely",
    exterior_color: "Quicksilver",
    wheel_type: "Induction20",
  }, "side"));
  assert.equal(mySide.searchParams.get("model"), "my");
  assert.equal(mySide.searchParams.get("view"), "STUD_SIDE");
  assert.ok(mySide.searchParams.get("options").includes("PN00"));
  assert.ok(mySide.searchParams.get("options").includes("WY20P"));

  const msRear = new URL(buildCompositorUrl({
    car_type: "models2",
    exterior_color: "UltraRed",
    wheel_type: "Arachnid21",
    spoiler_type: "CarbonFiber",
  }, "rear"));
  assert.equal(msRear.searchParams.get("model"), "ms");
  assert.equal(msRear.searchParams.get("view"), "STUD_REAR");
  assert.ok(msRear.searchParams.get("options").includes("PR01"));
  assert.ok(msRear.searchParams.get("options").includes("WS10"));
  assert.ok(msRear.searchParams.get("options").includes("SLR1"));

  const mxDefault = new URL(buildCompositorUrl({
    car_type: "modelx",
    exterior_color: "DeepBlue",
    wheel_type: "Turbine22",
  }));
  assert.equal(mxDefault.searchParams.get("model"), "mx");
  assert.equal(mxDefault.searchParams.get("view"), "STUD_3QTR");
  assert.ok(mxDefault.searchParams.get("options").includes("PPSB"));
  assert.ok(mxDefault.searchParams.get("options").includes("WX20"));
}

// 2. Pure unit tests: normalizeVehicleData & isUpdateAvailable ---------------

function sampleRawVehicleData(overrides = {}) {
  return {
    vin: "5YJ3E1EA1NF000001",
    display_name: "Starship",
    state: "online",
    vehicle_config: {
      car_type: "model3",
      exterior_color: "StealthGrey",
      wheel_type: "Photon18",
      trim_badging: "74d",
    },
    charge_state: {
      battery_level: 78,
      usable_battery_level: 77,
      charge_limit_soc: 80,
      battery_range: 254.36,
      est_battery_range: 241.12,
      charging_state: "Charging",
      charger_power: 7,
      charge_rate: 28.44,
      minutes_to_full_charge: 18,
      charge_port_door_open: true,
      charge_port_latch: "Engaged",
    },
    climate_state: {
      inside_temp: 19.44,
      outside_temp: 11.22,
      is_climate_on: false,
      driver_temp_setting: 20.5,
      passenger_temp_setting: 21.0,
      is_preconditioning: false,
      seat_heater_left: 0,
      seat_heater_right: 0,
    },
    vehicle_state: {
      locked: true,
      sentry_mode: true,
      odometer: 14231.78,
      car_version: "2026.8.7 9a8b7c6d",
      software_update: {
        status: "",
        version: "",
        download_perc: 0,
        install_perc: 0,
        expected_duration_sec: 0,
      },
      tpms_pressure_fl: 2.9,
      tpms_pressure_fr: 2.92,
      tpms_pressure_rl: 2.85,
      tpms_pressure_rr: 2.88,
      df: 0,
      dr: 0,
      pf: 0,
      pr: 0,
      fd_window: 0,
      fp_window: 0,
      rd_window: 0,
      rp_window: 0,
      ft: 0,
      rt: 0,
    },
    drive_state: {
      shift_state: "P",
      speed: 0,
      heading: 182,
      latitude: 51.5074,
      longitude: -0.1278,
    },
    ...overrides,
  };
}

{
  const normalized = normalizeVehicleData(sampleRawVehicleData(), { updatedAt: "2026-04-01T10:00:00.000Z" });
  assert.equal(normalized.vin, "5YJ3E1EA1NF000001");
  assert.equal(normalized.displayName, "Starship");
  assert.equal(normalized.model, "Model 3");
  assert.equal(normalized.modelCode, "m3");
  assert.equal(normalized.trim, "Long Range AWD");
  assert.equal(normalized.charge.batteryLevel, 78);
  assert.equal(normalized.charge.rangeMiles, 254.4);
  assert.equal(normalized.charge.pluggedIn, true);
  assert.equal(normalized.climate.insideTempC, 19.4);
  assert.equal(normalized.stateInfo.carVersion, "2026.8.7");
  assert.equal(normalized.stateInfo.locked, true);
  assert.equal(normalized.stateInfo.sentryMode, true);
  assert.equal(normalized.stateInfo.odometerMiles, 14231.8);
  // 2.9 bar * 14.5038 = 42.06102 -> 42.1 PSI
  assert.equal(normalized.stateInfo.tpms.fl, 42.1);
  assert.equal(normalized.stateInfo.tpms.fr, 42.4);
  assert.equal(normalized.stateInfo.tpms.rl, 41.3);
  assert.equal(normalized.stateInfo.tpms.rr, 41.8);
  assert.equal(normalized.stateInfo.doorsOpen, false);
  assert.equal(normalized.drive.shiftState, "P");
  assert.equal(normalized.drive.lat, 51.5074);
  assert.equal(normalized.drive.lng, -0.1278);
  assert.equal(normalized.hasImage, true);

  assert.equal(isUpdateAvailable(normalized.stateInfo.softwareUpdate), false);
  assert.equal(isUpdateAvailable({ status: "available", version: "2026.14.1" }), true);
  assert.equal(isUpdateAvailable({ status: "downloading", version: "2026.14.1" }), true);
  assert.equal(isUpdateAvailable({ status: "available", version: "" }), false);
  assert.equal(isUpdateAvailable({ status: "idle", version: "2026.14.1" }), false);

  // Release notes & Tesla Assisted Driving detection
  assert.equal(hasAssistedDriving([{ title: "Spotify Improvements", description: "Faster playback." }]), false);
  assert.equal(hasAssistedDriving([{ title: "Tesla Assisted Driving", description: "Now available in the UK." }]), true);
  assert.equal(hasAssistedDriving([{ title: "Navigation", description: "Includes Full Self-Driving (Supervised) routing." }]), true);

  const parsedHtmlNotes = parseNotATeslaAppNotes(`
    <h2>Tesla Assisted Driving</h2><p>Smooth lane guidance on motorways.</p>
    <h3>Apple Music Queue</h3><p>Manage your up-next queue directly.</p>
  `);
  assert.equal(parsedHtmlNotes.length, 2);
  assert.equal(parsedHtmlNotes[0].title, "Tesla Assisted Driving");

  // NotATeslaApp boilerplate headings must be filtered out
  const noisyHtmlNotes = parseNotATeslaAppNotes(`
    <h2>Update Stats</h2><p>5% of fleet.</p>
    <h3>Models</h3><p>Vehicle models receiving this update.</p>
    <h3>Hardware</h3><p>Hardware on vehicles receiving this update.</p>
    <h2>2026.44.25.4 Overview</h2><p>Summary of this release.</p>
    <h2>Undocumented Changes</h2>
    <h2>Santa Mode</h2><p>Festive holiday visuals and sounds.</p>
    <h3>XL Text Size</h3><p>Larger text option on the touchscreen.</p>
    <h3>Related Articles</h3><p>More Tesla news.</p>
    <h3>Comments</h3><p>Join the discussion.</p>
  `);
  assert.deepEqual(noisyHtmlNotes.map((n) => n.title), ["Santa Mode", "XL Text Size"]);

  // Same-branch point update detection & deduplication helpers
  assert.equal(sameReleaseBranch("2026.44.25.2", "2026.44.25.4"), true);
  assert.equal(sameReleaseBranch("2026.44.25.2 abc123", "2026.44.25.4 def456"), true);
  assert.equal(sameReleaseBranch("2026.44.1", "2026.44.2"), true);
  assert.equal(sameReleaseBranch("2026.44.25", "2026.44.25.4"), true);
  assert.equal(sameReleaseBranch("2026.44.25.2", "2026.44.25.2"), false);
  assert.equal(sameReleaseBranch("2026.44.25.2", "2027.2.1"), false);
  assert.equal(sameReleaseBranch("2026.44.25.2", "2026.44.26.1"), false);
  assert.equal(isLaterSameBranchUpdate("2026.44.25.4", "2026.44.25.2"), true);
  assert.equal(isLaterSameBranchUpdate("2026.44.25.2", "2026.44.25.4"), false);
  assert.equal(isLaterSameBranchUpdate("2026.44.25.4", "2026.44.25"), true);

  const holidayNotes = [
    { title: "Holiday Update", subtitle: "", description: "2026 Holiday Update." },
    { title: "Santa Mode", subtitle: "", description: "New Santa Mode." },
    { title: "Security Improvements", subtitle: "", description: "Security fixes." },
    { title: "Minor Updates", subtitle: "", description: "Small tweaks." },
  ];
  // Identical notes on same-branch point update collapse to "Minor fixes and improvements"
  const dedupedSame = deduplicatePointUpdateNotes({
    targetVersion: "2026.44.25.4",
    earlierVersion: "2026.44.25.2",
    notes: holidayNotes,
    earlierNotes: holidayNotes,
  });
  assert.deepEqual(dedupedSame.map((n) => n.title), ["Minor fixes and improvements"]);

  // First version on the branch keeps full notes
  const firstOnBranch = deduplicatePointUpdateNotes({
    targetVersion: "2026.44.25.2",
    earlierVersion: "2026.44.25.4",
    notes: holidayNotes,
    earlierNotes: holidayNotes,
  });
  assert.equal(firstOnBranch.length, holidayNotes.length);

  // Same-branch point update that adds a brand-new feature keeps only the new feature
  const dedupedWithNew = deduplicatePointUpdateNotes({
    targetVersion: "2026.44.25.5",
    earlierVersion: "2026.44.25.2",
    notes: [
      ...holidayNotes,
      { title: "Tesla Assisted Driving", subtitle: "", description: "Now available in the UK." },
    ],
    earlierNotes: holidayNotes,
  });
  assert.deepEqual(dedupedWithNew.map((n) => n.title), ["Tesla Assisted Driving"]);
  assert.equal(hasAssistedDriving(dedupedWithNew), true);

  // Different branch update keeps all notes
  const diffBranch = deduplicatePointUpdateNotes({
    targetVersion: "2027.2.1",
    earlierVersion: "2026.44.25.2",
    notes: holidayNotes,
    earlierNotes: holidayNotes,
  });
  assert.equal(diffBranch.length, holidayNotes.length);

  const updateVehicle = normalizeVehicleData(sampleRawVehicleData({
    vehicle_state: {
      ...sampleRawVehicleData().vehicle_state,
      software_update: { status: "available", version: "2026.14.1", download_perc: 100, install_perc: 0, expected_duration_sec: 1800 },
    },
  }));
  const assistedMsg = formatUpdateMessage(updateVehicle, parsedHtmlNotes);
  assert.ok(assistedMsg.startsWith("🚨 <b>TESLA ASSISTED DRIVING IN THIS UPDATE!</b>"));
  assert.ok(assistedMsg.includes("2026.14.1"));
  assert.ok(assistedMsg.includes("• <b>Tesla Assisted Driving</b>"));
  assert.ok(assistedMsg.includes("• <b>Apple Music Queue</b>"));

  const normalMsg = formatUpdateMessage(updateVehicle, [{ title: "Minor Fixes", description: "Stability improvements." }]);
  assert.ok(!normalMsg.includes("ASSISTED DRIVING"));
  assert.ok(normalMsg.includes("<b>New Update: <code>2026.14.1</code></b>"));
  assert.ok(normalMsg.includes("• <b>Minor Fixes</b>"));
}

// 3. Auth gating & API route tests -------------------------------------------

const env = {
  INVESTMENTS_ACCESS_KEY: "device-access",
  INVESTMENTS_REVEAL_KEY: "open-values",
  TESLA_CLIENT_ID: "tesla-client-id",
  TESLA_CLIENT_SECRET: "tesla-client-secret",
  TELEGRAM_BOT_TOKEN: "123456:telegram-test-token",
  TELEGRAM_CHAT_ID: "987654321",
  INVESTMENTS_DB: await createD1(),
};

// Seed a portfolio Tesla transfer setting to verify disconnect doesn't wipe it.
await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").bind("tesla_transfer_start", "2026-08-01").run();

async function callInvestments(path, { method = "GET", body, cookie, reveal } = {}) {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.10" });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return onRequest({
    request: new Request(`https://example.com/api/investments${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
    waitUntil() {},
  });
}

async function callTesla(path, { method = "GET", body, cookie, reveal } = {}) {
  const headers = new Headers({ "CF-Connecting-IP": "203.0.113.10" });
  if (body) headers.set("Content-Type", "application/json");
  if (cookie) headers.set("Cookie", cookie);
  if (reveal) headers.set("X-Investments-Reveal", reveal);
  return onTeslaRequest({
    request: new Request(`https://example.com/api/tesla${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
    waitUntil() {},
  });
}

// Obtain valid session cookie & reveal token via investments auth endpoints.
const sessionRes = await callInvestments("/session", { method: "POST", body: { key: env.INVESTMENTS_ACCESS_KEY } });
assert.equal(sessionRes.status, 200);
const cookie = sessionRes.headers.get("Set-Cookie").split(";", 1)[0];

const revealRes = await callInvestments("/reveal", { method: "POST", body: { password: env.INVESTMENTS_REVEAL_KEY }, cookie });
assert.equal(revealRes.status, 200);
const { token: reveal } = await revealRes.json();

// Auth gating checks
assert.equal((await callTesla("/status")).status, 401);
assert.equal((await callTesla("/status", { cookie })).status, 403);
const statusRes = await callTesla("/status", { cookie, reveal });
assert.equal(statusRes.status, 200);
const statusBody = await statusRes.json();
assert.deepEqual(statusBody.configured, { tesla: true, telegram: true, virtualKey: false });
assert.equal(statusBody.connected, false);
assert.equal(statusBody.vehicle, null);

// Image endpoint allows session cookie alone (no reveal header)
assert.equal((await callTesla("/image?view=front")).status, 401);
assert.equal((await callTesla("/image?view=front", { cookie })).status, 404);

// 4. OAuth flow, Telegram notifications, deduplication, and asleep handling --

const realFetch = globalThis.fetch;
const realNow = Date.now;
let nowMs = 1_775_000_000_000;
Date.now = () => nowMs;

const fetchCalls = [];
let mockVehicleState = "online";
let mockVehicleDataStatus = 200;
let mockSoftwareUpdate = {
  status: "available",
  version: "2026.14.1",
  download_perc: 0,
  install_perc: 0,
  expected_duration_sec: 2700,
};

globalThis.fetch = async (url, init = {}) => {
  const urlStr = String(url);
  fetchCalls.push({ url: urlStr, method: init.method || "GET", body: init.body });

  if (urlStr === "https://auth.tesla.com/oauth2/v3/token") {
    return new Response(JSON.stringify({
      access_token: "mock-access-token",
      refresh_token: "mock-refresh-token",
      expires_in: 28800,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (urlStr.endsWith("/api/1/users/region")) {
    return new Response(JSON.stringify({
      response: { region: "eu", fleet_api_base_url: "https://fleet-api.prd.eu.vn.cloud.tesla.com" },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (urlStr.endsWith("/api/1/partner_accounts")) {
    return new Response(JSON.stringify({ response: { domain: "example.com" } }), { status: 200 });
  }
  if (urlStr.endsWith("/api/1/vehicles")) {
    return new Response(JSON.stringify({
      response: [{ vin: "5YJ3E1EA1NF000001", display_name: "Starship", state: mockVehicleState }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (urlStr.includes("/api/1/vehicles/5YJ3E1EA1NF000001/vehicle_data")) {
    if (mockVehicleDataStatus !== 200) {
      return new Response(JSON.stringify({ error: "vehicle unavailable" }), { status: mockVehicleDataStatus });
    }
    const raw = sampleRawVehicleData();
    raw.vehicle_state.software_update = { ...mockSoftwareUpdate };
    return new Response(JSON.stringify({ response: raw }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (urlStr.startsWith("https://api.telegram.org/bot")) {
    return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (urlStr.startsWith("https://static-assets.tesla.com/v1/compositor/")) {
    return new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { "Content-Type": "image/png" },
    });
  }
  throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
};

try {
  // Start OAuth and verify callback rejects tampered state
  const startRes = await callTesla("/auth/start", { method: "POST", cookie, reveal });
  assert.equal(startRes.status, 200);
  const { url: authUrl } = await startRes.json();
  const parsedAuth = new URL(authUrl);
  assert.equal(parsedAuth.origin + parsedAuth.pathname, "https://auth.tesla.com/oauth2/v3/authorize");
  assert.ok(parsedAuth.searchParams.get("scope").includes("vehicle_cmds"));
  assert.ok(parsedAuth.searchParams.get("scope").includes("vehicle_location"));
  assert.equal(parsedAuth.searchParams.get("prompt_missing_scopes"), "true");
  const validState = parsedAuth.searchParams.get("state");
  assert.ok(validState);

  const badCb = await callTesla(`/callback?code=abc&state=${encodeURIComponent(`${validState}x`)}`);
  assert.equal(badCb.status, 302);
  assert.ok(badCb.headers.get("Location").endsWith("/tesla/#error=invalid_state"));

  // Valid OAuth callback connects account, registers partner, fetches vehicle, and notifies Telegram once
  const goodCb = await callTesla(`/callback?code=auth-code-1&state=${encodeURIComponent(validState)}`);
  assert.equal(goodCb.status, 302);
  assert.ok(goodCb.headers.get("Location").endsWith("/tesla/#connected"));

  const telegramCallsAfterConnect = fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/"));
  assert.equal(telegramCallsAfterConnect.length, 1, "initial connect detects available update and notifies Telegram");
  const sentPayload1 = JSON.parse(telegramCallsAfterConnect[0].body);
  assert.equal(sentPayload1.chat_id, env.TELEGRAM_CHAT_ID);
  assert.ok(sentPayload1.text.includes("2026.14.1"));
  assert.ok(!sentPayload1.text.includes("Starship"));

  // Verify GET /api/investments does NOT leak Tesla tokens while keeping tesla_transfer_start
  const portfolioRes = await callInvestments("", { cookie, reveal });
  assert.equal(portfolioRes.status, 200);
  const portfolioBody = await portfolioRes.json();
  assert.equal(portfolioBody.settings.tesla_transfer_start, "2026-08-01");
  assert.equal(portfolioBody.settings.tesla_access_token, undefined);
  assert.equal(portfolioBody.settings.tesla_refresh_token, undefined);

  // Image endpoint now streams compositor PNG with session cookie only
  const imgRes = await callTesla("/image?view=side", { cookie });
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get("Content-Type"), "image/png");
  assert.equal(imgRes.headers.get("Cache-Control"), "private, max-age=86400");

  // Cron rate-limit check: immediate second call is skipped
  const skippedCron = await checkTeslaUpdates(env);
  assert.equal(skippedCron.skipped, "rate_limited");

  // Advance 16 minutes: same software version does NOT re-send Telegram alert
  nowMs += 16 * 60 * 1000;
  const dedupCron = await checkTeslaUpdates(env);
  assert.equal(dedupCron.status, "ok");
  assert.equal(dedupCron.notified, false);
  assert.equal(fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/")).length, 1);

  // Advance 16 minutes with NEW software version: DOES send Telegram alert
  nowMs += 16 * 60 * 1000;
  mockSoftwareUpdate = {
    status: "downloading",
    version: "2026.20.1",
    download_perc: 40,
    install_perc: 0,
    expected_duration_sec: 1800,
  };
  const newVerCron = await checkTeslaUpdates(env);
  assert.equal(newVerCron.status, "ok");
  assert.equal(newVerCron.notified, true);
  const telegramCallsAfterNew = fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/"));
  assert.equal(telegramCallsAfterNew.length, 2);
  assert.ok(JSON.parse(telegramCallsAfterNew[1].body).text.includes("2026.20.1"));

  // Asleep vehicle returns cached snapshot without calling vehicle_data or waking
  mockVehicleState = "asleep";
  const dataCallsBeforeAsleep = fetchCalls.filter((c) => c.url.includes("/vehicle_data")).length;
  const asleepRes = await callTesla("/vehicle?refresh=1", { cookie, reveal });
  assert.equal(asleepRes.status, 200);
  const asleepBody = await asleepRes.json();
  assert.equal(asleepBody.asleep, true);
  assert.equal(asleepBody.stale, true);
  assert.equal(asleepBody.vehicle.vin, "5YJ3E1EA1NF000001");
  assert.equal(asleepBody.vehicle.charge.batteryLevel, 78);
  assert.equal(asleepBody.updateHistory.length, 2);
  assert.equal(asleepBody.updateHistory[0].version, "2026.20.1");
  assert.equal(
    fetchCalls.filter((c) => c.url.includes("/vehicle_data")).length,
    dataCallsBeforeAsleep,
    "must not call vehicle_data when vehicle is asleep",
  );
  assert.equal(
    fetchCalls.filter((c) => c.url.includes("wake_up")).length,
    0,
    "must never call wake_up",
  );

  // 408 mid-poll also returns cached snapshot with asleep: true, stale: true
  mockVehicleState = "online";
  mockVehicleDataStatus = 408;
  const timeoutRes = await callTesla("/vehicle?refresh=1", { cookie, reveal });
  assert.equal(timeoutRes.status, 200);
  const timeoutBody = await timeoutRes.json();
  assert.equal(timeoutBody.asleep, true);
  assert.equal(timeoutBody.stale, true);
  assert.equal(timeoutBody.vehicle.vin, "5YJ3E1EA1NF000001");

  // Manual POST /api/tesla/wake calls wake_up and returns waking state
  const wakeCallsBefore = fetchCalls.filter((c) => c.url.includes("/wake_up")).length;
  const realFetchPrev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const str = String(url);
    if (str.includes("/wake_up")) {
      fetchCalls.push({ url: str, method: init.method || "GET", body: init.body });
      return new Response(JSON.stringify({ response: { vin: "5YJ3E1EA1NF000001", state: "asleep" } }), { status: 200 });
    }
    return realFetchPrev(url, init);
  };
  const wakeRes = await callTesla("/wake", { method: "POST", cookie, reveal });
  assert.equal(wakeRes.status, 200);
  const wakeBody = await wakeRes.json();
  assert.equal(wakeBody.ok, true);
  assert.equal(wakeBody.waking, true);
  assert.equal(fetchCalls.filter((c) => c.url.includes("/wake_up")).length, wakeCallsBefore + 1);
  globalThis.fetch = realFetchPrev;

  // Test Telegram endpoint
  const testTgRes = await callTesla("/test-telegram", { method: "POST", cookie, reveal });
  assert.equal(testTgRes.status, 200);
  assert.equal(fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/")).length, 3);

  // 5. Vehicle Command Protocol (VCP) & Software Update controls ------------
  {
    // Pure protobuf & TLV checks
    assert.deepEqual([...encodeScheduleUpdateAction(0)], [0x12, 0x03, 0xea, 0x01, 0x00]);
    assert.deepEqual([...encodeScheduleUpdateAction(120)], [0x12, 0x05, 0xea, 0x01, 0x02, 0x08, 0x78]);
    assert.deepEqual([...encodeCancelUpdateAction()], [0x12, 0x03, 0xca, 0x01, 0x00]);
    // Matches Tesla protocol.md official HvacAutoAction example: 120452020801
    assert.deepEqual([...encodeClimatePowerAction(true)], [0x12, 0x04, 0x52, 0x02, 0x08, 0x01]);
    assert.deepEqual([...encodeClimatePowerAction(false)], [0x12, 0x02, 0x52, 0x00]);
    // HvacTemperatureAdjustmentAction (14): driver_temp_celsius (6) & passenger_temp_celsius (7) as IEEE 754 float32 LE
    const f215 = Buffer.alloc(4);
    f215.writeFloatLE(21.5, 0);
    assert.deepEqual(
      [...encodeClimateTempAction(21.5)],
      [0x12, 0x0c, 0x72, 0x0a, 0x35, ...f215, 0x3d, ...f215],
    );

    const epochBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const tlvBytes = buildMetadataTlv({
      vin: "5YJ3E1EA1NF000001",
      epoch: epochBytes,
      expiresAt: 1030,
      counter: 42,
    });
    // TAG_SIGNATURE_TYPE(0)=[8], TAG_DOMAIN(1)=[3], ..., TAG_END(0xff)
    assert.deepEqual([...tlvBytes.slice(0, 6)], [0x00, 0x01, 0x08, 0x01, 0x01, 0x03]);
    assert.equal(tlvBytes[tlvBytes.length - 1], 0xff);

    // Generate fresh P-256 client keypair (PKCS#8 PEM) and simulated vehicle keypair
    const clientPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", clientPair.privateKey));
    const clientPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString("base64")}\n-----END PRIVATE KEY-----`;
    const vehiclePair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const vehiclePubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", vehiclePair.publicKey));
    assert.equal(vehiclePubRaw.length, 65);

    // Helper to encode protobuf fields for the simulated vehicle's SessionInfo reply
    const pbVarint = (n) => {
      const out = [];
      let v = BigInt(n);
      do {
        let b = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) b |= 0x80;
        out.push(b);
      } while (v > 0n);
      return Uint8Array.from(out);
    };
    const pbBytes = (num, bytes) => Buffer.concat([Buffer.from(pbVarint((num << 3) | 2)), Buffer.from(pbVarint(bytes.length)), Buffer.from(bytes)]);
    const pbFixed32 = (num, val) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(val >>> 0, 0);
      return Buffer.concat([Buffer.from(pbVarint((num << 3) | 5)), b]);
    };
    const pbInt = (num, val) => Buffer.concat([Buffer.from(pbVarint((num << 3) | 0)), Buffer.from(pbVarint(val))]);

    const sessionInfoPayload = Buffer.concat([
      pbInt(1, 41), // counter
      pbBytes(2, vehiclePubRaw), // publicKey
      pbBytes(3, epochBytes), // epoch
      pbFixed32(4, 1000), // clock_time
      pbInt(5, 0), // status = OK
    ]);
    const parsedInfo = parseSessionInfo(new Uint8Array(sessionInfoPayload));
    assert.equal(parsedInfo.counter, 41);
    assert.equal(parsedInfo.clockTime, 1000);
    assert.equal(parsedInfo.status, 0);
    assert.equal(parsedInfo.publicKey.length, 65);

    // Without TESLA_PRIVATE_KEY -> 503
    assert.equal((await callTesla("/software/schedule", { method: "POST", body: { offsetSec: 0 }, cookie, reveal })).status, 503);

    env.TESLA_PRIVATE_KEY = clientPem;
    const statusWithKey = await (await callTesla("/status", { cookie, reveal })).json();
    assert.equal(statusWithKey.configured.virtualKey, true);

    // Invalid offsetSec -> 400
    assert.equal((await callTesla("/software/schedule", { method: "POST", body: { offsetSec: -5 }, cookie, reveal })).status, 400);
    assert.equal((await callTesla("/software/schedule", { method: "POST", body: { offsetSec: 999999 }, cookie, reveal })).status, 400);

    // Mock signed_command endpoint with full vehicle-side ECDH + HMAC-SHA256 verification
    mockVehicleDataStatus = 200;
    let signedCallIndex = 0;
    const verifiedActions = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const str = String(url);
      if (str.includes("/api/1/vehicles/5YJ3E1EA1NF000001/signed_command")) {
        const { routable_message: b64 } = JSON.parse(init.body);
        const rawMsg = Buffer.from(b64, "base64");
        signedCallIndex += 1;
        if (signedCallIndex % 2 === 1) {
          // Handshake: return RoutableMessage with session_info (field 15)
          const reply = pbBytes(15, sessionInfoPayload);
          return new Response(JSON.stringify({ response: reply.toString("base64") }), { status: 200 });
        }
        // Signed command: verify client's HMAC tag using vehicle's private key
        const clientPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", clientPair.publicKey));
        const clientPubKey = await crypto.subtle.importKey("raw", clientPubRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
        const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: clientPubKey }, vehiclePair.privateKey, 256);
        const kBytes = new Uint8Array(await crypto.subtle.digest("SHA-1", shared)).slice(0, 16);
        const kKey = await crypto.subtle.importKey("raw", kBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const cmdKeyBytes = await crypto.subtle.sign("HMAC", kKey, new TextEncoder().encode("authenticated command"));
        const cmdKey = await crypto.subtle.importKey("raw", cmdKeyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

        const expectedByCall = {
          2: { action: encodeScheduleUpdateAction(120), name: "schedule" },
          4: { action: encodeCancelUpdateAction(), name: "cancel" },
          6: { action: encodeClimatePowerAction(true), name: "climate_power" },
          8: { action: encodeClimateTempAction(21.5), name: "climate_temp" },
        };
        const expected = expectedByCall[signedCallIndex];
        assert.ok(expected, `unexpected signedCallIndex ${signedCallIndex}`);
        const expectedTlv = buildMetadataTlv({
          vin: "5YJ3E1EA1NF000001",
          epoch: epochBytes,
          expiresAt: 1030,
          counter: 42,
        });
        const expectedTag = Buffer.from(
          await crypto.subtle.sign("HMAC", cmdKey, Buffer.concat([Buffer.from(expectedTlv), Buffer.from(expected.action)])),
        );
        assert.ok(rawMsg.includes(Buffer.from(expected.action)), "signed RoutableMessage must contain expected CarServer.Action");
        assert.ok(rawMsg.includes(expectedTag), "signed RoutableMessage must contain valid vehicle-verifiable HMAC-SHA256 tag");
        verifiedActions.push(expected.name);

        // Reply with CarServer.Response { actionStatus { result: OPERATIONSTATUS_OK (0) } }
        const carResp = pbBytes(1, pbInt(1, 0));
        const reply = pbBytes(10, carResp);
        return new Response(JSON.stringify({ response: reply.toString("base64") }), { status: 200 });
      }
      return prevFetch(url, init);
    };

    const schedRes = await callTesla("/software/schedule", { method: "POST", body: { offsetSec: 120 }, cookie, reveal });
    assert.equal(schedRes.status, 200);
    const schedBody = await schedRes.json();
    assert.equal(schedBody.ok, true);
    assert.equal(schedBody.vehicle.vin, "5YJ3E1EA1NF000001");

    const cancelRes = await callTesla("/software/cancel", { method: "POST", cookie, reveal });
    assert.equal(cancelRes.status, 200);
    const cancelBody = await cancelRes.json();
    assert.equal(cancelBody.ok, true);

    // Climate power & temp validation
    assert.equal((await callTesla("/climate/power", { method: "POST", body: { on: "yes" }, cookie, reveal })).status, 400);
    assert.equal((await callTesla("/climate/temp", { method: "POST", body: { tempC: 10 }, cookie, reveal })).status, 400);
    assert.equal((await callTesla("/climate/temp", { method: "POST", body: { tempC: 30 }, cookie, reveal })).status, 400);

    const climatePowerRes = await callTesla("/climate/power", { method: "POST", body: { on: true }, cookie, reveal });
    assert.equal(climatePowerRes.status, 200);
    assert.equal((await climatePowerRes.json()).ok, true);

    // 21.3 rounds to nearest 0.5 -> 21.5
    const climateTempRes = await callTesla("/climate/temp", { method: "POST", body: { tempC: 21.3 }, cookie, reveal });
    assert.equal(climateTempRes.status, 200);
    assert.equal((await climateTempRes.json()).ok, true);

    assert.deepEqual(verifiedActions, ["schedule", "cancel", "climate_power", "climate_temp"]);
    globalThis.fetch = prevFetch;
    delete env.TESLA_PRIVATE_KEY;
  }

  // 6. Location, Journey Tracking, Hotspots, Mileage & Map Tile Proxy -------
  {
    const vin = "5YJ3E1EA1NF000001";
    const mkPoint = ({ at, lat, lng, odo, batt, shift, fsd, reset }) => ({
      vin,
      state: "online",
      updatedAt: at,
      charge: { batteryLevel: batt },
      stateInfo: { odometerMiles: odo },
      drive: { shiftState: shift, speedMph: shift === "D" ? 35 : 0, heading: 90, lat, lng },
      ...(fsd !== undefined || reset !== undefined
        ? { drivingCounters: { SelfDrivingMilesSinceReset: fsd, MilesSinceReset: reset } }
        : {}),
    });

    // Clear any position inserted during earlier OAuth connect test so counts are deterministic
    await env.INVESTMENTS_DB.prepare("DELETE FROM tesla_positions").run();
    await env.INVESTMENTS_DB.prepare("DELETE FROM tesla_drives").run();

    // Start parked at Home
    const r1 = await recordPositionAndDrive(env, mkPoint({
      at: "2026-04-01T08:00:00.000Z", lat: 51.5000, lng: -0.1000, odo: 14200.0, batt: 80, shift: "P", fsd: 100.0, reset: 200.0,
    }));
    assert.equal(r1.recorded, true);
    assert.equal(r1.driveRecorded, false);

    // Duplicate parked reading at same spot (< 100m, < 0.2 mi, same shift) is deduplicated
    const rDup = await recordPositionAndDrive(env, mkPoint({
      at: "2026-04-01T08:05:00.000Z", lat: 51.5001, lng: -0.1001, odo: 14200.0, batt: 80, shift: "P", fsd: 100.0, reset: 200.0,
    }));
    assert.equal(rDup.recorded, false);

    // Mid-drive telemetry point
    const rMid = await recordPositionAndDrive(env, mkPoint({
      at: "2026-04-01T08:15:00.000Z", lat: 51.5500, lng: -0.1500, odo: 14206.5, batt: 78, shift: "D", fsd: 105.0, reset: 206.5,
    }));
    assert.equal(rMid.recorded, true);
    assert.equal(rMid.driveRecorded, false);

    // Arrive & park at Office (12.4 mi drive, 4% battery used, 9.3 FSD mi = 75%)
    const rEnd1 = await recordPositionAndDrive(env, mkPoint({
      at: "2026-04-01T08:30:00.000Z", lat: 51.6000, lng: -0.2000, odo: 14212.4, batt: 76, shift: "P", fsd: 109.3, reset: 212.4,
    }));
    assert.equal(rEnd1.recorded, true);
    assert.equal(rEnd1.driveRecorded, true);

    // Second drive later that day with mid-drive FSD counter reset (endFsd 2.0 < startFsd 109.3 -> null FSD)
    await recordPositionAndDrive(env, mkPoint({
      at: "2026-04-01T17:00:00.000Z", lat: 51.5000, lng: -0.1000, odo: 14224.8, batt: 72, shift: "P", fsd: 2.0, reset: 12.4,
    }));
    // Third drive next day back to Office (12.4 mi, 6.2 FSD mi = 50%)
    await recordPositionAndDrive(env, mkPoint({
      at: "2026-04-02T08:30:00.000Z", lat: 51.6001, lng: -0.2001, odo: 14237.2, batt: 68, shift: "P", fsd: 8.2, reset: 24.8,
    }));

    // Auth checks on /api/tesla/trips
    assert.equal((await callTesla("/trips")).status, 401);
    assert.equal((await callTesla("/trips", { cookie })).status, 403);

    const tripsRes = await callTesla("/trips", { cookie, reveal });
    assert.equal(tripsRes.status, 200);
    const trips = await tripsRes.json();

    assert.ok(trips.current && Number.isFinite(trips.current.lat));
    assert.equal(trips.recentDrives.length, 3);
    assert.equal(trips.recentDrives[0].distanceMiles, 12.4);
    assert.equal(trips.recentDrives[0].batteryUsed, 4);
    assert.equal(trips.recentDrives[0].startBattery, 72);
    assert.equal(trips.recentDrives[0].endBattery, 68);
    assert.equal(trips.recentDrives[0].startOdometer, 14224.8);
    assert.equal(trips.recentDrives[0].endOdometer, 14237.2);
    assert.equal(trips.recentDrives[0].fsdMiles, 6.2);
    assert.equal(trips.recentDrives[0].manualMiles, 6.2);
    assert.equal(trips.recentDrives[0].fsdPercent, 50);
    // Drive 2 had a mid-drive counter reset (endFsd < startFsd) -> null FSD fields
    assert.equal(trips.recentDrives[1].fsdMiles, null);
    assert.equal(trips.recentDrives[1].manualMiles, null);
    assert.equal(trips.recentDrives[1].fsdPercent, null);
    // Drive 1 had 9.3 FSD miles out of 12.4 -> 75%
    assert.equal(trips.recentDrives[2].fsdMiles, 9.3);
    assert.equal(trips.recentDrives[2].manualMiles, 3.1);
    assert.equal(trips.recentDrives[2].fsdPercent, 75);
    assert.equal(trips.yearlyMileage.length, 1);
    assert.equal(trips.yearlyMileage[0].year, 2026);
    assert.equal(trips.yearlyMileage[0].miles, 37.2);
    assert.equal(trips.yearlyMileage[0].drives, 3);
    assert.equal(trips.monthlyMileage[0].month, "2026-04");
    assert.equal(trips.monthlyMileage[0].miles, 37.2);
    // Office hotspot has 2 visits, Home has 1
    assert.equal(trips.hotspots[0].visits, 2);
    assert.equal(trips.summary.totalDrives, 3);
    assert.equal(trips.summary.totalTrackedMiles, 37.2);
    assert.equal(trips.summary.avgDriveMiles, 12.4);
    assert.equal(trips.summary.longestDriveMiles, 12.4);

    // Trip detail endpoint: GET /api/tesla/trips/:id
    // Configure named places & chargers to verify startPlace/endPlace matching
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
      .bind("tesla_named_places", JSON.stringify([{ name: "Home", lat: 51.5005, lng: -0.1002, kind: "home" }]))
      .run();
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
      .bind("tesla_named_chargers", JSON.stringify([{ name: "Office Charger", lat: 51.6003, lng: -0.2002, kind: "ac" }]))
      .run();

    // First drive (chronologically) is trips.recentDrives[2]: 08:15 -> 08:30 (15 min), 12.4 mi, mid-drive speed 35 mph
    const firstDrive = trips.recentDrives[2];
    assert.equal((await callTesla(`/trips/${firstDrive.id}`)).status, 401);
    assert.equal((await callTesla(`/trips/${firstDrive.id}`, { cookie })).status, 403);

    const detailRes = await callTesla(`/trips/${firstDrive.id}`, { cookie, reveal });
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.id, firstDrive.id);
    assert.equal(detail.vin, undefined, "trip detail must never return vin");
    assert.equal(detail.startedAt, "2026-04-01T08:15:00.000Z");
    assert.equal(detail.endedAt, "2026-04-01T08:30:00.000Z");
    assert.equal(detail.durationMinutes, 15);
    assert.equal(detail.distanceMiles, 12.4);
    assert.equal(detail.startLat, 51.5);
    assert.equal(detail.startLng, -0.1);
    assert.equal(detail.endLat, 51.6);
    assert.equal(detail.endLng, -0.2);
    assert.equal(detail.startBattery, 80);
    assert.equal(detail.endBattery, 76);
    assert.equal(detail.batteryUsed, 4);
    assert.equal(detail.startOdometer, 14200);
    assert.equal(detail.endOdometer, 14212.4);
    assert.equal(detail.avgSpeedMph, 49.6);
    assert.equal(detail.maxSpeedMph, 35);
    assert.equal(detail.fsdMiles, 9.3);
    assert.equal(detail.manualMiles, 3.1);
    assert.equal(detail.fsdPercent, 75);
    assert.equal(detail.startPlace, "Home");
    assert.equal(detail.endPlace, "Office Charger");

    // Counter reset drive detail also returns null for FSD fields
    const resetDetail = await (await callTesla(`/trips/${trips.recentDrives[1].id}`, { cookie, reveal })).json();
    assert.equal(resetDetail.fsdMiles, null);
    assert.equal(resetDetail.manualMiles, null);
    assert.equal(resetDetail.fsdPercent, null);
    assert.deepEqual(detail.route, [
      [51.5, -0.1],
      [51.55, -0.15],
      [51.6, -0.2],
    ]);

    // Fallback route when there are no intermediate tesla_positions for a drive
    await env.INVESTMENTS_DB.prepare(
      `INSERT INTO tesla_drives (vin, started_at, ended_at, start_lat, start_lng, end_lat, end_lng, start_odometer, end_odometer, distance_miles, start_battery, end_battery)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      vin,
      "2026-03-10T10:00:00.000Z",
      "2026-03-10T10:20:00.000Z",
      51.40001, -0.30001,
      51.45002, -0.35002,
      14100.0, 14108.0, 8.0, 65, 62,
    ).run();
    const { id: noPosId } = await env.INVESTMENTS_DB.prepare(
      "SELECT id FROM tesla_drives WHERE vin = ? AND started_at = ?",
    ).bind(vin, "2026-03-10T10:00:00.000Z").first();
    const noPosRes = await callTesla(`/trips/${noPosId}`, { cookie, reveal });
    assert.equal(noPosRes.status, 200);
    const noPosDetail = await noPosRes.json();
    assert.deepEqual(noPosDetail.route, [
      [51.40001, -0.30001],
      [51.45002, -0.35002],
    ]);
    assert.equal(noPosDetail.maxSpeedMph, null);
    assert.equal(noPosDetail.startPlace, null);
    assert.equal(noPosDetail.endPlace, null);

    // 404 for missing trip ID or trip belonging to a different VIN
    assert.equal((await callTesla("/trips/999999", { cookie, reveal })).status, 404);
    await env.INVESTMENTS_DB.prepare(
      `INSERT INTO tesla_drives (vin, started_at, ended_at, start_lat, start_lng, end_lat, end_lng, start_odometer, end_odometer, distance_miles, start_battery, end_battery)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "OTHERVIN123456789",
      "2026-03-11T10:00:00.000Z",
      "2026-03-11T10:15:00.000Z",
      51.4, -0.3, 51.45, -0.35, 100.0, 105.0, 5.0, 50, 48,
    ).run();
    const { id: otherVinId } = await env.INVESTMENTS_DB.prepare(
      "SELECT id FROM tesla_drives WHERE vin = ? AND started_at = ?",
    ).bind("OTHERVIN123456789", "2026-03-11T10:00:00.000Z").first();
    assert.equal((await callTesla(`/trips/${otherVinId}`, { cookie, reveal })).status, 404);

    // Clean up extra test drives & named place settings so later tests stay clean
    await env.INVESTMENTS_DB.prepare("DELETE FROM tesla_drives WHERE id IN (?, ?)").bind(noPosId, otherVinId).run();
    await env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key IN ('tesla_named_places', 'tesla_named_chargers')").run();

    // Map tile proxy auth & validation
    assert.equal((await callTesla("/tile/dark/10/511/340.png")).status, 401);
    assert.equal((await callTesla("/tile/sepia/10/511/340.png", { cookie })).status, 400);
    assert.equal((await callTesla("/tile/dark/19/0/0.png", { cookie })).status, 400);
    assert.equal((await callTesla("/tile/dark/2/4/0.png", { cookie })).status, 400);

    const prevFetchTile = globalThis.fetch;
    const requestedTiles = [];
    globalThis.fetch = async (url, init = {}) => {
      const str = String(url);
      if (str.startsWith("https://server.arcgisonline.com/")) {
        requestedTiles.push(str);
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      return prevFetchTile(url, init);
    };
    const tileRes = await callTesla("/tile/dark/10/511/340.png", { cookie });
    assert.equal(tileRes.status, 200);
    assert.equal(tileRes.headers.get("Content-Type"), "image/png");
    assert.equal(tileRes.headers.get("Cache-Control"), "private, max-age=604800");
    assert.equal(requestedTiles[0], "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/10/340/511");
    globalThis.fetch = prevFetchTile;
  }

  // 7. Fleet Telemetry webhook ingest & smart cron backoff ------------------
  {
    const postTelemetry = (body, authHeader) => {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (authHeader) headers.set("Authorization", authHeader);
      return onTeslaRequest({
        request: new Request("https://example.com/api/tesla/telemetry", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        env,
        waitUntil() {},
      });
    };

    // Without TESLA_TELEMETRY_SECRET -> 503
    assert.equal((await postTelemetry({ vin: "5YJ3E1EA1NF000001", data: [] })).status, 503);

    env.TESLA_TELEMETRY_SECRET = "telemetry-super-secret";
    // Missing or wrong bearer token -> 401
    assert.equal((await postTelemetry({ vin: "5YJ3E1EA1NF000001", data: [] })).status, 401);
    assert.equal((await postTelemetry({ vin: "5YJ3E1EA1NF000001", data: [] }, "Bearer wrong")).status, 401);

    // Valid telemetry batch: merges battery, range, location, odometer, gear, and software update
    const tgCountBefore = fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/")).length;
    const telemRes = await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:00:00.000Z",
      data: [
        { key: "BatteryLevel", value: { doubleValue: 82.4 } },
        { key: "RatedRange", value: { doubleValue: 264.0 } },
        { key: "Odometer", value: { doubleValue: 14250.0 } },
        { key: "Location", value: { locationValue: { latitude: 51.5123, longitude: -0.1199 } } },
        { key: "Gear", value: { shiftStateValue: "ShiftStateP" } },
        { key: "TpmsPressureFl", value: { doubleValue: 2.9 } },
        { key: "SoftwareUpdateStatus", value: { stringValue: "Available" } },
        { key: "SoftwareUpdateVersion", value: { stringValue: "2026.26.1" } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    assert.equal(telemRes.status, 200);
    const telemBody = await telemRes.json();
    assert.equal(telemBody.ok, true);
    assert.equal(telemBody.applied, 8);

    // Cached vehicle reflects merged telemetry signals (including computed fullRangeMiles)
    const cachedAfterTelem = await (await callTesla("/vehicle", { cookie, reveal })).json();
    assert.equal(cachedAfterTelem.vehicle.charge.batteryLevel, 82);
    assert.equal(cachedAfterTelem.vehicle.charge.rangeMiles, 264);
    assert.equal(cachedAfterTelem.vehicle.charge.fullRangeMiles, 320.4);
    assert.equal(cachedAfterTelem.vehicle.stateInfo.odometerMiles, 14250);
    assert.equal(cachedAfterTelem.vehicle.drive.lat, 51.5123);
    assert.equal(cachedAfterTelem.vehicle.drive.lng, -0.1199);
    assert.equal(cachedAfterTelem.vehicle.stateInfo.tpms.fl, 42.1);
    assert.equal(cachedAfterTelem.vehicle.stateInfo.softwareUpdate.version, "2026.26.1");
    assert.equal(cachedAfterTelem.vehicle.stateInfo.softwareUpdate.status, "available");

    // A record that arrives late never puts the car back where it was, or in another gear
    const streamed = (createdAt, ...data) => postTelemetry({ vin: "5YJ3E1EA1NF000001", createdAt, data }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    const place = (latitude, longitude) => ({ key: "Location", value: { locationValue: { latitude, longitude } } });
    const held = async () => (await (await callTesla("/vehicle", { cookie, reveal })).json()).vehicle;
    assert.equal((await (await streamed("2026-04-03T11:58:00.000Z", place(51.4, -0.2), { key: "Gear", value: { shiftStateValue: "ShiftStateD" } })).json()).applied, 0);
    assert.equal((await held()).drive.lat, 51.5123);
    assert.equal((await held()).drive.shiftState, "P");

    // Records arriving together are all kept
    await Promise.all([
      streamed("2026-04-03T12:00:01.000Z", place(51.5124, -0.12)),
      streamed("2026-04-03T12:00:01.000Z", { key: "InsideTemp", value: { doubleValue: 19.5 } }),
      streamed("2026-04-03T12:00:01.500Z", { key: "TpmsPressureFr", value: { doubleValue: 2.8 } }),
      streamed("2026-04-03T12:00:02.000Z", { key: "OutsideTemp", value: { doubleValue: 7.5 } }),
    ]);
    const together = await held();
    assert.equal(together.drive.lat, 51.5124);
    assert.equal(together.climate.insideTempC, 19.5);
    assert.equal(together.climate.outsideTempC, 7.5);
    assert.equal(together.stateInfo.tpms.fr, 40.6);

    // Real-packet audit edge cases: DetailedChargeState, AC+DC power, HvacPower, GpsHeading, Soc vs BatteryLevel, invalid Gear/Speed, blank update version
    const auditRes = await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:05:00.000Z",
      data: [
        { key: "BatteryLevel", value: { doubleValue: 59.33 } },
        { key: "Soc", value: { doubleValue: 57.1 } },
        { key: "RatedRange", value: { doubleValue: 148.5 } },
        { key: "DetailedChargeState", value: "DetailedChargeStateCharging" },
        { key: "ACChargingPower", value: { doubleValue: 7.4 } },
        { key: "DCChargingPower", value: { doubleValue: 0 } },
        { key: "HvacPower", value: "HvacPowerStateOn" },
        { key: "GpsHeading", value: { doubleValue: 182.4 } },
        { key: "SoftwareUpdateVersion", value: { stringValue: " " } },
        { key: "SoftwareUpdateInstallationPercentComplete", value: { intValue: 1 } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    assert.equal(auditRes.status, 200);
    const afterAudit = await held();
    assert.equal(afterAudit.charge.batteryLevel, 59);
    assert.equal(afterAudit.charge.usableBatteryLevel, 57);
    assert.equal(afterAudit.charge.coldLockedPct, 2);
    assert.equal(afterAudit.charge.chargingState, "Charging");
    assert.equal(afterAudit.charge.pluggedIn, true);
    assert.equal(afterAudit.charge.chargerPowerKw, 7.4);
    assert.equal(afterAudit.climate.isClimateOn, true);
    assert.equal(afterAudit.drive.heading, 182);
    assert.equal(afterAudit.stateInfo.softwareUpdate.version, "");
    assert.equal(afterAudit.stateInfo.softwareUpdate.status, "");
    assert.equal(afterAudit.stateInfo.softwareUpdate.installPerc, 0);

    // Disconnecting clears fast-charger flags; invalid Gear/Speed unstick Driving state; connectivity DISCONNECTED accepted
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:06:00.000Z",
      data: [
        { key: "DetailedChargeState", value: "DetailedChargeStateDisconnected" },
        { key: "HvacPower", value: "HvacPowerStateOff" },
        { key: "Gear", value: { invalid: true } },
        { key: "VehicleSpeed", value: { invalid: true } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    const afterStop = await held();
    assert.equal(afterStop.charge.pluggedIn, false);
    assert.equal(afterStop.charge.fastChargerPresent, false);
    assert.equal(afterStop.climate.isClimateOn, false);
    assert.equal(afterStop.drive.shiftState, "P");
    assert.equal(afterStop.drive.speedMph, null);

    const discRes = await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      connectivity: "DISCONNECTED",
      createdAt: "2026-04-03T12:10:00.000Z",
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    assert.equal(discRes.status, 200);
    assert.equal((await discRes.json()).connectivity, "DISCONNECTED");

    // Re-connect clears disconnected flag so the 6h fallback test below runs normally
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      connectivity: "CONNECTED",
      createdAt: "2026-04-03T12:10:05.000Z",
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);

    // The map's "Here …" is when the car was placed, not when anything else last came in
    const placed = await (await callTesla("/trips", { cookie, reveal })).json();
    assert.equal(placed.current.lat, 51.5124);
    assert.equal(placed.current.updatedAt, "2026-04-03T12:00:01.000Z");

    // Streamed software update triggered a Telegram alert
    const tgCountAfter = fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/")).length;
    assert.equal(tgCountAfter, tgCountBefore + 1, "streamed software update should dispatch Telegram notification");

    // Astra regression checks:
    // 1. Supercharger Complete keeps fast-charger flag until Disconnected (no false AC charge row)
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:11:00.000Z",
      data: [
        { key: "DetailedChargeState", value: "DetailedChargeStateCharging" },
        { key: "FastChargerPresent", value: { booleanValue: true } },
        { key: "DCChargingPower", value: { doubleValue: 120 } },
        { key: "DCChargingEnergyIn", value: { doubleValue: 34 } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:12:00.000Z",
      data: [
        { key: "DetailedChargeState", value: "DetailedChargeStateComplete" },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    const acRowsAfterSc = await env.INVESTMENTS_DB.prepare(
      "SELECT COUNT(*) AS n FROM tesla_superchargers WHERE vin = ? AND source = 'ac'",
    ).bind("5YJ3E1EA1NF000001").first();
    assert.equal(acRowsAfterSc.n, 0, "Supercharger Complete must not create a false AC charge");

    // 2. Invalid Gear while moving at 35 mph does not flip shiftState to P
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:13:00.000Z",
      data: [
        { key: "DetailedChargeState", value: "DetailedChargeStateDisconnected" },
        { key: "Gear", value: { shiftStateValue: "ShiftStateD" } },
        { key: "VehicleSpeed", value: { doubleValue: 35 } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:13:05.000Z",
      data: [
        { key: "Gear", value: { invalid: true } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    assert.equal((await held()).drive.shiftState, "D", "invalid Gear at 35 mph must not mark car parked");

    // 3. Repeated download % cycles (12 -> 100 -> 30 -> 100) do not spam Telegram, and Version match clears installing
    const tgBeforeCycle = fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/")).length;
    for (const [sec, pct] of [["14:00", 12], ["14:10", 100], ["14:20", 30], ["14:30", 100]]) {
      await postTelemetry({
        vin: "5YJ3E1EA1NF000001",
        createdAt: `2026-04-03T12:${sec}.000Z`,
        data: [
          { key: "SoftwareUpdateVersion", value: { stringValue: "2026.30.1" } },
          { key: "SoftwareUpdateDownloadPercentComplete", value: { intValue: pct } },
        ],
      }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    }
    const tgAfterCycle = fetchCalls.filter((c) => c.url.startsWith("https://api.telegram.org/")).length;
    assert.equal(tgAfterCycle - tgBeforeCycle, 2, "each update stage (download, install) fires at most once per version");

    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:15:00.000Z",
      data: [{ key: "SoftwareUpdateInProgress", value: { booleanValue: true } }],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    assert.equal((await held()).stateInfo.softwareUpdate.status, "installing");
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:16:00.000Z",
      data: [
        { key: "SoftwareUpdateInProgress", value: { booleanValue: false } },
        { key: "Version", value: { stringValue: "2026.30.1" } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    assert.equal((await held()).stateInfo.softwareUpdate.status, "");
    assert.equal((await held()).stateInfo.softwareUpdate.version, "");

    // Late-arriving SelfDrivingMilesSinceReset telemetry updates a just-closed drive
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:20:00.000Z",
      data: [
        { key: "Location", value: { locationValue: { latitude: 51.5100, longitude: -0.1100 } } },
        { key: "Odometer", value: { doubleValue: 14250.0 } },
        { key: "Gear", value: { shiftStateValue: "ShiftStateP" } },
        { key: "SelfDrivingMilesSinceReset", value: { doubleValue: 20.0 } },
        { key: "MilesSinceReset", value: { doubleValue: 40.0 } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:30:00.000Z",
      data: [
        { key: "Location", value: { locationValue: { latitude: 51.5800, longitude: -0.1800 } } },
        { key: "Odometer", value: { doubleValue: 14260.0 } },
        { key: "Gear", value: { shiftStateValue: "ShiftStateP" } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    // 30 seconds later, updated SelfDrivingMilesSinceReset arrives without a position update
    await postTelemetry({
      vin: "5YJ3E1EA1NF000001",
      createdAt: "2026-04-03T12:30:30.000Z",
      data: [
        { key: "SelfDrivingMilesSinceReset", value: { doubleValue: 28.0 } },
      ],
    }, `Bearer ${env.TESLA_TELEMETRY_SECRET}`);
    const afterLateFsdTrips = await (await callTesla("/trips", { cookie, reveal })).json();
    const latestDrive = afterLateFsdTrips.recentDrives[0];
    assert.equal(latestDrive.distanceMiles, 10);
    assert.equal(latestDrive.fsdMiles, 8);
    assert.equal(latestDrive.manualMiles, 2);
    assert.equal(latestDrive.fsdPercent, 80);
    const latestDetail = await (await callTesla(`/trips/${latestDrive.id}`, { cookie, reveal })).json();
    assert.equal(latestDetail.fsdMiles, 8);
    assert.equal(latestDetail.manualMiles, 2);
    assert.equal(latestDetail.fsdPercent, 80);

    // Smart cron backoff: with recent tesla_last_telemetry_at, 30 min later is still skipped (6h fallback)
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").bind("tesla_last_poll_at", String(nowMs)).run();
    nowMs += 30 * 60 * 1000;
    const backedOff = await checkTeslaUpdates(env);
    assert.equal(backedOff.skipped, "rate_limited", "cron backs off to 6h when telemetry is streaming");

    // After 6+ hours, fallback poll runs
    nowMs += 6 * 60 * 60 * 1000;
    const fallbackPoll = await checkTeslaUpdates(env);
    assert.equal(fallbackPoll.status, "ok");

    delete env.TESLA_TELEMETRY_SECRET;
  }

  // 8. Release Notes & Release Note Image Proxy -----------------------------
  {
    assert.equal((await callTesla("/release-notes")).status, 401);
    assert.equal((await callTesla("/release-notes", { cookie })).status, 403);
    assert.equal((await callTesla("/release-note-image?i=0")).status, 401);
    assert.equal((await callTesla("/release-note-image?i=bad", { cookie })).status, 400);

    let rnFetchCount = 0;
    let imgFetchCount = 0;
    let tokenExpiredOnce = true;
    const prevFetchRn = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const str = String(url);
      if (str.includes("/api/1/vehicles/5YJ3E1EA1NF000001/release_notes")) {
        rnFetchCount += 1;
        const tok = rnFetchCount === 1 ? "expired-tok" : "fresh-tok";
        return new Response(JSON.stringify({
          response: {
            staged_version: "2026.20.1",
            deployed_version: "2026.8.7",
            release_notes: [
              {
                title: "Tesla Assisted Driving",
                subtitle: "Autopilot",
                description: "Smooth lane changes and navigation.",
                light_image_url: `https://vehicle-files.teslamotors.com/release/note0.png?token=${tok}`,
              },
              {
                title: "Minor Fixes",
                subtitle: "",
                description: "Bug fixes.",
                light_image_url: "https://evil.example.com/ssrf.png",
              },
            ],
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (str.startsWith("https://vehicle-files.teslamotors.com/")) {
        imgFetchCount += 1;
        if (str.includes("token=expired-tok") && tokenExpiredOnce) {
          tokenExpiredOnce = false;
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (str.includes("evil.example.com")) {
        throw new Error("SSRF: must never fetch non-Tesla image host");
      }
      return prevFetchRn(url, init);
    };

    const rnRes = await callTesla("/release-notes", { cookie, reveal });
    assert.equal(rnRes.status, 200);
    const rnBody = await rnRes.json();
    assert.equal(rnFetchCount, 1);
    assert.equal(rnBody.version, "2026.20.1");
    assert.equal(rnBody.stagedVersion, "2026.20.1");
    assert.equal(rnBody.deployedVersion, "2026.8.7");
    assert.equal(rnBody.notes.length, 2);
    assert.equal(rnBody.notes[0].imageUrl, "/api/tesla/release-note-image?i=0&v=2026.20.1");
    assert.ok(!JSON.stringify(rnBody).includes("vehicle-files.teslamotors.com"), "never expose raw tokenized Tesla URLs");
    assert.equal(rnBody.notes[1].imageUrl, null, "non-Tesla host stripped");

    // Second call uses cache (no extra Fleet API call)
    const rnCachedRes = await callTesla("/release-notes", { cookie, reveal });
    assert.equal(rnCachedRes.status, 200);
    assert.equal(rnFetchCount, 1);

    // Image proxy with session cookie only: retries once on 403 expired token and succeeds
    const rnImgRes = await callTesla("/release-note-image?i=0&v=2026.20.1", { cookie });
    assert.equal(rnImgRes.status, 200);
    assert.equal(rnImgRes.headers.get("Content-Type"), "image/png");
    assert.equal(rnImgRes.headers.get("Cache-Control"), "private, max-age=2592000, immutable");
    assert.equal(rnFetchCount, 2, "expired image token triggers one release_notes refresh");
    assert.equal(imgFetchCount, 2);

    // Direct SSRF guard check if cache ever holds a disallowed URL
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
      .bind("tesla_release_notes_cache", JSON.stringify({
        version: "2026.26.1",
        fetchedAt: nowMs,
        notes: [{ title: "Bad", subtitle: "", description: "", rawImageUrl: "https://evil.example.com/ssrf.png" }],
      })).run();
    assert.equal((await callTesla("/release-note-image?i=0", { cookie })).status, 403);

    // Same-branch point update (2026.44.25.2 -> 2026.44.25.4) via /release-notes & Telegram
    const holidayRawNotes = (ver) => [
      {
        title: "Holiday Update",
        subtitle: "",
        description: "Swipe up to see your new features in the 2026 Holiday Update.",
        customer_version: ver,
        light_image_url: `https://vehicle-files.teslamotors.com/release/holiday-${ver}.png`,
      },
      {
        title: "Santa Mode",
        subtitle: "",
        description: "Get into the holiday spirit with a new Santa Mode.",
        customer_version: ver,
        light_image_url: `https://vehicle-files.teslamotors.com/release/santa-${ver}.png`,
      },
      {
        title: "Minor Updates",
        subtitle: "",
        description: "General polish.",
        customer_version: ver,
      },
    ];

    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
      .bind("tesla_vehicle_cache", JSON.stringify({
        vehicle: normalizeVehicleData(sampleRawVehicleData({
          vehicle_state: {
            ...sampleRawVehicleData().vehicle_state,
            car_version: "2026.44.25.2 aaa111",
            software_update: { status: "downloading_wifi_wait", version: "2026.44.25.4", download_perc: 0, install_perc: 1, expected_duration_sec: 2700 },
          },
        })),
        vehicleConfig: null,
      })).run();
    await env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key IN ('tesla_release_notes_cache', 'tesla_notified_version', 'tesla_update_history')").run();

    let stagedVariant = "bugfix";
    const sentTelegramTexts = [];
    globalThis.fetch = async (url, init = {}) => {
      const str = String(url);
      if (str.includes("/api/1/vehicles/5YJ3E1EA1NF000001/release_notes?staged=true")) {
        const ver = stagedVariant === "assisted" ? "2026.44.25.5" : stagedVariant === "major" ? "2027.2.1" : "2026.44.25.4";
        const notes = holidayRawNotes(ver);
        if (stagedVariant === "assisted") {
          notes.push({
            title: "Tesla Assisted Driving",
            subtitle: "Autopilot",
            description: "Point-to-point assisted driving.",
            customer_version: ver,
            light_image_url: "https://vehicle-files.teslamotors.com/release/assisted.png",
          });
        }
        return new Response(JSON.stringify({
          response: {
            staged_version: ver,
            deployed_version: "2026.44.25.2",
            release_notes: notes,
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (str.includes("/api/1/vehicles/5YJ3E1EA1NF000001/release_notes")) {
        return new Response(JSON.stringify({
          response: {
            deployed_version: "2026.44.25.2",
            release_notes: holidayRawNotes("2026.44.25.2"),
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (str.startsWith("https://vehicle-files.teslamotors.com/")) {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (str.includes("api.telegram.org/bot") && str.endsWith("/sendMessage")) {
        const payload = JSON.parse(init.body);
        sentTelegramTexts.push(payload.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (str.includes("/api/1/vehicles/5YJ3E1EA1NF000001/vehicle_data")) {
        const ver = stagedVariant === "assisted" ? "2026.44.25.5" : stagedVariant === "major" ? "2027.2.1" : "2026.44.25.4";
        return new Response(JSON.stringify({
          response: sampleRawVehicleData({
            vehicle_state: {
              ...sampleRawVehicleData().vehicle_state,
              car_version: "2026.44.25.2 aaa111",
              software_update: { status: "downloading_wifi_wait", version: ver, download_perc: 0, install_perc: 1, expected_duration_sec: 2700 },
            },
          }),
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (str.endsWith("/api/1/vehicles")) {
        return new Response(JSON.stringify({
          response: [{ vin: "5YJ3E1EA1NF000001", display_name: "Tessie", state: "online" }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return prevFetchRn(url, init);
    };

    // 1) Point update 2026.44.25.4 collapses to "Minor fixes and improvements"
    const ptRes = await callTesla("/release-notes?version=2026.44.25.4", { cookie, reveal });
    assert.equal(ptRes.status, 200);
    const ptBody = await ptRes.json();
    assert.equal(ptBody.version, "2026.44.25.4");
    assert.deepEqual(ptBody.notes, [
      { title: "Minor fixes and improvements", subtitle: "", description: "", imageUrl: null },
    ]);

    // 2) First version on the branch (2026.44.25.2) still shows full Holiday Update notes with images
    const firstRes = await callTesla("/release-notes?version=2026.44.25.2", { cookie, reveal });
    assert.equal(firstRes.status, 200);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.version, "2026.44.25.2");
    assert.equal(firstBody.notes.length, 3);
    assert.equal(firstBody.notes[0].title, "Holiday Update");
    assert.equal(firstBody.notes[0].imageUrl, "/api/tesla/release-note-image?i=0&v=2026.44.25.2&kind=deployed");
    const deployedImgRes = await callTesla("/release-note-image?i=0&v=2026.44.25.2&kind=deployed", { cookie });
    assert.equal(deployedImgRes.status, 200);

    // 3) Telegram notification for 2026.44.25.4 also collapses to "Minor fixes and improvements"
    nowMs += 20 * 60_000;
    await env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key IN ('tesla_last_poll_at', 'tesla_last_telemetry_at')").run();
    const cronBugfix = await checkTeslaUpdates(env);
    assert.equal(cronBugfix.notified, true);
    assert.equal(sentTelegramTexts.length, 1);
    assert.ok(sentTelegramTexts[0].includes("• <b>Minor fixes and improvements</b>"));
    assert.ok(!sentTelegramTexts[0].includes("Santa Mode"));
    assert.ok(!sentTelegramTexts[0].includes("ASSISTED DRIVING"));
    const histRow = await env.INVESTMENTS_DB.prepare("SELECT value FROM settings WHERE key = 'tesla_update_history'").first();
    const histParsed = JSON.parse(histRow.value);
    assert.deepEqual(histParsed[0].features, ["Minor fixes and improvements"]);
    assert.equal(histParsed[0].assistedDriving, false);

    // 4) Same-branch point update that DOES add a brand-new feature (Tesla Assisted Driving)
    stagedVariant = "assisted";
    nowMs += 20 * 60_000;
    await env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key IN ('tesla_release_notes_cache', 'tesla_last_poll_at', 'tesla_last_telemetry_at')").run();
    const cronAssisted = await checkTeslaUpdates(env);
    assert.equal(cronAssisted.notified, true);
    assert.equal(sentTelegramTexts.length, 2);
    assert.ok(sentTelegramTexts[1].includes("TESLA ASSISTED DRIVING IN THIS UPDATE!"));
    assert.ok(sentTelegramTexts[1].includes("• <b>Tesla Assisted Driving</b>"));
    assert.ok(!sentTelegramTexts[1].includes("Santa Mode"));

    const assistedRnRes = await callTesla("/release-notes?version=2026.44.25.5", { cookie, reveal });
    const assistedRnBody = await assistedRnRes.json();
    assert.equal(assistedRnBody.notes.length, 1);
    assert.equal(assistedRnBody.notes[0].title, "Tesla Assisted Driving");
    assert.equal(assistedRnBody.notes[0].imageUrl, "/api/tesla/release-note-image?i=3&v=2026.44.25.5");

    // 5) Different branch update (2026.44.25.2 -> 2027.2.1) shows all notes normally
    stagedVariant = "major";
    nowMs += 20 * 60_000;
    await env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key IN ('tesla_release_notes_cache', 'tesla_last_poll_at', 'tesla_last_telemetry_at')").run();
    const cronMajor = await checkTeslaUpdates(env);
    assert.equal(cronMajor.notified, true);
    assert.equal(sentTelegramTexts.length, 3);
    assert.ok(sentTelegramTexts[2].includes("• <b>Holiday Update</b>"));
    assert.ok(sentTelegramTexts[2].includes("• <b>Santa Mode</b>"));

    const majorRnRes = await callTesla("/release-notes?version=2027.2.1", { cookie, reveal });
    const majorRnBody = await majorRnRes.json();
    assert.equal(majorRnBody.notes.length, 3);

    // 6) POST /api/tesla/test-telegram: real-format pending same-branch update without mutating state
    stagedVariant = "bugfix";
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
      .bind("tesla_vehicle_cache", JSON.stringify({
        vehicle: normalizeVehicleData(sampleRawVehicleData({
          vehicle_state: {
            ...sampleRawVehicleData().vehicle_state,
            car_version: "2026.44.25.2 aaa111",
            software_update: { status: "downloading_wifi_wait", version: "2026.44.25.4", download_perc: 0, install_perc: 1, expected_duration_sec: 2700 },
          },
        })),
        vehicleConfig: null,
      })).run();
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
      .bind("tesla_notified_version", "sentinel-unmodified").run();
    await env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key IN ('tesla_release_notes_cache', 'tesla_update_history')").run();

    const tgPendingRes = await callTesla("/test-telegram", { method: "POST", cookie, reveal });
    assert.equal(tgPendingRes.status, 200);
    const tgPendingMsg = sentTelegramTexts.at(-1);
    assert.ok(tgPendingMsg.startsWith("<b>New Update: <code>2026.44.25.4</code></b>"));
    assert.ok(!tgPendingMsg.includes("Test notification"));
    assert.ok(tgPendingMsg.includes("Status: Waiting for Wi-Fi"));
    assert.ok(tgPendingMsg.includes("Est. install time: ~45 min"));
    assert.ok(tgPendingMsg.includes("• <b>Minor fixes and improvements</b>"));
    assert.ok(!tgPendingMsg.includes("Santa Mode"));
    const notifiedAfterTest = await env.INVESTMENTS_DB.prepare("SELECT value FROM settings WHERE key = 'tesla_notified_version'").first();
    assert.equal(notifiedAfterTest?.value, "sentinel-unmodified");
    const historyAfterTest = await env.INVESTMENTS_DB.prepare("SELECT value FROM settings WHERE key = 'tesla_update_history'").first();
    assert.equal(historyAfterTest, null);

    // 7) POST /api/tesla/test-telegram: falls back to installed version when no pending update exists
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)")
      .bind("tesla_vehicle_cache", JSON.stringify({
        vehicle: normalizeVehicleData(sampleRawVehicleData({
          vehicle_state: {
            ...sampleRawVehicleData().vehicle_state,
            car_version: "2026.44.25.2 aaa111",
            software_update: { status: "", version: "", download_perc: 0, install_perc: 0, expected_duration_sec: 0 },
          },
        })),
        vehicleConfig: null,
      })).run();

    const tgInstalledRes = await callTesla("/test-telegram", { method: "POST", cookie, reveal });
    assert.equal(tgInstalledRes.status, 200);
    const tgInstalledMsg = sentTelegramTexts.at(-1);
    assert.ok(tgInstalledMsg.startsWith("<b>New Update: <code>2026.44.25.2</code></b>"));
    assert.ok(!tgInstalledMsg.includes("Test notification"));
    assert.ok(tgInstalledMsg.includes("Status: Installed"));
    assert.ok(tgInstalledMsg.includes("• <b>Holiday Update</b>"));
    assert.ok(tgInstalledMsg.includes("• <b>Santa Mode</b>"));

    // 8) POST /api/tesla/test-telegram: falls back to plain test message when no vehicle or history exists
    await env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key IN ('tesla_vehicle_cache', 'tesla_update_history', 'tesla_release_notes_cache')").run();
    const tgPlainRes = await callTesla("/test-telegram", { method: "POST", cookie, reveal });
    assert.equal(tgPlainRes.status, 200);
    const tgPlainMsg = sentTelegramTexts.at(-1);
    assert.ok(tgPlainMsg.includes("Test notification succeeded."));

    globalThis.fetch = prevFetchRn;
  }

  // Disconnect clears Tesla Fleet keys but preserves tesla_transfer_start
  const discRes = await callTesla("/disconnect", { method: "POST", cookie, reveal });
  assert.equal(discRes.status, 200);
  const afterDiscStatus = await (await callTesla("/status", { cookie, reveal })).json();
  assert.equal(afterDiscStatus.connected, false);
  const transferSetting = await env.INVESTMENTS_DB.prepare("SELECT value FROM settings WHERE key = ?").bind("tesla_transfer_start").first();
  assert.equal(transferSetting?.value, "2026-08-01");
} finally {
  globalThis.fetch = realFetch;
  Date.now = realNow;
}

console.log("Tesla API, compositor, normalizer, and Telegram notification checks passed.");
