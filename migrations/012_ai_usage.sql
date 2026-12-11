-- One row per Anthropic call made by the invoice reader. Drives the per-IP and
-- global daily limits on the public demo (see src/limits.ts).
CREATE TABLE ai_usage (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  source  TEXT
);
CREATE INDEX idx_ai_usage_ts ON ai_usage (ts);
CREATE INDEX idx_ai_usage_ip ON ai_usage (ip_hash, ts);
