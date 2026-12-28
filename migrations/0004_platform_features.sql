-- Audit logs, outbound webhooks, metered usage quotas, product releases, and D1 rate limiting.

ALTER TABLE licenses ADD COLUMN quotas TEXT NOT NULL DEFAULT '{}';

CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY,
  license_id INTEGER REFERENCES licenses(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_audit_logs_license ON audit_logs(license_id, id DESC);

CREATE TABLE webhooks (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '["*"]',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_status INTEGER,
  last_triggered INTEGER
);

CREATE TABLE license_usage (
  license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  metric TEXT NOT NULL,
  period TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (license_id, metric, period)
) WITHOUT ROWID;

CREATE TABLE releases (
  id INTEGER PRIMARY KEY,
  product TEXT NOT NULL,
  version TEXT NOT NULL,
  released_at INTEGER NOT NULL,
  download_url TEXT,
  notes TEXT NOT NULL DEFAULT '',
  required_plan TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(product, version)
);
CREATE INDEX idx_releases_product ON releases(product, released_at DESC);

CREATE TABLE rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
