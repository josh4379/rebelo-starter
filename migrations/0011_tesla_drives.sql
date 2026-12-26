CREATE TABLE IF NOT EXISTS tesla_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vin TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  odometer REAL,
  battery_level INTEGER,
  shift_state TEXT,
  speed_mph REAL,
  state TEXT
);
CREATE INDEX IF NOT EXISTS idx_tesla_positions_vin_time ON tesla_positions(vin, recorded_at);

CREATE TABLE IF NOT EXISTS tesla_drives (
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
  end_battery INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tesla_drives_vin_time ON tesla_drives(vin, ended_at);
