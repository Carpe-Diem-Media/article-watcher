import { canonicalJson, policyIdentity, sha256 } from './canonical';
import { byteLength, isDigest, isKey, MAX_POLICY_BYTES, parsePolicy, validatePolicy,
  type RoutingPolicy, type RoutingSite, type Scope } from './policy';
import { PolicyStore, type AuditEntry, type PolicyPointer, type PolicyState, type StoredPolicy } from './store';
import { verifyTaxonomy, type AuthorizeTaxonomyRead, type TaxonomyReader, type TaxonomyReceipt } from './taxonomy';

type Action = 'draft' | 'validate' | 'approve' | 'activate' | 'reject' | 'revoke';

export interface PolicyGrant {
  action: Action;
  operationId: string;
  actor: string;
  reference: string;
  scope: Scope;
  revision: string;
  digest: string;
}

interface ReviewSource { commit: string; path: string }
type Review = ReviewSource & { sourceDigest: string };

interface Request {
  grant: PolicyGrant;
  expected?: PolicyPointer | null;
  reason?: string;
}

type BoundRequest = Request & { review: Review };

interface Dependencies {
  propagateDependencyErrors?: boolean;
  /** Authenticate the exact claim and reviewed Git source against independent authority. */
  authorize(request: BoundRequest): Promise<boolean>;
  /** Check both exact grants against the same current authority view in one decision. */
  authorizeActivation(requests: { activation: BoundRequest; approval: BoundRequest }): Promise<boolean>;
  readTaxonomy: TaxonomyReader;
  authorizeTaxonomyRead: AuthorizeTaxonomyRead;
}

const transitions = {
  validate: { from: ['draft'], to: 'validated' },
  approve: { from: ['validated'], to: 'approved' },
  activate: { from: ['approved'], to: 'active' },
  reject: { from: ['draft', 'validated', 'approved'], to: 'rejected' },
  revoke: { from: ['active', 'superseded'], to: 'revoked' },
} satisfies Record<Exclude<Action, 'draft'>, { from: PolicyState[]; to: PolicyState }>;

const sameScope = (a: Scope, b: Scope) => a.siteKey === b.siteKey && a.environment === b.environment;
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value === value.trim() && value.length > 0 && byteLength(value) <= max &&
  !/[\u0000-\u001f\u007f]/.test(value);

/** Policy commands and active readback for one independently configured destination. */
export class RoutingPolicies {
  private readonly site: RoutingSite;

  constructor(private readonly store: PolicyStore, site: RoutingSite, private readonly deps: Dependencies) {
    if (!sameScope(store.scope, site)) throw new Error('Routing store scope mismatch');
    this.site = structuredClone(site);
  }

  private bindRequest(request: Request, action: Action, version: StoredPolicy): BoundRequest {
    const { grant } = request;
    if (Object.keys(grant).length !== 7 || Object.keys(grant.scope ?? {}).length !== 2 ||
      grant.action !== action || !isKey(grant.operationId) || !sameScope(grant.scope, this.site) ||
      grant.revision !== version.revision || grant.digest !== version.digest ||
      !boundedText(grant.actor, 256) || !boundedText(grant.reference, 1024)) throw new Error('Invalid policy authorization binding');
    const { commit, path, sourceDigest } = version;
    return { ...structuredClone(request), review: { commit, path, sourceDigest } };
  }

  private async authorize(request: BoundRequest): Promise<void> {
    if (!(await this.deps.authorize(structuredClone(request)))) {
      throw new Error('Policy authorization denied');
    }
  }

  private async verifySnapshot(version: StoredPolicy): Promise<RoutingPolicy> {
    const policy = validatePolicy(JSON.parse(version.payload), this.site);
    const { payload, digest } = await policyIdentity(policy);
    if (payload !== version.payload || digest !== version.digest || policy.revision !== version.revision) {
      throw new Error('Invalid stored policy identity');
    }
    return policy;
  }

  private entry(request: Request, fromState: PolicyState | null, toState: PolicyState, evidence: object): AuditEntry {
    const { operationId, revision, digest } = request.grant;
    return {
      operationId, revision, digest, fromState, toState,
      previousRevision: request.expected?.revision ?? null, previousDigest: request.expected?.digest ?? null,
      expectedFence: request.expected?.fence ?? null,
      request: canonicalJson(request), evidence: canonicalJson(evidence), recordedAt: new Date().toISOString(),
    };
  }

  async createDraft(yaml: string, { commit, path }: ReviewSource, grant: PolicyGrant) {
    const request = { grant: structuredClone(grant) };
    const policy = parsePolicy(yaml, this.site);
    if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) || !boundedText(path, 1024) ||
      (!path.endsWith('.yaml') && !path.endsWith('.yml')) || path.includes('\\') ||
      path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid reviewed Git source');
    const { payload, digest } = await policyIdentity(policy);
    if (byteLength(payload) > MAX_POLICY_BYTES) throw new Error('Canonical policy exceeds size limit');
    const version: StoredPolicy = {
      revision: policy.revision, payload, digest, state: 'draft', commit, path, sourceDigest: await sha256(yaml),
    };
    await this.authorize(this.bindRequest(request, 'draft', version));
    const entry = this.entry(request, null, 'draft', { commit, path, sourceDigest: version.sourceDigest });
    return this.commit(entry, () => this.store.createDraft(version, entry));
  }

  validate(grant: PolicyGrant) { return this.transition('validate', { grant }); }
  approve(grant: PolicyGrant) { return this.transition('approve', { grant }); }
  reject(grant: PolicyGrant, reason: string) { return this.transition('reject', { grant, reason }); }
  revoke(grant: PolicyGrant, reason: string) { return this.transition('revoke', { grant, reason }); }

  activate(grant: PolicyGrant, expected: PolicyPointer | null) {
    if (expected !== null && (!isKey(expected?.fence) ||
      !(expected.revision === null && expected.digest === null || isKey(expected.revision) && isDigest(expected.digest)))) {
      throw new Error('Invalid expected policy pointer');
    }
    return this.transition('activate', { grant, expected });
  }

  private async readApproval(version: StoredPolicy): Promise<BoundRequest> {
    const approval = await this.store.approval(version.revision);
    if (!approval || approval.digest !== version.digest) throw new Error('Missing policy approval');
    const request = JSON.parse(approval.request) as Request;
    if (request.grant.operationId !== approval.operationId) throw new Error('Invalid stored approval identity');
    return this.bindRequest(request, 'approve', version);
  }

  private async authorizeActivation(activation: BoundRequest, approval: BoundRequest): Promise<void> {
    if (await this.deps.authorizeActivation(structuredClone({ activation, approval })) !== true) {
      throw new Error('Policy activation authorization denied');
    }
  }

  private async transition(action: Exclude<Action, 'draft'>, input: Request): Promise<AuditEntry & { replay: boolean }> {
    const request = structuredClone(input);
    if ((action === 'reject' || action === 'revoke') && !boundedText(request.reason, 2048)) {
      throw new Error('Policy disposition requires an explicit reason');
    }
    if (!isKey(request.grant.revision) || !isKey(request.grant.operationId)) throw new Error('Invalid policy operation');
    const version = await this.store.version(request.grant.revision);
    if (!version) throw new Error('Unknown policy revision');
    const claim = this.bindRequest(request, action, version);
    await this.authorize(claim);
    const existing = await this.replay(request.grant.operationId, canonicalJson(request));
    if (existing) return existing;

    const { from, to } = transitions[action];
    if (!(from as PolicyState[]).includes(version.state)) throw new Error('Invalid policy transition');
    const policy = await this.verifySnapshot(version);
    const approval = action === 'activate' ? await this.readApproval(version) : undefined;
    if (approval) await this.authorize(approval);
    const evidence: { taxonomy?: TaxonomyReceipt; approvalOperation?: string } = {};
    if (action === 'validate' || action === 'activate') {
      const taxonomy = await this.checkTaxonomy(policy);
      if (taxonomy.kind === 'hold') throw new Error(taxonomy.code);
      evidence.taxonomy = taxonomy.evidence;
    }
    if (approval) evidence.approvalOperation = approval.grant.operationId;
    const entry = this.entry(request, version.state, to, evidence);
    // External authority can still change while the guarded local write is in flight.
    if (approval) await this.authorizeActivation(claim, approval);
    else await this.authorize(claim);
    return this.commit(entry, () => this.store.transition(entry));
  }

  private async commit(entry: AuditEntry, write: () => Promise<void>): Promise<AuditEntry & { replay: boolean }> {
    try {
      await write();
      return { ...entry, replay: false };
    } catch (error) {
      // An exact parallel request or a lost response can leave a committed operation.
      const committed = await this.replay(entry.operationId, entry.request);
      if (!committed) throw error;
      if (entry.toState === 'draft' && entry.evidence !== committed.evidence) {
        throw new Error('Conflicting reviewed Git source');
      }
      return committed;
    }
  }

  private async replay(operationId: string, request: string): Promise<(AuditEntry & { replay: true }) | undefined> {
    const existing = await this.store.operation(operationId);
    if (!existing) return;
    if (existing.request !== request) throw new Error('Conflicting policy operation identity');
    return { ...existing, replay: true };
  }

  checkTaxonomy(policy: RoutingPolicy) {
    return verifyTaxonomy(policy, this.deps.readTaxonomy, this.deps.authorizeTaxonomyRead,
      this.deps.propagateDependencyErrors);
  }

  async readActive(): Promise<{ version: StoredPolicy & { fence: string }; policy: RoutingPolicy } | null> {
    const version = await this.store.active();
    if (!version) {
      if (await this.store.pointer()) throw new Error('Active policy authority is unavailable');
      return null;
    }
    if (version.state !== 'active') throw new Error('Invalid active policy state');
    const policy = await this.verifySnapshot(version);
    await this.assertActiveAuthority(version);
    return { version, policy };
  }

  async assertActiveAuthority(version: StoredPolicy & { fence: string }): Promise<void> {
    const activation = await this.store.operation(version.fence);
    if (activation?.toState !== 'active' || activation.revision !== version.revision || activation.digest !== version.digest) {
      throw new Error('Invalid active policy evidence');
    }
    const request = JSON.parse(activation.request) as Request;
    if (request.grant.operationId !== version.fence) throw new Error('Invalid active operation identity');
    const approval = await this.readApproval(version);
    if (JSON.parse(activation.evidence).approvalOperation !== approval.grant.operationId) {
      throw new Error('Invalid active approval binding');
    }
    await this.authorizeActivation(this.bindRequest(request, 'activate', version), approval);
  }

  private async eligibleRouteVersion(revision: string, digest: string, historical: boolean, readOnly: boolean) {
    const version = await this.store.version(revision);
    if (!version || version.digest !== digest ||
      !(version.state === 'active' || historical && version.state === 'superseded' ||
        readOnly && version.state === 'revoked')) throw new Error('Route policy authority is no longer eligible');
    return version;
  }

  /** Verify immutable policy and approval evidence for the exact historical activation. */
  async readRouteRevision(revision: string, digest: string, fence: string, historical: boolean, readOnly = false) {
    const version = await this.eligibleRouteVersion(revision, digest, historical, readOnly);
    const policy = await this.verifySnapshot(version);
    if (readOnly) {
      const activation = await this.store.operation(fence);
      if (!activation || activation.toState !== 'active' || activation.revision !== revision || activation.digest !== digest)
        throw new Error('Invalid historical activation');
    } else {
      await this.assertActiveAuthority({ ...version, fence });
    }
    return policy;
  }

  async assertRouteAuthority(revision: string, digest: string, fence: string, historical: boolean) {
    const version = await this.eligibleRouteVersion(revision, digest, historical, false);
    await this.assertActiveAuthority({ ...version, fence });
  }

  async matchesRouteFence(revision: string, digest: string, fence: string, historical: boolean): Promise<boolean> {
    const version = await this.store.version(revision);
    if (!version || version.digest !== digest) return false;
    return historical && version.state === 'superseded' ||
      version.state === 'active' && await this.matchesActivePointer({ ...version, fence });
  }

  async matchesActivePointer(version: StoredPolicy & { fence: string }): Promise<boolean> {
    const pointer = await this.store.pointer();
    return !!pointer && pointer.revision === version.revision && pointer.digest === version.digest && pointer.fence === version.fence;
  }
}
