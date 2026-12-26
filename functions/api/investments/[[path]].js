import { logError, listErrors, clearErrors } from "../../error-log.js";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

const SESSION_COOKIE = "__Host-rebelo_investments_session";
// A device stays signed in and unlocked until it is locked from settings; the
// session cookie is renewed on every request; the unlock token lasts a year.
const SESSION_TTL_SECONDS = 365 * 24 * 60 * 60;
const REVEAL_TTL_SECONDS = 365 * 24 * 60 * 60;
const MAX_API_EXPORT_BYTES = 10 * 1024 * 1024;
const T212_BASE = "https://live.trading212.com/api/v0";
// Read-only allow-list. Requesting a CSV report is the only POST and changes nothing in the account.
const T212_ALLOWED = new Set([
  "GET /equity/account/summary",
  "GET /equity/positions",
  "GET /equity/history/exports",
  "POST /equity/history/exports",
  // Read-only pie lookups, used only to leave one named pie out of the spouse's account.
  "GET /equity/pies",
  "GET /equity/pies/{id}",
]);
const LIVE_CACHE_SECONDS = 30;
const SYNC_MIN_INTERVAL_MS = 60 * 60 * 1000;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const FAILURE_LIMITS = { perClient: 5, global: 25 };
const STORED_KINDS = /^(deposit|withdrawal|interest on cash|result adjustment|dividend\b.*|.*\b(buy|sell))$/i;
function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

async function secretMatches(provided, expected) {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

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

async function sessionKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function createProof(secret, ttlSeconds) {
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${expiresAt}.${crypto.randomUUID()}`;
  const key = await sessionKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${payload}.${base64Url(signature)}`;
}

async function createSession(secret) {
  return createProof(secret, SESSION_TTL_SECONDS);
}

function cookieValue(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  for (const part of cookies.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

// "Sign out all devices" stores the time it was used; any session cookie or
// unlock token issued before then is refused (both last a year otherwise).
const SIGNED_OUT_SETTING = "sessions_valid_after";
const SIGNED_OUT_CACHE_TTL_MS = 30_000;
const signedOutCache = new WeakMap();

async function signedOutBefore(env) {
  const db = env?.INVESTMENTS_DB;
  const now = Date.now();
  const cached = db ? signedOutCache.get(db) : null;
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached?.pending) return cached.pending;

  const pending = db.prepare("SELECT value FROM settings WHERE key = ?").bind(SIGNED_OUT_SETTING).first()
    .then((row) => {
      const value = Number(row?.value || 0) || 0;
      if (db) signedOutCache.set(db, { value, expiresAt: Date.now() + SIGNED_OUT_CACHE_TTL_MS });
      return value;
    })
    .catch((err) => {
      if (db) signedOutCache.delete(db);
      throw err;
    });
  if (db) signedOutCache.set(db, { pending, expiresAt: 0 });
  return pending;
}

async function validProof(token, secret, ttlSeconds, env) {
  const [expiresText, nonce, signatureText, ...extra] = token.split(".");
  const expiresAt = Number(expiresText);
  if (!expiresText || !nonce || !signatureText || extra.length || !Number.isFinite(expiresAt) || expiresAt <= Date.now() / 1000) return false;
  try {
    const key = await sessionKey(secret);
    if (!await crypto.subtle.verify("HMAC", key, base64UrlBytes(signatureText), new TextEncoder().encode(`${expiresText}.${nonce}`))) return false;
  } catch {
    return false;
  }
  return expiresAt - ttlSeconds >= await signedOutBefore(env);
}

async function validSession(request, env) {
  if (!env.INVESTMENTS_ACCESS_KEY) return false;
  return validProof(cookieValue(request, SESSION_COOKIE), env.INVESTMENTS_ACCESS_KEY, SESSION_TTL_SECONDS, env);
}

async function authorised(request, env) {
  return validSession(request, env);
}

function clientBucket(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

// Failed secret attempts are counted per client IP and globally in D1, so a
// password cannot be brute forced by spreading requests across isolates.
// Passkey sign-in can't be guessed, so it counts only per client: strangers
// failing elsewhere can't lock the owner's passkey out (global: false).
async function failureState(env, kind, request, { global: countGlobal = true } = {}) {
  const now = Date.now();
  const buckets = [`${kind}:ip:${clientBucket(request)}`, ...(countGlobal ? [`${kind}:global`] : [])];
  try {
    const rows = await Promise.all(buckets.map((bucket) => env.INVESTMENTS_DB
      .prepare("SELECT failures, window_start FROM auth_failures WHERE bucket = ?").bind(bucket).first()));
    const [client, global = 0] = rows.map((row) => row && now - Number(row.window_start) < FAILURE_WINDOW_MS ? Number(row.failures) : 0);
    return { buckets, locked: client >= FAILURE_LIMITS.perClient || global >= FAILURE_LIMITS.global };
  } catch (error) {
    logError(env, null, { source: "api", message: "Auth throttle unavailable", error });
    return { buckets, locked: false };
  }
}

async function recordFailure(env, buckets) {
  const now = Date.now();
  try {
    await env.INVESTMENTS_DB.batch(buckets.map((bucket) => env.INVESTMENTS_DB.prepare(`
      INSERT INTO auth_failures(bucket, failures, window_start) VALUES (?, 1, ?)
      ON CONFLICT(bucket) DO UPDATE SET
        failures = CASE WHEN ? - auth_failures.window_start >= ? THEN 1 ELSE auth_failures.failures + 1 END,
        window_start = CASE WHEN ? - auth_failures.window_start >= ? THEN excluded.window_start ELSE auth_failures.window_start END
    `).bind(bucket, now, now, FAILURE_WINDOW_MS, now, FAILURE_WINDOW_MS)));
  } catch (error) {
    logError(env, null, { source: "api", message: "Could not record auth failure", error });
  }
}

async function clearFailures(env, buckets) {
  try {
    await env.INVESTMENTS_DB.prepare("DELETE FROM auth_failures WHERE bucket = ?").bind(buckets[0]).run();
  } catch (error) {
    logError(env, null, { source: "api", message: "Could not clear auth failures", error });
  }
}

function lockedOut() {
  return json({ error: "Too many failed attempts. Try again in 15 minutes." }, 429, { "Retry-After": String(FAILURE_WINDOW_MS / 1000) });
}

async function startSession(request, env) {
  const throttle = await failureState(env, "access", request);
  if (throttle.locked) return lockedOut();
  const body = await request.json().catch(() => null);
  if (!body || typeof body.key !== "string" || !await secretMatches(body.key.trim(), env.INVESTMENTS_ACCESS_KEY)) {
    await recordFailure(env, throttle.buckets);
    return json({ error: "Invalid access key." }, 401);
  }
  await clearFailures(env, throttle.buckets);
  const session = await createSession(env.INVESTMENTS_ACCESS_KEY);
  return json({ ok: true }, 200, {
    "Set-Cookie": `${SESSION_COOKIE}=${session}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`,
  });
}

async function sessionStatus(request, env) {
  if (!await validSession(request, env)) {
    return json({ error: "A valid access session is required." }, 401);
  }
  return json({ ok: true, passkeys: await passkeyCount(env) });
}

async function startReveal(request, env) {
  if (!await validSession(request, env)) {
    return json({ error: "A valid access session is required." }, 401);
  }
  if (!env.INVESTMENTS_REVEAL_KEY) {
    return json({ error: "The reveal password has not been configured." }, 503);
  }
  const throttle = await failureState(env, "reveal", request);
  if (throttle.locked) return lockedOut();
  const body = await request.json().catch(() => null);
  if (!body || typeof body.password !== "string" || !await secretMatches(body.password, env.INVESTMENTS_REVEAL_KEY)) {
    await recordFailure(env, throttle.buckets);
    return json({ error: "Invalid reveal password." }, 403);
  }
  await clearFailures(env, throttle.buckets);
  return json({ token: await createProof(env.INVESTMENTS_REVEAL_KEY, REVEAL_TTL_SECONDS) });
}

async function validReveal(request, env) {
  if (!env.INVESTMENTS_REVEAL_KEY) return false;
  return validProof(request.headers.get("X-Investments-Reveal") || "", env.INVESTMENTS_REVEAL_KEY, REVEAL_TTL_SECONDS, env);
}

// Signs out every device, including stolen or lost ones. The device asking gets
// a fresh session (set by refreshSession) and unlock token, so it stays in.
async function signOutEverywhere(env) {
  const now = Math.floor(Date.now() / 1000);
  await writeSettings(env, { [SIGNED_OUT_SETTING]: now });
  if (env?.INVESTMENTS_DB) signedOutCache.delete(env.INVESTMENTS_DB);
  return json({ ok: true, token: await createProof(env.INVESTMENTS_REVEAL_KEY, REVEAL_TTL_SECONDS) });
}

async function refreshSession(response, secret) {
  const session = await createSession(secret);
  const headers = new Headers(response.headers);
  headers.set("Set-Cookie", `${SESSION_COOKIE}=${session}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function parseCsv(text) {
  const table = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field.replace(/\r$/, ""));
      table.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field || row.length) {
    row.push(field.replace(/\r$/, ""));
    table.push(row);
  }
  const headers = table.shift()?.map((value) => value.trim()) || [];
  // An export for a period with no activity (such as the years before an
  // account was opened) can be empty or carry no recognised columns: no rows.
  const dataRows = table.filter((cells) => cells.some((cell) => String(cell).trim()));
  if (!dataRows.length && (!headers.includes("Action") || !headers.includes("Time (UTC)"))) return [];
  if (!headers.includes("Action") || !headers.includes("Time (UTC)")) {
    throw new Error("This does not look like a Trading 212 history CSV.");
  }
  return table
    .filter((values) => values.some((value) => value !== ""))
    .map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""])));
}

function numberOrNull(value) {
  if (value == null || String(value).trim() === "") return null;
  const number = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(number) ? number : null;
}

function parseUtc(value) {
  const text = String(value || "").trim();
  return new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text) ? `${text.replace(" ", "T")}Z` : text);
}

function coverageFromFilename(filename, rows) {
  const match = filename.match(/from_(\d{4}-\d{2}-\d{2})_to_(\d{4}-\d{2}-\d{2})/i);
  if (match) return { start: match[1], end: match[2] };
  const dates = rows
    .map((row) => parseUtc(row["Time (UTC)"]))
    .filter((date) => !Number.isNaN(date.getTime()))
    .sort((a, b) => a - b);
  if (!dates.length) throw new Error("The CSV contains no valid transaction dates.");
  return {
    start: dates[0].toISOString().slice(0, 10),
    end: dates[dates.length - 1].toISOString().slice(0, 10),
  };
}

function stableId(row) {
  if (row.ID) return String(row.ID).slice(0, 180);
  const raw = [row.Action, row["Time (UTC)"], row.Ticker, row.Total, row["No. of shares"]].join("|");
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `derived-${(hash >>> 0).toString(16)}-${raw.length}`;
}

function normaliseRow(row) {
  const action = String(row.Action || "").trim().slice(0, 80);
  if (!STORED_KINDS.test(action)) return { skipped: action || "Blank action" };
  const totalCurrency = String(row["Currency (Total)"] || "").trim().toUpperCase().slice(0, 8);
  if (totalCurrency && totalCurrency !== "GBP") return { skipped: `${action} (${totalCurrency})` };
  const date = parseUtc(row["Time (UTC)"]);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid transaction time: ${row["Time (UTC)"]}`);
  return {
    id: stableId(row),
    action,
    timeUtc: date.toISOString(),
    isin: String(row.ISIN || "").slice(0, 32),
    ticker: String(row.Ticker || "").trim().toUpperCase().slice(0, 24),
    name: String(row.Name || "").trim().slice(0, 160),
    shares: numberOrNull(row["No. of shares"]),
    price: numberOrNull(row["Price / share"]),
    priceCurrency: String(row["Currency (Price / share)"] || "").trim().toUpperCase().slice(0, 8),
    exchangeRate: numberOrNull(row["Exchange rate"]),
    result: numberOrNull(row.Result),
    resultCurrency: String(row["Currency (Result)"] || "").trim().toUpperCase().slice(0, 8),
    total: numberOrNull(row.Total),
    totalCurrency,
    withholdingTax: numberOrNull(row["Withholding tax"]),
    conversionFee: numberOrNull(row["Currency conversion fee"]),
  };
}

class ImportError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Shared by manual uploads and Trading 212 API exports. Rows are deduplicated
// by Trading 212's ID and, as a second guard, by their action/time/ticker/
// amount fingerprint in case an export ever presents a different ID.
async function importText(env, { filename, csv, coverage: fixedCoverage, source, account = "main" }) {
  const { idPrefix } = ACCOUNTS[account];
  let rawRows;
  try {
    rawRows = parseCsv(csv.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new ImportError(error.message || "Could not parse CSV.");
  }
  if (rawRows.length > 5000) throw new ImportError("A single import can contain at most 5,000 rows.", 413);

  const rows = [];
  const skipped = {};
  let coverage;
  try {
    for (const raw of rawRows) {
      const row = normaliseRow(raw);
      if (row.skipped) skipped[row.skipped] = (skipped[row.skipped] || 0) + 1;
      else rows.push(row);
    }
    coverage = fixedCoverage || coverageFromFilename(filename, rawRows);
  } catch (error) {
    throw new ImportError(error.message || "Could not validate CSV.");
  }

  let inserted = 0;
  const statement = env.INVESTMENTS_DB.prepare(`
    INSERT OR IGNORE INTO transactions (
      id, action, time_utc, isin, ticker, name, shares, price, price_currency,
      exchange_rate, result, result_currency, total, total_currency,
      withholding_tax, conversion_fee, account
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM transactions
      WHERE account = ? AND action = ? AND time_utc = ? AND ticker = ? AND total IS ? AND shares IS ?
    )
  `);
  for (let start = 0; start < rows.length; start += 400) {
    const batch = rows.slice(start, start + 400).map((row) => statement.bind(
      idPrefix + row.id, row.action, row.timeUtc, row.isin, row.ticker, row.name,
      row.shares, row.price, row.priceCurrency, row.exchangeRate, row.result,
      row.resultCurrency, row.total, row.totalCurrency, row.withholdingTax,
      row.conversionFee, account,
      account, row.action, row.timeUtc, row.ticker, row.total, row.shares,
    ));
    const results = await env.INVESTMENTS_DB.batch(batch);
    inserted += results.reduce((sum, result) => sum + Number(result.meta?.changes || 0), 0);
  }
  if (coverage) {
    await env.INVESTMENTS_DB.prepare(`
      INSERT INTO imports (filename, coverage_start, coverage_end, source, row_count, inserted_count, account)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(filename, coverage_start, coverage_end) DO UPDATE SET
        row_count = excluded.row_count,
        inserted_count = imports.inserted_count + excluded.inserted_count,
        uploaded_at = CURRENT_TIMESTAMP
    `).bind(filename.slice(0, 240), coverage.start, coverage.end, source, rawRows.length, inserted, account).run();
  }
  return { ok: true, rows: rawRows.length, inserted, duplicates: rows.length - inserted, skipped, coverage };
}

const PRIVATE_SETTING_KEYS = new Set([
  "tesla_access_token",
  "tesla_refresh_token",
  "tesla_token_expires_at",
  "tesla_region",
  "tesla_vin",
  "tesla_vehicles_cache",
  "tesla_vehicle_cache",
  "tesla_vehicle_updated_at",
  "tesla_last_poll_at",
  "tesla_last_telemetry_at",
  "tesla_notified_version",
  "tesla_notified_at",
  "tesla_update_history",
  "tesla_release_notes_cache",
  "tesla_partner_registered",
]);

async function portfolioData(env) {
  const [transactions, imports, settings, cryptoReports, cryptoHoldings, cryptoResults, cryptoCashFlows] = await Promise.all([
    env.INVESTMENTS_DB.prepare("SELECT * FROM transactions ORDER BY time_utc, id").all(),
    env.INVESTMENTS_DB.prepare("SELECT * FROM imports ORDER BY coverage_start, uploaded_at").all(),
    env.INVESTMENTS_DB.prepare("SELECT key, value FROM settings ORDER BY key").all(),
    env.INVESTMENTS_DB.prepare("SELECT * FROM crypto_reports ORDER BY coverage_end DESC").all(),
    env.INVESTMENTS_DB.prepare("SELECT * FROM crypto_holdings ORDER BY report_id, value_gbp DESC, cost_gbp DESC, symbol").all(),
    env.INVESTMENTS_DB.prepare("SELECT * FROM crypto_asset_results ORDER BY report_id, ABS(net_gbp) DESC").all(),
    env.INVESTMENTS_DB.prepare("SELECT * FROM crypto_cash_flows ORDER BY report_id, acquired_on, disposed_on").all(),
  ]);
  return json({
    transactions: transactions.results,
    imports: imports.results,
    settings: Object.fromEntries(settings.results.filter((row) => !PRIVATE_SETTING_KEYS.has(row.key)).map((row) => [row.key, row.value])),
    crypto: {
      reports: cryptoReports.results,
      holdings: cryptoHoldings.results,
      assetResults: cryptoResults.results,
      cashFlows: cryptoCashFlows.results,
    },
    accounts: Object.keys(ACCOUNTS).map((id) => ({ id, configured: t212Configured(env, id), excludesPies: ACCOUNTS[id].excludePies })),
    generatedAt: new Date().toISOString(),
  });
}

function yahooUrl(symbol, period1, period2) {
  const params = new URLSearchParams({
    period1: String(period1),
    period2: String(period2),
    interval: "1d",
    events: "history",
    includeAdjustedClose: "true",
  });
  return `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${params}`;
}

async function fetchYahoo(symbol, period1, period2) {
  const response = await fetch(yahooUrl(symbol, period1, period2), {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; RebeloStarterInvestments/1.0)" },
  });
  if (!response.ok) throw new Error(`Market data returned ${response.status} for ${symbol}`);
  const payload = await response.json();
  const result = payload.chart?.result?.[0];
  if (!result?.timestamp?.length) throw new Error(`No market data for ${symbol}`);
  const adjusted = result.indicators?.adjclose?.[0]?.adjclose || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  const points = result.timestamp.flatMap((timestamp, index) => {
    const price = adjusted[index] ?? closes[index];
    return Number.isFinite(price) ? [{ date: new Date(timestamp * 1000).toISOString().slice(0, 10), price }] : [];
  });
  return { symbol, currency: result.meta?.currency || "", points, fetchedAt: new Date().toISOString() };
}

async function cachedPrices(env, symbol) {
  const result = await env.INVESTMENTS_DB.prepare(
    "SELECT price_date AS date, price, currency, fetched_at AS fetchedAt FROM market_prices WHERE symbol = ? ORDER BY price_date"
  ).bind(symbol).all();
  return {
    symbol,
    currency: result.results[0]?.currency || "",
    fetchedAt: result.results.at(-1)?.fetchedAt || null,
    points: result.results.map(({ date, price }) => ({ date, price })),
  };
}

async function storePrices(env, series) {
  const statement = env.INVESTMENTS_DB.prepare(`
    INSERT INTO market_prices(symbol, price_date, price, currency, fetched_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(symbol, price_date) DO UPDATE SET
      price = excluded.price,
      currency = excluded.currency,
      fetched_at = excluded.fetched_at
  `);
  for (let start = 0; start < series.points.length; start += 400) {
    await env.INVESTMENTS_DB.batch(series.points.slice(start, start + 400).map((point) =>
      statement.bind(series.symbol, point.date, point.price, series.currency, series.fetchedAt)
    ));
  }
}

// London-listed ETFs that trade in dollars (a "USD" ticker is otherwise read as a US listing).
const LSE_USD_LISTINGS = new Set(["VUAA"]);

function yahooSymbol(ticker, currency) {
  if (!/^[A-Z0-9.]{1,12}$/.test(ticker)) return null;
  if (currency === "USD") return LSE_USD_LISTINGS.has(ticker) ? `${ticker}.L` : ticker;
  if (currency === "GBP" || currency === "GBX") return `${ticker}.L`;
  return null;
}

const MARKET_FRESH_MS = 5 * 60 * 1000;

async function marketData(request, env, context) {
  const now = Math.floor(Date.now() / 1000) + 86400;
  const start = Math.floor(Date.parse("2020-01-01T00:00:00Z") / 1000);
  const symbols = {};
  const requested = new URL(request.url).searchParams.get("holdings") || "";
  for (const entry of requested.split(",").slice(0, 25)) {
    const [ticker, currency] = entry.toUpperCase().split(":");
    const symbol = yahooSymbol(ticker || "", currency || "");
    if (symbol) symbols[ticker] = symbol;
  }
  const requests = [
    ["VUAG.L", start, true],
    ["GBPUSD=X", now - 14 * 86400, true],
    ...[...new Set(Object.values(symbols))].filter((symbol) => symbol !== "VUAG.L").map((symbol) => [symbol, now - 14 * 86400, false]),
  ];
  // Prices fetched in the last few minutes are served from D1; older ones are
  // topped up from Yahoo, asking only for the days since the last stored close.
  const series = await Promise.all(requests.map(async ([symbol, from, required]) => {
    const fromDay = new Date(from * 1000).toISOString().slice(0, 10);
    const stored = await cachedPrices(env, symbol);
    const cached = { ...stored, points: stored.points.filter((point) => point.date >= fromDay) };
    const fetchedAt = Date.parse(stored.fetchedAt || "");
    if (cached.points.length && Date.now() - fetchedAt < MARKET_FRESH_MS) return { ...cached, source: "cached" };
    try {
      const lastDay = cached.points.at(-1)?.date;
      const fetchFrom = lastDay ? Math.max(from, Math.floor(Date.parse(`${lastDay}T00:00:00Z`) / 1000) - 7 * 86400) : from;
      const live = await fetchYahoo(symbol, fetchFrom, now);
      context.waitUntil(storePrices(env, live));
      const points = new Map(cached.points.map((point) => [point.date, point.price]));
      for (const point of live.points) points.set(point.date, point.price);
      return { ...live, points: [...points].sort(([a], [b]) => a.localeCompare(b)).map(([date, price]) => ({ date, price })), source: "live" };
    } catch (error) {
      if (cached.points.length) return { ...cached, source: "cached", warning: error.message };
      if (required) throw error;
      return { symbol, currency: "", points: [], source: "missing", warning: error.message };
    }
  }));
  return json({ series, symbols, generatedAt: new Date().toISOString() });
}

// Price history for the performance chart -----------------------------------
// Daily closes (split-adjusted, not dividend-adjusted) and split dates for
// every ticker ever held, kept in market_prices under "close:<symbol>" so the
// benchmark's adjusted closes are untouched. Past prices never change, so each
// symbol is fetched once and then only topped up. A few symbols are fetched per
// request (Workers limit outbound requests); the page asks again for the rest.

const HISTORY_MAX_SYMBOLS = 90;
const HISTORY_FETCHES_PER_REQUEST = 12;
const HISTORY_REFRESH_MS = 6 * 60 * 60 * 1000;
const HISTORY_RETRY_FAILED_MS = 7 * 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const addDaysIso = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

async function fetchYahooHistory(symbol, from, to) {
  const params = new URLSearchParams({
    period1: String(Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000)),
    period2: String(Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000) + 86400),
    interval: "1d",
    events: "split",
  });
  const response = await fetch(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${params}`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; RebeloStarterInvestments/1.0)" },
  });
  if (!response.ok) throw new Error(`Market data returned ${response.status} for ${symbol}`);
  const result = (await response.json()).chart?.result?.[0];
  if (!result) throw new Error(`No market data for ${symbol}`);
  const closes = result.indicators?.quote?.[0]?.close || [];
  const points = (result.timestamp || []).flatMap((timestamp, index) => Number.isFinite(closes[index])
    ? [{ date: new Date(timestamp * 1000).toISOString().slice(0, 10), price: closes[index] }]
    : []);
  const splits = Object.values(result.events?.splits || {}).flatMap((split) => {
    const ratio = Number(split.numerator) / Number(split.denominator);
    return Number.isFinite(ratio) && ratio > 0 && ratio !== 1 ? [{ date: new Date(split.date * 1000).toISOString().slice(0, 10), ratio }] : [];
  });
  return { currency: result.meta?.currency || "", points, splits };
}

async function historyData(request, env, context) {
  const today = new Date().toISOString().slice(0, 10);
  const wanted = new Map();
  const params = new URL(request.url).searchParams;
  const requested = params.get("symbols") || "";
  // The page keeps the closes it already has and asks only for days on or after `since`.
  const since = DATE_RE.test(params.get("since") || "") ? params.get("since") : "";
  for (const entry of requested.split(",").slice(0, HISTORY_MAX_SYMBOLS)) {
    const [ticker = "", currency = "", from = "", to = ""] = entry.toUpperCase().split(":");
    const symbol = yahooSymbol(ticker, currency);
    if (!symbol || !DATE_RE.test(from) || !DATE_RE.test(to)) continue;
    const item = wanted.get(symbol) || { symbol, tickers: [], from, to };
    item.tickers.push(ticker);
    if (from < item.from) item.from = from;
    if (to > item.to) item.to = to;
    wanted.set(symbol, item);
  }
  const earliest = [...wanted.values()].reduce((min, item) => item.from < min ? item.from : min, today);
  wanted.set("GBPUSD=X", { symbol: "GBPUSD=X", tickers: [], from: earliest, to: today, fx: true });
  for (const item of wanted.values()) if (item.to > today) item.to = today;

  const items = [...wanted.values()];
  const metaRows = await env.INVESTMENTS_DB.prepare(
    `SELECT cache_key, payload, fetched_at FROM t212_cache WHERE cache_key IN (${items.map(() => "?").join(",")})`
  ).bind(...items.map((item) => `history:${item.symbol}`)).all();
  const meta = new Map(metaRows.results.map((row) => [row.cache_key.slice("history:".length), { ...JSON.parse(row.payload), fetchedAt: Number(row.fetched_at) }]));

  // Work out what each symbol is missing.
  const now = Date.now();
  for (const item of items) {
    const known = meta.get(item.symbol);
    item.meta = known || null;
    if (known?.failed && now - known.fetchedAt < HISTORY_RETRY_FAILED_MS) continue;
    if (!known || known.failed || known.from > addDaysIso(item.from, 4)) item.fetch = { from: item.from, to: today };
    else if (known.to < item.to && (known.to < addDaysIso(item.to, -4) || now - known.fetchedAt > HISTORY_REFRESH_MS)) item.fetch = { from: addDaysIso(known.to, -5), to: today };
  }
  const due = items.filter((item) => item.fetch).sort((a, b) => Number(Boolean(b.fx)) - Number(Boolean(a.fx)) || b.to.localeCompare(a.to));
  const fetching = due.slice(0, HISTORY_FETCHES_PER_REQUEST);
  const fetched = new Map();
  await Promise.all(fetching.map(async (item) => {
    try {
      const result = await fetchYahooHistory(item.symbol, item.fetch.from, item.fetch.to);
      const splits = [...new Map([...(item.meta?.splits || []), ...result.splits].map((split) => [split.date, split])).values()];
      const nextMeta = {
        from: item.meta && !item.meta.failed && item.meta.from < item.fetch.from ? item.meta.from : item.fetch.from,
        to: item.fetch.to,
        currency: result.currency || item.meta?.currency || "",
        splits,
      };
      fetched.set(item.symbol, { ...result, meta: nextMeta });
      context.waitUntil(Promise.all([
        storePrices(env, { symbol: `close:${item.symbol}`, currency: nextMeta.currency, fetchedAt: new Date().toISOString(), points: result.points }),
        cacheWrite(env, `history:${item.symbol}`, nextMeta),
      ]).catch((error) => logError(env, context.waitUntil, { source: "api", message: `Storing price history failed: ${error?.message}`, error, path: "/api/investments/history" })));
    } catch (error) {
      // Delisted or unknown tickers: the page values them at their trade prices instead.
      if (!item.meta || item.meta.failed) context.waitUntil(cacheWrite(env, `history:${item.symbol}`, { failed: true, reason: String(error.message).slice(0, 120) }).catch(() => {}));
    }
  }));

  const stored = await env.INVESTMENTS_DB.prepare(
    `SELECT symbol, price_date, price FROM market_prices WHERE symbol IN (${items.map(() => "?").join(",")})${since ? " AND price_date >= ?" : ""} ORDER BY symbol, price_date`
  ).bind(...items.map((item) => `close:${item.symbol}`), ...(since ? [since] : [])).all();
  const prices = new Map();
  for (const row of stored.results) {
    const symbol = row.symbol.slice("close:".length);
    if (!prices.has(symbol)) prices.set(symbol, new Map());
    prices.get(symbol).set(row.price_date, row.price);
  }
  const series = items.flatMap((item) => {
    const fresh = fetched.get(item.symbol);
    const points = prices.get(item.symbol) || new Map();
    for (const point of fresh?.points || []) points.set(point.date, point.price);
    const info = fresh?.meta || (item.meta?.failed ? null : item.meta);
    if (!points.size || !info) return [];
    const dates = [...points.keys()].sort();
    return [{
      symbol: item.symbol,
      tickers: item.tickers,
      currency: info.currency,
      splits: info.splits || [],
      dates,
      prices: dates.map((date) => Number(points.get(date).toPrecision(7))),
    }];
  });
  return json({ series, ...(since ? { since } : {}), pending: Math.max(0, due.length - fetching.length), generatedAt: new Date().toISOString() });
}

// Trading 212 -------------------------------------------------------------
// The API key and secret live only in Pages secrets. Nothing here returns
// them, Trading 212 error bodies, account IDs or export download links.

class Trading212Error extends Error {
  constructor(status, detail = "") {
    const messages = {
      0: "Could not reach Trading 212.",
      401: "Trading 212 rejected the API key. Check the key and secret.",
      403: "The Trading 212 API key is missing a required permission.",
      429: "Trading 212 rate limit reached. Try again shortly.",
    };
    super(`${messages[status] || `Trading 212 returned ${status}.`}${detail ? ` (${detail})` : ""}`);
    this.status = status;
  }
}

// Trading 212 account configuration (single-user starter).
const ACCOUNTS = {
  main: { key: "T212_API_KEY", secret: "T212_API_SECRET", prefix: "", idPrefix: "", excludePies: false, fileTag: "" },
};
// Optional pie to exclude; configure with the `excluded_pie` setting.
const EXCLUDED_PIE = null;
// Pies change rarely (only when money or shares move into or out of one), so the
// list (1 request / 30s) and each pie's details (1 request / 5s, one per refresh)
// are both refreshed every 10 minutes rather than on every live refresh.
const PIE_LIST_CACHE_SECONDS = 10 * 60;
const PIE_DETAIL_REFRESH_SECONDS = 10 * 60;
const pieName = (value) => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();

// Which pies to leave out of an account. Pie names only come from the detail
// endpoint, so details are cached and at most one is fetched per call. A pie
// whose name isn't known yet means every pie is left out for now, as without
// pie access (mode "all").
async function excludedPies(env, account) {
  const target = pieName((await readSettings(env, [`${ACCOUNTS[account].prefix}excluded_pie`]))[`${ACCOUNTS[account].prefix}excluded_pie`] || EXCLUDED_PIE);
  if (!target) return { mode: "named", target: "", pies: [] };
  let list = await cacheRead(env, `pies:${account}`, PIE_LIST_CACHE_SECONDS);
  if (!list) {
    try {
      const pies = await t212(env, "/equity/pies", {}, account);
      list = (Array.isArray(pies) ? pies : []).map((pie) => ({ id: Number(pie.id), cash: finite(pie.cash) || 0, value: finite(pie.result?.priceAvgValue) || 0 })).filter((pie) => Number.isFinite(pie.id));
      await cacheWrite(env, `pies:${account}`, list);
    } catch (error) {
      if (error instanceof Trading212Error && (error.status === 401 || error.status === 403)) return { mode: "all" };
      list = await cacheRead(env, `pies:${account}`, 24 * 60 * 60);
      if (!list) return { mode: "all" };
    }
  }
  const details = await Promise.all(list.map(async (pie) => ({ pie, fresh: await cacheRead(env, `pie:${account}:${pie.id}`, PIE_DETAIL_REFRESH_SECONDS), known: await cacheRead(env, `pie:${account}:${pie.id}`, 30 * 24 * 60 * 60) })));
  const due = details.find((item) => !item.known) || details.find((item) => !item.fresh);
  if (due) {
    try {
      const detail = await t212(env, `/equity/pies/${due.pie.id}`, {}, account);
      due.known = {
        name: String(detail?.settings?.name || "").slice(0, 120),
        shares: Object.fromEntries((detail?.instruments || []).map((item) => [t212Ticker(item.ticker), finite(item.ownedQuantity) || 0])),
      };
      await cacheWrite(env, `pie:${account}:${due.pie.id}`, due.known);
    } catch {
      // Rate limited or unavailable: try again on the next refresh.
    }
  }
  const pies = details.map(({ pie, known }) => ({ ...pie, name: known?.name ?? null, shares: known?.shares || {} }));
  // Until every pie's name is known, leave all pies out (their shares aren't known either).
  if (pies.some((pie) => pie.name == null)) return { mode: "all", pending: true };
  return { mode: "named", target, pies: pies.filter((pie) => pieName(pie.name) === target) };
}
// Where a new account's first sync starts; history is pulled a year at a time.
const BACKFILL_FROM = "2018-01-01";
const EXPORT_SPAN_DAYS = 365;

function accountFrom(value) {
  const name = String(value || "main");
  return Object.hasOwn(ACCOUNTS, name) ? name : null;
}

function t212Configured(env, account = "main") {
  return Boolean(String(env[ACCOUNTS[account].key] || "").trim());
}

function t212Credentials(env, account = "main") {
  return { key: String(env[ACCOUNTS[account].key] || "").trim(), secret: String(env[ACCOUNTS[account].secret] || "").trim() };
}

function t212Authorization(env, account = "main") {
  const { key, secret } = t212Credentials(env, account);
  if (!secret) return key;
  let binary = "";
  for (const byte of new TextEncoder().encode(`${key}:${secret}`)) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

// Runtime error text never includes credentials, but strip them anyway before it reaches the browser.
function safeDetail(env, error) {
  let text = `${error?.name || "Error"}: ${error?.message || ""}`.slice(0, 160);
  for (const account of Object.keys(ACCOUNTS)) {
    const { key, secret } = t212Credentials(env, account);
    for (const value of [key, secret]) if (value) text = text.split(value).join("[redacted]");
  }
  return text;
}

async function t212(env, path, init = {}, account = "main") {
  const method = (init.method || "GET").toUpperCase();
  const route = path.replace(/^\/equity\/pies\/\d+$/, "/equity/pies/{id}");
  if (!T212_ALLOWED.has(`${method} ${route}`)) throw new Error(`Blocked Trading 212 call: ${method} ${path}`);
  let response;
  try {
    const headers = new Headers(init.headers || {});
    headers.set("Authorization", t212Authorization(env, account));
    headers.set("Accept", "application/json");
    if (init.body) headers.set("Content-Type", "application/json");
    response = await fetch(`${T212_BASE}${path}`, { ...init, headers, redirect: "manual" });
  } catch (error) {
    throw new Trading212Error(0, safeDetail(env, error));
  }
  if (!response.ok) {
    // Logged so rate limits show up in Workers logs (the page gets a cached copy instead).
    logError(env, null, { source: "trading212", level: "warn", message: `Trading 212 refused a request: ${response.status} ${method} ${route} (${account})`, path: route });
    throw new Trading212Error(response.status);
  }
  return response.json().catch(() => {
    throw new Trading212Error(response.status, "unexpected response format");
  });
}

// "TSLA_US_EQ" -> "TSLA", "VUAGl_EQ" -> "VUAG" to match CSV tickers.
function t212Ticker(value) {
  const base = String(value || "").split("_")[0];
  return (/[a-z]$/.test(base) ? base.slice(0, -1) : base).toUpperCase();
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function cacheRead(env, key, maxAgeSeconds) {
  const row = await env.INVESTMENTS_DB.prepare("SELECT payload, fetched_at FROM t212_cache WHERE cache_key = ?").bind(key).first();
  if (!row || Date.now() - Number(row.fetched_at) > maxAgeSeconds * 1000) return null;
  return JSON.parse(row.payload);
}

async function cacheWrite(env, key, payload) {
  await env.INVESTMENTS_DB.prepare(`
    INSERT INTO t212_cache(cache_key, payload, fetched_at) VALUES (?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at
  `).bind(key, JSON.stringify(payload), Date.now()).run();
}

// Trading 212 allows one account summary per 5 seconds per account, whichever
// key or device asks. Two dashboards (or a resumed app firing its timers at
// once) can miss the cache together, so only one request per account may call
// Trading 212 in any LIVE_CLAIM_MS window; the rest wait for its result.
const LIVE_CLAIM_MS = 6000;
// A refused refresh within this long of the last good copy serves that copy
// quietly; only a longer outage is shown on the dashboard.
const LIVE_QUIET_STALE_SECONDS = 15 * 60;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function claimLiveFetch(env, account) {
  const now = Date.now();
  const result = await env.INVESTMENTS_DB.prepare(`
    INSERT INTO t212_cache(cache_key, payload, fetched_at) VALUES (?, '{}', ?)
    ON CONFLICT(cache_key) DO UPDATE SET fetched_at = excluded.fetched_at WHERE t212_cache.fetched_at <= ?
  `).bind(`live-claim:${account}`, now, now - LIVE_CLAIM_MS).run();
  return Number(result?.meta?.changes || 0) > 0;
}

async function liveData(env, account = "main") {
  if (!t212Configured(env, account)) return json({ configured: false });
  const cacheKey = account === "main" ? "live" : `live:${account}`;
  const cached = await cacheRead(env, cacheKey, LIVE_CACHE_SECONDS);
  if (cached) return json({ ...cached, cached: true });
  if (!(await claimLiveFetch(env, account))) {
    // Another request is fetching right now: wait for its copy, else serve the last one.
    for (let tries = 0; tries < 8; tries += 1) {
      await sleep(750);
      const fresh = await cacheRead(env, cacheKey, LIVE_CACHE_SECONDS);
      if (fresh) return json({ ...fresh, cached: true });
    }
    const last = await cacheRead(env, cacheKey, 24 * 60 * 60);
    if (last) return json({ ...last, cached: true, stale: true });
  }
  const { excludePies, prefix } = ACCOUNTS[account];
  try {
    const [summary, positions] = await Promise.all([
      t212(env, "/equity/account/summary", {}, account).catch((error) => {
        if (error.status === 403) return null;
        throw error;
      }),
      t212(env, "/equity/positions", {}, account),
    ]);
    const gbpAccount = !summary || summary.currency === "GBP";
    // The excluded pie is left out of an excludePies account: its shares come off
    // each position and its cash off the account's cash. Without pie access,
    // every pie is left out (quantityInPies and the inPies cash).
    const excluded = excludePies ? await excludedPies(env, account) : null;
    const pieShares = {};
    for (const pie of excluded?.pies || []) for (const [ticker, quantity] of Object.entries(pie.shares)) pieShares[ticker] = (pieShares[ticker] || 0) + quantity;
    const inPiesCash = finite(summary?.cash?.inPies) || 0;
    const excludedCash = !excluded ? 0 : excluded.mode === "all" ? inPiesCash : Math.min(inPiesCash, (excluded.pies || []).reduce((sum, pie) => sum + pie.cash, 0));
    const rawPositions = Array.isArray(positions) ? positions : [];
    const pieTickers = [];
    const partlyInPies = [];
    let pieValue = 0;
    const holdings = rawPositions.map((item) => {
      const ticker = t212Ticker(item.instrument?.ticker);
      const total = finite(item.quantity) || 0;
      const fromPie = !excluded ? 0 : excluded.mode === "all" ? finite(item.quantityInPies) || 0 : pieShares[ticker] || 0;
      const inPies = Math.min(total, Math.max(0, fromPie));
      const direct = total - inPies;
      const share = total > 0 ? direct / total : 0;
      if (inPies > 1e-9) {
        pieValue += (finite(item.walletImpact?.currentValue) || 0) * (1 - share);
        if (direct > 1e-6) partlyInPies.push(ticker);
        else pieTickers.push(ticker);
      }
      return {
        ticker,
        name: String(item.instrument?.name || "").slice(0, 160),
        currency: String(item.instrument?.currency || "").toUpperCase(),
        quantity: direct,
        currentPrice: finite(item.currentPrice),
        averagePrice: finite(item.averagePricePaid),
        valueGbp: gbpAccount && finite(item.walletImpact?.currentValue) != null ? finite(item.walletImpact.currentValue) * share : null,
        costGbp: gbpAccount && finite(item.walletImpact?.totalCost) != null ? finite(item.walletImpact.totalCost) * share : null,
      };
    });
    const payload = {
      configured: true,
      account,
      fetchedAt: new Date().toISOString(),
      ...(excluded ? { pies: {
        name: excluded.mode === "all" ? null : excluded.pies.find((pie) => pie.name)?.name || null,
        allPies: excluded.mode === "all" && !excluded.pending,
        identifying: Boolean(excluded.pending),
        tickers: pieTickers,
        partly: partlyInPies,
        cash: excludedCash,
        value: pieValue,
      } } : {}),
      summary: summary ? {
        currency: summary.currency,
        cash: ["availableToTrade", "reservedForOrders", "inPies"].reduce((sum, key) => sum + (finite(summary.cash?.[key]) || 0), 0) - excludedCash,
        totalValue: finite(summary.totalValue),
        investmentsValue: finite(summary.investments?.currentValue),
        totalCost: finite(summary.investments?.totalCost),
        realised: finite(summary.investments?.realizedProfitLoss),
        unrealised: finite(summary.investments?.unrealizedProfitLoss),
      } : null,
      positions: holdings.filter((item) => item.ticker && item.quantity > 1e-9),
    };
    await cacheWrite(env, cacheKey, payload);
    if (excluded && pieTickers.length && !excluded.pending) {
      // Remember every ticker ever held wholly in the excluded pie, so its past
      // trades are left out too even after the pie has sold it.
      const key = `${prefix}excluded_pie_tickers`;
      const known = (await readSettings(env, [key]))[key];
      const all = [...new Set([...String(known || "").split(",").filter(Boolean), ...pieTickers])].sort();
      if (all.join(",") !== known) await writeSettings(env, { [key]: all.join(",") });
    }
    return json(payload);
  } catch (error) {
    if (error instanceof Trading212Error) {
      if (error.status === 429) {
        const recent = await cacheRead(env, cacheKey, LIVE_QUIET_STALE_SECONDS);
        if (recent) return json({ ...recent, cached: true, stale: true });
      }
      const stale = await cacheRead(env, cacheKey, 24 * 60 * 60);
      return json({ configured: true, error: error.message, ...(stale ? { ...stale, stale: true } : {}) });
    }
    throw error;
  }
}

async function readSettings(env, keys) {
  const placeholders = keys.map(() => "?").join(", ");
  const result = await env.INVESTMENTS_DB.prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`).bind(...keys).all();
  return Object.fromEntries(result.results.map((row) => [row.key, row.value]));
}

async function writeSettings(env, values) {
  const statement = env.INVESTMENTS_DB.prepare(`
    INSERT INTO settings(key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `);
  const remove = env.INVESTMENTS_DB.prepare("DELETE FROM settings WHERE key = ?");
  await env.INVESTMENTS_DB.batch(Object.entries(values).map(([key, value]) => value == null ? remove.bind(key) : statement.bind(key, String(value))));
}

// Linked trades -------------------------------------------------------------
// A switch is one or more sales and the buys they paid for, linked so the page
// can show how it has done. Keys are "account|id". `linked_trades` holds the
// saved switches (JSON arrays of keys); `unlinked_trades` the switches taken
// apart, so their trades aren't linked again on their own.
const TRADE_KEY = /^[a-z]{1,20}\|[^|~]{1,200}$/;
const MAX_LINKED = 40;

function linkList(text) {
  try {
    const value = JSON.parse(text || "[]");
    return Array.isArray(value) ? value.filter((group) => Array.isArray(group) && group.length >= 2).map((group) => group.map(String)) : [];
  } catch {
    return [];
  }
}

async function linkTrades(request, env) {
  const body = await request.json().catch(() => null);
  const keys = [...new Set((Array.isArray(body?.keys) ? body.keys : [body?.a, body?.b]).map((key) => String(key || "")))];
  if (keys.length < 2 || keys.length > MAX_LINKED || !keys.every((key) => TRADE_KEY.test(key))) return json({ error: "Pick at least two different trades." }, 400);
  const rows = await Promise.all(keys.map((key) => {
    const [account, ...rest] = key.split("|");
    return env.INVESTMENTS_DB.prepare("SELECT action FROM transactions WHERE account = ? AND id = ?").bind(account, rest.join("|")).first();
  }));
  if (rows.some((row) => !row)) return json({ error: "That trade wasn't found." }, 404);
  const saved = await readSettings(env, ["linked_trades", "unlinked_trades"]);
  const touches = (group) => group.some((key) => keys.includes(key));
  let linked = linkList(saved.linked_trades);
  let unlinked = linkList(saved.unlinked_trades).filter((group) => !touches(group));
  if (body?.unlink) {
    linked = linked.filter((group) => !touches(group));
    unlinked.push(keys);
  } else {
    // A trade sits in one switch: switches sharing a trade are merged.
    const merged = [...new Set([...linked.filter(touches).flat(), ...keys])];
    const sides = await Promise.all(merged.map((key) => {
      const index = keys.indexOf(key);
      if (index >= 0) return rows[index].action;
      const [account, ...rest] = key.split("|");
      return env.INVESTMENTS_DB.prepare("SELECT action FROM transactions WHERE account = ? AND id = ?").bind(account, rest.join("|")).first().then((row) => row?.action || "");
    }));
    const kinds = sides.map((action) => /sell$/i.test(String(action).trim()) ? "sell" : /buy$/i.test(String(action).trim()) ? "buy" : "");
    if (kinds.includes("") || !kinds.includes("sell") || !kinds.includes("buy")) return json({ error: "A switch needs at least one sale and one buy, and only trades." }, 400);
    if (merged.length > MAX_LINKED) return json({ error: "That switch has too many trades." }, 400);
    linked = [...linked.filter((group) => !touches(group)), merged];
  }
  linked = linked.slice(-200);
  unlinked = unlinked.slice(-200);
  const settings = {
    linked_trades: linked.length ? JSON.stringify(linked) : null,
    unlinked_trades: unlinked.length ? JSON.stringify(unlinked) : null,
  };
  await writeSettings(env, settings);
  return json({ ok: true, settings });
}

// Savings pot ----------------------------------------------------------------
// A savings account outside Trading 212, typed in by hand: its balance and AER
// (a fraction, 0.045 for 4.5%). Sending a blank balance clears it.
async function saveSavings(request, env) {
  const body = await request.json().catch(() => null);
  const blank = (value) => value == null || value === "";
  if (blank(body?.balance)) {
    const settings = { savings_balance: null, savings_rate: null, savings_updated_at: null };
    await writeSettings(env, settings);
    return json({ ok: true, settings });
  }
  const balance = Number(body.balance);
  const rate = blank(body?.rate) ? 0 : Number(body.rate);
  if (!Number.isFinite(balance) || balance < 0 || balance > 100000000) return json({ error: "Enter a balance between £0 and £100m." }, 400);
  if (!Number.isFinite(rate) || rate < 0 || rate > 0.25) return json({ error: "Enter a rate between 0% and 25%." }, 400);
  const settings = {
    savings_balance: String(Math.round(balance * 100) / 100),
    savings_rate: String(Math.round(rate * 1000000) / 1000000),
    savings_updated_at: new Date().toISOString(),
  };
  await writeSettings(env, settings);
  return json({ ok: true, settings });
}

const SYNC_KEYS = ["t212_export_id", "t212_export_from", "t212_export_to", "t212_export_requested_at", "t212_export_checked_at", "t212_last_sync_at", "t212_last_sync_inserted", "t212_last_error"];

function syncStatus(state, extra = {}) {
  return {
    configured: true,
    lastSyncAt: state.t212_last_sync_at || null,
    lastInserted: state.t212_last_sync_inserted == null ? null : Number(state.t212_last_sync_inserted),
    lastError: state.t212_last_error || null,
    ...extra,
  };
}

// Sync state for an account, read with unprefixed names whatever the account.
async function readSyncState(env, account) {
  const { prefix } = ACCOUNTS[account];
  const stored = await readSettings(env, SYNC_KEYS.map((key) => prefix + key));
  return Object.fromEntries(SYNC_KEYS.filter((key) => stored[prefix + key] != null).map((key) => [key, stored[prefix + key]]));
}

function writeSyncState(env, account, values) {
  const { prefix } = ACCOUNTS[account];
  return writeSettings(env, Object.fromEntries(Object.entries(values).map(([key, value]) => [prefix + key, value])));
}

// Incremental history sync through Trading 212's asynchronous CSV exports.
// Each call advances the state machine by one step so the browser can poll:
// request an export from the last covered day, wait for it, then import it
// through the same validation and deduplication as a manual upload.
async function syncHistory(request, env) {
  const body = await request.json().catch(() => ({}));
  const account = accountFrom(body?.account);
  if (!account) return json({ error: "Unknown account." }, 400);
  return json(await advanceSync(env, body?.force === true, account));
}

// Run on a timer by the Worker (worker.js) so a sync that was started in the
// browser still finishes after the tab is closed. It only starts a new export
// to catch up an account whose history is far behind (a new account pulling in
// past years), so ordinary syncs still happen only from the dashboard.
const CATCH_UP_AFTER_DAYS = 30;

export async function finishPendingSync(env) {
  const results = {};
  for (const account of Object.keys(ACCOUNTS)) {
    if (!t212Configured(env, account)) continue;
    const state = await readSyncState(env, account);
    if (state.t212_export_id) {
      results[account] = await advanceSync(env, false, account);
      continue;
    }
    const latest = await env.INVESTMENTS_DB.prepare("SELECT MAX(coverage_end) AS end_day FROM imports WHERE account = ?").bind(account).first();
    if (!latest?.end_day && account === "main") continue;
    const from = latest?.end_day || BACKFILL_FROM;
    if (Date.now() - Date.parse(`${from}T00:00:00Z`) > CATCH_UP_AFTER_DAYS * 86400000) results[account] = await advanceSync(env, false, account);
  }
  return Object.keys(results).length ? (Object.keys(results).length === 1 && results.main ? results.main : results) : null;
}

async function advanceSync(env, force, account = "main") {
  if (!t212Configured(env, account)) return { configured: false };
  const now = Date.now();
  const state = await readSyncState(env, account);
  const save = (values) => writeSyncState(env, account, values);
  const { fileTag } = ACCOUNTS[account];

  try {
    if (state.t212_export_id) {
      const checkedAt = Number(state.t212_export_checked_at || state.t212_export_requested_at || 0);
      const wait = 61000 - (now - checkedAt);
      if (wait > 0) return syncStatus(state, { status: "pending", retryAfter: Math.ceil(wait / 1000) });
      await save({ t212_export_checked_at: now });
      const reports = await t212(env, "/equity/history/exports", {}, account);
      const report = (Array.isArray(reports) ? reports : []).find((item) => String(item.reportId) === state.t212_export_id);
      if (!report || report.status === "Failed" || report.status === "Canceled") {
        // Say which: a failed export (e.g. a date range Trading 212 won't export) or one that vanished.
        const error = report
          ? `Trading 212 reported the export for ${state.t212_export_from.slice(0, 10)} to ${state.t212_export_to.slice(0, 10)} as ${String(report.status).toLowerCase()}.`
          : `Trading 212 no longer lists the export for ${state.t212_export_from.slice(0, 10)} to ${state.t212_export_to.slice(0, 10)}.`;
        await save({ t212_export_id: null, t212_export_checked_at: null, t212_last_error: error });
        return syncStatus({ ...state, t212_last_error: error }, { status: "failed", error });
      }
      if (report.status !== "Finished" || !report.downloadLink) {
        return syncStatus(state, { status: "pending", retryAfter: 61 });
      }
      const link = new URL(report.downloadLink);
      if (link.protocol !== "https:") throw new Error("Unexpected export link.");
      // The signed download link needs no credentials, so none are sent.
      const download = await fetch(link, { redirect: "follow" });
      if (!download.ok) throw new Error(`Export download returned ${download.status}.`);
      if (Number(download.headers.get("Content-Length") || 0) > MAX_API_EXPORT_BYTES) throw new Error("Export is too large.");
      const csv = await download.text();
      if (csv.length > MAX_API_EXPORT_BYTES) throw new Error("Export is too large.");
      // Clear the pending export first so a bad file cannot be retried in a loop.
      await save({ t212_export_id: null, t212_export_checked_at: null });
      const from = state.t212_export_from.slice(0, 10);
      const to = state.t212_export_to.slice(0, 10);
      const result = await importText(env, {
        filename: `${fileTag}trading212-api_from_${from}_to_${to}.csv`,
        csv,
        coverage: { start: from, end: to },
        source: "Trading 212 API",
        account,
      });
      const done = { t212_export_id: null, t212_export_checked_at: null, t212_last_sync_at: new Date().toISOString(), t212_last_sync_inserted: result.inserted, t212_last_error: null };
      await save(done);
      const more = now - Date.parse(`${to}T00:00:00Z`) > 2 * 86400000;
      return syncStatus({ ...state, ...done }, { status: more ? "pending" : "imported", inserted: result.inserted, duplicates: result.duplicates, skipped: result.skipped, ...(more ? { retryAfter: 31, backfilling: to } : {}) });
    }

    const latest = await env.INVESTMENTS_DB.prepare("SELECT MAX(coverage_end) AS end_day FROM imports WHERE account = ?").bind(account).first();
    if (!latest?.end_day && account === "main") return syncStatus(state, { status: "failed", error: "Import your full Trading 212 history by CSV once before syncing." });
    // A new account's history is pulled a year at a time until it catches up;
    // while it is behind, each step carries straight on to the next year.
    const fromDay = latest?.end_day || BACKFILL_FROM;
    const behind = now - Date.parse(`${fromDay}T00:00:00Z`) > 2 * 86400000;
    const lastSync = Date.parse(state.t212_last_sync_at || "");
    if (!force && !behind && Number.isFinite(lastSync) && now - lastSync < SYNC_MIN_INTERVAL_MS) return syncStatus(state, { status: "current" });
    const requestedAt = Number(state.t212_export_requested_at || 0);
    if (now - requestedAt < 31000) return syncStatus(state, { status: "pending", retryAfter: 31 });

    const timeFrom = `${fromDay}T00:00:00Z`;
    const spanEnd = Date.parse(timeFrom) + EXPORT_SPAN_DAYS * 86400000;
    const timeTo = new Date(Math.min(now, spanEnd)).toISOString().replace(/\.\d{3}Z$/, "Z");
    const enqueued = await t212(env, "/equity/history/exports", {
      method: "POST",
      body: JSON.stringify({
        dataIncluded: { includeDividends: true, includeInterest: true, includeOrders: true, includeTransactions: true },
        timeFrom,
        timeTo,
      }),
    }, account);
    if (!enqueued?.reportId) throw new Error("Trading 212 did not return a report ID.");
    await save({
      t212_export_id: enqueued.reportId,
      t212_export_from: timeFrom,
      t212_export_to: timeTo,
      t212_export_requested_at: now,
      t212_export_checked_at: now,
    });
    return syncStatus(state, { status: "pending", retryAfter: 61 });
  } catch (error) {
    if (error instanceof Trading212Error || error instanceof ImportError) {
      await save({ t212_last_error: error.message }).catch(() => {});
      await logError(env, null, { source: "sync", message: `Sync failed (${account}): ${error.message}`, error });
      return syncStatus({ ...state, t212_last_error: error.message }, { status: "failed", error: error.message });
    }
    throw error;
  }
}

// Passkeys (WebAuthn) ------------------------------------------------------
// A registered passkey can stand in for the reveal password. Registration needs
// an unlocked dashboard; unlocking with a passkey needs the device session, a
// one-time server challenge, user verification (Face ID / Touch ID / PIN) and a
// valid signature from the stored public key. Failures share the reveal lockout.

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const COSE_ALGORITHMS = {
  [-7]: { import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" }, ecdsa: true },
  [-257]: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  [-8]: { import: { name: "Ed25519" }, verify: { name: "Ed25519" } },
};

function relyingParty(request, env) {
  const url = new URL(request.url);
  return { id: env.WEBAUTHN_RP_ID || url.hostname, origin: env.WEBAUTHN_ORIGIN || url.origin };
}

async function passkeyCount(env) {
  try {
    const row = await env.INVESTMENTS_DB.prepare("SELECT COUNT(*) AS count FROM passkeys").first();
    return Number(row?.count || 0);
  } catch {
    return 0;
  }
}

async function issueChallenge(env, purpose) {
  const challenge = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  await env.INVESTMENTS_DB.batch([
    env.INVESTMENTS_DB.prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?").bind(Date.now()),
    env.INVESTMENTS_DB.prepare("INSERT INTO webauthn_challenges(challenge, purpose, expires_at) VALUES (?, ?, ?)").bind(challenge, purpose, Date.now() + CHALLENGE_TTL_MS),
  ]);
  return challenge;
}

// Each challenge works once: it is deleted as it is checked. Login challenges
// are stored as "login:<client IP>" so open ones can be capped per client; the
// answer may come from another IP (a phone switching networks), so any counts.
async function consumeChallenge(env, challenge, purpose) {
  if (typeof challenge !== "string" || !challenge) return false;
  const result = await env.INVESTMENTS_DB.prepare("DELETE FROM webauthn_challenges WHERE challenge = ? AND (purpose = ? OR purpose LIKE ?) AND expires_at >= ?")
    .bind(challenge, purpose, `${purpose}:%`, Date.now()).run();
  return Number(result.meta?.changes || 0) === 1;
}

function decodeField(value) {
  if (typeof value !== "string" || !value || value.length > 8192) throw new Error("Malformed passkey response.");
  return base64UrlBytes(value);
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function sameBytes(left, right) {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

// Shared checks on clientDataJSON and authenticatorData for both ceremonies.
async function checkCeremony(env, request, { clientDataJSON, authenticatorData }, type, purpose) {
  const rp = relyingParty(request, env);
  const clientData = JSON.parse(new TextDecoder().decode(clientDataJSON));
  if (clientData.type !== type) throw new Error("Wrong passkey ceremony.");
  if (clientData.origin !== rp.origin) throw new Error("Passkey origin mismatch.");
  if (!await consumeChallenge(env, clientData.challenge, purpose)) throw new Error("Passkey challenge expired or reused.");
  if (authenticatorData.length < 37) throw new Error("Malformed authenticator data.");
  if (!sameBytes(authenticatorData.slice(0, 32), await sha256(new TextEncoder().encode(rp.id)))) throw new Error("Passkey belongs to another site.");
  const flags = authenticatorData[32];
  if (!(flags & 0x01) || !(flags & 0x04)) throw new Error("Passkey needs Face ID, Touch ID or a device PIN.");
  const signCount = new DataView(authenticatorData.buffer, authenticatorData.byteOffset + 33, 4).getUint32(0);
  return { flags, signCount };
}

// WebAuthn ECDSA signatures are DER encoded; WebCrypto expects raw r || s.
function derToRaw(der) {
  let offset = 2;
  if (der[0] !== 0x30) throw new Error("Malformed signature.");
  if (der[1] & 0x80) offset = 2 + (der[1] & 0x7f);
  const part = () => {
    if (der[offset] !== 0x02) throw new Error("Malformed signature.");
    const length = der[offset + 1];
    let value = der.slice(offset + 2, offset + 2 + length);
    offset += 2 + length;
    while (value.length > 32 && value[0] === 0) value = value.slice(1);
    if (value.length > 32) throw new Error("Malformed signature.");
    const out = new Uint8Array(32);
    out.set(value, 32 - value.length);
    return out;
  };
  const raw = new Uint8Array(64);
  raw.set(part(), 0);
  raw.set(part(), 32);
  return raw;
}

async function passkeyRegisterOptions(request, env) {
  const rp = relyingParty(request, env);
  const existing = await env.INVESTMENTS_DB.prepare("SELECT id FROM passkeys").all();
  return json({
    challenge: await issueChallenge(env, "register"),
    rp: { id: rp.id, name: "The Rebelo investments" },
    user: { id: base64Url(await sha256(new TextEncoder().encode(`rebelo-investments:${rp.id}`))), name: "Investments", displayName: "Investments" },
    pubKeyCredParams: Object.keys(COSE_ALGORITHMS).map((alg) => ({ type: "public-key", alg: Number(alg) })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: existing.results.map((row) => ({ type: "public-key", id: row.id })),
    attestation: "none",
    timeout: CHALLENGE_TTL_MS,
  });
}

async function passkeyRegister(request, env) {
  const body = await request.json().catch(() => null);
  try {
    const clientDataJSON = decodeField(body?.clientDataJSON);
    const authenticatorData = decodeField(body?.authenticatorData);
    const publicKey = decodeField(body?.publicKey);
    const credentialId = decodeField(body?.id);
    const algorithm = Number(body?.publicKeyAlgorithm);
    if (!COSE_ALGORITHMS[algorithm]) throw new Error("Unsupported passkey type.");
    const { flags, signCount } = await checkCeremony(env, request, { clientDataJSON, authenticatorData }, "webauthn.create", "register");
    if (!(flags & 0x40) || authenticatorData.length < 55) throw new Error("Passkey did not include a credential.");
    const idLength = (authenticatorData[53] << 8) | authenticatorData[54];
    if (!sameBytes(authenticatorData.slice(55, 55 + idLength), credentialId)) throw new Error("Passkey credential mismatch.");
    // Proves the key is usable before it is stored.
    await crypto.subtle.importKey("spki", publicKey, COSE_ALGORITHMS[algorithm].import, false, ["verify"]);
    const transports = Array.isArray(body.transports) ? body.transports.filter((item) => typeof item === "string").slice(0, 6).join(",") : "";
    await env.INVESTMENTS_DB.prepare("INSERT OR REPLACE INTO passkeys(id, public_key, algorithm, sign_count, transports) VALUES (?, ?, ?, ?, ?)")
      .bind(base64Url(credentialId), base64Url(publicKey), algorithm, signCount, transports).run();
    return json({ ok: true, passkeys: await passkeyCount(env) });
  } catch (error) {
    return json({ error: error.message || "Could not register the passkey." }, 400);
  }
}

async function passkeyRemoveAll(env) {
  await env.INVESTMENTS_DB.prepare("DELETE FROM passkeys").run();
  return json({ ok: true, passkeys: 0 });
}

// Passkeys are the main way in: signing in with one needs no device session and
// also creates one. Credentials are discoverable, so no passkey IDs are sent out;
// the browser (or iCloud Keychain on another device) offers whichever it holds.
// Open challenges are capped per client, plus a high overall cap that only
// guards the table against a flood.
const MAX_OPEN_LOGIN_CHALLENGES = { perClient: 10, global: 2000 };

async function passkeyLoginOptions(request, env) {
  const throttle = await failureState(env, "reveal", request, { global: false });
  if (throttle.locked) return lockedOut();
  const purpose = `login:${clientBucket(request)}`;
  const open = await env.INVESTMENTS_DB.prepare("SELECT COUNT(*) AS total, SUM(purpose = ?) AS mine FROM webauthn_challenges WHERE purpose LIKE 'login%' AND expires_at >= ?").bind(purpose, Date.now()).first();
  if (Number(open?.mine || 0) >= MAX_OPEN_LOGIN_CHALLENGES.perClient || Number(open?.total || 0) >= MAX_OPEN_LOGIN_CHALLENGES.global) {
    return json({ error: "Too many sign-in attempts. Try again in a few minutes." }, 429);
  }
  return json({
    challenge: await issueChallenge(env, purpose),
    rpId: relyingParty(request, env).id,
    allowCredentials: [],
    userVerification: "required",
    timeout: CHALLENGE_TTL_MS,
  });
}

async function passkeyLogin(request, env) {
  if (!env.INVESTMENTS_ACCESS_KEY) return json({ error: "The access key has not been configured." }, 503);
  if (!env.INVESTMENTS_REVEAL_KEY) return json({ error: "The reveal password has not been configured." }, 503);
  const throttle = await failureState(env, "reveal", request, { global: false });
  if (throttle.locked) return lockedOut();
  const body = await request.json().catch(() => null);
  try {
    const clientDataJSON = decodeField(body?.clientDataJSON);
    const authenticatorData = decodeField(body?.authenticatorData);
    const signature = decodeField(body?.signature);
    const id = base64Url(decodeField(body?.id));
    const stored = await env.INVESTMENTS_DB.prepare("SELECT public_key, algorithm, sign_count FROM passkeys WHERE id = ?").bind(id).first();
    if (!stored) throw new Error("Unknown passkey.");
    const { signCount } = await checkCeremony(env, request, { clientDataJSON, authenticatorData }, "webauthn.get", "login");
    const algorithm = COSE_ALGORITHMS[Number(stored.algorithm)];
    const key = await crypto.subtle.importKey("spki", base64UrlBytes(stored.public_key), algorithm.import, false, ["verify"]);
    const signed = new Uint8Array(authenticatorData.length + 32);
    signed.set(authenticatorData, 0);
    signed.set(await sha256(clientDataJSON), authenticatorData.length);
    const valid = await crypto.subtle.verify(algorithm.verify, key, algorithm.ecdsa ? derToRaw(signature) : signature, signed);
    if (!valid) throw new Error("Passkey signature did not verify.");
    // A counter that goes backwards suggests a cloned authenticator. Synced passkeys always report 0.
    if (signCount !== 0 && signCount <= Number(stored.sign_count)) throw new Error("Passkey counter went backwards.");
    await env.INVESTMENTS_DB.prepare("UPDATE passkeys SET sign_count = ?, last_used_at = CURRENT_TIMESTAMP WHERE id = ?").bind(signCount, id).run();
  } catch (error) {
    await recordFailure(env, throttle.buckets);
    return json({ error: error.message || "Passkey check failed." }, 403);
  }
  await clearFailures(env, throttle.buckets);
  // A verified passkey signs this device in as well as unlocking it.
  const session = await createSession(env.INVESTMENTS_ACCESS_KEY);
  return json({ token: await createProof(env.INVESTMENTS_REVEAL_KEY, REVEAL_TTL_SECONDS) }, 200, {
    "Set-Cookie": `${SESSION_COOKIE}=${session}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`,
  });
}

async function requireUnlocked(request, env) {
  const [sessionOk, revealOk] = await Promise.all([
    validSession(request, env),
    validReveal(request, env),
  ]);
  if (!sessionOk) return json({ error: "Invalid access key." }, 401);
  if (!revealOk) return json({ error: "A valid reveal password is required." }, 403);
  return null;
}

export {
  JSON_HEADERS,
  json,
  secretMatches,
  validSession,
  validReveal,
  refreshSession,
  requireUnlocked,
  readSettings,
  writeSettings,
};

export async function onRequest(context) {
  const { request, env } = context;
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  try {
    if (request.method === "POST" && path.endsWith("/session")) return await startSession(request, env);
    if (request.method === "GET" && path.endsWith("/session")) return await sessionStatus(request, env);
    if (request.method === "POST" && path.endsWith("/reveal")) return await startReveal(request, env);
    if (request.method === "POST" && path.endsWith("/passkey/login-options")) return await passkeyLoginOptions(request, env);
    if (request.method === "POST" && path.endsWith("/passkey/login")) return await passkeyLogin(request, env);
    if (!await authorised(request, env)) return json({ error: "Invalid access key." }, 401);
    if (!await validReveal(request, env)) return json({ error: "A valid reveal password is required." }, 403);
    let response;
    if (request.method === "GET" && path.endsWith("/market")) response = await marketData(request, env, context);
    else if (request.method === "GET" && path.endsWith("/live")) {
      const account = accountFrom(new URL(request.url).searchParams.get("account"));
      response = account ? await liveData(env, account) : json({ error: "Unknown account." }, 400);
    }
    else if (request.method === "GET" && path.endsWith("/history")) response = await historyData(request, env, context);
    else if (request.method === "POST" && path.endsWith("/sync")) response = await syncHistory(request, env);
    else if (request.method === "GET" && path.endsWith("/investments")) response = await portfolioData(env);
    else if (request.method === "POST" && path.endsWith("/links")) response = await linkTrades(request, env);
    else if (request.method === "POST" && path.endsWith("/savings")) response = await saveSavings(request, env);
    else if (request.method === "POST" && path.endsWith("/passkey/register-options")) response = await passkeyRegisterOptions(request, env);
    else if (request.method === "POST" && path.endsWith("/passkey/register")) response = await passkeyRegister(request, env);
    else if (request.method === "DELETE" && path.endsWith("/passkey")) response = await passkeyRemoveAll(env);
    else if (request.method === "POST" && path.endsWith("/signout-all")) response = await signOutEverywhere(env);
    else if (request.method === "GET" && path.endsWith("/errors")) response = json({ errors: await listErrors(env) });
    else if (request.method === "DELETE" && path.endsWith("/errors")) {
      await clearErrors(env, new URL(request.url).searchParams.get("id"));
      response = json({ errors: await listErrors(env) });
    }
    else response = json({ error: "Not found." }, 404);
    return await refreshSession(response, env.INVESTMENTS_ACCESS_KEY);
  } catch (error) {
    logError(env, context.waitUntil, { source: "api", message: `Investments API error: ${error?.message || error}`, error, path: `${request.method} ${path}` });
    return json({ error: "The investments service could not complete that request." }, 500);
  }
}
