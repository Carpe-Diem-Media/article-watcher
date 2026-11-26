-- VAW-38. Existing-state application requires all twelve exact-target checks.
CREATE TABLE routing_job_owners (
  job_key TEXT PRIMARY KEY NOT NULL,
  fence TEXT NOT NULL
);

CREATE TABLE routing_job_pins (
  job_key TEXT PRIMARY KEY NOT NULL REFERENCES local_article_journeys (job_key),
  site_key TEXT NOT NULL,
  environment TEXT NOT NULL,
  policy_revision TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  active_fence TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  intake_digest TEXT NOT NULL,
  decision_digest TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  owner_fence TEXT NOT NULL,
  route TEXT NOT NULL CHECK (length(CAST(route AS BLOB)) <= 16384),
  FOREIGN KEY (site_key, environment, policy_revision, policy_digest)
    REFERENCES routing_policy_versions (site_key, environment, revision, digest),
  FOREIGN KEY (site_key, environment, active_fence)
    REFERENCES routing_policy_audit (site_key, environment, operation_id)
);

CREATE TRIGGER routing_pin_guard BEFORE INSERT ON routing_job_pins
BEGIN
  SELECT RAISE(ABORT, 'routing pin is immutable') WHERE EXISTS (
    SELECT 1 FROM routing_job_pins WHERE job_key = NEW.job_key
  );
  SELECT RAISE(ABORT, 'routing pin guard') WHERE NOT EXISTS (
    SELECT 1 FROM local_article_journeys AS j
    JOIN routing_job_owners AS o USING (job_key)
    JOIN routing_active_policy AS p ON p.site_key = NEW.site_key AND p.environment = NEW.environment
    WHERE j.job_key = NEW.job_key AND j.state = 'ready'
      AND j.intake_digest = NEW.intake_digest AND j.manifest_digest = NEW.manifest_digest
      AND o.fence = NEW.owner_fence
      AND p.revision = NEW.policy_revision AND p.digest = NEW.policy_digest AND p.fence = NEW.active_fence
      AND json_extract(j.manifest, '$.version') = 2
      AND json_extract(j.manifest, '$.revision') = NEW.source_revision
      AND json_extract(j.manifest, '$.route.decisionDigest') = NEW.decision_digest
      AND json_extract(j.manifest, '$.route') = NEW.route
      AND json_extract(NEW.route, '$.decision.site.siteKey') = NEW.site_key
      AND json_extract(NEW.route, '$.decision.site.environment') = NEW.environment
      AND json_extract(NEW.route, '$.decision.policy.revision') = NEW.policy_revision
      AND json_extract(NEW.route, '$.decision.policy.digest') = NEW.policy_digest
      AND json_extract(NEW.route, '$.activeFence') = NEW.active_fence
      AND EXISTS (SELECT 1 FROM local_article_events AS e WHERE e.job_key = NEW.job_key AND e.stage = 'received'
        AND json_extract(e.evidence, '$.route') = NEW.route)
  );
END;

CREATE TRIGGER routing_pin_no_update BEFORE UPDATE ON routing_job_pins
BEGIN
  SELECT RAISE(ABORT, 'routing pin is immutable');
END;

CREATE TRIGGER routing_pin_no_delete BEFORE DELETE ON routing_job_pins
BEGIN
  SELECT RAISE(ABORT, 'routing pin is immutable');
END;

CREATE TABLE routing_job_replacements (
  retired_key TEXT PRIMARY KEY NOT NULL REFERENCES local_article_journeys (job_key),
  replacement_key TEXT NOT NULL UNIQUE CHECK (replacement_key <> retired_key),
  setup_digest TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK (length(CAST(evidence AS BLOB)) <= 8192)
);

CREATE TRIGGER routing_replacement_guard BEFORE INSERT ON routing_job_replacements
WHEN EXISTS (SELECT 1 FROM routing_job_replacements
  WHERE retired_key = NEW.retired_key OR replacement_key = NEW.replacement_key)
  OR NOT EXISTS (SELECT 1 FROM local_article_journeys WHERE job_key = NEW.retired_key AND state = 'retired')
BEGIN
  SELECT RAISE(ABORT, 'routing replacement guard');
END;

CREATE TRIGGER routing_replacement_no_update BEFORE UPDATE ON routing_job_replacements
BEGIN
  SELECT RAISE(ABORT, 'routing replacement is immutable');
END;

CREATE TRIGGER routing_replacement_no_delete BEFORE DELETE ON routing_job_replacements
BEGIN
  SELECT RAISE(ABORT, 'routing replacement is immutable');
END;
