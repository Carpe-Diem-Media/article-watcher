-- Article Watcher v0.4.0 — durable promotional ACF write stage.
-- ADDITIVE. Run ONCE after a verified remote D1 backup.
-- Existing archived jobs are unaffected; only new/actively pending jobs are resumed.
ALTER TABLE article_jobs
  ADD COLUMN promo_status TEXT NOT NULL DEFAULT 'pending'
  CHECK (promo_status IN ('pending','written','not_provided','needs_attention'));
