-- Store Supercharger session costs alongside energy & location.
ALTER TABLE tesla_superchargers ADD COLUMN cost REAL;
ALTER TABLE tesla_superchargers ADD COLUMN currency TEXT;
