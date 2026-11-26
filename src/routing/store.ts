import type { Scope } from './policy';

export type PolicyState = 'draft' | 'validated' | 'approved' | 'active' | 'superseded' | 'rejected' | 'revoked';

export interface PolicyPointer {
  revision: string | null;
  digest: string | null;
  /** Changes even when revocation leaves the scope empty. */
  fence: string;
}

export interface StoredPolicy {
  revision: string;
  digest: string;
  payload: string;
  state: PolicyState;
  commit: string;
  path: string;
  sourceDigest: string;
}

export interface AuditEntry {
  operationId: string;
  revision: string;
  digest: string;
  fromState: PolicyState | null;
  toState: PolicyState;
  previousRevision: string | null;
  previousDigest: string | null;
  expectedFence: string | null;
  request: string;
  evidence: string;
  recordedAt: string;
}

const versionColumns = `v.revision, v.digest, v.payload, v.state,
  v.git_commit AS "commit", v.git_path AS path, v.source_digest AS sourceDigest`;
const auditColumns = `operation_id AS operationId, revision, digest, from_state AS fromState, to_state AS toState,
  previous_revision AS previousRevision, previous_digest AS previousDigest, expected_fence AS expectedFence,
  request, evidence, recorded_at AS recordedAt`;

export class PolicyStore {
  readonly scope: Readonly<Scope>;

  constructor(private readonly db: D1Database, scope: Scope) {
    this.scope = Object.freeze({ siteKey: scope.siteKey, environment: scope.environment });
  }

  private inScope(sql: string, ...values: (string | null)[]): D1PreparedStatement {
    return this.db.prepare(sql).bind(this.scope.siteKey, this.scope.environment, ...values);
  }

  pointer(): Promise<PolicyPointer | null> {
    return this.inScope(`SELECT revision, digest, fence FROM routing_active_policy
      WHERE site_key = ? AND environment = ?`).first<PolicyPointer>();
  }

  version(revision: string): Promise<StoredPolicy | null> {
    return this.inScope(`SELECT ${versionColumns} FROM routing_policy_versions AS v
      WHERE v.site_key = ? AND v.environment = ? AND v.revision = ?`, revision).first<StoredPolicy>();
  }

  active(): Promise<(StoredPolicy & { fence: string }) | null> {
    return this.inScope(`SELECT ${versionColumns}, p.fence FROM routing_active_policy AS p
      JOIN routing_policy_versions AS v USING (site_key, environment, revision, digest)
      WHERE p.site_key = ? AND p.environment = ?`).first<StoredPolicy & { fence: string }>();
  }

  operation(id: string): Promise<AuditEntry | null> {
    return this.inScope(`SELECT ${auditColumns} FROM routing_policy_audit
      WHERE site_key = ? AND environment = ? AND operation_id = ?`, id).first<AuditEntry>();
  }

  approval(revision: string): Promise<AuditEntry | null> {
    return this.inScope(`SELECT ${auditColumns} FROM routing_policy_audit
      WHERE site_key = ? AND environment = ? AND revision = ? AND to_state = 'approved'`, revision).first<AuditEntry>();
  }

  private append(entry: AuditEntry): D1PreparedStatement {
    return this.inScope(`INSERT INTO routing_policy_audit
      (site_key, environment, operation_id, revision, digest, from_state, to_state,
       previous_revision, previous_digest, expected_fence, request, evidence, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.operationId, entry.revision, entry.digest, entry.fromState, entry.toState,
      entry.previousRevision, entry.previousDigest, entry.expectedFence, entry.request, entry.evidence, entry.recordedAt);
  }

  async createDraft(version: StoredPolicy, entry: AuditEntry): Promise<void> {
    await this.db.batch([
      this.inScope(`INSERT INTO routing_policy_versions
        (site_key, environment, revision, digest, payload, git_commit, git_path, source_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        version.revision, version.digest, version.payload, version.commit, version.path, version.sourceDigest),
      this.append(entry),
    ]);
  }

  async transition(entry: AuditEntry): Promise<void> {
    await this.append(entry).run();
  }
}
