-- Schema-only tables for optional crypto realised reports & holdings.
-- Import your own exchange/tracker data into these tables or connect read-only APIs.

CREATE TABLE IF NOT EXISTS crypto_reports (
  id TEXT PRIMARY KEY,
  tax_year TEXT NOT NULL,
  coverage_start TEXT NOT NULL,
  coverage_end TEXT NOT NULL,
  disposal_count INTEGER NOT NULL,
  disposal_proceeds_gbp REAL NOT NULL,
  allowable_costs_gbp REAL NOT NULL,
  profit_gbp REAL NOT NULL,
  loss_gbp REAL NOT NULL,
  net_realised_gbp REAL NOT NULL,
  end_cost_gbp REAL NOT NULL,
  end_value_gbp REAL NOT NULL,
  source TEXT NOT NULL,
  imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS crypto_holdings (
  report_id TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  quantity REAL NOT NULL,
  cost_gbp REAL NOT NULL,
  value_gbp REAL NOT NULL,
  PRIMARY KEY(report_id, asset_key),
  FOREIGN KEY(report_id) REFERENCES crypto_reports(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_crypto_holdings_report_value ON crypto_holdings(report_id, value_gbp DESC);

CREATE TABLE IF NOT EXISTS crypto_asset_results (
  report_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  profit_gbp REAL NOT NULL,
  loss_gbp REAL NOT NULL,
  net_gbp REAL NOT NULL,
  quantity REAL,
  cost_gbp REAL,
  proceeds_gbp REAL,
  first_acquired TEXT,
  last_disposed TEXT,
  benchmark_gain_gbp REAL,
  PRIMARY KEY(report_id, symbol),
  FOREIGN KEY(report_id) REFERENCES crypto_reports(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS crypto_cash_flows (
  report_id TEXT NOT NULL,
  acquired_on TEXT NOT NULL,
  disposed_on TEXT NOT NULL,
  cost_gbp REAL NOT NULL,
  proceeds_gbp REAL NOT NULL,
  PRIMARY KEY(report_id, acquired_on, disposed_on),
  FOREIGN KEY(report_id) REFERENCES crypto_reports(id) ON DELETE CASCADE
);
