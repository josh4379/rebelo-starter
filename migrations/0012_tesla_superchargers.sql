-- Supercharger visits recorded from live charging sessions, telemetry, or Tesla charging history.
CREATE TABLE IF NOT EXISTS tesla_superchargers (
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
  source TEXT NOT NULL DEFAULT 'live'
);
CREATE INDEX IF NOT EXISTS idx_tesla_superchargers_vin_time ON tesla_superchargers(vin, started_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tesla_superchargers_vin_session ON tesla_superchargers(vin, session_id) WHERE session_id IS NOT NULL;
