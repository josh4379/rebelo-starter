-- Track per-trip self-driving (FSD) miles on Tesla positions and drives.
ALTER TABLE tesla_positions ADD COLUMN fsd_miles REAL;
ALTER TABLE tesla_positions ADD COLUMN reset_miles REAL;
ALTER TABLE tesla_drives ADD COLUMN start_fsd_miles REAL;
ALTER TABLE tesla_drives ADD COLUMN end_fsd_miles REAL;
ALTER TABLE tesla_drives ADD COLUMN fsd_miles REAL;
