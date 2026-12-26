// Tesla Fleet API (vehicle data plus signed commands: lock, climate, Sentry, software
// updates) and Telegram software-update alerts.
// Shares session + reveal authentication and D1 `settings` storage with the
// investments API so the owner unlocks once across /investments and /tesla.
import { logError } from "../error-log.js";
import {
  JSON_HEADERS,
  json,
  secretMatches,
  validSession,
  refreshSession,
  requireUnlocked,
  readSettings,
  writeSettings,
} from "./investments/[[path]].js";
import {
  DOMAIN_INFOTAINMENT,
  DOMAIN_VEHICLE_SECURITY,
  sendSignedInfotainmentCommand,
  encodeScheduleUpdateAction,
  encodeCancelUpdateAction,
  encodeClimatePowerAction,
  encodeClimateTempAction,
  encodeSentryModeAction,
  encodeRkeLockAction,
} from "./tesla-vcp.js";

const TESLA_AUTH_BASE = "https://auth.tesla.com/oauth2/v3";
const DEFAULT_FLEET_BASE = "https://fleet-api.prd.eu.vn.cloud.tesla.com";
const OAUTH_STATE_TTL_SECONDS = 15 * 60;
const VEHICLE_CACHE_TTL_MS = 5 * 60 * 1000;
// Tuned to stay well inside Tesla's $10/month free Fleet API credit (~5,000 req/mo):
// Checking /vehicles every 15 min (~2,880/mo) never wakes the car; vehicle_data is
// only polled while the car is already online (every 15 min, or 10 min if charging/updating).
const CRON_VEHICLES_INTERVAL_MS = 15 * 60 * 1000;
const CRON_TELEMETRY_FALLBACK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const TELEMETRY_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
const CRON_DATA_INTERVAL_MS = 15 * 60 * 1000;
const CRON_ACTIVE_DATA_INTERVAL_MS = 10 * 60 * 1000;
const CRON_DRIVING_DATA_INTERVAL_MS = 3 * 60 * 1000;
const CRON_INSTALLING_DATA_INTERVAL_MS = 2 * 60 * 1000;
const RELEASE_NOTES_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_UPDATE_HISTORY = 20;
const CACHE_WRITE_ATTEMPTS = 12;

// Strict Fleet API allow-list: vehicle data + OAuth/partner registration + wake_up +
// signed_command (lock, climate, Sentry, software updates; see tesla-vcp.js) +
// fleet telemetry config.
const TESLA_ALLOWED = new Set([
  "GET /api/1/users/region",
  "GET /api/1/vehicles",
  "GET /api/1/vehicles/{vin}/vehicle_data",
  "GET /api/1/vehicles/{vin}/release_notes",
  "GET /api/1/vehicles/{vin}/fleet_telemetry_config",
  "GET /api/1/dx/charging/history",
  "POST /api/1/vehicles/fleet_telemetry_config",
  "POST /api/1/vehicles/{vin}/wake_up",
  "POST /api/1/vehicles/{vin}/signed_command",
  "POST /api/1/partner_accounts",
]);

const TESLA_SETTING_KEYS = [
  "tesla_access_token",
  "tesla_refresh_token",
  "tesla_token_expires_at",
  "tesla_region",
  "tesla_vin",
  "tesla_vehicles_cache",
  "tesla_vehicle_cache",
  "tesla_vehicle_updated_at",
  "tesla_vehicle_read_at",
  "tesla_last_poll_at",
  "tesla_last_telemetry_at",
  "tesla_telemetry_disconnected_at",
  "tesla_notified_version",
  "tesla_notified_at",
  "tesla_update_history",
  "tesla_release_notes_cache",
  "tesla_partner_registered",
  "tesla_sentry_schedule",
];

const ACTIVE_UPDATE_STATUSES = new Set([
  "available",
  "downloading",
  "downloading_wifi_wait",
  "scheduled",
  "installing",
]);

const COMPOSITOR_VIEWS = {
  front: "STUD_3QTR",
  side: "STUD_SIDE",
  rear: "STUD_REAR",
};

const MODEL_MAP = {
  model3: { code: "m3", name: "Model 3" },
  m3: { code: "m3", name: "Model 3" },
  modely: { code: "my", name: "Model Y" },
  my: { code: "my", name: "Model Y" },
  models: { code: "ms", name: "Model S" },
  models2: { code: "ms", name: "Model S" },
  ms: { code: "ms", name: "Model S" },
  modelx: { code: "mx", name: "Model X" },
  mx: { code: "mx", name: "Model X" },
  cybertruck: { code: "ct", name: "Cybertruck" },
  ct: { code: "ct", name: "Cybertruck" },
};

const PAINT_OPTIONS = {
  pearlwhite: "PPSW",
  pearlwhitemulticoat: "PPSW",
  solidblack: "PBSB",
  diamondblack: "PX02",
  midnightsilver: "PMNG",
  midnightsilvermetallic: "PMNG",
  stealthgrey: "PN01",
  stealthgray: "PN01",
  quicksilver: "PN00",
  deepblue: "PPSB",
  deepbluemetallic: "PPSB",
  glacierblue: "PB01",
  redmulticoat: "PPMR",
  ultrared: "PR01",
  midnightcherryred: "PR00",
  silvermetallic: "PMSS",
  obsidianblack: "PMBL",
};

const WHEEL_OPTIONS = {
  pinwheel18: "W38B",
  pinwheel18capkit: "W38B",
  pinwheel18refresh: "W38B",
  photon18: "W38B",
  nova19: "W39B",
  stiletto19: "W39B",
  stiletto20: "W32D",
  uberturbine20: "W32P",
  warp20: "W30P",
  apollo19: "WY19P",
  gemini19: "WY19P",
  gemini19dark: "WY19P",
  crossflow19: "WY19P",
  induction20: "WY20P",
  helix20: "WY20P",
  uberturbine21: "WY21P",
  tempest19: "WS90",
  arachnid21: "WS10",
  cyberstream20: "WX00",
  turbine22: "WX20",
};

const DEFAULT_WHEEL_BY_MODEL = {
  m3: "W38B",
  my: "WY19P",
};

const TRIM_NAMES = {
  "50": "RWD",
  "62": "Mid Range",
  "74": "Long Range RWD",
  "74d": "Long Range AWD",
  p74d: "Performance",
  "100d": "Long Range",
  p100d: "Performance",
  plaid: "Plaid",
  awd: "AWD",
  rwd: "RWD",
};

function base64Url(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlBytes(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function createOAuthState(secret) {
  const expiresAt = Math.floor(Date.now() / 1000) + OAUTH_STATE_TTL_SECONDS;
  const payload = `${expiresAt}.${crypto.randomUUID()}`;
  const key = await hmacKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${payload}.${base64Url(signature)}`;
}

async function verifyOAuthState(state, secret) {
  if (!state || !secret || typeof state !== "string") return false;
  const [expiresText, nonce, signatureText, ...extra] = state.split(".");
  const expiresAt = Number(expiresText);
  if (!expiresText || !nonce || !signatureText || extra.length || !Number.isFinite(expiresAt) || expiresAt <= Date.now() / 1000) {
    return false;
  }
  try {
    const key = await hmacKey(secret);
    return await crypto.subtle.verify("HMAC", key, base64UrlBytes(signatureText), new TextEncoder().encode(`${expiresText}.${nonce}`));
  } catch {
    return false;
  }
}

function teslaConfigured(env) {
  return Boolean(env?.TESLA_CLIENT_ID && env?.TESLA_CLIENT_SECRET);
}

function telegramConfigured(env) {
  return Boolean(env?.TELEGRAM_BOT_TOKEN && env?.TELEGRAM_CHAT_ID);
}

function parseJson(text, fallback) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function numOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function round1(value) {
  const num = numOrNull(value);
  return num === null ? null : Math.round(num * 10) / 10;
}

function round5(value) {
  const num = numOrNull(value);
  return num === null ? null : Math.round(num * 100000) / 100000;
}

function boolOrNull(value) {
  return typeof value === "boolean" ? value : null;
}

function barToPsi(bar) {
  const num = numOrNull(bar);
  return num === null ? null : Math.round(num * 14.5038 * 10) / 10;
}

function cleanVersion(value) {
  if (!value || typeof value !== "string") return "";
  return value.trim().split(/\s+/)[0] || "";
}

function escapeHtmlText(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function lookupModel(carType) {
  const key = String(carType || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return MODEL_MAP[key] || null;
}

function formatTrim(trimBadging) {
  if (!trimBadging) return null;
  const key = String(trimBadging).toLowerCase().trim();
  return TRIM_NAMES[key] || String(trimBadging).trim();
}

// Pure helper: builds a Tesla compositor image URL from cached vehicle_config.
export function buildCompositorUrl(config, view = "front") {
  if (!config || typeof config !== "object") return null;
  const modelInfo = lookupModel(config.car_type || config.modelCode || config.model);
  if (!modelInfo) return null;

  const viewCode = COMPOSITOR_VIEWS[String(view || "front").toLowerCase()] || COMPOSITOR_VIEWS.front;
  const options = new Set();

  const colorKey = String(config.exterior_color || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (PAINT_OPTIONS[colorKey]) options.add(PAINT_OPTIONS[colorKey]);

  const wheelKey = String(config.wheel_type || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (WHEEL_OPTIONS[wheelKey]) {
    options.add(WHEEL_OPTIONS[wheelKey]);
  } else if (DEFAULT_WHEEL_BY_MODEL[modelInfo.code]) {
    options.add(DEFAULT_WHEEL_BY_MODEL[modelInfo.code]);
  }

  const spoiler = String(config.spoiler_type || "").toLowerCase();
  if (spoiler && spoiler !== "none") options.add("SLR1");

  if (typeof config.option_codes === "string" && config.option_codes.trim()) {
    for (const rawCode of config.option_codes.split(",")) {
      const code = rawCode.trim().toUpperCase();
      if (/^[A-Z0-9]{2,6}$/.test(code)) {
        // Only add option codes if paint/wheel weren't already matched, or for interior/trim hints.
        if (options.size < 8) options.add(code);
      }
    }
  }

  const params = new URLSearchParams({
    model: modelInfo.code,
    view: viewCode,
    size: "1440",
    options: [...options].join(","),
    bkba_opt: "1",
  });
  return `https://static-assets.tesla.com/v1/compositor/?${params.toString()}`;
}

// Pure helper: normalizes raw Tesla Fleet API `vehicle_data` response into a
// stable, UI-friendly shape. Converts TPMS bar readings to PSI.
export function normalizeVehicleData(raw, meta = {}) {
  if (!raw || typeof raw !== "object") return null;
  const vc = raw.vehicle_config || {};
  const cs = raw.charge_state || {};
  const cl = raw.climate_state || {};
  const vs = raw.vehicle_state || {};
  const ds = raw.drive_state || {};
  const su = vs.software_update || {};

  const modelInfo = lookupModel(vc.car_type || meta.carType);
  const chargingState = cs.charging_state || null;
  const pluggedIn = chargingState !== null
    ? chargingState !== "Disconnected"
    : (cs.charge_port_latch === "Engaged" ? true : (typeof cs.charge_port_door_open === "boolean" ? cs.charge_port_door_open : null));

  const batteryLevel = numOrNull(cs.battery_level);
  const usableBatteryLevel = numOrNull(cs.usable_battery_level);
  const rangeMiles = round1(cs.battery_range);
  const fullRangeMiles = batteryLevel && batteryLevel > 0 && rangeMiles !== null
    ? Math.round(rangeMiles / (batteryLevel / 100))
    : null;
  const coldLockedPct = batteryLevel !== null && usableBatteryLevel !== null && batteryLevel > usableBatteryLevel
    ? batteryLevel - usableBatteryLevel
    : 0;

  return {
    vin: raw.vin || meta.vin || null,
    displayName: raw.display_name || vs.vehicle_name || meta.displayName || "Tesla",
    model: modelInfo?.name || (vc.car_type ? String(vc.car_type) : null),
    modelCode: modelInfo?.code || null,
    trim: formatTrim(vc.trim_badging),
    exteriorColor: vc.exterior_color || null,
    wheelType: vc.wheel_type || null,
    state: meta.state || raw.state || "online",
    updatedAt: meta.updatedAt || new Date().toISOString(),
    charge: {
      batteryLevel,
      usableBatteryLevel,
      coldLockedPct,
      chargeLimitSoc: numOrNull(cs.charge_limit_soc),
      rangeMiles,
      fullRangeMiles,
      estRangeMiles: round1(cs.est_battery_range),
      chargingState,
      chargerPowerKw: numOrNull(cs.charger_power),
      fastChargerPresent: boolOrNull(cs.fast_charger_present),
      fastChargerBrand: cs.fast_charger_brand || null,
      fastChargerType: cs.fast_charger_type || null,
      chargeRateMph: round1(cs.charge_rate),
      minutesToFull: numOrNull(cs.minutes_to_full_charge),
      chargePortOpen: boolOrNull(cs.charge_port_door_open),
      chargePortLatch: cs.charge_port_latch || null,
      pluggedIn,
      chargeEnergyAddedKwh: round1(cs.charge_energy_added),
      chargeMilesAddedRated: round1(cs.charge_miles_added_rated),
      scheduledChargingMode: cs.scheduled_charging_mode || null,
      scheduledChargingStartTime: numOrNull(cs.scheduled_charging_start_time),
      scheduledChargingPending: boolOrNull(cs.scheduled_charging_pending),
      preconditioningEnabled: boolOrNull(cs.preconditioning_enabled),
      preconditioningTimes: cs.preconditioning_times || null,
      scheduledDepartureTime: numOrNull(cs.scheduled_departure_time),
      scheduledDepartureTimeMinutes: numOrNull(cs.scheduled_departure_time_minutes),
    },
    climate: {
      insideTempC: round1(cl.inside_temp),
      outsideTempC: round1(cl.outside_temp),
      isClimateOn: boolOrNull(cl.is_climate_on),
      driverTempSettingC: round1(cl.driver_temp_setting),
      passengerTempSettingC: round1(cl.passenger_temp_setting),
      isPreconditioning: boolOrNull(cl.is_preconditioning),
      seatHeaterLeft: numOrNull(cl.seat_heater_left),
      seatHeaterRight: numOrNull(cl.seat_heater_right),
    },
    stateInfo: {
      locked: boolOrNull(vs.locked),
      sentryMode: boolOrNull(vs.sentry_mode),
      odometerMiles: round1(vs.odometer),
      carVersion: cleanVersion(vs.car_version) || null,
      softwareUpdate: {
        status: typeof su.status === "string" ? su.status : "",
        version: cleanVersion(su.version),
        downloadPerc: numOrNull(su.download_perc),
        installPerc: numOrNull(su.install_perc),
        expectedDurationSec: numOrNull(su.expected_duration_sec),
        scheduledTimeMs: numOrNull(su.scheduled_time_ms),
      },
      tpms: {
        fl: barToPsi(vs.tpms_pressure_fl),
        fr: barToPsi(vs.tpms_pressure_fr),
        rl: barToPsi(vs.tpms_pressure_rl),
        rr: barToPsi(vs.tpms_pressure_rr),
      },
      doorsOpen: Boolean(vs.df || vs.dr || vs.pf || vs.pr),
      windowsOpen: Boolean(vs.fd_window || vs.fp_window || vs.rd_window || vs.rp_window),
      frunkOpen: Boolean(vs.ft),
      trunkOpen: Boolean(vs.rt),
    },
    drive: {
      shiftState: ds.shift_state || null,
      speedMph: numOrNull(ds.speed),
      heading: numOrNull(ds.heading),
      lat: numOrNull(ds.latitude ?? ds.native_latitude),
      lng: numOrNull(ds.longitude ?? ds.native_longitude),
      locatedAt: meta.updatedAt || null,
    },
    readAt: meta.updatedAt || null,
    hasImage: Boolean(buildCompositorUrl(vc)),
  };
}

// Pure helper: true when Tesla reports an active software update with a version.
export function isUpdateAvailable(softwareUpdate) {
  if (!softwareUpdate || typeof softwareUpdate !== "object") return false;
  const status = String(softwareUpdate.status || "").trim();
  const version = cleanVersion(softwareUpdate.version);
  return ACTIVE_UPDATE_STATUSES.has(status) && Boolean(version);
}

function summarizeVehicle(vehicle) {
  if (!vehicle) return null;
  return {
    vin: vehicle.vin,
    displayName: vehicle.displayName,
    model: vehicle.model,
    modelCode: vehicle.modelCode ?? null,
    exteriorColor: vehicle.exteriorColor ?? null,
    state: vehicle.state,
    batteryLevel: vehicle.charge?.batteryLevel ?? null,
    rangeMiles: vehicle.charge?.rangeMiles ?? null,
    chargingState: vehicle.charge?.chargingState ?? null,
    carVersion: vehicle.stateInfo?.carVersion ?? null,
    softwareUpdate: vehicle.stateInfo?.softwareUpdate ?? null,
    updateAvailable: isUpdateAvailable(vehicle.stateInfo?.softwareUpdate),
    updateVersion: vehicle.stateInfo?.softwareUpdate?.version || null,
    hasImage: Boolean(vehicle.hasImage),
    updatedAt: vehicle.updatedAt || null,
  };
}

// Fleet API allow-list enforcement -------------------------------------------

function normalizeAllowedPath(path) {
  const clean = String(path || "").split("?")[0];
  if (/^\/api\/1\/vehicles\/([A-Za-z0-9]{10,25})\/vehicle_data$/.test(clean)) return "/api/1/vehicles/{vin}/vehicle_data";
  if (/^\/api\/1\/vehicles\/([A-Za-z0-9]{10,25})\/release_notes$/.test(clean)) return "/api/1/vehicles/{vin}/release_notes";
  if (/^\/api\/1\/vehicles\/([A-Za-z0-9]{10,25})\/fleet_telemetry_config$/.test(clean)) return "/api/1/vehicles/{vin}/fleet_telemetry_config";
  if (/^\/api\/1\/vehicles\/([A-Za-z0-9]{10,25})\/wake_up$/.test(clean)) return "/api/1/vehicles/{vin}/wake_up";
  if (/^\/api\/1\/vehicles\/([A-Za-z0-9]{10,25})\/signed_command$/.test(clean)) return "/api/1/vehicles/{vin}/signed_command";
  return clean;
}

class TeslaApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function teslaFleetRequest(env, { method = "GET", path, query = "", body, token, baseUrl = DEFAULT_FLEET_BASE, waitUntil = null }) {
  const normalized = normalizeAllowedPath(path);
  const key = `${method} ${normalized}`;
  if (!TESLA_ALLOWED.has(key)) {
    throw new TeslaApiError(`Disallowed Tesla Fleet API endpoint: ${key}`, 403);
  }
  const url = `${String(baseUrl || DEFAULT_FLEET_BASE).replace(/\/+$/, "")}${path}${query ? `?${query}` : ""}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  if (!response.ok) {
    let detail = "";
    try {
      const text = await response.text();
      const parsed = JSON.parse(text);
      detail = String(parsed?.error || parsed?.error_description || parsed?.message || "").trim();
    } catch {
      // ignore non-JSON body
    }
    const shortDetail = detail ? `: ${detail.slice(0, 160)}` : "";
    if (response.status !== 408) {
      logError(env, waitUntil, {
        source: "tesla",
        level: "warn",
        message: `Tesla Fleet API returned ${response.status} for ${key}${shortDetail}`,
        path: normalized,
      });
    }
    throw new TeslaApiError(`Tesla Fleet API returned ${response.status}${shortDetail}`, response.status);
  }
  return response.json();
}

// OAuth & Token helpers ------------------------------------------------------

function validFleetBase(url) {
  if (!url || typeof url !== "string") return DEFAULT_FLEET_BASE;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(".cloud.tesla.com")) {
      return parsed.origin;
    }
  } catch {
    // fall through to default
  }
  return DEFAULT_FLEET_BASE;
}

async function exchangeOAuthCode(env, code, redirectUri) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: env.TESLA_CLIENT_ID,
    client_secret: env.TESLA_CLIENT_SECRET,
    code,
    audience: DEFAULT_FLEET_BASE,
    redirect_uri: redirectUri,
  });
  const response = await fetch(`${TESLA_AUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!response.ok) {
    throw new TeslaApiError(`Tesla token exchange failed (${response.status})`, response.status);
  }
  return response.json();
}

async function refreshAccessToken(env, settings, waitUntil = null) {
  if (!settings.tesla_refresh_token) throw new TeslaApiError("Not connected to Tesla.", 401);
  if (!teslaConfigured(env)) throw new TeslaApiError("Tesla API credentials are not configured.", 503);
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: env.TESLA_CLIENT_ID,
    client_secret: env.TESLA_CLIENT_SECRET,
    refresh_token: settings.tesla_refresh_token,
  });
  const response = await fetch(`${TESLA_AUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!response.ok) {
    logError(env, waitUntil, {
      source: "tesla",
      level: "warn",
      message: `Tesla token refresh failed with ${response.status}`,
      path: "/oauth2/v3/token",
    });
    throw new TeslaApiError(`Tesla token refresh failed (${response.status})`, response.status);
  }
  const data = await response.json();
  const expiresAt = Date.now() + (Number(data.expires_in) || 28800) * 1000;
  const updates = {
    tesla_access_token: data.access_token,
    tesla_token_expires_at: String(expiresAt),
  };
  if (data.refresh_token) updates.tesla_refresh_token = data.refresh_token;
  await writeSettings(env, updates);
  Object.assign(settings, updates);
  return data.access_token;
}

async function getValidAccessToken(env, settings, waitUntil = null) {
  const expiresAt = Number(settings.tesla_token_expires_at || 0);
  if (settings.tesla_access_token && expiresAt > Date.now() + 60_000) {
    return settings.tesla_access_token;
  }
  return refreshAccessToken(env, settings, waitUntil);
}

async function registerPartnerAccount(env, domain, baseUrl, waitUntil = null) {
  try {
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.TESLA_CLIENT_ID,
      client_secret: env.TESLA_CLIENT_SECRET,
      scope: "openid vehicle_device_data",
      audience: baseUrl,
    });
    const tokenRes = await fetch(`${TESLA_AUTH_BASE}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!tokenRes.ok) {
      logError(env, waitUntil, {
        source: "tesla",
        level: "warn",
        message: `Partner token request returned ${tokenRes.status}`,
        path: "/oauth2/v3/token",
      });
      return false;
    }
    const { access_token: partnerToken } = await tokenRes.json();
    if (!partnerToken) return false;
    await teslaFleetRequest(env, {
      method: "POST",
      path: "/api/1/partner_accounts",
      body: { domain },
      token: partnerToken,
      baseUrl,
      waitUntil,
    });
    await writeSettings(env, { tesla_partner_registered: "1" });
    return true;
  } catch (error) {
    // 409 means the domain is already registered — treat as success.
    if (error?.status === 409) {
      await writeSettings(env, { tesla_partner_registered: "1" });
      return true;
    }
    logError(env, waitUntil, {
      source: "tesla",
      level: "warn",
      message: `Partner registration skipped: ${error?.message || error}`,
      path: "/api/1/partner_accounts",
    });
    return false;
  }
}

// Telegram notifications -----------------------------------------------------

async function sendTelegramMessage(env, text) {
  if (!telegramConfigured(env)) {
    return { ok: false, status: 503, error: "Telegram bot token and chat ID are not configured." };
  }
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  if (!response.ok) {
    return { ok: false, status: 502, error: `Telegram API returned ${response.status}.` };
  }
  return { ok: true, status: 200 };
}

function formatUpdateStatus(status) {
  const labels = {
    available: "Available to download",
    downloading: "Downloading",
    downloading_wifi_wait: "Waiting for Wi-Fi",
    scheduled: "Scheduled for install",
    installing: "Installing",
    installed: "Installed",
  };
  return labels[status] || status;
}

const ASSISTED_DRIVING_RE = /\b(tesla\s+assisted\s+driving|assisted\s+driving|full\s+self[- ]driving|fsd\b(?:\s*\(supervised\))?|supervised\s+fsd)/i;

export function hasAssistedDriving(notes) {
  if (!Array.isArray(notes) || !notes.length) return false;
  return notes.some((item) => {
    const haystack = `${item?.title || ""} ${item?.subtitle || ""} ${item?.description || ""}`;
    return ASSISTED_DRIVING_RE.test(haystack);
  });
}

function stripHtmlTags(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const NOTATESLAAPP_JUNK_HEADING_RE = /^(?:update\s+stats|models|vehicle\s+models|supported\s+(?:models|vehicles)|hardware|regions|countries|release\s+date|rollout(?:\s+status)?|distribution|availability|compatibility|related(?:\s+(?:articles|updates|posts|news))?|comments?|leave\s+a\s+comment|share|subscribe|newsletter|not\s+a\s+tesla\s+app|(?:official\s+)?release\s+notes|download|software\s+updates|(?:recent|latest|previous)\s+updates|menu|navigation|overview|summary|feature\s+summary|table\s+of\s+contents|contents|faq|frequently\s+asked\s+questions|about|contact|privacy\s+policy|terms(?:\s+of\s+(?:use|service))?|minor\s+fixes)$/i;
const NOTATESLAAPP_VERSION_HEADING_RE = /^\d{4}\.\d+(?:\.\d+)*(?:\s+(?:overview|release\s+notes|update|summary|stats|changes|features))?$/i;
const NOTATESLAAPP_JUNK_DESC_RE = /^(?:vehicle\s+models|hardware\s+on\s+vehicles)\s+receiving\s+this\s+update\.?$/i;
const GENERIC_MINOR_NOTE_RE = /^(?:minor\s+(?:updates?|fixes?(?:\s+and\s+improvements?)?|improvements?)|bug\s+fixes?(?:\s+and\s+improvements?)?|security\s+improvements?)$/i;

export const MINOR_FIXES_NOTE = Object.freeze({
  title: "Minor fixes and improvements",
  subtitle: "",
  description: "",
  rawImageUrl: null,
});

function parseVersionParts(version) {
  const clean = cleanVersion(version);
  if (!clean) return null;
  const parts = clean.split(".");
  if (parts.length < 2 || parts.some((p) => !/^\d+$/.test(p))) return null;
  return parts.map(Number);
}

export function compareVersions(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  return 0;
}

export function sameReleaseBranch(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (!pa || !pb) return false;
  if (pa.length === pb.length && pa.every((n, i) => n === pb[i])) return false;
  if (pa.length === pb.length && pa.length >= 3) {
    return pa.slice(0, -1).every((n, i) => n === pb[i]);
  }
  const [shorter, longer] = pa.length < pb.length ? [pa, pb] : [pb, pa];
  if (shorter.length >= 2 && longer.length === shorter.length + 1) {
    return shorter.every((n, i) => n === longer[i]);
  }
  return false;
}

export function isLaterSameBranchUpdate(targetVersion, earlierVersion) {
  if (!sameReleaseBranch(targetVersion, earlierVersion)) return false;
  const cmp = compareVersions(targetVersion, earlierVersion);
  return cmp !== null && cmp > 0;
}

function normalizeNoteTitle(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function deduplicatePointUpdateNotes({
  targetVersion,
  earlierVersion,
  notes,
  earlierNotes = [],
  usedParentFallback = false,
} = {}) {
  const list = Array.isArray(notes) ? notes : [];
  if (!isLaterSameBranchUpdate(targetVersion, earlierVersion)) {
    return list;
  }
  if (!list.length || usedParentFallback) {
    return [{ ...MINOR_FIXES_NOTE }];
  }
  const earlierTitles = new Set(
    (Array.isArray(earlierNotes) ? earlierNotes : [])
      .map((n) => normalizeNoteTitle(typeof n === "string" ? n : n?.title))
      .filter(Boolean),
  );
  if (earlierTitles.size > 0) {
    const novel = list.filter((n) => {
      const norm = normalizeNoteTitle(n?.title);
      return Boolean(norm) && !earlierTitles.has(norm);
    });
    const substantive = novel.filter((n) => !GENERIC_MINOR_NOTE_RE.test(String(n?.title || "").trim()) || hasAssistedDriving([n]));
    return substantive.length ? substantive : [{ ...MINOR_FIXES_NOTE }];
  }
  const substantive = list.filter((n) => !GENERIC_MINOR_NOTE_RE.test(String(n?.title || "").trim()) || hasAssistedDriving([n]));
  return substantive.length ? list : [{ ...MINOR_FIXES_NOTE }];
}

function findEarlierSameBranchContext({ targetVersion, installedVersion = null, cache = null, updateHistory = [] } = {}) {
  const target = cleanVersion(targetVersion || "");
  if (!target) return { earlierVersion: null, earlierNotes: [] };
  const candidates = [];
  if (installedVersion) candidates.push(cleanVersion(installedVersion));
  if (cache?.deployedVersion) candidates.push(cleanVersion(cache.deployedVersion));
  if (Array.isArray(updateHistory)) {
    for (const entry of updateHistory) {
      if (entry?.version) candidates.push(cleanVersion(entry.version));
      if (entry?.previousVersion) candidates.push(cleanVersion(entry.previousVersion));
    }
  }
  const earlierVersions = [...new Set(candidates.filter((v) => v && isLaterSameBranchUpdate(target, v)))];
  if (!earlierVersions.length) return { earlierVersion: null, earlierNotes: [] };

  const earlierNotes = [];
  if (cache?.deployedVersion && isLaterSameBranchUpdate(target, cache.deployedVersion) && Array.isArray(cache.deployedNotes)) {
    earlierNotes.push(...cache.deployedNotes);
  }
  if (cache?.version && isLaterSameBranchUpdate(target, cache.version) && Array.isArray(cache.notes)) {
    earlierNotes.push(...cache.notes);
  }
  if (Array.isArray(updateHistory)) {
    for (const entry of updateHistory) {
      if (entry?.version && isLaterSameBranchUpdate(target, entry.version) && Array.isArray(entry.features)) {
        earlierNotes.push(...entry.features);
      }
    }
  }
  return { earlierVersion: earlierVersions[0], earlierNotes };
}

export function parseNotATeslaAppNotes(html) {
  if (!html || typeof html !== "string") return [];
  const notes = [];
  const seen = new Set();
  // Match release-note article/section headings (h2/h3) and optional following paragraph.
  const sectionRe = /<h[23][^>]*>([\s\S]*?)<\/h[23]>(?:\s*<p[^>]*>([\s\S]*?)<\/p>)?/gi;
  let match;
  while ((match = sectionRe.exec(html)) !== null) {
    const title = stripHtmlTags(match[1]);
    const description = stripHtmlTags(match[2] || "");
    if (!title || title.length < 3 || title.length > 110) continue;
    if (NOTATESLAAPP_JUNK_HEADING_RE.test(title) || NOTATESLAAPP_VERSION_HEADING_RE.test(title)) continue;
    if (/^undocumented\s+changes$/i.test(title) && !description) continue;
    if (description && NOTATESLAAPP_JUNK_DESC_RE.test(description)) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    notes.push({ title, subtitle: "", description });
    if (notes.length >= 10) break;
  }
  return notes;
}

async function fetchReleaseNotes(env, { vin, version, earlierVersion = null, earlierNotes = [], preferStaged = true, token, baseUrl, waitUntil = null }) {
  const isPointUpdate = isLaterSameBranchUpdate(version, earlierVersion);
  let knownEarlierNotes = Array.isArray(earlierNotes) ? [...earlierNotes] : [];

  async function loadDeployedNotesIfNeeded() {
    const hasSubstantiveEarlier = knownEarlierNotes.some((n) => {
      const title = String(typeof n === "string" ? n : n?.title || "").trim();
      return title && !GENERIC_MINOR_NOTE_RE.test(title);
    });
    if (!isPointUpdate || hasSubstantiveEarlier || !vin || !token) return;
    try {
      const deployedRes = await teslaFleetRequest(env, {
        method: "GET",
        path: `/api/1/vehicles/${encodeURIComponent(vin)}/release_notes`,
        token,
        baseUrl,
        waitUntil,
      });
      const deployedItems = filterLatestReleaseNotes(deployedRes?.response?.release_notes);
      if (Array.isArray(deployedItems) && deployedItems.length) {
        knownEarlierNotes.push(
          ...deployedItems
            .map((item) => ({
              title: String(item.title || "").trim(),
              subtitle: String(item.subtitle || "").trim(),
              description: String(item.description || "").trim(),
            }))
            .filter((item) => Boolean(item.title)),
        );
      }
    } catch {
      // Ignore deployed notes lookup failure.
    }
  }

  // 1. Try Tesla's official Fleet API release_notes endpoint first (exact for this car & region).
  if (vin && token) {
    try {
      const res = await teslaFleetRequest(env, {
        method: "GET",
        path: `/api/1/vehicles/${encodeURIComponent(vin)}/release_notes`,
        ...(preferStaged ? { query: "staged=true" } : {}),
        token,
        baseUrl,
        waitUntil,
      });
      const items = filterLatestReleaseNotes(res?.response?.release_notes);
      if (Array.isArray(items) && items.length) {
        const mapped = items
          .map((item) => ({
            title: String(item.title || "").trim(),
            subtitle: String(item.subtitle || "").trim(),
            description: String(item.description || "").trim(),
          }))
          .filter((item) => Boolean(item.title))
          .slice(0, 10);
        await loadDeployedNotesIfNeeded();
        return deduplicatePointUpdateNotes({
          targetVersion: version,
          earlierVersion,
          notes: mapped,
          earlierNotes: knownEarlierNotes,
        });
      }
    } catch {
      // Fall through to Not a Tesla App fallback if staged notes aren't ready yet.
    }
  }

  // 2. Fallback: fetch public release notes from Not a Tesla App for this version.
  const clean = cleanVersion(version);
  if (!clean) return [];
  const candidates = [clean];
  const baseBranch = clean.split(".").slice(0, 2).join(".");
  if (baseBranch && baseBranch !== clean) candidates.push(baseBranch);

  for (const ver of candidates) {
    try {
      const url = `https://www.notateslaapp.com/software-updates/version/${encodeURIComponent(ver)}/release-notes`;
      const res = await fetch(url, {
        headers: { Accept: "text/html", "User-Agent": "RebeloStarter/1.0" },
      });
      if (!res.ok) continue;
      const html = await res.text();
      const parsed = parseNotATeslaAppNotes(html);
      if (parsed.length) {
        await loadDeployedNotesIfNeeded();
        return deduplicatePointUpdateNotes({
          targetVersion: version,
          earlierVersion,
          notes: parsed,
          earlierNotes: knownEarlierNotes,
          usedParentFallback: ver !== clean,
        });
      }
    } catch {
      // Ignore network/parse errors; notification still sends without notes.
    }
  }
  return isPointUpdate ? [{ ...MINOR_FIXES_NOTE }] : [];
}

function summarizeNoteDescription(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const firstSentence = clean.split(/(?<=[.!?])\s+/)[0] || clean;
  return firstSentence.length > 140 ? `${firstSentence.slice(0, 137)}…` : firstSentence;
}

function formatScheduledTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      hour: "2-digit",
      minute: "2-digit",
      day: "numeric",
      month: "short",
    }).format(new Date(ms));
  } catch {
    return "";
  }
}

export function formatUpdateMessage(vehicle, releaseNotes = []) {
  const su = vehicle.stateInfo.softwareUpdate;
  const next = escapeHtmlText(su.version);
  let status = formatUpdateStatus(su.status);
  if (su.status === "scheduled" && su.scheduledTimeMs) {
    const when = formatScheduledTime(su.scheduledTimeMs);
    if (when) status = `Scheduled for ${when}`;
  }
  const assisted = hasAssistedDriving(releaseNotes);
  const lines = [];

  if (assisted) {
    lines.push(`🚨 <b>TESLA ASSISTED DRIVING IN THIS UPDATE!</b>`);
    lines.push("");
  }

  lines.push(`<b>New Update: <code>${next}</code></b>`);
  lines.push(`Status: ${escapeHtmlText(status)}`);
  if (su.expectedDurationSec && su.expectedDurationSec > 0) {
    const mins = Math.max(1, Math.round(su.expectedDurationSec / 60));
    lines.push(`Est. install time: ~${mins} min`);
  }

  if (Array.isArray(releaseNotes) && releaseNotes.length) {
    lines.push("");
    lines.push(`<b>What's New:</b>`);
    for (const note of releaseNotes.slice(0, 8)) {
      const title = escapeHtmlText(note.title);
      const summary = summarizeNoteDescription(note.subtitle || note.description);
      lines.push(summary ? `• <b>${title}</b> — ${escapeHtmlText(summary)}` : `• <b>${title}</b>`);
    }
  }

  lines.push("");
  lines.push(`<a href="https://your-domain.com/tesla/#notes">View release notes &amp; images →</a>`);

  return lines.join("\n");
}

async function resolveUpdateReleaseNotes(env, settings, {
  vin = null,
  version,
  installedVersion = null,
  preferStaged = true,
  fallbackFeatures = [],
  token = null,
  baseUrl = DEFAULT_FLEET_BASE,
  waitUntil = null,
} = {}) {
  let activeToken = token;
  let activeBaseUrl = baseUrl;
  if (!activeToken && settings.tesla_refresh_token && teslaConfigured(env)) {
    try {
      activeToken = await getValidAccessToken(env, settings, waitUntil);
      activeBaseUrl = validFleetBase(settings.tesla_region);
    } catch {
      // Continue with fallback release notes if token refresh fails.
    }
  }

  const history = parseJson(settings.tesla_update_history, []);
  const cachedReleaseNotes = parseJson(settings.tesla_release_notes_cache, null);
  const { earlierVersion, earlierNotes } = findEarlierSameBranchContext({
    targetVersion: version,
    installedVersion,
    cache: cachedReleaseNotes,
    updateHistory: history,
  });

  let releaseNotes = await fetchReleaseNotes(env, {
    vin,
    version,
    earlierVersion,
    earlierNotes,
    preferStaged,
    token: activeToken,
    baseUrl: activeBaseUrl,
    waitUntil,
  });

  if (!releaseNotes.length && !preferStaged && cachedReleaseNotes) {
    const cachedList = cachedReleaseNotes.deployedVersion === version && Array.isArray(cachedReleaseNotes.deployedNotes)
      ? cachedReleaseNotes.deployedNotes
      : (cachedReleaseNotes.version === version && Array.isArray(cachedReleaseNotes.notes) ? cachedReleaseNotes.notes : []);
    if (cachedList.length) {
      releaseNotes = deduplicatePointUpdateNotes({
        targetVersion: version,
        earlierVersion,
        notes: cachedList,
        earlierNotes,
      });
    }
  }

  if (!releaseNotes.length && Array.isArray(fallbackFeatures) && fallbackFeatures.length) {
    releaseNotes = deduplicatePointUpdateNotes({
      targetVersion: version,
      earlierVersion,
      notes: fallbackFeatures.map((title) => ({ title: String(title || "").trim(), subtitle: "", description: "" })).filter((n) => n.title),
      earlierNotes,
    });
  }

  return { releaseNotes, history };
}

function updateNotifyStage(su) {
  const status = String(su?.status || "").trim();
  const dl = numOrNull(su?.downloadPerc);
  if (status === "downloading" || status === "downloading_wifi_wait") return "download";
  if (status === "available" && dl !== null && dl < 100) return "download";
  if (status === "available" || status === "scheduled") return "install";
  if (status === "installing") return "install";
  return "download";
}

async function maybeNotifySoftwareUpdate(env, vehicle, settings, { token = null, baseUrl = DEFAULT_FLEET_BASE, waitUntil = null } = {}) {
  const su = vehicle?.stateInfo?.softwareUpdate;
  if (!isUpdateAvailable(su)) return { notified: false, reason: "no_update" };
  const version = cleanVersion(su.version);
  const stage = updateNotifyStage(su);
  const prevNotified = String(settings.tesla_notified_version || "");
  const notifiedStages = new Set();
  if (prevNotified === version) {
    notifiedStages.add("download");
    notifiedStages.add("install");
  } else if (prevNotified.startsWith(`${version}:`)) {
    for (const s of prevNotified.slice(version.length + 1).split(",")) {
      if (s) notifiedStages.add(s);
    }
  }
  if (notifiedStages.has(stage)) {
    return { notified: false, reason: "already_notified" };
  }
  notifiedStages.add(stage);
  const stageKey = `${version}:${[...notifiedStages].join(",")}`;
  if (!telegramConfigured(env)) {
    return { notified: false, reason: "telegram_not_configured" };
  }

  const { releaseNotes, history } = await resolveUpdateReleaseNotes(env, settings, {
    vin: vehicle.vin,
    version,
    installedVersion: vehicle.stateInfo.carVersion,
    preferStaged: true,
    token,
    baseUrl,
    waitUntil,
  });
  const assistedDriving = hasAssistedDriving(releaseNotes);

  const result = await sendTelegramMessage(env, formatUpdateMessage(vehicle, releaseNotes));
  if (!result.ok) {
    logError(env, waitUntil, {
      source: "tesla",
      level: "warn",
      message: result.error || "Telegram notification failed",
      path: "/api/tesla/notify",
    });
    return { notified: false, reason: "telegram_error" };
  }

  const nowIso = new Date().toISOString();
  const nextHistory = [
    {
      version,
      previousVersion: vehicle.stateInfo.carVersion || null,
      status: su.status,
      notifiedAt: nowIso,
      vehicleName: vehicle.displayName || "Tesla",
      assistedDriving,
      features: releaseNotes.slice(0, 8).map((n) => n.title),
    },
    ...(Array.isArray(history) ? history : []),
  ].slice(0, MAX_UPDATE_HISTORY);

  const updates = {
    tesla_notified_version: stageKey,
    tesla_notified_at: nowIso,
    tesla_update_history: JSON.stringify(nextHistory),
  };
  await writeSettings(env, updates);
  Object.assign(settings, updates);
  return { notified: true, version };
}

// Vehicle fetching & caching -------------------------------------------------

function readCachedVehicle(settings) {
  const parsed = parseJson(settings.tesla_vehicle_cache, null);
  if (!parsed || typeof parsed !== "object") return { vehicle: null, vehicleConfig: null };
  if (parsed.vehicle) return { vehicle: parsed.vehicle, vehicleConfig: parsed.vehicleConfig || null };
  return { vehicle: parsed, vehicleConfig: null };
}

// Streamed signals and full reads change the same saved copy, often at the same moment.
// Each change starts from the copy as it is now and is only saved if nothing else has
// changed it since; otherwise it is made again on the newer one, so none is lost.
// `change({ vehicle, vehicleConfig })` returns the new pair, or null to leave it alone.
async function updateVehicleCache(env, settings, change) {
  const db = env.INVESTMENTS_DB;
  for (let attempt = 0; ; attempt += 1) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'tesla_vehicle_cache'").first();
    const next = change(readCachedVehicle({ tesla_vehicle_cache: row?.value }));
    if (!next) {
      settings.tesla_vehicle_cache = row?.value;
      return null;
    }
    const text = JSON.stringify(next);
    const saved = row
      ? await db.prepare("UPDATE settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = 'tesla_vehicle_cache' AND value = ?").bind(text, row.value).run()
      : await db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES ('tesla_vehicle_cache', ?)").bind(text).run();
    if (saved.meta.changes > 0) {
      settings.tesla_vehicle_cache = text;
      return next;
    }
    if (attempt >= CACHE_WRITE_ATTEMPTS) throw new Error("The car's saved details were too busy to update.");
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * (attempt + 1)));
  }
}

// A full read is as new as the moment it was asked for. Where the car was, its gear and
// its mileage may have been streamed since: those are kept.
function keepNewerSignals(read, held) {
  if (!held || held.vin !== read.vin) return read;
  const newer = (key) => isLater(held.signalAt?.[key], read.updatedAt);
  const drive = { ...read.drive };
  const stateInfo = { ...read.stateInfo };
  const signalAt = {};
  if (newer("Location")) {
    Object.assign(drive, { lat: held.drive?.lat, lng: held.drive?.lng, locatedAt: held.drive?.locatedAt });
    signalAt.Location = held.signalAt.Location;
  }
  if (newer("Gear")) {
    drive.shiftState = held.drive?.shiftState ?? null;
    signalAt.Gear = held.signalAt.Gear;
  }
  if (newer("Odometer")) {
    stateInfo.odometerMiles = held.stateInfo?.odometerMiles;
    signalAt.Odometer = held.signalAt.Odometer;
  }
  // These counters are telemetry-only. A vehicle_data poll cannot replace them.
  for (const key of FSD_COUNTERS) if (held.signalAt?.[key]) signalAt[key] = held.signalAt[key];
  return { ...read, drive, stateInfo, signalAt, drivingCounters: held.drivingCounters };
}

const isLater = (time, than) => (Date.parse(time) || 0) > (Date.parse(than) || 0);

function readCachedVehicles(settings) {
  const parsed = parseJson(settings.tesla_vehicles_cache, []);
  return Array.isArray(parsed) ? parsed : [];
}

function simplifyVehicleList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => ({
    vin: item.vin,
    displayName: item.display_name || "Tesla",
    state: item.state || "offline",
  })).filter((item) => Boolean(item.vin));
}

async function fetchVehiclesAndMaybeData(env, settings, { forceData = false, waitUntil = null } = {}) {
  const token = await getValidAccessToken(env, settings, waitUntil);
  const baseUrl = validFleetBase(settings.tesla_region);
  const listRes = await teslaFleetRequest(env, {
    method: "GET",
    path: "/api/1/vehicles",
    token,
    baseUrl,
    waitUntil,
  });
  const vehicles = simplifyVehicleList(listRes?.response || []);
  const nowMs = Date.now();
  const selectedVin = (settings.tesla_vin && vehicles.some((v) => v.vin === settings.tesla_vin))
    ? settings.tesla_vin
    : (vehicles[0]?.vin || settings.tesla_vin || null);

  const cached = readCachedVehicle(settings);
  const previousState = cached.vehicle?.state || null;
  const selected = vehicles.find((v) => v.vin === selectedVin) || null;

  const baseUpdates = {
    tesla_last_poll_at: String(nowMs),
    tesla_vehicles_cache: JSON.stringify(vehicles),
  };
  if (selectedVin && selectedVin !== settings.tesla_vin) {
    baseUpdates.tesla_vin = selectedVin;
  }

  // Never wake a sleeping vehicle. If switching to a different sleeping car,
  // do not leak the previous car's cached telemetry.
  if (!selected || selected.state !== "online") {
    const sameCar = Boolean(cached.vehicle && selectedVin && cached.vehicle.vin === selectedVin);
    let updatedVehicle = null;
    if (sameCar) {
      const saved = await updateVehicleCache(env, settings, (held) => held.vehicle?.vin === selectedVin
        ? { ...held, vehicle: { ...held.vehicle, state: selected?.state || "asleep" } }
        : null);
      updatedVehicle = saved?.vehicle || null;
    } else if (cached.vehicle && selectedVin) {
      baseUpdates.tesla_vehicle_cache = "";
    }
    await writeSettings(env, baseUpdates);
    Object.assign(settings, baseUpdates);
    return {
      vehicles,
      vehicle: updatedVehicle,
      asleep: Boolean(selected && selected.state !== "online"),
      stale: true,
      notified: false,
    };
  }

  const lastReadMs = Number(settings.tesla_vehicle_read_at || Date.parse(cached.vehicle?.readAt || "") || 0);
  const transitionedOnline = previousState && previousState !== "online";
  const su = cached.vehicle?.stateInfo?.softwareUpdate;
  const isInstallingUpdate = su?.status === "installing"
    || (su?.status === "scheduled" && Number(su?.installPerc) > 1);
  const isDriving = cached.vehicle?.drive?.shiftState === "D" || cached.vehicle?.drive?.shiftState === "R";
  const isActive = cached.vehicle?.charge?.chargingState === "Charging"
    || isUpdateAvailable(su);
  const dataInterval = isInstallingUpdate
    ? CRON_INSTALLING_DATA_INTERVAL_MS
    : isDriving
      ? CRON_DRIVING_DATA_INTERVAL_MS
      : (isActive ? CRON_ACTIVE_DATA_INTERVAL_MS : CRON_DATA_INTERVAL_MS);
  const shouldFetchData = forceData
    || !cached.vehicle
    || cached.vehicle.vin !== selected.vin
    || transitionedOnline
    || (nowMs - lastReadMs >= dataInterval);

  if (!shouldFetchData) {
    await writeSettings(env, baseUpdates);
    Object.assign(settings, baseUpdates);
    return {
      vehicles,
      vehicle: cached.vehicle,
      asleep: false,
      stale: false,
      notified: false,
    };
  }

  try {
    let dataRes;
    try {
      dataRes = await teslaFleetRequest(env, {
        method: "GET",
        path: `/api/1/vehicles/${encodeURIComponent(selected.vin)}/vehicle_data`,
        query: "endpoints=charge_state%3Bclimate_state%3Bdrive_state%3Blocation_data%3Bvehicle_config%3Bvehicle_state",
        token,
        baseUrl,
        waitUntil,
      });
    } catch (firstErr) {
      if (firstErr?.status === 403) {
        // Older OAuth tokens without vehicle_location scope fail when location_data is requested.
        dataRes = await teslaFleetRequest(env, {
          method: "GET",
          path: `/api/1/vehicles/${encodeURIComponent(selected.vin)}/vehicle_data`,
          query: "endpoints=charge_state%3Bclimate_state%3Bdrive_state%3Bvehicle_config%3Bvehicle_state",
          token,
          baseUrl,
          waitUntil,
        });
      } else {
        throw firstErr;
      }
    }
    const raw = dataRes?.response;
    const updatedAt = new Date(nowMs).toISOString();
    const read = normalizeVehicleData(raw, {
      vin: selected.vin,
      displayName: selected.displayName,
      state: selected.state,
      updatedAt,
    });
    const { vehicle: normalized } = await updateVehicleCache(env, settings, (held) => ({
      vehicle: keepNewerSignals(read, held.vehicle),
      vehicleConfig: raw?.vehicle_config || null,
    }));
    baseUpdates.tesla_vehicle_updated_at = String(nowMs);
    baseUpdates.tesla_vehicle_read_at = String(nowMs);
    await writeSettings(env, baseUpdates);
    Object.assign(settings, baseUpdates);
    await recordPositionAndDrive(env, normalized);

    const notifyResult = await maybeNotifySoftwareUpdate(env, normalized, settings, { token, baseUrl, waitUntil });
    return {
      vehicles,
      vehicle: normalized,
      asleep: false,
      stale: false,
      notified: notifyResult.notified,
    };
  } catch (error) {
    if (error?.status === 408) {
      // Vehicle went to sleep mid-poll; keep cached data without waking.
      const sameCar = Boolean(cached.vehicle && cached.vehicle.vin === selected.vin);
      const saved = sameCar && await updateVehicleCache(env, settings, (held) => held.vehicle?.vin === selected.vin
        ? { ...held, vehicle: { ...held.vehicle, state: "asleep" } }
        : null);
      const asleepVehicle = saved ? saved.vehicle : null;
      await writeSettings(env, baseUpdates);
      Object.assign(settings, baseUpdates);
      return {
        vehicles,
        vehicle: asleepVehicle,
        asleep: true,
        stale: true,
        notified: false,
      };
    }
    throw error;
  }
}

// Cron: poll Tesla periodically and send Telegram software-update alerts -----

const SENTRY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function readSentrySchedule(settings) {
  const parsed = parseJson(settings?.tesla_sentry_schedule, null);
  if (!parsed || typeof parsed !== "object" || !parsed.enabled) return null;
  if (!SENTRY_TIME_RE.test(String(parsed.start || "")) || !SENTRY_TIME_RE.test(String(parsed.end || ""))) return null;
  return {
    enabled: true,
    start: parsed.start,
    end: parsed.end,
    repeat: parsed.repeat === "daily" ? "daily" : "once",
    lastActionKey: parsed.lastActionKey || null,
  };
}

function ukDateAndTime(nowMs = Date.now()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]),
  );
  const hh = parts.hour === "24" ? "00" : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hh}:${parts.minute}`,
  };
}

async function runScheduledSentry(env, settings) {
  const schedule = readSentrySchedule(settings);
  if (!schedule || !env?.TESLA_PRIVATE_KEY) return;
  const { date, time } = ukDateAndTime();
  let wantOn = null;
  if (time === schedule.start) wantOn = true;
  else if (time === schedule.end) wantOn = false;
  else return;

  const actionKey = `${date}|${time}|${wantOn ? "on" : "off"}`;
  if (schedule.lastActionKey === actionKey) return;

  const nextSchedule = (!wantOn && schedule.repeat === "once")
    ? null
    : { ...schedule, lastActionKey: actionKey };
  await writeSettings(env, {
    tesla_sentry_schedule: nextSchedule ? JSON.stringify(nextSchedule) : null,
  }).catch(() => {});

  try {
    await executeSoftwareCommand(env, encodeSentryModeAction(wantOn), "/api/tesla/security/sentry", null, {
      autoWake: true,
      optimisticUpdate: (v) => ({
        ...v,
        state: "online",
        stateInfo: { ...(v.stateInfo || {}), sentryMode: wantOn },
      }),
    });
  } catch (error) {
    logError(env, null, {
      source: "cron",
      level: "warn",
      message: `Scheduled Sentry ${wantOn ? "on" : "off"} failed: ${error?.message || error}`,
      error,
      path: "/cron/tesla/sentry",
    });
  }
}

export async function checkTeslaUpdates(env) {
  if (!teslaConfigured(env)) return { skipped: "not_configured" };
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  if (!settings.tesla_refresh_token) return { skipped: "not_connected" };

  // Run minute-accurate scheduled Sentry on/off before the 15-minute poll throttle.
  await runScheduledSentry(env, settings);

  const nowMs = Date.now();
  const lastTelemetryMs = Number(settings.tesla_last_telemetry_at || 0);
  const disconnectedMs = Number(settings.tesla_telemetry_disconnected_at || 0);
  const cachedState = readCachedVehicle(settings).vehicle?.state;
  const needsDisconnectCheck = disconnectedMs > lastTelemetryMs && cachedState === "online";
  const streamingActive = Boolean(
    lastTelemetryMs
    && (nowMs - lastTelemetryMs < TELEMETRY_ACTIVE_WINDOW_MS)
    && !needsDisconnectCheck,
  );
  const pollInterval = streamingActive ? CRON_TELEMETRY_FALLBACK_INTERVAL_MS : CRON_VEHICLES_INTERVAL_MS;

  const lastPollMs = Number(settings.tesla_last_poll_at || 0);
  if (lastPollMs && nowMs - lastPollMs < pollInterval) {
    return { skipped: "rate_limited" };
  }

  try {
    const result = await fetchVehiclesAndMaybeData(env, settings, { forceData: false });
    return {
      status: result.asleep ? "asleep" : "ok",
      notified: result.notified,
    };
  } catch (error) {
    logError(env, null, {
      source: "cron",
      level: "warn",
      message: `Tesla scheduled check failed: ${error?.message || error}`,
      error,
      path: "/cron/tesla",
    });
    return { status: "error", error: error?.message || "Unknown error" };
  }
}

// HTTP route handlers --------------------------------------------------------

function telegramMeta(env, settings) {
  return {
    configured: telegramConfigured(env),
    lastNotifiedVersion: settings.tesla_notified_version || null,
    lastNotifiedAt: settings.tesla_notified_at || null,
  };
}

async function handleCallback(request, env, waitUntil) {
  const url = new URL(request.url);
  const redirectError = (code) => Response.redirect(`${url.origin}/tesla/#error=${encodeURIComponent(code)}`, 302);

  const oauthError = url.searchParams.get("error");
  if (oauthError) return redirectError(oauthError);

  const state = url.searchParams.get("state");
  if (!await verifyOAuthState(state, env.INVESTMENTS_ACCESS_KEY)) {
    return redirectError("invalid_state");
  }

  const code = url.searchParams.get("code");
  if (!code) return redirectError("missing_code");
  if (!teslaConfigured(env)) return redirectError("not_configured");

  try {
    const redirectUri = `${url.origin}/api/tesla/callback`;
    const tokens = await exchangeOAuthCode(env, code, redirectUri);
    const accessToken = tokens.access_token;
    const refreshToken = tokens.refresh_token;
    if (!accessToken || !refreshToken) return redirectError("token_missing");

    // Discover regional Fleet API endpoint (default EU).
    let fleetBase = DEFAULT_FLEET_BASE;
    try {
      const regionRes = await teslaFleetRequest(env, {
        method: "GET",
        path: "/api/1/users/region",
        token: accessToken,
        baseUrl: DEFAULT_FLEET_BASE,
        waitUntil,
      });
      fleetBase = validFleetBase(regionRes?.response?.fleet_api_base_url);
    } catch {
      fleetBase = DEFAULT_FLEET_BASE;
    }

    const expiresAt = Date.now() + (Number(tokens.expires_in) || 28800) * 1000;
    const settings = {
      tesla_access_token: accessToken,
      tesla_refresh_token: refreshToken,
      tesla_token_expires_at: String(expiresAt),
      tesla_region: fleetBase,
      tesla_superchargers_synced_at: null,
    };
    await writeSettings(env, settings);

    await registerPartnerAccount(env, url.hostname, fleetBase, waitUntil);

    // Best-effort initial vehicle + data fetch so /tesla opens with live data.
    try {
      const fullSettings = await readSettings(env, TESLA_SETTING_KEYS);
      await fetchVehiclesAndMaybeData(env, fullSettings, { forceData: true, waitUntil });
    } catch (error) {
      logError(env, waitUntil, {
        source: "tesla",
        level: "warn",
        message: `Initial vehicle fetch after OAuth failed: ${error?.message || error}`,
        path: "/api/tesla/callback",
      });
    }

    return Response.redirect(`${url.origin}/tesla/#connected`, 302);
  } catch (error) {
    logError(env, waitUntil, {
      source: "tesla",
      message: `Tesla OAuth callback failed: ${error?.message || error}`,
      error,
      path: "/api/tesla/callback",
    });
    return redirectError("oauth_failed");
  }
}

async function handleImage(request, env) {
  if (!await validSession(request, env)) {
    return json({ error: "Invalid access key." }, 401);
  }
  const settings = await readSettings(env, ["tesla_vehicle_cache"]);
  const { vehicleConfig } = readCachedVehicle(settings);
  const view = new URL(request.url).searchParams.get("view") || "front";
  const imageUrl = buildCompositorUrl(vehicleConfig, view);
  if (!imageUrl) {
    return json({ error: "No vehicle image configuration is cached." }, 404);
  }

  const upstream = await fetch(imageUrl, {
    cf: { cacheEverything: true, cacheTtl: 86400 },
  });
  if (upstream.status === 404) {
    return json({ error: "Vehicle image not found." }, 404);
  }
  if (!upstream.ok) {
    return json({ error: "Could not load vehicle image." }, 502);
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "image/png",
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
      "Referrer-Policy": "no-referrer",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    },
  });
}

// Both counters cover Tesla's own statistics period. Local trip history
// starts at a different time and cannot tell manual from assisted miles.
const FSD_COUNTERS = ["MilesSinceReset", "SelfDrivingMilesSinceReset"];
export function computeFsdStats(vehicle) {
  const { MilesSinceReset: total, SelfDrivingMilesSinceReset: assisted } = vehicle?.drivingCounters || {};
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(assisted) || assisted < 0 || assisted > total) return null;
  return {
    period: "sinceReset",
    percent: round1(100 * assisted / total),
    fsdMiles: round1(assisted),
    manualMiles: round1(total - assisted),
    totalMiles: round1(total),
  };
}

async function handleStatus(env) {
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  const connected = Boolean(settings.tesla_refresh_token);
  const { vehicle } = readCachedVehicle(settings);
  const fsd = connected ? computeFsdStats(vehicle) : null;
  return json({
    configured: {
      tesla: teslaConfigured(env),
      telegram: telegramConfigured(env),
      virtualKey: Boolean(env?.TESLA_PRIVATE_KEY),
    },
    connected,
    vehicle: connected ? summarizeVehicle(vehicle) : null,
    fsd,
    telegram: telegramMeta(env, settings),
  });
}

async function computeChargingStats(db, vin) {
  if (!db || !vin) return { avgDaysBetweenCharges: null, chargesLast4Weeks: 0, lastCharge: null, trend: [], charges: [] };
  try {
    await ensureDrivesTables(db);
    const now = new Date();
    const since28Iso = new Date(now.getTime() - 28 * 24 * 60 * 60 * 1000).toISOString();
    const yearStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
    const allRes = await db.prepare(
      "SELECT name, energy_kwh, cost, currency, started_at, source FROM tesla_superchargers WHERE vin = ? ORDER BY started_at ASC, id ASC",
    ).bind(vin).all();
    const rows = allRes.results || [];
    const charges = rows.map((r) => ({
      name: r.name || null,
      energyKwh: numOrNull(r.energy_kwh),
      cost: numOrNull(r.cost),
      currency: r.currency || "GBP",
      startedAt: r.started_at || null,
      source: r.source || "history",
    }));
    const lastCharge = charges.length ? charges[charges.length - 1] : null;

    const yearStartMs = yearStart.getTime();
    const allTimes = rows
      .map((r) => Date.parse(r.started_at))
      .filter((t) => Number.isFinite(t) && t >= yearStartMs);

    // Collapse stops within 6 hours (e.g. a road trip with two charges) into one charging day.
    const allStops = [];
    for (const t of allTimes) {
      if (!allStops.length || t - allStops[allStops.length - 1] > 6 * 60 * 60 * 1000) allStops.push(t);
    }

    const since28Ms = Date.parse(since28Iso);
    const recentStops = allStops.filter((t) => t >= since28Ms);
    const avgDaysBetweenCharges = recentStops.length >= 2
      ? Math.round((28 / recentStops.length) * 10) / 10
      : null;

    // 12-month monthly trend of avg days between charges.
    const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const byMonth = new Map();
    for (const t of allStops) {
      const d = new Date(t);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      byMonth.set(key, (byMonth.get(key) || 0) + 1);
    }
    const trend = [];
    for (let i = 11; i >= 0; i -= 1) {
      const mStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      const y = mStart.getUTCFullYear();
      const m = mStart.getUTCMonth();
      const key = `${y}-${String(m + 1).padStart(2, "0")}`;
      const daysInMonth = i === 0 ? Math.max(1, now.getUTCDate()) : new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const count = byMonth.get(key) || 0;
      const avgDays = count > 0 ? Math.round((daysInMonth / count) * 10) / 10 : null;
      trend.push({ month: key, label: MONTH_NAMES[m], avgDays, charges: count });
    }

    return { avgDaysBetweenCharges, chargesLast4Weeks: recentStops.length, lastCharge, trend, charges };
  } catch {
    return { avgDaysBetweenCharges: null, chargesLast4Weeks: 0, lastCharge: null, trend: [], charges: [] };
  }
}

async function computeRangeStats(db, vin, currentFullRange = null) {
  const current = numOrNull(currentFullRange);
  if (!db || !vin) return { current, avg12m: current, trend: [] };
  try {
    await ensureDrivesTables(db);
    const now = new Date();
    const yearStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
    const sinceDate = yearStart.toISOString().slice(0, 10);
    const res = await db.prepare(
      "SELECT recorded_date, full_range_miles FROM tesla_range_history WHERE vin = ? AND recorded_date >= ? ORDER BY recorded_date ASC",
    ).bind(vin, sinceDate).all();
    const rows = (res.results || []).filter((r) => Number.isFinite(Number(r.full_range_miles)) && Number(r.full_range_miles) > 50);

    const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const byMonth = new Map();
    let totalMiles = 0;
    for (const r of rows) {
      const key = String(r.recorded_date || "").slice(0, 7);
      const val = Number(r.full_range_miles);
      totalMiles += val;
      const bucket = byMonth.get(key) || { sum: 0, count: 0 };
      bucket.sum += val;
      bucket.count += 1;
      byMonth.set(key, bucket);
    }
    // Include live reading in current month if no sample saved yet today.
    const thisMonthKey = now.toISOString().slice(0, 7);
    if (current != null && !byMonth.has(thisMonthKey)) {
      byMonth.set(thisMonthKey, { sum: current, count: 1 });
    }
    const trend = [];
    for (let i = 11; i >= 0; i -= 1) {
      const mStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      const y = mStart.getUTCFullYear();
      const m = mStart.getUTCMonth();
      const key = `${y}-${String(m + 1).padStart(2, "0")}`;
      const bucket = byMonth.get(key);
      const avgMiles = bucket ? Math.round((bucket.sum / bucket.count) * 10) / 10 : null;
      trend.push({ month: key, label: MONTH_NAMES[m], avgMiles, samples: bucket ? bucket.count : 0 });
    }
    const latestSample = rows.length ? Math.round(Number(rows[rows.length - 1].full_range_miles) * 10) / 10 : null;
    const avg12m = rows.length ? Math.round((totalMiles / rows.length) * 10) / 10 : current;
    return { current: current ?? latestSample, avg12m, trend };
  } catch {
    return { current, avg12m: current, trend: [] };
  }
}

async function handleVehicle(request, env, waitUntil) {
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  const configured = {
    tesla: teslaConfigured(env),
    telegram: telegramConfigured(env),
    virtualKey: Boolean(env?.TESLA_PRIVATE_KEY),
  };
  const connected = Boolean(settings.tesla_refresh_token);
  const updateHistory = parseJson(settings.tesla_update_history, []);

  if (!connected) {
    return json({
      configured,
      connected: false,
      stale: false,
      asleep: false,
      error: null,
      vehicles: [],
      vehicle: null,
      telegram: telegramMeta(env, settings),
      updateHistory: Array.isArray(updateHistory) ? updateHistory : [],
    });
  }

  const forceRefresh = new URL(request.url).searchParams.get("refresh") === "1";
  const cached = readCachedVehicle(settings);
  const cachedVehicles = readCachedVehicles(settings);
  const updatedAtMs = Number(settings.tesla_vehicle_updated_at || 0);
  const cacheFresh = Boolean(cached.vehicle && updatedAtMs && (Date.now() - updatedAtMs < VEHICLE_CACHE_TTL_MS));

  const vinForStats = settings.tesla_vin || cached.vehicle?.vin || cachedVehicles[0]?.vin || null;
  const sentrySchedule = readSentrySchedule(settings);

  if (!forceRefresh && cacheFresh) {
    const [chargingStats, rangeStats] = await Promise.all([
      computeChargingStats(env?.INVESTMENTS_DB, vinForStats),
      computeRangeStats(env?.INVESTMENTS_DB, vinForStats, cached.vehicle?.charge?.fullRangeMiles),
    ]);
    return json({
      configured,
      connected: true,
      stale: false,
      asleep: cached.vehicle.state !== "online",
      error: null,
      vehicles: cachedVehicles,
      vehicle: cached.vehicle,
      chargingStats,
      rangeStats,
      fsd: computeFsdStats(cached.vehicle),
      sentrySchedule,
      telegram: telegramMeta(env, settings),
      updateHistory: Array.isArray(updateHistory) ? updateHistory : [],
    });
  }

  try {
    const live = await fetchVehiclesAndMaybeData(env, settings, { forceData: true, waitUntil });
    const latestHistory = parseJson(settings.tesla_update_history, []);
    const statsVin = live.vehicle?.vin || vinForStats;
    const [chargingStats, rangeStats] = await Promise.all([
      computeChargingStats(env?.INVESTMENTS_DB, statsVin),
      computeRangeStats(env?.INVESTMENTS_DB, statsVin, live.vehicle?.charge?.fullRangeMiles),
    ]);
    return json({
      configured,
      connected: true,
      stale: live.stale,
      asleep: live.asleep,
      error: null,
      vehicles: live.vehicles,
      vehicle: live.vehicle,
      chargingStats,
      rangeStats,
      fsd: computeFsdStats(live.vehicle),
      sentrySchedule,
      telegram: telegramMeta(env, settings),
      updateHistory: Array.isArray(latestHistory) ? latestHistory : [],
    });
  } catch (error) {
    logError(env, waitUntil, {
      source: "tesla",
      level: "warn",
      message: `Tesla vehicle refresh failed: ${error?.message || error}`,
      error,
      path: "/api/tesla/vehicle",
    });
    const [chargingStats, rangeStats] = await Promise.all([
      computeChargingStats(env?.INVESTMENTS_DB, vinForStats),
      computeRangeStats(env?.INVESTMENTS_DB, vinForStats, cached.vehicle?.charge?.fullRangeMiles),
    ]);
    return json({
      configured,
      connected: true,
      stale: true,
      asleep: cached.vehicle ? cached.vehicle.state !== "online" : false,
      error: error?.status === 401
        ? "Tesla session expired. Please reconnect your Tesla account."
        : "Could not refresh vehicle data from Tesla.",
      vehicles: cachedVehicles,
      vehicle: cached.vehicle,
      chargingStats,
      rangeStats,
      fsd: computeFsdStats(cached.vehicle),
      sentrySchedule,
      telegram: telegramMeta(env, settings),
      updateHistory: Array.isArray(updateHistory) ? updateHistory : [],
    });
  }
}

async function handleAuthStart(request, env) {
  if (!teslaConfigured(env)) {
    return json({ error: "Tesla Fleet API credentials have not been configured." }, 503);
  }
  const url = new URL(request.url);
  const state = await createOAuthState(env.INVESTMENTS_ACCESS_KEY);
  const params = new URLSearchParams({
    client_id: env.TESLA_CLIENT_ID,
    redirect_uri: `${url.origin}/api/tesla/callback`,
    response_type: "code",
    scope: "openid offline_access vehicle_device_data vehicle_location vehicle_cmds vehicle_charging_cmds",
    prompt_missing_scopes: "true",
    state,
  });
  return json({ url: `${TESLA_AUTH_BASE}/authorize?${params.toString()}` });
}

async function handleDisconnect(env) {
  const deletions = Object.fromEntries(TESLA_SETTING_KEYS.map((key) => [key, null]));
  await writeSettings(env, deletions);
  return json({ ok: true });
}

async function handleSelectVehicle(request, env, waitUntil) {
  const body = await request.json().catch(() => null);
  const vin = typeof body?.vin === "string" ? body.vin.trim() : "";
  if (!/^[A-Za-z0-9]{10,25}$/.test(vin)) {
    return json({ error: "A valid VIN is required." }, 400);
  }
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  if (!settings.tesla_refresh_token) {
    return json({ error: "Tesla account is not connected." }, 400);
  }
  const known = readCachedVehicles(settings);
  if (known.length > 0 && !known.some((v) => v.vin === vin)) {
    return json({ error: "Unknown vehicle VIN." }, 404);
  }
  await writeSettings(env, { tesla_vin: vin });
  settings.tesla_vin = vin;

  try {
    const live = await fetchVehiclesAndMaybeData(env, settings, { forceData: true, waitUntil });
    return json({ ok: true, vehicle: live.vehicle, asleep: live.asleep, stale: live.stale });
  } catch (error) {
    logError(env, waitUntil, {
      source: "tesla",
      level: "warn",
      message: `Tesla select-vehicle refresh failed: ${error?.message || error}`,
      error,
      path: "/api/tesla/select-vehicle",
    });
    return json({ ok: true, vehicle: null, stale: true });
  }
}

async function handleWake(env, waitUntil) {
  if (!teslaConfigured(env)) {
    return json({ error: "Tesla Fleet API credentials have not been configured." }, 503);
  }
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  if (!settings.tesla_refresh_token) {
    return json({ error: "Tesla account is not connected." }, 400);
  }
  const token = await getValidAccessToken(env, settings, waitUntil);
  const baseUrl = validFleetBase(settings.tesla_region);
  let vin = settings.tesla_vin || null;
  if (!vin) {
    const listRes = await teslaFleetRequest(env, {
      method: "GET",
      path: "/api/1/vehicles",
      token,
      baseUrl,
      waitUntil,
    });
    const vehicles = simplifyVehicleList(listRes?.response || []);
    vin = vehicles[0]?.vin || null;
    if (vin) {
      await writeSettings(env, { tesla_vin: vin, tesla_vehicles_cache: JSON.stringify(vehicles) });
      settings.tesla_vin = vin;
      settings.tesla_vehicles_cache = JSON.stringify(vehicles);
    }
  }
  if (!vin) {
    return json({ error: "No Tesla vehicle found on this account." }, 404);
  }

  const wakeRes = await teslaFleetRequest(env, {
    method: "POST",
    path: `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`,
    token,
    baseUrl,
    waitUntil,
  });
  const state = wakeRes?.response?.state || "asleep";
  const updateHistory = parseJson(settings.tesla_update_history, []);

  if (state === "online") {
    const live = await fetchVehiclesAndMaybeData(env, settings, { forceData: true, waitUntil });
    return json({
      ok: true,
      waking: false,
      state: live.vehicle?.state || "online",
      vehicles: live.vehicles,
      vehicle: live.vehicle,
      telegram: telegramMeta(env, settings),
      updateHistory: Array.isArray(updateHistory) ? updateHistory : [],
    });
  }

  const cached = readCachedVehicle(settings);
  return json({
    ok: true,
    waking: true,
    state,
    vehicles: readCachedVehicles(settings),
    vehicle: cached.vehicle && cached.vehicle.vin === vin ? cached.vehicle : null,
    telegram: telegramMeta(env, settings),
    updateHistory: Array.isArray(updateHistory) ? updateHistory : [],
  });
}

async function wakeVehicleUntilOnline(env, { vin, token, baseUrl, waitUntil }) {
  // Call wake_up ONCE (Tesla rate-limits repeated wake_up calls with 429),
  // then poll lightweight GET /vehicles every 3s until state === "online".
  const wakeRes = await teslaFleetRequest(env, {
    method: "POST",
    path: `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`,
    token,
    baseUrl,
    waitUntil,
  });
  if (wakeRes?.response?.state === "online") return true;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const listRes = await teslaFleetRequest(env, {
      method: "GET",
      path: "/api/1/vehicles",
      token,
      baseUrl,
      waitUntil,
    });
    const found = (listRes?.response || []).find((v) => v.vin === vin);
    if (found?.state === "online") return true;
  }
  return false;
}

async function executeSoftwareCommand(env, actionBytes, pathLabel, waitUntil, { optimisticUpdate = null, asleepMessage = "Vehicle didn't wake in time. Try again.", autoWake = true, domain = DOMAIN_INFOTAINMENT } = {}) {
  if (!env?.TESLA_PRIVATE_KEY) {
    return json({ error: "Virtual key (TESLA_PRIVATE_KEY) is not configured." }, 503);
  }
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  if (!settings.tesla_refresh_token) {
    return json({ error: "Tesla account is not connected." }, 400);
  }
  const cachedVehicles = readCachedVehicles(settings);
  const vin = settings.tesla_vin || cachedVehicles[0]?.vin || null;
  if (!vin) {
    return json({ error: "No vehicle is selected." }, 400);
  }

  const runCommand = async () => {
    const token = await getValidAccessToken(env, settings, waitUntil);
    const baseUrl = validFleetBase(settings.tesla_region);
    const sendCmd = () => sendSignedInfotainmentCommand({
      env,
      vin,
      token,
      baseUrl,
      actionBytes,
      domain,
      fleetRequest: (opts) => teslaFleetRequest(env, { ...opts, waitUntil }),
    });
    try {
      await sendCmd();
    } catch (firstErr) {
      if (autoWake && firstErr?.status === 408) {
        const woke = await wakeVehicleUntilOnline(env, { vin, token, baseUrl, waitUntil });
        if (!woke) throw firstErr;
        await sendCmd();
      } else {
        throw firstErr;
      }
    }
  };

  try {
    // Keep wake + command running on the Worker even if the user closes the app mid-request.
    const pending = runCommand();
    if (autoWake && typeof waitUntil === "function") waitUntil(pending.catch(() => {}));
    await pending;
  } catch (error) {
    logError(env, waitUntil, {
      source: "tesla",
      level: "warn",
      message: `Tesla command failed: ${error?.message || error}`,
      error,
      path: pathLabel,
    });
    if (error?.status === 408) {
      return json({ error: asleepMessage }, 409);
    }
    if (error?.status === 401) {
      return json({ error: "Tesla rejected the command — reconnect Tesla in Settings to enable Vehicle Commands." }, 403);
    }
    const status = error?.status && error.status >= 400 && error.status < 600 ? error.status : 502;
    return json({ error: error?.message || "Could not send command to vehicle." }, status);
  }

  const cached = readCachedVehicle(settings);
  let vehicle = cached.vehicle;
  try {
    const live = await fetchVehiclesAndMaybeData(env, settings, { forceData: true, waitUntil });
    vehicle = live.vehicle || vehicle;
  } catch {
    // Immediate refresh is optional after a succeeded command.
  }
  // Tesla's vehicle_data can lag 1-2s behind a just-succeeded command (e.g. Climate Off
  // still reporting is_climate_on: true), so always apply optimisticUpdate to the response & cache.
  if (vehicle && typeof optimisticUpdate === "function") {
    vehicle = optimisticUpdate(vehicle);
    await updateVehicleCache(env, settings, (held) => held.vehicle?.vin === vehicle.vin
      ? { ...held, vehicle: optimisticUpdate(held.vehicle) }
      : null).catch(() => {});
  }
  return json({ ok: true, vehicle });
}

async function handleScheduleSoftwareUpdate(request, env, waitUntil) {
  const body = await request.json().catch(() => null);
  const rawOffset = body?.offsetSec === undefined ? 0 : Number(body.offsetSec);
  if (!Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > 604800) {
    return json({ error: "offsetSec must be an integer between 0 and 604800." }, 400);
  }
  return executeSoftwareCommand(env, encodeScheduleUpdateAction(rawOffset), "/api/tesla/software/schedule", waitUntil);
}

async function handleCancelSoftwareUpdate(env, waitUntil) {
  return executeSoftwareCommand(env, encodeCancelUpdateAction(), "/api/tesla/software/cancel", waitUntil);
}

async function handleClimatePower(request, env, waitUntil) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.on !== "boolean") {
    return json({ error: "on must be a boolean." }, 400);
  }
  const powerOn = body.on;
  return executeSoftwareCommand(env, encodeClimatePowerAction(powerOn), "/api/tesla/climate/power", waitUntil, {
    autoWake: true,
    asleepMessage: "Vehicle didn't wake in time. Try again.",
    optimisticUpdate: (v) => ({
      ...v,
      state: "online",
      climate: { ...(v.climate || {}), isClimateOn: powerOn },
    }),
  });
}

async function handleClimateTemp(request, env, waitUntil) {
  const body = await request.json().catch(() => null);
  const rawTemp = Number(body?.tempC);
  if (!body || body.tempC === undefined || !Number.isFinite(rawTemp) || rawTemp < 15 || rawTemp > 28) {
    return json({ error: "tempC must be a number between 15 and 28." }, 400);
  }
  const tempC = Math.round(rawTemp * 2) / 2;
  return executeSoftwareCommand(env, encodeClimateTempAction(tempC), "/api/tesla/climate/temp", waitUntil, {
    asleepMessage: "Vehicle is asleep. Wake it before changing cabin temperature.",
    optimisticUpdate: (v) => ({
      ...v,
      climate: { ...(v.climate || {}), driverTempSettingC: tempC, passengerTempSettingC: tempC },
    }),
  });
}

async function handleSentryMode(request, env, waitUntil) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.on !== "boolean") {
    return json({ error: "on must be a boolean." }, 400);
  }
  const on = body.on;
  return executeSoftwareCommand(env, encodeSentryModeAction(on), "/api/tesla/security/sentry", waitUntil, {
    autoWake: true,
    asleepMessage: "Vehicle didn't wake in time. Try again.",
    optimisticUpdate: (v) => ({
      ...v,
      state: "online",
      stateInfo: { ...(v.stateInfo || {}), sentryMode: on },
    }),
  });
}

async function handleSentrySchedule(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.enabled !== "boolean") {
    return json({ error: "enabled must be a boolean." }, 400);
  }
  if (!body.enabled) {
    await writeSettings(env, { tesla_sentry_schedule: null });
    return json({ ok: true, sentrySchedule: null });
  }
  const start = typeof body.start === "string" ? body.start.trim() : "";
  const end = typeof body.end === "string" ? body.end.trim() : "";
  const repeat = body.repeat === "daily" ? "daily" : "once";
  if (!SENTRY_TIME_RE.test(start) || !SENTRY_TIME_RE.test(end)) {
    return json({ error: "Enter valid start and end times (HH:MM)." }, 400);
  }
  if (start === end) {
    return json({ error: "Start and end times must be different." }, 400);
  }
  const schedule = { enabled: true, start, end, repeat, lastActionKey: null };
  await writeSettings(env, { tesla_sentry_schedule: JSON.stringify(schedule) });
  return json({ ok: true, sentrySchedule: schedule });
}

async function handleLock(request, env, waitUntil) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.locked !== "boolean") {
    return json({ error: "locked must be a boolean." }, 400);
  }
  const locked = body.locked;
  return executeSoftwareCommand(env, encodeRkeLockAction(locked), "/api/tesla/security/lock", waitUntil, {
    autoWake: true,
    domain: DOMAIN_VEHICLE_SECURITY,
    asleepMessage: "Vehicle didn't wake in time. Try again.",
    optimisticUpdate: (v) => ({
      ...v,
      state: "online",
      stateInfo: { ...(v.stateInfo || {}), locked },
    }),
  });
}

// Location, journey tracking, hotspots, mileage & tile proxy -----------------

const drivesTablesReady = new WeakMap();

async function ensureDrivesTables(db) {
  if (!db) return;
  let ready = drivesTablesReady.get(db);
  if (!ready) {
    ready = (async () => {
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS tesla_positions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          vin TEXT NOT NULL,
          recorded_at TEXT NOT NULL,
          lat REAL NOT NULL,
          lng REAL NOT NULL,
          odometer REAL,
          battery_level INTEGER,
          shift_state TEXT,
          speed_mph REAL,
          state TEXT,
          fsd_miles REAL,
          reset_miles REAL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_tesla_positions_vin_time ON tesla_positions(vin, recorded_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS tesla_drives (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          vin TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          start_lat REAL NOT NULL,
          start_lng REAL NOT NULL,
          end_lat REAL NOT NULL,
          end_lng REAL NOT NULL,
          start_odometer REAL,
          end_odometer REAL,
          distance_miles REAL NOT NULL,
          start_battery INTEGER,
          end_battery INTEGER,
          start_fsd_miles REAL,
          end_fsd_miles REAL,
          fsd_miles REAL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_tesla_drives_vin_time ON tesla_drives(vin, ended_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS tesla_superchargers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          vin TEXT NOT NULL,
          session_id TEXT,
          name TEXT,
          lat REAL NOT NULL,
          lng REAL NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          energy_kwh REAL,
          peak_kw REAL,
          cost REAL,
          currency TEXT,
          source TEXT NOT NULL DEFAULT 'live'
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_tesla_superchargers_vin_time ON tesla_superchargers(vin, started_at)"),
        db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_tesla_superchargers_vin_session ON tesla_superchargers(vin, session_id) WHERE session_id IS NOT NULL"),
        db.prepare(`CREATE TABLE IF NOT EXISTS tesla_range_history (
          vin TEXT NOT NULL,
          recorded_date TEXT NOT NULL,
          full_range_miles REAL NOT NULL,
          PRIMARY KEY (vin, recorded_date)
        )`),
      ]);
      const alterCols = [
        "ALTER TABLE tesla_positions ADD COLUMN fsd_miles REAL",
        "ALTER TABLE tesla_positions ADD COLUMN reset_miles REAL",
        "ALTER TABLE tesla_drives ADD COLUMN start_fsd_miles REAL",
        "ALTER TABLE tesla_drives ADD COLUMN end_fsd_miles REAL",
        "ALTER TABLE tesla_drives ADD COLUMN fsd_miles REAL",
      ];
      for (const sql of alterCols) {
        try {
          await db.prepare(sql).run();
        } catch (err) {
          if (!/duplicate column/i.test(String(err?.message || err))) throw err;
        }
      }
    })().catch((err) => {
      drivesTablesReady.delete(db);
      throw err;
    });
    drivesTablesReady.set(db, ready);
  }
  await ready;
}

function computeDriveFsdMiles(startFsd, endFsd, distanceMiles) {
  const start = numOrNull(startFsd);
  const end = numOrNull(endFsd);
  if (start !== null && end !== null && end >= start) {
    return round1(Math.max(0, Math.min(end - start, Number(distanceMiles) || 0)));
  }
  return null;
}

function formatDriveFsd(drive, distanceMiles) {
  if (drive?.fsd_miles != null && Number.isFinite(Number(drive.fsd_miles))) {
    const dist = Number(distanceMiles) || 0;
    const fsdMiles = round1(Math.max(0, Math.min(Number(drive.fsd_miles), dist)));
    const manualMiles = round1(Math.max(0, dist - fsdMiles));
    const fsdPercent = dist > 0 ? round1((100 * fsdMiles) / dist) : null;
    return { fsdMiles, manualMiles, fsdPercent };
  }
  return { fsdMiles: null, manualMiles: null, fsdPercent: null };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isSupercharging(charge) {
  if (!charge) return false;
  const brand = String(charge.fastChargerBrand || "").toLowerCase();
  const type = String(charge.fastChargerType || "").toLowerCase();
  const charging = charge.chargingState === "Charging" || charge.chargingState === "Starting" || charge.chargingState === "Complete";
  if (!charging) return false;
  if (brand === "tesla") return true;
  if (type.includes("supercharger")) return true;
  if (charge.fastChargerPresent === true && (!brand || brand === "<invalid>")) return true;
  return false;
}

const AC_CHARGE_RATE_GBP_PER_KWH = 0.33;
const AC_CHARGE_SITE_NAME = "Home AC";

async function recordSuperchargerVisit(db, vin, normalized) {
  const lat = normalized?.drive?.lat;
  const lng = normalized?.drive?.lng;
  const shiftState = normalized?.drive?.shiftState || null;
  const speedMph = numOrNull(normalized?.drive?.speedMph);
  const isParked = (!shiftState || shiftState === "P") && (speedMph === null || speedMph < 2);
  if (!isParked) return false;
  const charge = normalized?.charge;
  const isSuper = isSupercharging(charge);
  const isAcCharging = !isSuper
    && (charge?.chargingState === "Charging" || charge?.chargingState === "Complete")
    && numOrNull(charge?.chargeEnergyAddedKwh) > 0.5;
  if (!db || !vin || !Number.isFinite(lat) || !Number.isFinite(lng) || (!isSuper && !isAcCharging)) {
    return false;
  }
  const nowIso = normalized.updatedAt || new Date().toISOString();
  const nowMs = Date.parse(nowIso) || Date.now();
  const energyKwh = numOrNull(charge.chargeEnergyAddedKwh);
  const peakKw = numOrNull(charge.chargerPowerKw);
  const source = isSuper ? "live" : "ac";
  const siteName = isSuper ? null : AC_CHARGE_SITE_NAME;
  const estCost = !isSuper && energyKwh !== null ? Math.round(energyKwh * AC_CHARGE_RATE_GBP_PER_KWH * 100) / 100 : null;
  const currency = !isSuper && estCost !== null ? "GBP" : null;

  const last = await db.prepare(
    "SELECT * FROM tesla_superchargers WHERE vin = ? AND source = ? ORDER BY started_at DESC, id DESC LIMIT 1",
  ).bind(vin, source).first();

  const lastMs = Date.parse(last?.ended_at || last?.started_at || "") || 0;
  const sameSession = last
    && (nowMs - lastMs) < 6 * 60 * 60 * 1000
    && haversineMeters(Number(last.lat), Number(last.lng), lat, lng) < 300;

  if (sameSession) {
    const bestEnergy = Math.max(Number(last.energy_kwh || 0), Number(energyKwh || 0)) || null;
    const bestKw = Math.max(Number(last.peak_kw || 0), Number(peakKw || 0)) || null;
    const bestCost = !isSuper && bestEnergy !== null
      ? Math.round(bestEnergy * AC_CHARGE_RATE_GBP_PER_KWH * 100) / 100
      : (last.cost ?? estCost);
    await db.prepare(
      "UPDATE tesla_superchargers SET ended_at = ?, energy_kwh = ?, peak_kw = ?, cost = ?, currency = COALESCE(currency, ?) WHERE id = ?",
    ).bind(nowIso, bestEnergy, bestKw, bestCost, currency, last.id).run();
    return true;
  }

  await db.prepare(`
    INSERT INTO tesla_superchargers (vin, name, lat, lng, started_at, ended_at, energy_kwh, peak_kw, cost, currency, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(vin, siteName, lat, lng, nowIso, nowIso, energyKwh, peakKw, estCost, currency, source).run();
  return true;
}

export async function recordPositionAndDrive(env, normalized) {
  try {
    const db = env?.INVESTMENTS_DB;
    const vin = normalized?.vin;
    const lat = normalized?.drive?.lat;
    const lng = normalized?.drive?.lng;
    if (!db || !vin || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { recorded: false, driveRecorded: false };
    }
    await ensureDrivesTables(db);
    await recordSuperchargerVisit(db, vin, normalized).catch(() => {});
    const fullRange = numOrNull(normalized.charge?.fullRangeMiles);
    if (fullRange !== null && fullRange > 50 && fullRange < 600) {
      const recDate = String(normalized.updatedAt || new Date().toISOString()).slice(0, 10);
      await db.prepare(
        "INSERT OR REPLACE INTO tesla_range_history (vin, recorded_date, full_range_miles) VALUES (?, ?, ?)",
      ).bind(vin, recDate, Math.round(fullRange * 10) / 10).run().catch(() => {});
    }

    const odometer = normalized.stateInfo?.odometerMiles ?? null;
    const batteryLevel = normalized.charge?.batteryLevel ?? null;
    const shiftState = normalized.drive?.shiftState || null;
    const speedMph = normalized.drive?.speedMph ?? null;
    const state = normalized.state || "online";
    const recordedAt = normalized.updatedAt || new Date().toISOString();
    const fsdCounter = numOrNull(normalized.drivingCounters?.SelfDrivingMilesSinceReset);
    const resetCounter = numOrNull(normalized.drivingCounters?.MilesSinceReset);

    const prev = await db.prepare(
      "SELECT * FROM tesla_positions WHERE vin = ? ORDER BY recorded_at DESC, id DESC LIMIT 1",
    ).bind(vin).first();

    const odoDiff = (odometer !== null && prev?.odometer != null)
      ? odometer - Number(prev.odometer)
      : 0;
    const distM = prev ? haversineMeters(Number(prev.lat), Number(prev.lng), lat, lng) : Infinity;
    const shiftChanged = prev ? (prev.shift_state || null) !== shiftState : true;

    if (prev && odoDiff < 0.2 && distM < 100 && !shiftChanged) {
      return { recorded: false, driveRecorded: false };
    }

    await db.prepare(`
      INSERT INTO tesla_positions (vin, recorded_at, lat, lng, odometer, battery_level, shift_state, speed_mph, state, fsd_miles, reset_miles)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(vin, recordedAt, lat, lng, odometer, batteryLevel, shiftState, speedMph, state, fsdCounter, resetCounter).run();

    let driveRecorded = false;
    const isParked = !shiftState || shiftState === "P";
    if (prev && isParked && odometer !== null) {
      const lastDrive = await db.prepare(
        "SELECT * FROM tesla_drives WHERE vin = ? ORDER BY ended_at DESC, id DESC LIMIT 1",
      ).bind(vin).first();
      const since = lastDrive?.ended_at || "";

      // If a late odometer tick arrives right after parking at the same spot,
      // extend the just-closed journey instead of inserting a duplicate.
      const lastEndMs = Date.parse(lastDrive?.ended_at || "") || 0;
      const nowMs = Date.parse(recordedAt) || Date.now();
      const sameParkSpot = lastDrive
        && (nowMs - lastEndMs) >= 0
        && (nowMs - lastEndMs) < 3 * 60 * 1000
        && haversineMeters(Number(lastDrive.end_lat), Number(lastDrive.end_lng), lat, lng) < 150
        && odometer > Number(lastDrive.end_odometer);
      if (sameParkSpot) {
        const updatedDist = round1(odometer - Number(lastDrive.start_odometer));
        if (updatedDist !== null && updatedDist >= 0.3) {
          const nextEndFsd = fsdCounter !== null ? fsdCounter : numOrNull(lastDrive.end_fsd_miles);
          const updatedFsd = computeDriveFsdMiles(lastDrive.start_fsd_miles, nextEndFsd, updatedDist);
          await db.prepare(
            "UPDATE tesla_drives SET ended_at = ?, end_odometer = ?, distance_miles = ?, end_battery = ?, end_fsd_miles = COALESCE(?, end_fsd_miles), fsd_miles = ? WHERE id = ?",
          ).bind(recordedAt, odometer, updatedDist, batteryLevel, fsdCounter, updatedFsd, lastDrive.id).run();
          driveRecorded = true;
        }
      } else {
        // Prefer the last parked position at/after the previous drive ended so
        // intermediate driving telemetry points merge into one full journey.
        let startPos = await db.prepare(`
          SELECT * FROM tesla_positions
          WHERE vin = ? AND recorded_at < ? AND recorded_at >= ?
            AND (shift_state IS NULL OR shift_state = 'P')
            AND odometer IS NOT NULL
          ORDER BY recorded_at DESC, id DESC LIMIT 1
        `).bind(vin, recordedAt, since).first();
        if (!startPos) startPos = prev;

        if (startPos && startPos.odometer != null) {
          const distanceMiles = round1(odometer - Number(startPos.odometer));
          if (distanceMiles !== null && distanceMiles >= 0.3) {
            // Use the first non-parked row as started_at so duration reflects the
            // actual drive rather than how long the car was parked beforehand.
            const firstMoving = await db.prepare(`
              SELECT recorded_at FROM tesla_positions
              WHERE vin = ? AND recorded_at > ? AND recorded_at <= ?
                AND ((shift_state IS NOT NULL AND shift_state != 'P') OR speed_mph > 0)
              ORDER BY recorded_at ASC, id ASC LIMIT 1
            `).bind(vin, startPos.recorded_at, recordedAt).first();
            const startedAt = firstMoving?.recorded_at || startPos.recorded_at;
            const startFsd = numOrNull(startPos.fsd_miles);
            const endFsd = fsdCounter;
            const fsdMiles = computeDriveFsdMiles(startFsd, endFsd, distanceMiles);
            await db.prepare(`
              INSERT INTO tesla_drives (
                vin, started_at, ended_at, start_lat, start_lng, end_lat, end_lng,
                start_odometer, end_odometer, distance_miles, start_battery, end_battery,
                start_fsd_miles, end_fsd_miles, fsd_miles
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              vin,
              startedAt,
              recordedAt,
              Number(startPos.lat),
              Number(startPos.lng),
              lat,
              lng,
              Number(startPos.odometer),
              odometer,
              distanceMiles,
              startPos.battery_level ?? null,
              batteryLevel,
              startFsd,
              endFsd,
              fsdMiles,
            ).run();
            driveRecorded = true;
          }
        }
      }
    }

    return { recorded: true, driveRecorded };
  } catch (error) {
    logError(env, null, {
      source: "tesla",
      level: "warn",
      message: `recordPositionAndDrive failed: ${error?.message || error}`,
      error,
      path: "/api/tesla/drive",
    });
    return { recorded: false, driveRecorded: false };
  }
}

function buildHotspots(drives, positions) {
  const points = drives.length > 0
    ? drives.map((d) => ({ lat: Number(d.end_lat), lng: Number(d.end_lng), at: d.ended_at }))
    : positions
      .filter((p) => !p.shift_state || p.shift_state === "P")
      .map((p) => ({ lat: Number(p.lat), lng: Number(p.lng), at: p.recorded_at }));

  const cells = new Map();
  for (const pt of points) {
    if (!Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) continue;
    const key = `${Math.round(pt.lat * 750) / 750}|${Math.round(pt.lng * 500) / 500}`;
    const cell = cells.get(key) || { sumLat: 0, sumLng: 0, visits: 0, lastVisitedAt: "" };
    cell.sumLat += pt.lat;
    cell.sumLng += pt.lng;
    cell.visits += 1;
    if (pt.at && pt.at > cell.lastVisitedAt) cell.lastVisitedAt = pt.at;
    cells.set(key, cell);
  }

  return [...cells.values()]
    .map((cell) => ({
      lat: Math.round((cell.sumLat / cell.visits) * 100000) / 100000,
      lng: Math.round((cell.sumLng / cell.visits) * 100000) / 100000,
      visits: cell.visits,
      lastVisitedAt: cell.lastVisitedAt || null,
    }))
    .sort((a, b) => b.visits - a.visits || String(b.lastVisitedAt || "").localeCompare(String(a.lastVisitedAt || "")))
    .slice(0, 30);
}

function buildSuperchargers(rows, namedChargers = [], namedPlaces = []) {
  const clusters = [];
  for (const named of [...(Array.isArray(namedChargers) ? namedChargers : []), ...(Array.isArray(namedPlaces) ? namedPlaces : [])]) {
    const lat = Number(named?.lat);
    const lng = Number(named?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !named?.name) continue;
    clusters.push({
      sumLat: lat,
      sumLng: lng,
      coordCount: 1,
      visits: 0,
      name: String(named.name).trim(),
      kind: named.kind || "ac",
      lastVisitedAt: "",
      totalKwh: 0,
      peakKw: 0,
      totalCost: 0,
      currency: "GBP",
      rateGbp: numOrNull(named.rateGbp),
    });
  }
  for (const row of rows || []) {
    const lat = Number(row.lat);
    const lng = Number(row.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    let match = clusters.find((c) => c.kind !== "home" && haversineMeters(c.sumLat / c.coordCount, c.sumLng / c.coordCount, lat, lng) < 300);
    if (!match) {
      match = { sumLat: 0, sumLng: 0, coordCount: 0, visits: 0, name: null, kind: row.source === "ac" ? "ac" : "supercharger", lastVisitedAt: "", totalKwh: 0, peakKw: 0, totalCost: 0, currency: null, rateGbp: null };
      clusters.push(match);
    }
    if (!match.rateGbp) {
      match.sumLat += lat;
      match.sumLng += lng;
      match.coordCount += 1;
    }
    match.visits += 1;
    if (row.name && !match.name) match.name = String(row.name).trim();
    const at = row.ended_at || row.started_at || "";
    if (at && at > match.lastVisitedAt) match.lastVisitedAt = at;
    if (Number.isFinite(Number(row.energy_kwh))) match.totalKwh += Number(row.energy_kwh);
    if (Number.isFinite(Number(row.peak_kw)) && Number(row.peak_kw) > match.peakKw) match.peakKw = Number(row.peak_kw);
    if (Number.isFinite(Number(row.cost)) && Number(row.cost) > 0) {
      match.totalCost += Number(row.cost);
      if (row.currency && !match.currency) match.currency = String(row.currency).trim().toUpperCase();
    }
  }
  return clusters
    .map((c) => ({
      lat: Math.round((c.sumLat / c.coordCount) * 100000) / 100000,
      lng: Math.round((c.sumLng / c.coordCount) * 100000) / 100000,
      name: c.name || "Tesla Supercharger",
      kind: c.kind || "supercharger",
      visits: c.visits,
      lastVisitedAt: c.lastVisitedAt || null,
      totalKwh: c.totalKwh > 0 ? round1(c.totalKwh) : null,
      peakKw: c.peakKw > 0 ? Math.round(c.peakKw) : null,
      totalCost: c.totalCost > 0 ? Math.round(c.totalCost * 100) / 100 : null,
      currency: c.currency || "GBP",
      rateGbp: c.rateGbp,
    }))
    .sort((a, b) => b.visits - a.visits || String(b.lastVisitedAt || "").localeCompare(String(a.lastVisitedAt || "")))
    .slice(0, 100);
}

const SUPERCHARGER_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

function extractChargingSessionCost(item) {
  const fees = Array.isArray(item?.fees) ? item.fees : [];
  let cost = 0;
  let hasCost = false;
  let currency = null;
  let usageKwh = 0;
  let hasUsage = false;
  for (const fee of fees) {
    const due = numOrNull(fee?.totalDue ?? fee?.totalBase);
    if (due !== null) {
      cost += due;
      hasCost = true;
      if (typeof fee?.currencyCode === "string" && fee.currencyCode.trim() && !currency) {
        currency = fee.currencyCode.trim().toUpperCase();
      }
    }
    const uom = String(fee?.uom || "").toLowerCase();
    const base = numOrNull(fee?.usageBase);
    if (base !== null && (!uom || uom.includes("kwh"))) {
      usageKwh += base;
      hasUsage = true;
    }
  }
  const totalKwh = numOrNull(item?.totalKwh) ?? (hasUsage ? round1(usageKwh) : null);
  return {
    cost: hasCost ? Math.round(cost * 100) / 100 : null,
    currency: currency || (hasCost ? "GBP" : null),
    energyKwh: totalKwh,
  };
}

async function geocodeSuperchargerSite(siteName, countryCode, coordsCache) {
  const key = `${siteName}|${countryCode || ""}`.toLowerCase();
  if (coordsCache[key]) return coordsCache[key];

  // Build candidate queries from most specific (Tesla Supercharger + site) to general (town + country).
  const cleaned = siteName.replace(/\s+/g, " ").trim();
  const parts = cleaned.split(/\s*-\s*/);
  const queries = [`Tesla Supercharger ${cleaned}`];
  if (parts.length > 1) {
    queries.push(`Tesla Supercharger ${parts[1]}, ${parts[0]}`);
    queries.push(`${parts[1]}, ${parts[0]}`);
  }
  queries.push(cleaned);

  const cc = countryCode ? `&countrycodes=${encodeURIComponent(String(countryCode).toLowerCase())}` : "";
  for (const q of queries) {
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}${cc}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": "RebeloStarter/1.0",
          Accept: "application/json",
        },
      });
      if (!res.ok) continue;
      const rows = await res.json().catch(() => []);
      const hit = Array.isArray(rows) ? rows[0] : null;
      const lat = numOrNull(hit?.lat);
      const lng = numOrNull(hit?.lon);
      if (lat !== null && lng !== null) {
        const coords = {
          lat: Math.round(lat * 100000) / 100000,
          lng: Math.round(lng * 100000) / 100000,
        };
        coordsCache[key] = coords;
        return coords;
      }
    } catch {
      // Try next fallback query.
    }
  }
  return null;
}

async function syncSuperchargerHistory(env, settings, vin, waitUntil) {
  const db = env?.INVESTMENTS_DB;
  if (!db || !vin || !settings.tesla_refresh_token) return;
  const lastSync = Number(settings.tesla_superchargers_synced_at || 0);
  if (lastSync && Date.now() - lastSync < SUPERCHARGER_SYNC_INTERVAL_MS) return;
  const coordsCache = parseJson(settings.tesla_site_coords_cache, {}) || {};
  let coordsDirty = false;
  try {
    const token = await getValidAccessToken(env, settings, waitUntil);
    const baseUrl = validFleetBase(settings.tesla_region);
    const PAGE_SIZE = 50;
    for (let pageNo = 1; pageNo <= 20; pageNo += 1) {
      const res = await teslaFleetRequest(env, {
        method: "GET",
        path: "/api/1/dx/charging/history",
        query: `vin=${encodeURIComponent(vin)}&pageNo=${pageNo}&pageSize=${PAGE_SIZE}`,
        token,
        baseUrl,
        waitUntil,
      });
      const list = Array.isArray(res?.data) ? res.data : (Array.isArray(res?.response?.data) ? res.response.data : []);
      for (const item of list) {
        const name = typeof item.siteLocationName === "string" && item.siteLocationName.trim() ? item.siteLocationName.trim() : null;
        let lat = numOrNull(item?.siteEntryLocation?.latitude ?? item?.latitude);
        let lng = numOrNull(item?.siteEntryLocation?.longitude ?? item?.longitude);
        if ((lat === null || lng === null) && name) {
          const hadKey = Boolean(coordsCache[`${name}|${item.countryCode || ""}`.toLowerCase()]);
          const geo = await geocodeSuperchargerSite(name, item.countryCode, coordsCache);
          if (geo) {
            lat = geo.lat;
            lng = geo.lng;
            if (!hadKey) coordsDirty = true;
          }
        }
        if (lat === null || lng === null) continue;
        const sessionId = item.sessionId ? String(item.sessionId) : null;
        const startedAt = item.chargeStartDateTime || item.startDateTime || new Date().toISOString();
        const endedAt = item.chargeStopDateTime || item.stopDateTime || startedAt;
        const { cost, currency, energyKwh } = extractChargingSessionCost(item);
        await db.prepare(`
          INSERT OR IGNORE INTO tesla_superchargers (vin, session_id, name, lat, lng, started_at, ended_at, energy_kwh, peak_kw, cost, currency, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'history')
        `).bind(vin, sessionId, name, lat, lng, startedAt, endedAt, energyKwh, cost, currency).run();
        if (sessionId) {
          await db.prepare(`
            UPDATE tesla_superchargers
            SET name = COALESCE(?, name),
                energy_kwh = COALESCE(?, energy_kwh),
                cost = COALESCE(?, cost),
                currency = COALESCE(?, currency)
            WHERE vin = ? AND session_id = ?
          `).bind(name, energyKwh, cost, currency, vin, sessionId).run();
        }
      }
      if (list.length < PAGE_SIZE) break;
    }
  } catch (err) {
    // 403 when vehicle_charging_cmds scope is not granted; log other unexpected failures.
    if (err?.status !== 403) {
      logError(env, waitUntil, {
        source: "tesla",
        level: "warn",
        message: `Supercharger history sync failed: ${err?.message || err}`,
        error: err,
        path: "/api/tesla/trips",
      });
    }
  } finally {
    const updates = { tesla_superchargers_synced_at: String(Date.now()) };
    if (coordsDirty) updates.tesla_site_coords_cache = JSON.stringify(coordsCache);
    await writeSettings(env, updates).catch(() => {});
  }
}

function buildRoutes(positions) {
  const routes = [];
  let current = [];
  let lastLat = null;
  let lastLng = null;
  let lastMs = 0;

  const flush = () => {
    if (current.length >= 2) {
      let totalM = 0;
      for (let i = 1; i < current.length; i += 1) {
        totalM += haversineMeters(current[i - 1][0], current[i - 1][1], current[i][0], current[i][1]);
      }
      if (totalM >= 150) routes.push(current);
    }
    current = [];
  };

  for (const p of positions || []) {
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const ms = Date.parse(p.recorded_at || "") || 0;
    const isParked = !p.shift_state || p.shift_state === "P";
    const gapMs = lastMs && ms ? ms - lastMs : 0;
    const stepM = (lastLat !== null && lastLng !== null) ? haversineMeters(lastLat, lastLng, lat, lng) : 0;

    if (current.length > 0 && (gapMs > 10 * 60 * 1000 || stepM > 5000)) {
      flush();
    }

    const pt = [Math.round(lat * 100000) / 100000, Math.round(lng * 100000) / 100000];
    if (current.length === 0 || stepM >= 25 || isParked) {
      if (current.length === 0 || current[current.length - 1][0] !== pt[0] || current[current.length - 1][1] !== pt[1]) {
        current.push(pt);
      }
    }
    lastLat = lat;
    lastLng = lng;
    lastMs = ms;

    if (isParked && current.length >= 2) {
      flush();
    }
  }
  flush();

  // Keep the most recent routes within a compact point budget.
  const kept = [];
  let budget = 4000;
  for (let i = routes.length - 1; i >= 0 && kept.length < 150; i -= 1) {
    const r = routes[i];
    if (r.length > budget && kept.length > 0) break;
    kept.push(r);
    budget -= r.length;
  }
  return kept.reverse();
}

async function handleTrips(env, waitUntil) {
  const db = env?.INVESTMENTS_DB;
  await ensureDrivesTables(db);
  const settings = await readSettings(env, [
    "tesla_vin", "tesla_vehicle_cache", "tesla_vehicles_cache",
    "tesla_purchase_date", "tesla_purchase_odometer",
    "tesla_access_token", "tesla_refresh_token", "tesla_token_expires_at", "tesla_region",
    "tesla_superchargers_synced_at", "tesla_site_coords_cache", "tesla_named_chargers", "tesla_named_places",
  ]);
  const { vehicle } = readCachedVehicle(settings);
  const cachedVehicles = readCachedVehicles(settings);
  const vin = settings.tesla_vin || vehicle?.vin || cachedVehicles[0]?.vin || null;

  let current = null;
  if (vehicle && Number.isFinite(vehicle.drive?.lat) && Number.isFinite(vehicle.drive?.lng)) {
    current = {
      lat: vehicle.drive.lat,
      lng: vehicle.drive.lng,
      heading: vehicle.drive.heading ?? null,
      updatedAt: vehicle.drive.locatedAt || vehicle.updatedAt || null,
    };
  }

  if (!vin) {
    return json({
      current,
      yearlyMileage: [],
      monthlyMileage: [],
      hotspots: [],
      routes: [],
      superchargers: [],
      recentDrives: [],
      summary: {
        totalTrackedMiles: 0,
        thisYearMiles: 0,
        totalDrives: 0,
        avgDriveMiles: 0,
        longestDriveMiles: 0,
      },
    });
  }

  // After the initial import, serve stored pins without waiting for Tesla's
  // paginated charging history. Refreshed sessions appear on the next read.
  const sync = syncSuperchargerHistory(env, settings, vin, waitUntil);
  if (waitUntil && Number(settings.tesla_superchargers_synced_at)) waitUntil(sync);
  else await sync;

  const [posRes, drvRes, scRes] = await Promise.all([
    db.prepare("SELECT * FROM tesla_positions WHERE vin = ? ORDER BY recorded_at ASC, id ASC").bind(vin).all(),
    db.prepare("SELECT * FROM tesla_drives WHERE vin = ? ORDER BY ended_at DESC, id DESC").bind(vin).all(),
    db.prepare("SELECT * FROM tesla_superchargers WHERE vin = ? ORDER BY started_at DESC, id DESC").bind(vin).all(),
  ]);
  const positions = posRes.results || [];
  const drives = drvRes.results || [];
  const superchargerRows = scRes.results || [];

  if (!current && positions.length > 0) {
    const last = positions[positions.length - 1];
    current = {
      lat: Number(last.lat),
      lng: Number(last.lng),
      heading: null,
      updatedAt: last.recorded_at,
    };
  }

  // Yearly & monthly buckets from odometer min/max, falling back to drive sums.
  const yearOdo = new Map();
  const monthOdo = new Map();
  for (const p of positions) {
    if (p.odometer == null || !p.recorded_at) continue;
    const odo = Number(p.odometer);
    if (!Number.isFinite(odo)) continue;
    const year = Number(String(p.recorded_at).slice(0, 4));
    const month = String(p.recorded_at).slice(0, 7);
    if (Number.isFinite(year)) {
      const y = yearOdo.get(year) || { min: odo, max: odo, count: 0 };
      if (odo < y.min) y.min = odo;
      if (odo > y.max) y.max = odo;
      y.count += 1;
      yearOdo.set(year, y);
    }
    if (/^\d{4}-\d{2}$/.test(month)) {
      const m = monthOdo.get(month) || { min: odo, max: odo, count: 0 };
      if (odo < m.min) m.min = odo;
      if (odo > m.max) m.max = odo;
      m.count += 1;
      monthOdo.set(month, m);
    }
  }

  const yearDrives = new Map();
  const monthDrives = new Map();
  for (const d of drives) {
    const dist = Number(d.distance_miles || 0);
    const year = Number(String(d.ended_at || "").slice(0, 4));
    const month = String(d.ended_at || "").slice(0, 7);
    if (Number.isFinite(year)) {
      const yd = yearDrives.get(year) || { count: 0, miles: 0 };
      yd.count += 1;
      yd.miles += dist;
      yearDrives.set(year, yd);
    }
    if (/^\d{4}-\d{2}$/.test(month)) {
      const md = monthDrives.get(month) || { count: 0, miles: 0 };
      md.count += 1;
      md.miles += dist;
      monthDrives.set(month, md);
    }
  }

  const allYears = new Set([...yearOdo.keys(), ...yearDrives.keys()]);
  const yearlyMileage = [...allYears]
    .sort((a, b) => b - a)
    .map((year) => {
      const o = yearOdo.get(year);
      const d = yearDrives.get(year) || { count: 0, miles: 0 };
      const miles = (o && o.count >= 2 && o.max > o.min)
        ? round1(o.max - o.min)
        : round1(d.miles);
      return {
        year,
        miles: miles ?? 0,
        drives: d.count,
        startOdometer: o ? round1(o.min) : null,
        endOdometer: o ? round1(o.max) : null,
      };
    });

  const allMonths = new Set([...monthOdo.keys(), ...monthDrives.keys()]);
  const monthlyMileage = [...allMonths]
    .sort((a, b) => b.localeCompare(a))
    .map((month) => {
      const o = monthOdo.get(month);
      const d = monthDrives.get(month) || { count: 0, miles: 0 };
      const miles = (o && o.count >= 2 && o.max > o.min)
        ? round1(o.max - o.min)
        : round1(d.miles);
      return {
        month,
        miles: miles ?? 0,
        drives: d.count,
      };
    });

  const recentDrives = drives.slice(0, 50).map((d) => {
    const distanceMiles = round1(d.distance_miles) ?? 0;
    return {
      id: d.id,
      startedAt: d.started_at,
      endedAt: d.ended_at,
      startLat: Number(d.start_lat),
      startLng: Number(d.start_lng),
      endLat: Number(d.end_lat),
      endLng: Number(d.end_lng),
      distanceMiles,
      startBattery: d.start_battery != null ? Number(d.start_battery) : null,
      endBattery: d.end_battery != null ? Number(d.end_battery) : null,
      batteryUsed: (d.start_battery != null && d.end_battery != null)
        ? Math.max(0, Number(d.start_battery) - Number(d.end_battery))
        : null,
      startOdometer: round1(d.start_odometer),
      endOdometer: round1(d.end_odometer),
      ...formatDriveFsd(d, distanceMiles),
    };
  });

  const currentYear = new Date().getUTCFullYear();
  const totalTrackedMiles = round1(yearlyMileage.reduce((sum, y) => sum + y.miles, 0)) ?? 0;
  const thisYearMiles = yearlyMileage.find((y) => y.year === currentYear)?.miles ?? 0;
  const totalDrives = drives.length;
  const driveTotal = drives.reduce((sum, d) => sum + Number(d.distance_miles || 0), 0);
  const avgDriveMiles = totalDrives ? (round1(driveTotal / totalDrives) ?? 0) : 0;
  const longestDriveMiles = totalDrives
    ? (round1(Math.max(...drives.map((d) => Number(d.distance_miles || 0)))) ?? 0)
    : 0;

  const currentOdometer = vehicle?.stateInfo?.odometerMiles ?? null;
  const purchaseDate = settings.tesla_purchase_date || null;
  const purchaseOdometer = numOrNull(settings.tesla_purchase_odometer);
  let ownership = null;
  if (purchaseDate && purchaseOdometer !== null && currentOdometer !== null && currentOdometer >= purchaseOdometer) {
    const milesSincePurchase = round1(currentOdometer - purchaseOdometer) ?? 0;
    const purchaseMs = Date.parse(`${purchaseDate}T00:00:00Z`);
    const daysOwned = Number.isFinite(purchaseMs) ? Math.max(1, (Date.now() - purchaseMs) / (24 * 60 * 60 * 1000)) : null;
    const avgMilesPerYear = daysOwned ? Math.round((milesSincePurchase / daysOwned) * 365.25) : null;
    ownership = {
      purchaseDate,
      purchaseOdometer,
      currentOdometer,
      milesSincePurchase,
      avgMilesPerYear,
    };
  }

  const namedChargers = parseJson(settings.tesla_named_chargers, []);
  const namedPlaces = parseJson(settings.tesla_named_places, []);

  return json({
    current,
    yearlyMileage,
    monthlyMileage,
    hotspots: buildHotspots(drives, positions),
    routes: buildRoutes(positions),
    superchargers: buildSuperchargers(superchargerRows, namedChargers, namedPlaces),
    recentDrives,
    ownership,
    summary: {
      totalTrackedMiles,
      thisYearMiles,
      totalDrives,
      avgDriveMiles,
      longestDriveMiles,
    },
  });
}

async function handleTripDetail(env, tripId) {
  const db = env?.INVESTMENTS_DB;
  await ensureDrivesTables(db);
  if (!Number.isSafeInteger(tripId) || tripId <= 0) {
    return json({ error: "Trip not found." }, 404);
  }
  const settings = await readSettings(env, [
    "tesla_vin", "tesla_vehicle_cache", "tesla_vehicles_cache",
    "tesla_named_chargers", "tesla_named_places",
  ]);
  const { vehicle } = readCachedVehicle(settings);
  const cachedVehicles = readCachedVehicles(settings);
  const vin = settings.tesla_vin || vehicle?.vin || cachedVehicles[0]?.vin || null;
  if (!vin) {
    return json({ error: "Trip not found." }, 404);
  }

  const drive = await db.prepare(
    "SELECT * FROM tesla_drives WHERE id = ? AND vin = ?",
  ).bind(tripId, vin).first();
  if (!drive) {
    return json({ error: "Trip not found." }, 404);
  }

  const posRes = await db.prepare(
    "SELECT lat, lng, speed_mph, recorded_at, shift_state FROM tesla_positions WHERE vin = ? AND recorded_at >= ? AND recorded_at <= ? ORDER BY recorded_at ASC, id ASC",
  ).bind(vin, drive.started_at, drive.ended_at).all();
  const positions = posRes.results || [];

  let route = [];
  for (const p of positions) {
    const lat = round5(p.lat);
    const lng = round5(p.lng);
    if (lat === null || lng === null) continue;
    const prev = route[route.length - 1];
    if (!prev || prev[0] !== lat || prev[1] !== lng) {
      route.push([lat, lng]);
    }
  }

  const startLat = Number(drive.start_lat);
  const startLng = Number(drive.start_lng);
  const endLat = Number(drive.end_lat);
  const endLng = Number(drive.end_lng);
  const startPt = (round5(startLat) !== null && round5(startLng) !== null)
    ? [round5(startLat), round5(startLng)]
    : null;
  const endPt = (round5(endLat) !== null && round5(endLng) !== null)
    ? [round5(endLat), round5(endLng)]
    : null;

  if (startPt) {
    if (route.length === 0 || haversineMeters(startPt[0], startPt[1], route[0][0], route[0][1]) > 20) {
      route.unshift(startPt);
    }
  }
  if (endPt) {
    const last = route[route.length - 1];
    if (!last || haversineMeters(last[0], last[1], endPt[0], endPt[1]) > 20) {
      route.push(endPt);
    }
  }

  if (route.length > 1000) {
    const target = 1000;
    const sampled = [route[0]];
    const step = (route.length - 1) / (target - 1);
    for (let i = 1; i < target - 1; i += 1) {
      sampled.push(route[Math.round(i * step)]);
    }
    sampled.push(route[route.length - 1]);
    route = sampled;
  }

  const startMs = Date.parse(drive.started_at || "");
  const endMs = Date.parse(drive.ended_at || "");
  const durationMinutes = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
    ? round1((endMs - startMs) / 60000)
    : null;
  const distanceMiles = round1(drive.distance_miles) ?? 0;
  const startBattery = drive.start_battery != null ? Number(drive.start_battery) : null;
  const endBattery = drive.end_battery != null ? Number(drive.end_battery) : null;
  const batteryUsed = (drive.start_battery != null && drive.end_battery != null)
    ? Math.max(0, Number(drive.start_battery) - Number(drive.end_battery))
    : null;
  const avgSpeedMph = durationMinutes !== null && durationMinutes >= 0.5 && distanceMiles > 0
    ? round1(distanceMiles / (durationMinutes / 60))
    : null;

  let maxSpeed = null;
  for (const p of positions) {
    const spd = numOrNull(p.speed_mph);
    if (spd !== null && spd > 0 && (maxSpeed === null || spd > maxSpeed)) {
      maxSpeed = spd;
    }
  }
  const maxSpeedMph = maxSpeed !== null ? round1(maxSpeed) : null;

  const namedPlaces = parseJson(settings.tesla_named_places, []);
  const namedChargers = parseJson(settings.tesla_named_chargers, []);
  const allNamed = [
    ...(Array.isArray(namedPlaces) ? namedPlaces : []),
    ...(Array.isArray(namedChargers) ? namedChargers : []),
  ];
  const findNamedPlace = (lat, lng) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    let bestName = null;
    let bestDist = Infinity;
    for (const entry of allNamed) {
      const eLat = Number(entry?.lat);
      const eLng = Number(entry?.lng);
      const name = typeof entry?.name === "string" ? entry.name.trim() : "";
      if (!Number.isFinite(eLat) || !Number.isFinite(eLng) || !name) continue;
      const dist = haversineMeters(lat, lng, eLat, eLng);
      if (dist <= 250 && dist < bestDist) {
        bestDist = dist;
        bestName = name;
      }
    }
    return bestName;
  };

  return json({
    id: Number(drive.id),
    startedAt: drive.started_at,
    endedAt: drive.ended_at,
    durationMinutes,
    distanceMiles,
    startLat,
    startLng,
    endLat,
    endLng,
    startBattery,
    endBattery,
    batteryUsed,
    startOdometer: round1(drive.start_odometer),
    endOdometer: round1(drive.end_odometer),
    avgSpeedMph,
    maxSpeedMph,
    ...formatDriveFsd(drive, distanceMiles),
    startPlace: findNamedPlace(startLat, startLng),
    endPlace: findNamedPlace(endLat, endLng),
    route,
  });
}

async function handleTile(request, env, path) {
  if (!await validSession(request, env)) {
    return json({ error: "Invalid access key." }, 401);
  }
  const match = /^\/api\/tesla\/tile\/(light|dark|light-labels|dark-labels)\/(\d{1,2})\/(\d+)\/(\d+)\.png$/.exec(path);
  if (!match) {
    return json({ error: "Invalid tile coordinates." }, 400);
  }
  const theme = match[1];
  const z = Number(match[2]);
  const x = Number(match[3]);
  const y = Number(match[4]);
  if (!Number.isInteger(z) || z < 0 || z > 18) {
    return json({ error: "Invalid zoom level." }, 400);
  }
  const maxCoord = (1 << z) - 1;
  if (!Number.isInteger(x) || x < 0 || x > maxCoord || !Number.isInteger(y) || y < 0 || y > maxCoord) {
    return json({ error: "Tile coordinates out of range." }, 400);
  }

  // Free, zero-API-key, watermark-free Esri minimalist Light/Dark Gray Canvas + Reference label tiles ({z}/{y}/{x}).
  const serviceMap = {
    light: "Canvas/World_Light_Gray_Base",
    dark: "Canvas/World_Dark_Gray_Base",
    "light-labels": "Canvas/World_Light_Gray_Reference",
    "dark-labels": "Canvas/World_Dark_Gray_Reference",
  };
  const service = serviceMap[theme];
  const tileUrl = `https://server.arcgisonline.com/ArcGIS/rest/services/${service}/MapServer/tile/${z}/${y}/${x}`;
  const upstream = await fetch(tileUrl, {
    headers: {
      Accept: "image/png,image/jpeg,image/*;q=0.8",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
    cf: { cacheEverything: true, cacheTtl: 604800 },
  });
  if (upstream.status === 404) {
    return json({ error: "Map tile not found." }, 404);
  }
  if (!upstream.ok) {
    return json({ error: "Could not load map tile." }, 502);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "private, max-age=604800",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
      "Referrer-Policy": "no-referrer",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    },
  });
}

// Fleet Telemetry webhook ingest ---------------------------------------------

function unwrapSignalValue(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "object") return raw;
  if (raw.invalid) return undefined;
  if (raw.locationValue && typeof raw.locationValue === "object") return raw.locationValue;
  if ("latitude" in raw && "longitude" in raw) return raw;
  if ("doubleValue" in raw) return raw.doubleValue;
  if ("floatValue" in raw) return raw.floatValue;
  if ("intValue" in raw) return raw.intValue;
  if ("longValue" in raw) return raw.longValue;
  if ("booleanValue" in raw) return raw.booleanValue;
  if ("stringValue" in raw) return raw.stringValue;
  if ("shiftStateValue" in raw) return raw.shiftStateValue;
  if ("chargingValue" in raw) return raw.chargingValue;
  if ("sentryModeStateValue" in raw) return raw.sentryModeStateValue;
  return raw;
}

function parseBoolSignal(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    if (low === "true" || low === "1" || low.includes("armed") || low.includes("aware") || low.includes("panic") || low.includes("quiet")) return true;
    if (low === "false" || low === "0" || low.includes("off") || low.includes("idle")) return false;
  }
  return null;
}

function normalizeGearSignal(val) {
  if (val === null || val === undefined) return null;
  const text = String(val).trim();
  if (!text || /invalid/i.test(text)) return null;
  const cleaned = text.replace(/^ShiftState/i, "");
  if (!cleaned || cleaned.toUpperCase() === "SNA") return "P";
  return cleaned;
}

function normalizeDetailedChargeState(val) {
  if (val === null || val === undefined) return "";
  const text = String(val).trim().replace(/^DetailedChargeState/i, "");
  if (!text || text.toLowerCase() === "unknown") return "";
  return text;
}

function normalizeUpdateStatusSignal(val) {
  if (!val) return "";
  const text = String(val).trim();
  if (!text) return "";
  // Convert PascalCase (e.g. DownloadingWifiWait) to snake_case (downloading_wifi_wait)
  return text
    .replace(/^SoftwareUpdateStatus/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

export function applyTelemetrySignals(existingVehicle, vin, signals, createdAt) {
  const base = existingVehicle && typeof existingVehicle === "object"
    ? existingVehicle
    : {
      vin,
      displayName: "Tesla",
      model: null,
      modelCode: null,
      trim: null,
      exteriorColor: null,
      wheelType: null,
      state: "online",
      updatedAt: null,
      charge: {},
      climate: {},
      stateInfo: { softwareUpdate: {}, tpms: {} },
      drive: {},
      hasImage: false,
    };

  const charge = { ...(base.charge || {}) };
  const climate = { ...(base.climate || {}) };
  const softwareUpdate = { ...(base.stateInfo?.softwareUpdate || {}) };
  const tpms = { ...(base.stateInfo?.tpms || {}) };
  const stateInfo = { ...(base.stateInfo || {}), softwareUpdate, tpms };
  const drive = { ...(base.drive || {}) };

  const at = createdAt || new Date().toISOString();
  const signalAt = { ...(base.signalAt || {}) };
  const drivingCounters = { ...(base.drivingCounters || {}) };

  let applied = 0;
  let positionUpdated = false;
  let softwareUpdated = false;
  let fsdUpdated = false;

  for (const item of Array.isArray(signals) ? signals : []) {
    const key = item?.key;
    if (!key) continue;
    const isInvalid = Boolean(item.value && typeof item.value === "object" && item.value.invalid);
    const val = isInvalid ? undefined : unwrapSignalValue(item.value);
    if (FSD_COUNTERS.includes(key)) {
      if (isLater(signalAt[key], at)) continue;
      const miles = numOrNull(val);
      if (miles === null && !isInvalid) continue;
      const other = FSD_COUNTERS.find((name) => name !== key);
      // A decreasing counter signals a reset. Reject a late sample from
      // the previous period, but keep a sibling from this same record.
      if (miles !== null && miles >= 0 && miles < drivingCounters[key] && isLater(at, signalAt[other])) {
        delete drivingCounters[other];
        signalAt[other] = at;
      }
      drivingCounters[key] = miles !== null && miles >= 0 ? miles : null;
      signalAt[key] = at;
      if (key === "SelfDrivingMilesSinceReset") fsdUpdated = true;
      applied += 1;
      continue;
    }
    if (val === undefined && !(isInvalid && (key === "Gear" || key === "VehicleSpeed"))) continue;
    // Records can arrive late or out of order (the car keeps them while it has no
    // signal): one older than what is held never replaces it.
    if (isLater(signalAt[key], at) || isLater(base.readAt, at)) continue;
    signalAt[key] = at;

    switch (key) {
      case "BatteryLevel": {
        const n = numOrNull(val);
        if (n !== null) {
          charge.batteryLevel = Math.round(n);
          charge.batteryLevelExact = n;
          charge.batteryLevelKnown = true;
          if (charge.usableBatteryLevel != null) {
            charge.coldLockedPct = Math.max(0, charge.batteryLevel - charge.usableBatteryLevel);
          }
          applied += 1;
        }
        break;
      }
      case "Soc": {
        const n = numOrNull(val);
        if (n !== null) {
          charge.usableBatteryLevel = Math.round(n);
          if (!charge.batteryLevelKnown) {
            charge.batteryLevel = Math.round(n);
            charge.batteryLevelExact = n;
            charge.coldLockedPct = 0;
          } else {
            charge.coldLockedPct = Math.max(0, charge.batteryLevel - charge.usableBatteryLevel);
          }
          applied += 1;
        }
        break;
      }
      case "EstBatteryRange": {
        const n = round1(val);
        if (n !== null) {
          charge.estRangeMiles = n;
          applied += 1;
        }
        break;
      }
      case "RatedRange": {
        const n = round1(val);
        if (n !== null) {
          charge.rangeMiles = n;
          applied += 1;
        }
        break;
      }
      case "ChargeLimitSoc": {
        const n = numOrNull(val);
        if (n !== null) {
          charge.chargeLimitSoc = Math.round(n);
          applied += 1;
        }
        break;
      }
      case "DetailedChargeState": {
        const text = normalizeDetailedChargeState(val);
        if (text) {
          charge.chargingState = text;
          charge.pluggedIn = text !== "Disconnected";
          if (text === "Disconnected") {
            charge.fastChargerPresent = false;
            charge.fastChargerBrand = null;
            charge.fastChargerType = null;
            charge.acPowerKw = 0;
            charge.dcPowerKw = 0;
            charge.chargerPowerKw = 0;
            charge.acEnergyAddedKwh = 0;
            charge.dcEnergyAddedKwh = 0;
            charge.chargeEnergyAddedKwh = 0;
            charge.minutesToFull = null;
          } else if (text === "Stopped" || text === "Complete" || text === "NoPower") {
            charge.acPowerKw = 0;
            charge.dcPowerKw = 0;
            charge.chargerPowerKw = 0;
            charge.minutesToFull = null;
          }
          if (text === "Charging" || text === "Starting" || text === "Complete") {
            positionUpdated = true;
          }
          applied += 1;
        }
        break;
      }
      case "ChargeState": {
        const rawText = String(val).trim().replace(/^ChargeState/i, "");
        if (rawText && rawText.toLowerCase() !== "unknown") {
          const text = rawText === "Idle" ? "Disconnected" : rawText;
          charge.chargingState = text;
          charge.pluggedIn = text !== "Disconnected";
          if (text === "Disconnected") {
            charge.fastChargerPresent = false;
            charge.fastChargerBrand = null;
            charge.fastChargerType = null;
            charge.acPowerKw = 0;
            charge.dcPowerKw = 0;
            charge.chargerPowerKw = 0;
            charge.acEnergyAddedKwh = 0;
            charge.dcEnergyAddedKwh = 0;
            charge.chargeEnergyAddedKwh = 0;
            charge.minutesToFull = null;
          } else if (text === "Stopped" || text === "Complete" || text === "NoPower") {
            charge.acPowerKw = 0;
            charge.dcPowerKw = 0;
            charge.chargerPowerKw = 0;
            charge.minutesToFull = null;
          }
          if (text === "Charging" || text === "Complete") {
            positionUpdated = true;
          }
          applied += 1;
        }
        break;
      }
      case "ChargerPower": {
        const n = round1(val);
        if (n !== null) {
          charge.chargerPowerKw = n;
          applied += 1;
        }
        break;
      }
      case "ACChargingPower": {
        const n = round1(val);
        if (n !== null) {
          charge.acPowerKw = n;
          charge.chargerPowerKw = Math.max(charge.acPowerKw || 0, charge.dcPowerKw || 0);
          if (n > 0) positionUpdated = true;
          applied += 1;
        }
        break;
      }
      case "DCChargingPower": {
        const n = round1(val);
        if (n !== null) {
          charge.dcPowerKw = n;
          charge.chargerPowerKw = Math.max(charge.acPowerKw || 0, charge.dcPowerKw || 0);
          if (n >= 25) {
            charge.fastChargerPresent = true;
            positionUpdated = true;
          }
          applied += 1;
        }
        break;
      }
      case "ACChargingEnergyIn": {
        const n = round1(val);
        if (n !== null && n >= 0) {
          charge.acEnergyAddedKwh = n;
          if (!charge.fastChargerPresent) {
            charge.chargeEnergyAddedKwh = n;
          }
          if (n > 0.5) positionUpdated = true;
          applied += 1;
        }
        break;
      }
      case "DCChargingEnergyIn": {
        const n = round1(val);
        if (n !== null && n >= 0) {
          charge.dcEnergyAddedKwh = n;
          if (charge.fastChargerPresent || (charge.dcPowerKw || 0) >= 25) {
            charge.chargeEnergyAddedKwh = n;
            if (n > 0.5) positionUpdated = true;
          }
          applied += 1;
        }
        break;
      }
      case "TimeToFullCharge": {
        const n = numOrNull(val);
        if (n !== null && n >= 0) {
          charge.minutesToFull = Math.round(n * 60);
          applied += 1;
        }
        break;
      }
      case "FastChargerPresent": {
        const b = parseBoolSignal(val);
        if (b !== null) {
          charge.fastChargerPresent = b;
          if (!b) charge.fastChargerBrand = null;
          if (b) positionUpdated = true;
          applied += 1;
        }
        break;
      }
      case "FastChargerType": {
        const text = String(val).trim();
        if (text) {
          charge.fastChargerType = text;
          applied += 1;
        }
        break;
      }
      case "HvacPower": {
        const text = String(val).trim().toLowerCase();
        if (text.includes("off")) {
          climate.isClimateOn = false;
          applied += 1;
        } else if (text.includes("on") || text.includes("precondition") || text.includes("overheat")) {
          climate.isClimateOn = true;
          applied += 1;
        }
        break;
      }
      case "InsideTemp": {
        const n = round1(val);
        if (n !== null) {
          climate.insideTempC = n;
          applied += 1;
        }
        break;
      }
      case "OutsideTemp": {
        const n = round1(val);
        if (n !== null) {
          climate.outsideTempC = n;
          applied += 1;
        }
        break;
      }
      case "Odometer": {
        const n = round1(val);
        if (n !== null) {
          stateInfo.odometerMiles = n;
          positionUpdated = true;
          applied += 1;
        }
        break;
      }
      case "Locked": {
        const b = parseBoolSignal(val);
        if (b !== null) {
          stateInfo.locked = b;
          applied += 1;
        }
        break;
      }
      case "SentryMode": {
        const b = parseBoolSignal(val);
        if (b !== null) {
          stateInfo.sentryMode = b;
          applied += 1;
        }
        break;
      }
      case "TpmsPressureFl": {
        const p = barToPsi(val);
        if (p !== null) {
          tpms.fl = p;
          applied += 1;
        }
        break;
      }
      case "TpmsPressureFr": {
        const p = barToPsi(val);
        if (p !== null) {
          tpms.fr = p;
          applied += 1;
        }
        break;
      }
      case "TpmsPressureRl": {
        const p = barToPsi(val);
        if (p !== null) {
          tpms.rl = p;
          applied += 1;
        }
        break;
      }
      case "TpmsPressureRr": {
        const p = barToPsi(val);
        if (p !== null) {
          tpms.rr = p;
          applied += 1;
        }
        break;
      }
      case "Location": {
        const lat = numOrNull(val?.latitude);
        const lng = numOrNull(val?.longitude);
        if (lat !== null && lng !== null) {
          drive.lat = lat;
          drive.lng = lng;
          drive.locatedAt = at;
          positionUpdated = true;
          applied += 1;
        }
        break;
      }
      case "GpsHeading": {
        const n = numOrNull(val);
        if (n !== null) {
          drive.heading = Math.round(n);
          applied += 1;
        }
        break;
      }
      case "VehicleSpeed": {
        if (isInvalid) {
          drive.speedMph = null;
          applied += 1;
        } else {
          const n = round1(val);
          if (n !== null) {
            drive.speedMph = n;
            applied += 1;
          }
        }
        break;
      }
      case "Gear": {
        if (isInvalid) {
          const speed = numOrNull(drive.speedMph);
          if (speed === null || speed < 2) {
            const wasMoving = drive.shiftState && drive.shiftState !== "P";
            drive.shiftState = "P";
            if (wasMoving) positionUpdated = true;
          }
          applied += 1;
        } else {
          drive.shiftState = normalizeGearSignal(val);
          positionUpdated = true;
          applied += 1;
        }
        break;
      }
      case "Version": {
        const v = cleanVersion(String(val));
        if (v) {
          stateInfo.carVersion = v;
          if (softwareUpdate.version && cleanVersion(softwareUpdate.version) === v) {
            softwareUpdate.version = "";
            softwareUpdate.status = "";
            softwareUpdate.downloadPerc = 0;
            softwareUpdate.installPerc = 0;
            softwareUpdated = true;
          }
          applied += 1;
        }
        break;
      }
      case "SoftwareUpdateVersion": {
        const v = cleanVersion(String(val));
        softwareUpdate.version = v;
        if (!v) {
          softwareUpdate.status = "";
          softwareUpdate.downloadPerc = 0;
          softwareUpdate.installPerc = 0;
        } else if (!softwareUpdate.status) {
          softwareUpdate.status = "available";
        }
        softwareUpdated = true;
        applied += 1;
        break;
      }
      case "SoftwareUpdateAvailable": {
        const b = parseBoolSignal(val);
        if (b !== null) {
          if (b) {
            if (!softwareUpdate.status) softwareUpdate.status = "available";
          } else if (softwareUpdate.status !== "installing" && softwareUpdate.status !== "downloading") {
            softwareUpdate.status = "";
            softwareUpdate.version = "";
            softwareUpdate.downloadPerc = 0;
            softwareUpdate.installPerc = 0;
          }
          softwareUpdated = true;
          applied += 1;
        }
        break;
      }
      case "SoftwareUpdateInProgress": {
        const b = parseBoolSignal(val);
        if (b !== null) {
          if (b) {
            softwareUpdate.status = "installing";
          } else if (softwareUpdate.status === "installing") {
            softwareUpdate.status = "";
            softwareUpdate.installPerc = 0;
          }
          softwareUpdated = true;
          applied += 1;
        }
        break;
      }
      case "SoftwareUpdateStatus": {
        softwareUpdate.status = normalizeUpdateStatusSignal(val);
        softwareUpdated = true;
        applied += 1;
        break;
      }
      case "SoftwareUpdateDownloadPercentComplete": {
        const n = numOrNull(val);
        if (n !== null) {
          softwareUpdate.downloadPerc = Math.round(n);
          if (n > 0 && n < 100 && softwareUpdate.version && !softwareUpdate.status) {
            softwareUpdate.status = "downloading";
          }
          softwareUpdated = true;
          applied += 1;
        }
        break;
      }
      case "SoftwareUpdateInstallationPercentComplete": {
        const n = numOrNull(val);
        if (n !== null) {
          const pct = Math.round(n);
          // Tesla telemetry sends baseline 1 even when no install is active.
          softwareUpdate.installPerc = (pct <= 1 && softwareUpdate.status !== "installing") ? 0 : pct;
          softwareUpdated = true;
          applied += 1;
        }
        break;
      }
      default:
        break;
    }
  }

  // Recompute fullRangeMiles using unrounded batteryLevelExact when available
  const levelForFull = charge.batteryLevelExact ?? charge.batteryLevel;
  if (charge.rangeMiles != null && levelForFull > 0) {
    charge.fullRangeMiles = round1(charge.rangeMiles / (levelForFull / 100));
  }

  const vehicle = {
    ...base,
    vin: vin || base.vin,
    state: "online",
    updatedAt: isLater(base.updatedAt, at) ? base.updatedAt : at,
    signalAt,
    drivingCounters,
    charge,
    climate,
    stateInfo,
    drive,
  };

  return { vehicle, applied, positionUpdated, softwareUpdated, fsdUpdated };
}

async function handleTelemetry(request, env, waitUntil) {
  if (!env?.TESLA_TELEMETRY_SECRET) {
    return json({ error: "Telemetry ingest secret is not configured." }, 503);
  }
  const auth = request.headers.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match || !await secretMatches(match[1].trim(), env.TESLA_TELEMETRY_SECRET)) {
    return json({ error: "Invalid telemetry authorization." }, 401);
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return json({ error: "Invalid JSON payload." }, 400);
  }

  const payloads = Array.isArray(body)
    ? body
    : (Array.isArray(body.records) ? body.records : [body]);

  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  const cached = readCachedVehicle(settings);
  const targetVin = settings.tesla_vin || cached.vehicle?.vin || null;

  let currentVehicle = null;
  let totalApplied = 0;
  let anyPositionUpdated = false;
  let anySoftwareUpdated = false;
  let anyFsdUpdated = false;
  let activeVin = targetVin;
  let connectivityStatus = null;

  // Made again from the start if another record was saved meanwhile.
  await updateVehicleCache(env, settings, (held) => {
    currentVehicle = held.vehicle;
    totalApplied = 0;
    anyPositionUpdated = false;
    anySoftwareUpdated = false;
    anyFsdUpdated = false;
    activeVin = targetVin;
    connectivityStatus = null;
    for (const record of payloads) {
      if (!record || typeof record !== "object") continue;
      const vin = typeof record.vin === "string" ? record.vin.trim() : "";
      if (!vin) continue;
      if (activeVin && vin !== activeVin) continue;
      if (!activeVin) activeVin = vin;

      if (typeof record.connectivity === "string" && record.connectivity) {
        const st = record.connectivity.trim().toUpperCase();
        if (st === "CONNECTED" || st === "DISCONNECTED") {
          connectivityStatus = st;
        }
        continue;
      }
      if (!Array.isArray(record.data)) continue;

      const createdAt = typeof record.createdAt === "string" && record.createdAt
        ? record.createdAt
        : new Date().toISOString();
      const merged = applyTelemetrySignals(currentVehicle, vin, record.data, createdAt);
      if (merged.applied > 0) {
        currentVehicle = merged.vehicle;
        totalApplied += merged.applied;
        if (merged.positionUpdated) anyPositionUpdated = true;
        if (merged.softwareUpdated) anySoftwareUpdated = true;
        if (merged.fsdUpdated) anyFsdUpdated = true;
      }
    }
    return totalApplied > 0 ? { vehicle: currentVehicle, vehicleConfig: held.vehicleConfig } : null;
  });

  if (connectivityStatus === "DISCONNECTED" && totalApplied === 0) {
    const nowMs = Date.now();
    await writeSettings(env, { tesla_telemetry_disconnected_at: String(nowMs) });
    return json({ ok: true, applied: 0, connectivity: "DISCONNECTED" });
  }

  if (totalApplied > 0 && currentVehicle) {
    const nowMs = Date.now();
    const updates = {
      tesla_vehicle_updated_at: String(nowMs),
      tesla_last_telemetry_at: String(nowMs),
      tesla_telemetry_disconnected_at: null,
    };
    if (activeVin && !settings.tesla_vin) {
      updates.tesla_vin = activeVin;
    }
    await writeSettings(env, updates);
    Object.assign(settings, updates);

    if (anyPositionUpdated) {
      await recordPositionAndDrive(env, currentVehicle);
    } else if (anyFsdUpdated) {
      const shiftState = currentVehicle.drive?.shiftState || null;
      const isParked = !shiftState || shiftState === "P";
      const fsdCounter = numOrNull(currentVehicle.drivingCounters?.SelfDrivingMilesSinceReset);
      if (isParked && fsdCounter !== null && currentVehicle.vin && env?.INVESTMENTS_DB) {
        const db = env.INVESTMENTS_DB;
        await ensureDrivesTables(db);
        const lastDrive = await db.prepare(
          "SELECT id, ended_at, distance_miles, start_fsd_miles FROM tesla_drives WHERE vin = ? ORDER BY ended_at DESC, id DESC LIMIT 1",
        ).bind(currentVehicle.vin).first();
        if (lastDrive && lastDrive.start_fsd_miles != null) {
          const lastEndMs = Date.parse(lastDrive.ended_at || "") || 0;
          const refMs = Date.parse(currentVehicle.updatedAt || "") || nowMs;
          const within3Min = lastEndMs > 0 && Math.abs(refMs - lastEndMs) <= 3 * 60 * 1000;
          const startFsd = numOrNull(lastDrive.start_fsd_miles);
          if (within3Min && startFsd !== null && fsdCounter >= startFsd) {
            const fsdMiles = computeDriveFsdMiles(startFsd, fsdCounter, lastDrive.distance_miles);
            await db.prepare(
              "UPDATE tesla_drives SET end_fsd_miles = ?, fsd_miles = ? WHERE id = ?",
            ).bind(fsdCounter, fsdMiles, lastDrive.id).run();
          }
        }
      }
    }
    if (anySoftwareUpdated) {
      await maybeNotifySoftwareUpdate(env, currentVehicle, settings, { waitUntil });
    }
  } else if (connectivityStatus === "CONNECTED") {
    const nowMs = Date.now();
    await writeSettings(env, {
      tesla_last_telemetry_at: String(nowMs),
      tesla_telemetry_disconnected_at: null,
    });
  }

  return json({ ok: true, applied: totalApplied });
}

// Release notes cache & image proxy ------------------------------------------

function isAllowedTeslaImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "tesla.com"
      || host.endsWith(".tesla.com")
      || host === "teslamotors.com"
      || host.endsWith(".teslamotors.com");
  } catch {
    return false;
  }
}

function filterLatestReleaseNotes(items) {
  if (!Array.isArray(items) || !items.length) return [];
  const firstVer = items.find((item) => item?.customer_version)?.customer_version;
  if (!firstVer) return items;
  const target = String(firstVer).trim();
  const filtered = items.filter((item) => String(item?.customer_version || "").trim() === target);
  return filtered.length ? filtered : items;
}

function mapFleetReleaseNotes(items) {
  const latest = filterLatestReleaseNotes(items);
  return latest
    .map((item) => {
      const candidateUrl = item.light_image_url || item.dark_image_url || item.image_url || null;
      return {
        title: String(item.title || "").trim(),
        subtitle: String(item.subtitle || "").trim(),
        description: String(item.description || "").trim(),
        customerVersion: String(item.customer_version || "").trim() || null,
        rawImageUrl: isAllowedTeslaImageUrl(candidateUrl) ? candidateUrl : null,
      };
    })
    .filter((item) => Boolean(item.title))
    .slice(0, 30);
}

async function refreshReleaseNotesCache(env, settings, waitUntil = null) {
  if (!settings.tesla_refresh_token || !teslaConfigured(env)) return null;
  const { vehicle } = readCachedVehicle(settings);
  const cachedVehicles = readCachedVehicles(settings);
  const vin = settings.tesla_vin || vehicle?.vin || cachedVehicles[0]?.vin || null;
  if (!vin) return null;

  const token = await getValidAccessToken(env, settings, waitUntil);
  const baseUrl = validFleetBase(settings.tesla_region);
  const path = `/api/1/vehicles/${encodeURIComponent(vin)}/release_notes`;

  let resp = null;
  let deployedResp = null;
  try {
    const stagedRes = await teslaFleetRequest(env, {
      method: "GET",
      path,
      query: "staged=true",
      token,
      baseUrl,
      waitUntil,
    });
    if (Array.isArray(stagedRes?.response?.release_notes) && stagedRes.response.release_notes.length > 0) {
      resp = stagedRes.response;
    }
  } catch {
    // Fall back to deployed release notes below.
  }

  const stagedVerCandidate = cleanVersion(resp?.staged_version || "") || null;
  const deployedVerCandidate = cleanVersion(resp?.deployed_version || "") || null;
  const needsDeployedForDiff = Boolean(
    resp
    && stagedVerCandidate
    && deployedVerCandidate
    && isLaterSameBranchUpdate(stagedVerCandidate, deployedVerCandidate),
  );

  if (!resp || needsDeployedForDiff) {
    try {
      const deployedRes = await teslaFleetRequest(env, {
        method: "GET",
        path,
        token,
        baseUrl,
        waitUntil,
      });
      deployedResp = deployedRes?.response || null;
      if (!resp) resp = deployedResp || {};
    } catch (error) {
      if (!resp) throw error;
    }
  }

  const stagedVersion = cleanVersion(resp.staged_version || "") || null;
  const deployedVersion = cleanVersion(resp.deployed_version || deployedResp?.deployed_version || "") || null;
  const notes = mapFleetReleaseNotes(resp.release_notes);
  const deployedNotes = deployedResp ? mapFleetReleaseNotes(deployedResp.release_notes) : null;
  const version = stagedVersion
    || deployedVersion
    || vehicle?.stateInfo?.softwareUpdate?.version
    || vehicle?.stateInfo?.carVersion
    || null;

  const cache = {
    version,
    stagedVersion,
    deployedVersion,
    fetchedAt: Date.now(),
    notes,
    ...(deployedNotes ? { deployedNotes } : {}),
  };
  await writeSettings(env, { tesla_release_notes_cache: JSON.stringify(cache) });
  settings.tesla_release_notes_cache = JSON.stringify(cache);
  return cache;
}

async function handleReleaseNotes(request, env, waitUntil) {
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  const { vehicle } = readCachedVehicle(settings);
  const updateHistory = parseJson(settings.tesla_update_history, []);
  const expectedVersion = vehicle?.stateInfo?.softwareUpdate?.version || vehicle?.stateInfo?.carVersion || null;
  const url = new URL(request.url);
  const requestedVersion = cleanVersion(url.searchParams.get("version") || "") || null;
  const forceRefresh = url.searchParams.get("refresh") === "1";

  let cache = parseJson(settings.tesla_release_notes_cache, null);
  const missingDeployedForSameBranch = Boolean(
    cache?.stagedVersion
    && cache?.deployedVersion
    && isLaterSameBranchUpdate(cache.stagedVersion, cache.deployedVersion)
    && !Array.isArray(cache.deployedNotes),
  );
  const missingDeployedForRequest = Boolean(
    requestedVersion
    && cache?.deployedVersion === requestedVersion
    && cache?.version !== requestedVersion
    && !Array.isArray(cache.deployedNotes),
  );
  const isStale = !cache
    || forceRefresh
    || (Date.now() - Number(cache.fetchedAt || 0) >= RELEASE_NOTES_CACHE_TTL_MS)
    || Boolean(expectedVersion && cache.version && cache.version !== expectedVersion)
    || missingDeployedForSameBranch
    || missingDeployedForRequest;

  if (isStale && settings.tesla_refresh_token && teslaConfigured(env)) {
    try {
      const fresh = await refreshReleaseNotesCache(env, settings, waitUntil);
      if (fresh) cache = fresh;
    } catch (error) {
      logError(env, waitUntil, {
        source: "tesla",
        level: "warn",
        message: `Tesla release notes refresh failed: ${error?.message || error}`,
        path: "/api/tesla/release-notes",
      });
    }
  }

  const serveDeployed = Boolean(
    requestedVersion
    && cache?.deployedVersion
    && requestedVersion === cache.deployedVersion
    && Array.isArray(cache.deployedNotes),
  );
  const version = serveDeployed
    ? cache.deployedVersion
    : (cache?.version || expectedVersion || null);
  const rawNotes = serveDeployed
    ? cache.deployedNotes
    : (Array.isArray(cache?.notes) ? cache.notes : []);
  const indexedNotes = rawNotes.map((n, i) => ({ ...n, _idx: i }));
  const { earlierVersion, earlierNotes } = findEarlierSameBranchContext({
    targetVersion: version,
    installedVersion: vehicle?.stateInfo?.carVersion || cache?.deployedVersion || null,
    cache,
    updateHistory,
  });
  const notes = deduplicatePointUpdateNotes({
    targetVersion: version,
    earlierVersion,
    notes: indexedNotes,
    earlierNotes,
  });
  return json({
    version,
    stagedVersion: cache?.stagedVersion || null,
    deployedVersion: cache?.deployedVersion || null,
    notes: notes.map((n) => ({
      title: n.title,
      subtitle: n.subtitle || "",
      description: n.description || "",
      imageUrl: n.rawImageUrl && Number.isInteger(n._idx)
        ? `/api/tesla/release-note-image?i=${n._idx}&v=${encodeURIComponent(version || "1")}${serveDeployed ? "&kind=deployed" : ""}`
        : null,
    })),
  });
}

async function handleReleaseNoteImage(request, env, waitUntil) {
  if (!await validSession(request, env)) {
    return json({ error: "Invalid access key." }, 401);
  }
  const url = new URL(request.url);
  const indexParam = url.searchParams.get("i");
  const versionParam = url.searchParams.get("v") || "1";
  const kind = url.searchParams.get("kind") === "deployed" ? "deployed" : "staged";
  const index = indexParam !== null && /^\d{1,2}$/.test(indexParam) ? Number(indexParam) : -1;
  if (!Number.isInteger(index) || index < 0 || index >= 30) {
    return json({ error: "Invalid release note image index." }, 400);
  }

  // Edge-cache per (version, index) in Cloudflare Cache API so repeat opens don't hit D1 or Tesla's CDN.
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(
    `https://cache.local/__cache/tesla-note-image?v=${encodeURIComponent(versionParam)}&i=${index}${kind === "deployed" ? "&kind=deployed" : ""}`,
  );
  if (edgeCache) {
    try {
      const hit = await edgeCache.match(cacheKey);
      if (hit) {
        return new Response(hit.body, {
          status: 200,
          headers: {
            "Content-Type": hit.headers.get("Content-Type") || "image/png",
            "Cache-Control": "private, max-age=2592000, immutable",
            "X-Content-Type-Options": "nosniff",
            "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
            "Referrer-Policy": "no-referrer",
            "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
          },
        });
      }
    } catch {
      // Cache API unavailable (e.g. local tests): fall through.
    }
  }

  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  const cache = parseJson(settings.tesla_release_notes_cache, null);
  const noteList = kind === "deployed" ? cache?.deployedNotes : cache?.notes;
  let rawImageUrl = noteList?.[index]?.rawImageUrl || null;
  if (!rawImageUrl) {
    return json({ error: "Release note image not found." }, 404);
  }
  if (!isAllowedTeslaImageUrl(rawImageUrl)) {
    return json({ error: "Disallowed image host." }, 403);
  }

  let upstream = await fetch(rawImageUrl);
  if ((upstream.status === 401 || upstream.status === 403 || upstream.status === 404)
    && settings.tesla_refresh_token && teslaConfigured(env)) {
    try {
      const refreshed = await refreshReleaseNotesCache(env, settings, waitUntil);
      const refreshedList = kind === "deployed" ? refreshed?.deployedNotes : refreshed?.notes;
      const nextUrl = refreshedList?.[index]?.rawImageUrl || null;
      if (nextUrl && isAllowedTeslaImageUrl(nextUrl)) {
        rawImageUrl = nextUrl;
        upstream = await fetch(rawImageUrl);
      }
    } catch {
      // Keep original upstream status below.
    }
  }

  if (upstream.status === 404) {
    return json({ error: "Release note image not found." }, 404);
  }
  if (!upstream.ok) {
    return json({ error: "Could not load release note image." }, 502);
  }

  const contentType = upstream.headers.get("Content-Type") || "image/png";
  const bodyBytes = await upstream.arrayBuffer();
  if (edgeCache) {
    const toStore = new Response(bodyBytes.slice(0), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=2592000",
      },
    });
    const put = edgeCache.put(cacheKey, toStore).catch(() => {});
    if (waitUntil) waitUntil(put);
    else await put;
  }

  return new Response(bodyBytes, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "private, max-age=2592000, immutable",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
      "Referrer-Policy": "no-referrer",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    },
  });
}

async function handleTestTelegram(env, waitUntil = null) {
  if (!telegramConfigured(env)) {
    return json({ error: "Telegram bot token and chat ID have not been configured." }, 503);
  }
  const settings = await readSettings(env, TESLA_SETTING_KEYS);
  const { vehicle } = readCachedVehicle(settings);
  const history = parseJson(settings.tesla_update_history, []);

  const pendingVersion = cleanVersion(vehicle?.stateInfo?.softwareUpdate?.version || "");
  const installedVersion = cleanVersion(vehicle?.stateInfo?.carVersion || "");
  const latestHistory = Array.isArray(history)
    ? history.find((entry) => cleanVersion(entry?.version || ""))
    : null;

  let message;
  if (pendingVersion) {
    const { releaseNotes } = await resolveUpdateReleaseNotes(env, settings, {
      vin: vehicle?.vin || settings.tesla_vin || null,
      version: pendingVersion,
      installedVersion: installedVersion || null,
      preferStaged: true,
      waitUntil,
    });
    message = formatUpdateMessage(vehicle, releaseNotes);
  } else if (installedVersion) {
    const { releaseNotes } = await resolveUpdateReleaseNotes(env, settings, {
      vin: vehicle?.vin || settings.tesla_vin || null,
      version: installedVersion,
      installedVersion,
      preferStaged: false,
      waitUntil,
    });
    const installedVehicle = {
      ...vehicle,
      stateInfo: {
        ...(vehicle.stateInfo || {}),
        softwareUpdate: {
          version: installedVersion,
          status: "installed",
          expectedDurationSec: null,
          scheduledTimeMs: null,
        },
      },
    };
    message = formatUpdateMessage(installedVehicle, releaseNotes);
  } else if (latestHistory) {
    const histVersion = cleanVersion(latestHistory.version);
    const histStatus = latestHistory.status || "installed";
    const { releaseNotes } = await resolveUpdateReleaseNotes(env, settings, {
      vin: settings.tesla_vin || null,
      version: histVersion,
      installedVersion: cleanVersion(latestHistory.previousVersion || "") || null,
      preferStaged: histStatus !== "installed",
      fallbackFeatures: Array.isArray(latestHistory.features) ? latestHistory.features : [],
      waitUntil,
    });
    const histVehicle = {
      vin: settings.tesla_vin || null,
      displayName: latestHistory.vehicleName || "Tesla",
      stateInfo: {
        carVersion: cleanVersion(latestHistory.previousVersion || "") || null,
        softwareUpdate: {
          version: histVersion,
          status: histStatus,
          expectedDurationSec: null,
          scheduledTimeMs: null,
        },
      },
    };
    message = formatUpdateMessage(histVehicle, releaseNotes);
  } else {
    message = "<b>The Rebelo — Tesla Monitor</b>\nTest notification succeeded. You will be alerted here when a new Tesla software update is available.";
  }

  const result = await sendTelegramMessage(env, message);
  if (!result.ok) {
    return json({ error: result.error }, result.status);
  }
  return json({ ok: true });
}

export async function onTeslaRequest(context) {
  const { request, env, waitUntil } = context;
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  try {
    if (request.method === "GET" && path === "/api/tesla/callback") {
      return await handleCallback(request, env, waitUntil);
    }
    if (request.method === "POST" && path === "/api/tesla/telemetry") {
      return await handleTelemetry(request, env, waitUntil);
    }
    if (request.method === "GET" && path === "/api/tesla/image") {
      return await handleImage(request, env);
    }
    if (request.method === "GET" && path === "/api/tesla/release-note-image") {
      return await handleReleaseNoteImage(request, env, waitUntil);
    }
    if (request.method === "GET" && path.startsWith("/api/tesla/tile/")) {
      return await handleTile(request, env, path);
    }

    const authFailure = await requireUnlocked(request, env);
    if (authFailure) return authFailure;

    let response;
    if (request.method === "GET" && path === "/api/tesla/status") {
      response = await handleStatus(env);
    } else if (request.method === "GET" && path === "/api/tesla/vehicle") {
      response = await handleVehicle(request, env, waitUntil);
    } else if (request.method === "GET" && path === "/api/tesla/trips") {
      response = await handleTrips(env, waitUntil);
    } else if (request.method === "GET" && /^\/api\/tesla\/trips\/(\d+)$/.test(path)) {
      const tripId = Number(path.slice("/api/tesla/trips/".length));
      response = await handleTripDetail(env, tripId);
    } else if (request.method === "GET" && path === "/api/tesla/release-notes") {
      response = await handleReleaseNotes(request, env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/auth/start") {
      response = await handleAuthStart(request, env);
    } else if (request.method === "POST" && path === "/api/tesla/disconnect") {
      response = await handleDisconnect(env);
    } else if (request.method === "POST" && path === "/api/tesla/select-vehicle") {
      response = await handleSelectVehicle(request, env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/wake") {
      response = await handleWake(env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/software/schedule") {
      response = await handleScheduleSoftwareUpdate(request, env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/software/cancel") {
      response = await handleCancelSoftwareUpdate(env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/climate/power") {
      response = await handleClimatePower(request, env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/climate/temp") {
      response = await handleClimateTemp(request, env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/security/sentry") {
      response = await handleSentryMode(request, env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/security/sentry-schedule") {
      response = await handleSentrySchedule(request, env);
    } else if (request.method === "POST" && path === "/api/tesla/security/lock") {
      response = await handleLock(request, env, waitUntil);
    } else if (request.method === "POST" && path === "/api/tesla/test-telegram") {
      response = await handleTestTelegram(env, waitUntil);
    } else {
      response = json({ error: "Not found." }, 404);
    }
    return await refreshSession(response, env.INVESTMENTS_ACCESS_KEY);
  } catch (error) {
    logError(env, waitUntil, {
      source: "tesla",
      message: `Tesla API error: ${error?.message || error}`,
      error,
      path: `${request.method} ${path}`,
    });
    return json({ error: "The Tesla service could not complete that request." }, 500);
  }
}
