-- v0.2.0: claims make a single SharePoint file idempotent across cron/manual runs.
-- Additive only. Does not alter or delete clients, processed_files, or sync_state.
CREATE TABLE IF NOT EXISTS article_claims (
  file_id TEXT PRIMARY KEY,
  etag TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'failed', 'draft_created')),
  claimed_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  wp_post_id INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_article_claims_status ON article_claims(status, claimed_at);
