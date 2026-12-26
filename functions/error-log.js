// Error log shared by the Worker, the investments API and the browser reporter.
// Every error is still written to the Workers logs (console), and also kept in
// D1 so problems can be looked back on over weeks: one row per distinct error
// (a fingerprint of where it came from and its message), with how many times it
// has happened and when it was first and last seen. Nothing secret is stored:
// callers pass messages and stacks, never request bodies, headers or tokens.

const MAX_ROWS = 500;
const KEEP_DAYS = 180;
const LIMITS = { message: 300, detail: 2000, path: 200, source: 20 };
let tableReady = null;

const clip = (value, length) => String(value ?? "").replace(/\s+$/g, "").slice(0, length);

// Numbers, ids and hashes in messages are blanked out of the fingerprint so the
// same fault counts as one row however many times it repeats.
function fingerprintText(source, level, message, path) {
  const normalised = String(message).toLowerCase().replace(/[0-9a-f]{8,}/g, "#").replace(/\d+(\.\d+)?/g, "#");
  return `${source}|${level}|${normalised}|${path}`;
}

async function sha(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Paths are kept without their query string or hash (they can hold tickers,
// account names or tokens).
export function cleanPath(value) {
  const text = String(value || "");
  try {
    return clip(new URL(text, "https://example.com").pathname, LIMITS.path);
  } catch {
    return clip(text.split(/[?#]/)[0], LIMITS.path);
  }
}

// The table is created on first use, so the log works without a manual
// migration (migrations/0010_error_log.sql has the same statements).
function ensureTable(db) {
  tableReady ||= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS error_log (
      fingerprint TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      detail TEXT,
      path TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_error_log_last_seen ON error_log(last_seen)"),
  ]).catch((error) => {
    tableReady = null;
    throw error;
  });
  return tableReady;
}

function describe(error) {
  if (error instanceof Error) return { message: error.message || error.name, detail: error.stack || "" };
  if (error && typeof error === "object") return { message: error.message || JSON.stringify(error).slice(0, LIMITS.message), detail: error.stack || "" };
  return { message: String(error ?? "Unknown error"), detail: "" };
}

// Stores one error. Never throws: logging must not break the request it reports on.
export async function recordError(env, { source = "worker", level = "error", error, message, detail, path = "", count = 1 } = {}) {
  const described = describe(error);
  const entry = {
    source: clip(source, LIMITS.source),
    level: level === "warn" ? "warn" : "error",
    message: clip(message || described.message, LIMITS.message) || "Unknown error",
    detail: clip(detail || described.detail, LIMITS.detail),
    path: cleanPath(path),
  };
  const db = env?.INVESTMENTS_DB;
  if (!db) return entry;
  try {
    await ensureTable(db);
    const now = Date.now();
    const fingerprint = await sha(fingerprintText(entry.source, entry.level, entry.message, entry.path));
    await db.prepare(`
      INSERT INTO error_log(fingerprint, source, level, message, detail, path, count, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(fingerprint) DO UPDATE SET
        count = error_log.count + excluded.count,
        message = excluded.message,
        detail = CASE WHEN excluded.detail <> '' THEN excluded.detail ELSE error_log.detail END,
        last_seen = excluded.last_seen
    `).bind(fingerprint, entry.source, entry.level, entry.message, entry.detail, entry.path, Math.max(1, Math.min(1000, Number(count) || 1)), now, now).run();
    // Now and then, drop errors not seen for six months and keep the table small.
    if (Math.random() < 0.05) {
      await db.batch([
        db.prepare("DELETE FROM error_log WHERE last_seen < ?").bind(now - KEEP_DAYS * 86400000),
        db.prepare("DELETE FROM error_log WHERE fingerprint NOT IN (SELECT fingerprint FROM error_log ORDER BY last_seen DESC LIMIT ?)").bind(MAX_ROWS),
      ]);
    }
  } catch (failure) {
    console.error("Could not store error in the error log", failure?.message);
  }
  return entry;
}

// Logs to the Workers logs and the D1 error log. Pass ctx.waitUntil (or a
// context with waitUntil) so the write can finish after the response is sent.
export function logError(env, waitUntil, details) {
  const described = describe(details.error);
  const consoleLine = [details.message || described.message, details.path ? cleanPath(details.path) : "", details.error || details.detail || ""].filter(Boolean);
  (details.level === "warn" ? console.warn : console.error)(`[${details.source || "worker"}]`, ...consoleLine);
  const write = recordError(env, details);
  if (typeof waitUntil === "function") waitUntil(write);
  return write;
}

export async function listErrors(env, { days = 90, limit = 100 } = {}) {
  await ensureTable(env.INVESTMENTS_DB);
  const since = Date.now() - days * 86400000;
  const { results } = await env.INVESTMENTS_DB.prepare(`
    SELECT fingerprint AS id, source, level, message, detail, path, count, first_seen AS firstSeen, last_seen AS lastSeen
    FROM error_log WHERE last_seen >= ? ORDER BY last_seen DESC LIMIT ?
  `).bind(since, limit).all();
  return results || [];
}

export async function clearErrors(env, id) {
  await ensureTable(env.INVESTMENTS_DB);
  if (id) await env.INVESTMENTS_DB.prepare("DELETE FROM error_log WHERE fingerprint = ?").bind(String(id).slice(0, 64)).run();
  else await env.INVESTMENTS_DB.prepare("DELETE FROM error_log").run();
}

// Browser reports -------------------------------------------------------------

const REPORT_MAX_BYTES = 16 * 1024;
const REPORTS_PER_REQUEST = 10;
const REPORTS_PER_MINUTE = 30;
const recentReports = new Map();

function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if (origin) return origin === new URL(request.url).origin;
  return !site || site === "same-origin";
}

// Per-isolate rate limit per IP: enough to stop one page flooding the log.
function allowReports(request, wanted) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const minute = Math.floor(Date.now() / 60000);
  const seen = recentReports.get(ip);
  const used = seen && seen.minute === minute ? seen.count : 0;
  if (recentReports.size > 1000) recentReports.clear();
  const allowed = Math.max(0, Math.min(wanted, REPORTS_PER_MINUTE - used));
  recentReports.set(ip, { minute, count: used + allowed });
  return allowed;
}

// POST /api/log from /assets/error-reporter.js. The body is sent as text/plain
// JSON (what sendBeacon sends): { reports: [{ message, stack, page, kind, count }] }.
export async function handleBrowserReport(request, env, waitUntil) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (!sameOrigin(request)) return new Response(null, { status: 403 });
  const text = await request.text().catch(() => "");
  if (!text || text.length > REPORT_MAX_BYTES) return new Response(null, { status: 413 });
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  const reports = (Array.isArray(body?.reports) ? body.reports : [body]).filter((item) => item && typeof item === "object" && item.message).slice(0, REPORTS_PER_REQUEST);
  const allowed = allowReports(request, reports.length);
  const agent = clip(request.headers.get("User-Agent"), 160);
  const writes = reports.slice(0, allowed).map((report) => {
    const kind = clip(report.kind || "error", 30);
    const detail = [report.stack ? clip(report.stack, 1600) : "", report.source ? `at ${clip(report.source, 200)}` : "", `${kind} · ${agent}`].filter(Boolean).join("\n");
    return logError(env, null, {
      source: "browser",
      level: report.level === "warn" ? "warn" : "error",
      message: report.message,
      detail,
      path: report.page,
      count: report.count,
    });
  });
  if (typeof waitUntil === "function") waitUntil(Promise.all(writes));
  else await Promise.all(writes);
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
