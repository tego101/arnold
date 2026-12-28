-- Next-gen licensing: RFC 8628 device-flow codes, active-days time-bank, and AI/CI burst seats.

ALTER TABLE licenses ADD COLUMN active_days_total INTEGER CHECK (active_days_total IS NULL OR active_days_total >= 1);
ALTER TABLE licenses ADD COLUMN active_days_used INTEGER NOT NULL DEFAULT 0 CHECK (active_days_used >= 0);
ALTER TABLE licenses ADD COLUMN last_active_day TEXT;
ALTER TABLE licenses ADD COLUMN burst_seats INTEGER NOT NULL DEFAULT 0 CHECK (burst_seats >= 0);

ALTER TABLE activations ADD COLUMN is_burst INTEGER NOT NULL DEFAULT 0 CHECK (is_burst IN (0, 1));

CREATE TABLE device_codes (
  id INTEGER PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL UNIQUE,
  product TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'claimed')),
  license_id INTEGER REFERENCES licenses(id) ON DELETE CASCADE,
  token TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_device_codes_exp ON device_codes(expires_at);
