-- Article Watcher v0.3.0 — durable draft-ingestion job checkpoints.
-- ADDITIVE: existing article_claims, processed_files, clients and sync_state remain unchanged.
-- Run once with wrangler d1 execute --remote --file (after backing up D1).
CREATE TABLE IF NOT EXISTS article_jobs (
  file_id TEXT PRIMARY KEY,
  source_etag TEXT NOT NULL,
  source_name TEXT NOT NULL,
  client_slug TEXT NOT NULL,
  ready_folder_id TEXT NOT NULL,
  archive_folder_id TEXT NOT NULL,
  source_created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN (
    'claimed','draft_created','media_complete','notification_sending',
    'notification_unknown','notification_sent','archive_pending','archive_partial',
    'archived','needs_attention'
  )),
  wp_post_id INTEGER,
  article_title TEXT,
  article_excerpt TEXT,
  suggested_publish_iso TEXT,
  editorial_status TEXT,
  image_file_id TEXT,
  image_etag TEXT,
  image_name TEXT,
  wp_attachment_id INTEGER,
  media_status TEXT NOT NULL DEFAULT 'pending' CHECK (media_status IN (
    'pending','attached','missing','needs_attention'
  )),
  notification_status TEXT NOT NULL DEFAULT 'pending' CHECK (notification_status IN (
    'pending','sending','sent','unknown'
  )),
  source_move_status TEXT NOT NULL DEFAULT 'pending' CHECK (source_move_status IN ('pending','moved')),
  image_move_status TEXT NOT NULL DEFAULT 'not_required' CHECK (image_move_status IN ('not_required','pending','moved')),
  lease_until TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_after TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_article_jobs_resume ON article_jobs(client_slug, status, retry_after, lease_until);
CREATE INDEX IF NOT EXISTS idx_article_jobs_archive ON article_jobs(client_slug, archive_folder_id, source_move_status);
