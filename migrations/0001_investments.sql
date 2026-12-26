CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  time_utc TEXT NOT NULL,
  isin TEXT,
  ticker TEXT,
  name TEXT,
  shares REAL,
  price REAL,
  price_currency TEXT,
  exchange_rate REAL,
  result REAL,
  result_currency TEXT,
  total REAL,
  total_currency TEXT,
  withholding_tax REAL,
  conversion_fee REAL,
  imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_transactions_time ON transactions(time_utc);
CREATE INDEX IF NOT EXISTS idx_transactions_ticker_time ON transactions(ticker, time_utc);
CREATE INDEX IF NOT EXISTS idx_transactions_action_time ON transactions(action, time_utc);

CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  coverage_start TEXT NOT NULL,
  coverage_end TEXT NOT NULL,
  source TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  inserted_count INTEGER NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(filename, coverage_start, coverage_end)
);
CREATE INDEX IF NOT EXISTS idx_imports_coverage_end ON imports(coverage_end);

CREATE TABLE IF NOT EXISTS market_prices (
  symbol TEXT NOT NULL,
  price_date TEXT NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY(symbol, price_date)
);
CREATE INDEX IF NOT EXISTS idx_market_prices_symbol_date ON market_prices(symbol, price_date DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO settings(key, value) VALUES
  ('benchmark_symbol', 'VUAG.L'),
  ('benchmark_ticker', 'VUAG'),
  ('portfolio_currency', 'GBP'),
  ('tesla_transfer_start', '2026-08-10T00:00:00Z'),
  ('tesla_transfer_end', '2026-08-12T23:59:59Z');
