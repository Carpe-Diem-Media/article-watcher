CREATE TABLE local_article_journeys (
  job_key TEXT PRIMARY KEY,
  intake_digest TEXT NOT NULL,
  state TEXT NOT NULL,
  manifest TEXT,
  manifest_digest TEXT,
  evidence TEXT NOT NULL
);

CREATE TABLE local_article_events (
  sequence INTEGER PRIMARY KEY,
  job_key TEXT NOT NULL,
  stage TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  evidence TEXT NOT NULL
);

CREATE TRIGGER local_intake_event AFTER INSERT ON local_article_journeys
BEGIN
  INSERT INTO local_article_events (job_key, stage, evidence)
  VALUES (NEW.job_key, NEW.state, NEW.evidence);
END;

CREATE TRIGGER local_journey_event AFTER UPDATE OF state ON local_article_journeys
WHEN OLD.state <> NEW.state
BEGIN
  INSERT INTO local_article_events (job_key, stage, evidence)
  VALUES (NEW.job_key, NEW.state, NEW.evidence);
END;

CREATE TRIGGER local_ingestion_event AFTER UPDATE ON article_jobs
WHEN EXISTS (SELECT 1 FROM local_article_journeys WHERE job_key = NEW.file_id)
BEGIN
  INSERT INTO local_article_events (job_key, stage, evidence)
  VALUES (NEW.file_id, 'import:' || NEW.status, json_object(
    'postId', NEW.wp_post_id, 'attachmentId', NEW.wp_attachment_id,
    'media', NEW.media_status, 'cta', NEW.promo_status, 'notification', NEW.notification_status,
    'attempt', NEW.attempts, 'error', NEW.last_error, 'at', NEW.updated_at
  ));
END;
