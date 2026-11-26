-- VAW-37. Apply only to fresh isolated D1 under the current authorization.
-- Existing-state application requires all 12 checks in the VAW-36 contract.
CREATE TABLE routing_policy_versions (
  site_key TEXT NOT NULL,
  environment TEXT NOT NULL,
  revision TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  payload TEXT NOT NULL CHECK (length(CAST(payload AS BLOB)) <= 256000),
  git_commit TEXT NOT NULL,
  git_path TEXT NOT NULL CHECK (length(CAST(git_path AS BLOB)) <= 1024),
  source_digest TEXT NOT NULL CHECK (length(source_digest) = 64),
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN (
    'draft', 'validated', 'approved', 'active', 'superseded', 'rejected', 'revoked'
  )),
  PRIMARY KEY (site_key, environment, revision),
  UNIQUE (site_key, environment, revision, digest)
);

CREATE UNIQUE INDEX routing_one_active_version
ON routing_policy_versions (site_key, environment) WHERE state = 'active';

CREATE TABLE routing_policy_audit (
  sequence INTEGER PRIMARY KEY,
  site_key TEXT NOT NULL,
  environment TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  digest TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  previous_revision TEXT,
  previous_digest TEXT,
  expected_fence TEXT,
  request TEXT NOT NULL CHECK (length(CAST(request AS BLOB)) <= 8192),
  evidence TEXT NOT NULL CHECK (length(CAST(evidence AS BLOB)) <= 8192),
  recorded_at TEXT NOT NULL,
  UNIQUE (site_key, environment, operation_id),
  CHECK ((previous_revision IS NULL) = (previous_digest IS NULL)),
  FOREIGN KEY (site_key, environment, revision, digest)
    REFERENCES routing_policy_versions (site_key, environment, revision, digest),
  FOREIGN KEY (site_key, environment, previous_revision, previous_digest)
    REFERENCES routing_policy_versions (site_key, environment, revision, digest)
);

CREATE INDEX routing_audit_version_state
ON routing_policy_audit (site_key, environment, revision, to_state);

CREATE INDEX routing_audit_supersession
ON routing_policy_audit (site_key, environment, previous_revision, previous_digest)
WHERE previous_revision IS NOT NULL;

CREATE INDEX routing_audit_pointer_events
ON routing_policy_audit (site_key, environment, sequence)
WHERE to_state = 'active' OR (from_state = 'active' AND to_state = 'revoked');

CREATE VIEW routing_pointer_events AS
SELECT site_key, environment, sequence, operation_id AS fence,
  CASE WHEN to_state = 'active' THEN revision END AS revision,
  CASE WHEN to_state = 'active' THEN digest END AS digest
FROM routing_policy_audit
WHERE to_state = 'active' OR (from_state = 'active' AND to_state = 'revoked');

CREATE TABLE routing_active_policy (
  site_key TEXT NOT NULL,
  environment TEXT NOT NULL,
  revision TEXT,
  digest TEXT,
  fence TEXT NOT NULL,
  PRIMARY KEY (site_key, environment),
  CHECK ((revision IS NULL) = (digest IS NULL)),
  FOREIGN KEY (site_key, environment, revision, digest)
    REFERENCES routing_policy_versions (site_key, environment, revision, digest),
  FOREIGN KEY (site_key, environment, fence)
    REFERENCES routing_policy_audit (site_key, environment, operation_id)
);

-- Match the complete latest pointer event. A revoke event preserves a fenced
-- tombstone. The insert guard also blocks REPLACE when recursive triggers are off.
CREATE TRIGGER routing_pointer_insert BEFORE INSERT ON routing_active_policy
WHEN EXISTS (SELECT 1 FROM routing_active_policy WHERE site_key = NEW.site_key AND environment = NEW.environment)
  OR NOT COALESCE((
    SELECT NEW.fence = fence AND NEW.revision IS revision AND NEW.digest IS digest
    FROM routing_pointer_events WHERE site_key = NEW.site_key AND environment = NEW.environment
    ORDER BY sequence DESC LIMIT 1
  ), 0)
BEGIN
  SELECT RAISE(ABORT, 'routing pointer requires latest audit event');
END;

CREATE TRIGGER routing_pointer_update BEFORE UPDATE ON routing_active_policy
WHEN NEW.site_key <> OLD.site_key OR NEW.environment <> OLD.environment OR NEW.fence = OLD.fence
  OR NOT COALESCE((
    SELECT NEW.fence = fence AND NEW.revision IS revision AND NEW.digest IS digest
    FROM routing_pointer_events WHERE site_key = NEW.site_key AND environment = NEW.environment
    ORDER BY sequence DESC LIMIT 1
  ), 0)
BEGIN
  SELECT RAISE(ABORT, 'routing pointer requires latest audit event');
END;

CREATE TRIGGER routing_pointer_no_delete BEFORE DELETE ON routing_active_policy
BEGIN
  SELECT RAISE(ABORT, 'routing pointer tombstone must be retained');
END;

CREATE TRIGGER routing_version_new_draft BEFORE INSERT ON routing_policy_versions
WHEN NEW.state <> 'draft' OR EXISTS (
  SELECT 1 FROM routing_policy_versions WHERE site_key = NEW.site_key
    AND environment = NEW.environment AND revision = NEW.revision
)
BEGIN
  SELECT RAISE(ABORT, 'immutable routing policy version or invalid initial state');
END;

CREATE TRIGGER routing_require_state_audit BEFORE UPDATE OF state ON routing_policy_versions
WHEN OLD.state <> NEW.state
BEGIN
  SELECT RAISE(ABORT, 'routing state requires audit') WHERE NOT (
    EXISTS (
      SELECT 1 FROM routing_policy_audit WHERE site_key = OLD.site_key AND environment = OLD.environment
        AND revision = OLD.revision AND digest = OLD.digest AND from_state = OLD.state AND to_state = NEW.state
    )
    OR (OLD.state = 'active' AND NEW.state = 'superseded' AND EXISTS (
      SELECT 1 FROM routing_policy_audit WHERE site_key = OLD.site_key AND environment = OLD.environment
        AND previous_revision = OLD.revision AND previous_digest = OLD.digest AND to_state = 'active'
    ))
  );
END;

CREATE TRIGGER routing_version_immutable
BEFORE UPDATE OF site_key, environment, revision, digest, payload, git_commit, git_path, source_digest
ON routing_policy_versions
BEGIN
  SELECT RAISE(ABORT, 'immutable routing policy version');
END;

CREATE TRIGGER routing_version_no_delete BEFORE DELETE ON routing_policy_versions
BEGIN
  SELECT RAISE(ABORT, 'immutable routing policy version');
END;

CREATE TRIGGER routing_audit_no_update BEFORE UPDATE ON routing_policy_audit
BEGIN
  SELECT RAISE(ABORT, 'immutable routing policy audit');
END;

CREATE TRIGGER routing_audit_no_delete BEFORE DELETE ON routing_policy_audit
BEGIN
  SELECT RAISE(ABORT, 'immutable routing policy audit');
END;

-- The audit append is the transition command. A failed check aborts the statement,
-- including all trigger writes, so a stale guard cannot commit audit evidence.
CREATE TRIGGER routing_guard_transition BEFORE INSERT ON routing_policy_audit
BEGIN
  SELECT RAISE(ABORT, 'immutable routing policy audit') WHERE EXISTS (
    SELECT 1 FROM routing_policy_audit WHERE sequence = NEW.sequence
      OR (site_key = NEW.site_key AND environment = NEW.environment AND operation_id = NEW.operation_id)
  );
  SELECT RAISE(ABORT, 'routing lifecycle guard') WHERE NOT EXISTS (
    SELECT 1 FROM routing_policy_versions AS v
    WHERE v.site_key = NEW.site_key AND v.environment = NEW.environment
      AND v.revision = NEW.revision AND v.digest = NEW.digest
      AND (
        (v.state = 'draft' AND NEW.from_state IS NULL AND NEW.to_state = 'draft'
          AND NOT EXISTS (
            SELECT 1 FROM routing_policy_audit AS a WHERE a.site_key = v.site_key
              AND a.environment = v.environment AND a.revision = v.revision AND a.to_state = 'draft'
          ))
        OR (v.state = NEW.from_state AND EXISTS (
          SELECT 1 FROM routing_policy_audit AS a WHERE a.site_key = v.site_key AND a.environment = v.environment
            AND a.revision = v.revision AND a.to_state = 'draft'
        ) AND (
          (v.state = 'draft' AND NEW.to_state IN ('validated', 'rejected'))
          OR (v.state = 'validated' AND NEW.to_state IN ('approved', 'rejected'))
          OR (v.state = 'approved' AND NEW.to_state IN ('active', 'rejected'))
          OR (v.state IN ('active', 'superseded') AND NEW.to_state = 'revoked')
        ))
      )
  );
  SELECT RAISE(ABORT, 'routing activation guard') WHERE NEW.to_state = 'active' AND (
    NEW.expected_fence IS NOT (SELECT fence FROM routing_active_policy
      WHERE site_key = NEW.site_key AND environment = NEW.environment)
    OR NEW.previous_revision IS NOT (SELECT revision FROM routing_active_policy
      WHERE site_key = NEW.site_key AND environment = NEW.environment)
    OR NEW.previous_digest IS NOT (SELECT digest FROM routing_active_policy
      WHERE site_key = NEW.site_key AND environment = NEW.environment)
    OR (NEW.previous_revision IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM routing_policy_versions WHERE site_key = NEW.site_key AND environment = NEW.environment
        AND revision = NEW.previous_revision AND digest = NEW.previous_digest AND state = 'active'
    ))
  );
  SELECT RAISE(ABORT, 'routing revocation guard') WHERE NEW.from_state = 'active' AND NOT EXISTS (
    SELECT 1 FROM routing_active_policy WHERE site_key = NEW.site_key AND environment = NEW.environment
      AND revision = NEW.revision AND digest = NEW.digest
  );
END;

CREATE TRIGGER routing_apply_transition AFTER INSERT ON routing_policy_audit
BEGIN
  UPDATE routing_policy_versions SET state = 'superseded'
    WHERE NEW.to_state = 'active' AND site_key = NEW.site_key AND environment = NEW.environment
      AND revision = NEW.previous_revision AND digest = NEW.previous_digest;
  UPDATE routing_policy_versions SET state = NEW.to_state
    WHERE site_key = NEW.site_key AND environment = NEW.environment AND revision = NEW.revision;
  UPDATE routing_active_policy SET revision = NEW.revision, digest = NEW.digest, fence = NEW.operation_id
    WHERE NEW.to_state = 'active' AND site_key = NEW.site_key AND environment = NEW.environment;
  INSERT INTO routing_active_policy (site_key, environment, revision, digest, fence)
    SELECT NEW.site_key, NEW.environment, NEW.revision, NEW.digest, NEW.operation_id
    WHERE NEW.to_state = 'active' AND NOT EXISTS (
      SELECT 1 FROM routing_active_policy WHERE site_key = NEW.site_key AND environment = NEW.environment
    );
  UPDATE routing_active_policy SET revision = NULL, digest = NULL, fence = NEW.operation_id
    WHERE NEW.to_state = 'revoked' AND NEW.from_state = 'active'
      AND site_key = NEW.site_key AND environment = NEW.environment;
END;
