-- A second Trading 212 account (the spouse's). Existing rows belong to "main".
ALTER TABLE transactions ADD COLUMN account TEXT NOT NULL DEFAULT 'main';
ALTER TABLE imports ADD COLUMN account TEXT NOT NULL DEFAULT 'main';
CREATE INDEX IF NOT EXISTS idx_transactions_account ON transactions(account, time_utc);
CREATE INDEX IF NOT EXISTS idx_imports_account_end ON imports(account, coverage_end);
