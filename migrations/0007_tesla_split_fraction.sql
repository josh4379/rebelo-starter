-- Trading 212 holds 0.9051 fewer Tesla shares (post-split terms) and £69.34 more cash than
-- the CSV history explains: a fractional pre-split sale around the August 2020 5:1 split that
-- never appeared in any export. Recorded here so holdings and cash reconcile with the live account.
INSERT OR IGNORE INTO transactions (
  id, action, time_utc, isin, ticker, name, shares, price, price_currency,
  exchange_rate, result, result_currency, total, total_currency, withholding_tax, conversion_fee
) VALUES (
  'reconcile-2020-tsla-split-fraction', 'Market sell', '2020-08-30T23:59:59.000Z', 'US88160R1014',
  'TSLA', 'Tesla', 0.06034, NULL, 'USD', NULL, NULL, 'GBP', 69.34, 'GBP', NULL, NULL
);
