-- Error log: one row per distinct error from the site, the API, the cron sync
-- or the browser, with how often and when it happened. The Worker also creates
-- this table on first use (functions/error-log.js), so applying this is optional.
CREATE TABLE IF NOT EXISTS error_log (
  fingerprint TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  detail TEXT,
  path TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_error_log_last_seen ON error_log(last_seen);
