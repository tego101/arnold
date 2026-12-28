-- Tokens for AI apps that connect to /mcp. Separate from ADMIN_TOKEN, and only the hash is kept.
CREATE TABLE ai_tokens (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  can_write INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_used INTEGER,
  revoked_at INTEGER
);

-- Every change an AI made or asked for. Rows are never deleted, so this is also the audit log.
CREATE TABLE ai_requests (
  id INTEGER PRIMARY KEY,
  token_id INTEGER NOT NULL REFERENCES ai_tokens(id),
  action TEXT NOT NULL CHECK (action IN ('create', 'suspend', 'unsuspend', 'free_machine')),
  args TEXT NOT NULL,          -- JSON
  license_id INTEGER REFERENCES licenses(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'rejected')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  decided_at INTEGER
);
CREATE INDEX idx_ai_requests_status ON ai_requests(status);
