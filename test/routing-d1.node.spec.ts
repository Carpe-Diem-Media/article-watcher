import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { unstable_splitSqlQuery } from 'wrangler';
import { policyIdentity, sha256 } from '../src/routing/canonical';
import { RoutingPolicies, type PolicyGrant } from '../src/routing/lifecycle';
import { parsePolicy } from '../src/routing/policy';
import { PolicyStore } from '../src/routing/store';
import { previewRoute } from '../src/routing/preview';
import type { TaxonomyReadRequest, TaxonomySnapshot } from '../src/routing/taxonomy';
import { fixtureIntake, site, yaml } from './support/routing-fixture';

let runtime: Miniflare;
let db: D1Database;
let store: PolicyStore;
let policies: RoutingPolicies;
let observed: Omit<TaxonomySnapshot, 'readId' | 'observedAt'>;
let withdrawn: Set<string>;
const review = { commit: '4'.repeat(40), path: 'test/fixtures/vaw-37/policy.yaml' };
const scope = { siteKey: site.siteKey, environment: site.environment };
const policySql = new URL('../migrations/0004_routing_policies.sql', import.meta.url);
const observe = ({ readId, startedAt }: TaxonomyReadRequest): TaxonomySnapshot =>
  ({ ...structuredClone(observed), readId, observedAt: startedAt });

beforeEach(async () => {
  // Each instance owns a fresh in-memory workerd D1 database. Apply only VAW-37 SQL.
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response(null, { status: 404 }); } }',
    compatibilityDate: '2026-11-18', d1Databases: { watcher_state: 'isolated-routing' },
  }));
  db = await runtime.getD1Database('watcher_state') as unknown as D1Database;
  const sql = await readFile(policySql, 'utf8');
  await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  store = new PolicyStore(db, scope);
  observed = {
    site, readAuthority: 'fixture-reader',
    terms: fixturePolicy().categories.map(({ termId, slug, taxonomy, parentId }) => ({ termId, slug, taxonomy, parentId })),
  };
  withdrawn = new Set();
  const allowlist = new Map(await Promise.all(['revision-1', 'revision-2', 'revision-3'].map(async revision => [
    revision, { ...await policyIdentity(fixturePolicy(revision)), sourceDigest: await sha256(source(revision)) },
  ] as const)));
  const permits = ({ grant, review: actual }: { grant: PolicyGrant; review: typeof review & { sourceDigest: string } }) => {
    const approved = allowlist.get(grant.revision);
    return grant.actor === 'fixture-operator' && grant.reference === fixtureReference(grant.action, grant.revision) &&
      grant.scope.siteKey === scope.siteKey && grant.scope.environment === scope.environment &&
      approved?.digest === grant.digest && approved.sourceDigest === actual.sourceDigest &&
      actual.commit === review.commit && actual.path === review.path && !withdrawn.has(grant.reference);
  };
  const reads = new Map<string, TaxonomyReadRequest & TaxonomySnapshot>();
  policies = new RoutingPolicies(store, site, {
    authorize: async request => permits(request),
    authorizeActivation: async ({ activation, approval }) => permits(activation) && permits(approval),
    readTaxonomy: { read: async request => {
      const result = observe(request);
      reads.set(request.readId, structuredClone({ ...request, ...result }));
      return result;
    } },
    authorizeTaxonomyRead: async ({ completedAt: _completedAt, ...evidence }) => {
      const issued = reads.get(evidence.readId);
      return evidence.readAuthority === 'fixture-reader' && isDeepStrictEqual(evidence.site, site) &&
        isDeepStrictEqual(evidence.termIds, [82002, 82001]) && isDeepStrictEqual(evidence, issued);
    },
  });
});

afterEach(async () => { await runtime?.dispose(); });

function source(revision = 'revision-1') { return yaml.replace('revision-1', revision); }
function fixturePolicy(revision = 'revision-1') { return parsePolicy(source(revision), site); }

function fixtureReference(action: PolicyGrant['action'], revision: string) { return `fixture-${action}-${revision}`; }

async function grant(action: PolicyGrant['action'], revision = 'revision-1', operationId = action + '-' + revision): Promise<PolicyGrant> {
  return {
    action, revision, operationId, scope, digest: (await policyIdentity(fixturePolicy(revision))).digest,
    actor: 'fixture-operator', reference: fixtureReference(action, revision),
  };
}

async function draft(revision = 'revision-1') {
  return policies.createDraft(source(revision), review, await grant('draft', revision));
}

async function approved(revision = 'revision-1') {
  await draft(revision);
  await policies.validate(await grant('validate', revision));
  await policies.approve(await grant('approve', revision));
}

async function audit() {
  return (await db.prepare('SELECT * FROM routing_policy_audit ORDER BY sequence').all()).results;
}

it('uses only routing tables on fresh D1 and enforces scope-complete foreign keys', async () => {
  const tables = (await db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all<{ name: string }>()).results;
  expect(tables.filter(row => !row.name.startsWith('sqlite_')).map(row => row.name))
    .toEqual(['routing_active_policy', 'routing_policy_audit', 'routing_policy_versions']);
  await approved();
  const digest = (await grant('activate')).digest;
  await expect(db.prepare('INSERT INTO routing_active_policy VALUES (?, ?, ?, ?, ?)')
    .bind('different-site', scope.environment, 'revision-1', digest, 'approve-revision-1').run()).rejects.toThrow('routing pointer');
  await expect(db.prepare("UPDATE routing_policy_versions SET payload = '{}'").run()).rejects.toThrow('immutable');
  await expect(db.prepare('DELETE FROM routing_policy_audit').run()).rejects.toThrow('immutable');
});

it('validates, approves, activates and records the exact evidence', async () => {
  await approved();
  const activate = await grant('activate');
  expect(await policies.activate(activate, null)).toMatchObject({ fromState: 'approved', toState: 'active' });
  expect(await store.pointer()).toEqual({ revision: 'revision-1', digest: activate.digest, fence: activate.operationId });
  const entries = await audit();
  expect(entries.map(row => [row.from_state, row.to_state])).toEqual([
    [null, 'draft'], ['draft', 'validated'], ['validated', 'approved'], ['approved', 'active'],
  ]);
  expect(entries.every(row => row.digest === activate.digest && row.site_key === scope.siteKey &&
    row.environment === scope.environment && Number.isFinite(Date.parse(String(row.recorded_at))))).toBe(true);
  expect(entries.map(row => JSON.parse(String(row.request)).grant.reference))
    .toEqual(['draft', 'validate', 'approve', 'activate'].map(action => fixtureReference(action as PolicyGrant['action'], 'revision-1')));
  expect(JSON.parse(String(entries[3].evidence))).toMatchObject({
    taxonomy: {
      readAuthority: 'fixture-reader', readId: expect.any(String), observedAt: expect.any(String),
      startedAt: expect.any(String), completedAt: expect.any(String),
    },
    approvalOperation: 'approve-revision-1',
  });
  expect(await store.version('revision-1')).toMatchObject({ state: 'active', ...review });
  expect(await policies.activate(activate, null)).toMatchObject({ toState: 'active', replay: true });
  expect(await audit()).toEqual(entries);
  await expect(policies.activate({ ...activate, actor: 'different' }, null)).rejects.toThrow();
});

it.each(['draft', 'validated', 'approved'])('rejects a %s revision and forbids activation', async phase => {
  if (phase === 'approved') await approved();
  else {
    await draft();
    if (phase === 'validated') await policies.validate(await grant('validate'));
  }
  await policies.reject(await grant('reject'), 'Fixture withdrawal');
  expect(await store.version('revision-1')).toMatchObject({ state: 'rejected' });
  await expect(policies.activate(await grant('activate'), null)).rejects.toThrow();
  await expect(policies.validate(await grant('validate', 'revision-1', 'different-attempt'))).rejects.toThrow();
  await expect(policies.approve(await grant('approve', 'revision-1', 'different-attempt'))).rejects.toThrow();
  expect(await store.pointer()).toBeNull();
});

it('refuses wrong state, unauthorized or stale approval and a withdrawn approval', async () => {
  await draft();
  await expect(policies.approve(await grant('approve'))).rejects.toThrow();
  await expect(policies.activate(await grant('activate'), null)).rejects.toThrow();
  await expect(policies.revoke(await grant('revoke'), 'Invalid state')).rejects.toThrow();
  await policies.validate(await grant('validate'));
  const approve = await grant('approve');
  await expect(policies.approve({ ...approve, digest: 'f'.repeat(64) })).rejects.toThrow();
  await expect(policies.approve({ ...approve, actor: 'unauthorized' })).rejects.toThrow();
  await expect(policies.approve({ ...approve, scope: { ...scope, environment: 'production' } })).rejects.toThrow();
  await policies.approve(approve);
  withdrawn.add(approve.reference);
  const before = await audit();
  await expect(policies.activate(await grant('activate'), null)).rejects.toThrow();
  expect(await audit()).toEqual(before);
  expect(await store.pointer()).toBeNull();
});

it('cannot replace a reviewed revision or apply an old approval to changed bytes', async () => {
  await approved();
  const changed = source().replace('    key: feature', '    key: changed').replace('    categoryKey: feature', '    categoryKey: changed');
  const edited = changed.replace('  - key: feature', '  - key: changed');
  const changedDigest = (await policyIdentity(parsePolicy(edited, site))).digest;
  expect(changedDigest).not.toBe((await grant('draft')).digest);
  await expect(policies.createDraft(edited, review, await grant('draft'))).rejects.toThrow();
  await expect(policies.createDraft(edited, review, { ...await grant('draft'), digest: changedDigest, operationId: 'changed-draft' }))
    .rejects.toThrow();
});

it('rechecks taxonomy at both validation and activation and leaves review history intact on failure', async () => {
  await draft();
  const actual = observed;
  observed = { ...actual, terms: actual.terms.filter(term => term.termId !== 82001) };
  await expect(policies.validate(await grant('validate'))).rejects.toThrow('invalid_taxonomy');
  expect(await store.version('revision-1')).toMatchObject({ state: 'draft' });
  observed = actual;
  await policies.validate(await grant('validate'));
  await policies.approve(await grant('approve'));
  observed = { ...actual, terms: actual.terms.map(term => term.termId === 82001 ? { ...term, parentId: 82003 } : term) };
  await expect(policies.activate(await grant('activate'), null)).rejects.toThrow('taxonomy_drift');
  expect(await store.version('revision-1')).toMatchObject({ state: 'approved' });
  expect(await store.pointer()).toBeNull();
  expect(await audit()).toHaveLength(3);
});

it('activates a single competing revision and leaves zero partial transitions on stale guard', async () => {
  for (const rev of ['revision-1', 'revision-2', 'revision-3']) await approved(rev);
  await policies.activate(await grant('activate'), null);
  const expected = await store.pointer();
  const requests = await Promise.all(['revision-2', 'revision-3'].map(rev => grant('activate', rev)));
  const outcomes = await Promise.allSettled(requests.map(request => policies.activate(request, expected)));
  expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
  const winner = (await store.pointer())!;
  const loser = requests.find(request => request.revision !== winner.revision)!;
  expect(await store.version('revision-1')).toMatchObject({ state: 'superseded' });
  expect(await store.version(winner.revision!)).toMatchObject({ state: 'active' });
  expect(await store.version(loser.revision)).toMatchObject({ state: 'approved' });
  const before = await audit();
  expect(before.at(-1)).toMatchObject({ previous_revision: 'revision-1', previous_digest: expected!.digest });
  await expect(policies.activate(loser, expected)).rejects.toThrow('activation guard');
  expect(await audit()).toEqual(before);
  expect(await store.pointer()).toEqual(winner);
});

it('replays concurrent exact activation once, revokes both eligible states, and restores by new revision', async () => {
  for (const rev of ['revision-1', 'revision-2', 'revision-3']) await approved(rev);
  const a = await grant('activate');
  const replay = await Promise.all([policies.activate(a, null), policies.activate(a, null)]);
  expect(replay.map(result => result.replay).sort()).toEqual([false, true]);
  const b = await grant('activate', 'revision-2');
  await policies.activate(b, await store.pointer());
  const bPointer = await store.pointer();
  await expect(policies.activate({ ...a, operationId: 'new-a' }, bPointer)).rejects.toThrow();
  await policies.revoke(await grant('revoke'), 'Withdraw superseded authority');
  expect(await store.pointer()).toEqual(bPointer);
  expect(await store.version('revision-1')).toMatchObject({ state: 'revoked' });
  await policies.revoke(await grant('revoke', 'revision-2'), 'Withdraw current authority');
  const empty = await store.pointer();
  expect(empty).toMatchObject({ revision: null, digest: null, fence: 'revoke-revision-2' });
  expect(await store.active()).toBeNull();
  expect(await store.version('revision-2')).toMatchObject({ state: 'revoked' });
  const restored = await grant('activate', 'revision-3');
  await expect(policies.activate(restored, null)).rejects.toThrow('activation guard');
  await expect(policies.activate({ ...b, operationId: 'new-b' }, empty)).rejects.toThrow();
  await policies.activate(restored, empty);
  expect(await store.pointer()).toMatchObject({ revision: 'revision-3', digest: restored.digest });
  expect(await policies.activate(a, null)).toMatchObject({ replay: true });
  expect(await store.pointer()).toMatchObject({ revision: 'revision-3' });
  expect((await audit()).filter(row => row.to_state === 'revoked').map(row => row.from_state))
    .toEqual(['superseded', 'active']);
});

it('rolls back a draft insert when a statement in the D1 batch fails', async () => {
  await draft();
  const different = { ...await grant('draft', 'revision-2'), operationId: 'draft-revision-1' };
  await expect(policies.createDraft(source('revision-2'), review, different)).rejects.toThrow();
  expect(await store.version('revision-2')).toBeNull();
  expect(await audit()).toHaveLength(1);
});

it('holds preview with no active or revoked authority and writes no preview records', async () => {
  const { request, deps } = fixtureIntake();
  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'missing_active_policy' });
  await approved();
  await policies.activate(await grant('activate'), null);
  const before = await audit();
  const resolved = await previewRoute(request, policies, deps);
  expect(resolved).toMatchObject({
    kind: 'resolved', categoryIds: [82002], decision: {
      company: 'fictional-sponsor-01', job: 'fixture-sponsored-001', sourceRevision: request.sourceRevision,
      profile: 'sponsored', admissionMode: 'route-aware-v2',
      policy: { key: 'fixed-sponsor-fixture', revision: 'revision-1', digest: (await grant('activate')).digest },
      ruleKey: 'fictional-sponsor', site, child: { termId: 82002, eligibility: 'assignment' },
      parent: { termId: 82001, parentId: 0, eligibility: 'hierarchy' },
    },
    decisionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(await previewRoute(request, policies, deps)).toEqual(resolved);
  expect(await audit()).toEqual(before);
  withdrawn.add(fixtureReference('approve', 'revision-1'));
  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'invalid_policy_authority' });
  await policies.revoke(await grant('revoke'), 'Withdraw fixture');
  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'invalid_policy_authority' });
});

it('refuses to return a stale preview if revocation happens while observing taxonomy', async () => {
  const { request, deps } = fixtureIntake();
  await approved();
  await policies.activate(await grant('activate'), null);
  const revokeGrant = await grant('revoke');
  const raced = new RoutingPolicies(store, site, {
    authorize: async () => true, authorizeActivation: async () => true, authorizeTaxonomyRead: async () => true,
    readTaxonomy: { read: async request => {
      await policies.revoke(revokeGrant, 'Revoked while the preview was reading');
      return observe(request);
    } },
  });
  expect(await previewRoute(request, raced, deps)).toMatchObject({ kind: 'hold', code: 'invalid_policy_authority' });
});

it('holds when the active policy is superseded during the final intake authority lookup', async () => {
  const { request, deps } = fixtureIntake();
  await approved();
  await approved('revision-2');
  await policies.activate(await grant('activate'), null);
  const before = await audit();
  const replacement = await grant('activate', 'revision-2');
  const expected = await store.pointer();
  const lookup = deps.lookup;
  let lookups = 0;
  deps.lookup = async (company, job) => {
    if (++lookups === 2) await policies.activate(replacement, expected);
    return lookup(company, job);
  };

  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'invalid_policy_authority' });
  expect(lookups).toBe(2);
  expect(await store.pointer()).toMatchObject({ revision: replacement.revision, fence: replacement.operationId });
  expect(await audit()).toHaveLength(before.length + 1);
});

it('rolls back the audit and both state changes when the active pointer write fails', async () => {
  await approved();
  await approved('revision-2');
  await policies.activate(await grant('activate'), null);
  const before = await audit();
  const expected = await store.pointer();
  await db.prepare(`CREATE TRIGGER injected_pointer_failure BEFORE UPDATE ON routing_active_policy
    BEGIN SELECT RAISE(ABORT, 'fixture pointer failure'); END;`).run();
  await expect(policies.activate(await grant('activate', 'revision-2'), expected)).rejects.toThrow('fixture pointer failure');
  expect(await store.version('revision-1')).toMatchObject({ state: 'active' });
  expect(await store.version('revision-2')).toMatchObject({ state: 'approved' });
  expect(await store.pointer()).toEqual(expected);
  expect(await audit()).toEqual(before);
});

it('holds on an incorrect intake destination and ineligible taxonomy after activation', async () => {
  await approved();
  await policies.activate(await grant('activate'), null);
  const { request, binding, deps } = fixtureIntake();
  const originalLookup = deps.lookup;
  deps.lookup = async () => ({
    kind: 'approved', binding: { ...binding, destination: { ...site, databaseFingerprint: 'd'.repeat(64) } },
  });
  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'unauthorized_intake' });
  deps.lookup = originalLookup;
  const initial = observed;
  observed = { ...initial, terms: initial.terms.map(term => term.termId === 82001 ? { ...term, slug: 'moved' } : term) };
  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'taxonomy_drift' });
  observed = { ...initial, terms: [] };
  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'invalid_taxonomy' });
});

it('refuses out-of-band state edits and lifecycle transitions for unrecorded drafts', async () => {
  await draft();
  await expect(db.prepare("UPDATE routing_policy_versions SET state = 'approved'").run())
    .rejects.toThrow('routing state requires audit');
  await expect(db.prepare(`INSERT OR REPLACE INTO routing_policy_versions
    SELECT site_key, environment, revision, digest, payload, git_commit, git_path, source_digest, 'draft'
    FROM routing_policy_versions`).run()).rejects.toThrow('immutable');
  const unrecorded = await grant('validate', 'revision-2');
  const { payload } = await policyIdentity(fixturePolicy('revision-2'));
  await db.prepare(`INSERT INTO routing_policy_versions
    (site_key, environment, revision, digest, payload, git_commit, git_path, source_digest)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(scope.siteKey, scope.environment, unrecorded.revision, unrecorded.digest, payload, review.commit, review.path,
      await sha256(source('revision-2'))).run();
  await expect(policies.validate(unrecorded)).rejects.toThrow('routing lifecycle guard');
  expect(await audit()).toHaveLength(1);
});

it('replays an exact draft after a committed response was lost', async () => {
  const command = await grant('draft');
  const create = store.createDraft.bind(store);
  store.createDraft = async (...arguments_) => {
    await create(...arguments_);
    throw new Error('Injected response loss');
  };
  expect(await policies.createDraft(source(), review, command)).toMatchObject({ toState: 'draft', replay: true });
  expect(await policies.createDraft(source(), review, command)).toMatchObject({ toState: 'draft', replay: true });
  expect(await audit()).toHaveLength(1);
});

it.each(['editorial', 'unknown-profile', undefined])('requires sponsored profile authority, holding %s', async profile => {
  await approved();
  await policies.activate(await grant('activate'), null);
  const { request, binding, deps } = fixtureIntake();
  const replacement: Partial<typeof binding> = { ...binding, profile };
  if (profile === undefined) delete replacement.profile;
  deps.lookup = async () => ({ kind: 'approved', binding: replacement as typeof binding });
  expect(await previewRoute(request, policies, deps)).toMatchObject({ kind: 'hold', code: 'unauthorized_intake' });
});

it.each([
  ['source', 'withdraw'], ['source', 'replace'],
  ['taxonomy', 'withdraw'], ['taxonomy', 'replace'], ['taxonomy', 'incomplete'],
])('holds when the %s read races intake authority %s', async (stage, change) => {
  await approved();
  await policies.activate(await grant('activate'), null);
  const { request, binding, deps } = fixtureIntake();
  const before = await audit();
  let changed = false;
  const readSource = deps.readSource;
  deps.readSource = async scope => {
    const source = await readSource(scope);
    if (stage === 'source') changed = true;
    return source;
  };
  deps.lookup = async () => {
    if (!changed) return { kind: 'approved', binding };
    if (change === 'withdraw') return { kind: 'unauthorized_intake' };
    const replacement = { ...binding, authorityRevision: 'fixture-intake-2' };
    if (change === 'incomplete') delete (replacement as Partial<typeof binding>).authorityRevision;
    return { kind: 'approved', binding: replacement };
  };
  const dependencies = {
    authorize: async () => true, authorizeActivation: async () => true, authorizeTaxonomyRead: async () => true,
    readTaxonomy: { read: async request => {
      if (stage === 'taxonomy') changed = true;
      return observe(request);
    } },
  };
  const raced = new RoutingPolicies(store, site, dependencies);
  expect(await previewRoute(request, raced, deps)).toMatchObject({ kind: 'hold', code: 'unauthorized_intake' });
  expect(await audit()).toEqual(before);
});

it('leaves A active when B approval is withdrawn during final activation authorization', async () => {
  await approved();
  await approved('revision-2');
  await policies.activate(await grant('activate'), null);
  const activation = await grant('activate', 'revision-2');
  const approval = await grant('approve', 'revision-2');
  const before = await audit();
  const expected = await store.pointer();
  let activationChecks = 0;
  const permits = (claim: PolicyGrant) => {
    if (claim.operationId === activation.operationId && ++activationChecks === 2) withdrawn.add(approval.reference);
    return !withdrawn.has(claim.reference);
  };
  const dependencies = {
    authorize: async ({ grant }: { grant: PolicyGrant }) => permits(grant),
    authorizeActivation: async ({ activation: current, approval: stored }: {
      activation: { grant: PolicyGrant }; approval: { grant: PolicyGrant };
    }) => {
      expect(current).toMatchObject({ grant: activation, expected, review });
      expect(stored).toMatchObject({ grant: approval, review });
      return permits(current.grant) && permits(stored.grant);
    },
    readTaxonomy: { read: async request => observe(request) }, authorizeTaxonomyRead: async () => true,
  };
  const raced = new RoutingPolicies(store, site, dependencies);
  await expect(raced.activate(activation, expected)).rejects.toThrow('Policy activation authorization denied');
  expect(withdrawn.has(approval.reference)).toBe(true);
  expect(await store.pointer()).toEqual(expected);
  expect(await store.version('revision-1')).toMatchObject({ state: 'active' });
  expect(await store.version('revision-2')).toMatchObject({ state: 'approved' });
  expect(await audit()).toEqual(before);
});

it.each(['delete', 'rollback fence', 'replace'])('rejects pointer %s and keeps pre-activation requests stale', async attack => {
  await approved();
  await approved('revision-2');
  await policies.activate(await grant('activate'), null);
  const oldPointer = (await store.pointer())!;
  await policies.revoke(await grant('revoke'), 'Withdraw current authority');
  const tombstone = await store.pointer();
  const before = await audit();
  const statements = {
    delete: db.prepare('DELETE FROM routing_active_policy WHERE site_key = ? AND environment = ?')
      .bind(scope.siteKey, scope.environment),
    'rollback fence': db.prepare('UPDATE routing_active_policy SET fence = ? WHERE site_key = ? AND environment = ?')
      .bind(oldPointer.fence, scope.siteKey, scope.environment),
    replace: db.prepare('INSERT OR REPLACE INTO routing_active_policy VALUES (?, ?, NULL, NULL, ?)')
      .bind(scope.siteKey, scope.environment, oldPointer.fence),
  };
  await expect(statements[attack as keyof typeof statements].run()).rejects.toThrow('routing pointer');
  const next = await grant('activate', 'revision-2');
  await expect(policies.activate(next, null)).rejects.toThrow('activation guard');
  expect(await store.pointer()).toEqual(tombstone);
  expect(await store.version('revision-2')).toMatchObject({ state: 'approved' });
  expect(await audit()).toEqual(before);
  await policies.activate(next, tombstone);
  expect(await store.pointer()).toMatchObject({ revision: 'revision-2' });
});

it('rejects a forged active pointer whose foreign keys are valid in the same scope', async () => {
  await approved();
  const approval = await grant('approve');
  await expect(db.prepare('INSERT INTO routing_active_policy VALUES (?, ?, ?, ?, ?)')
    .bind(scope.siteKey, scope.environment, approval.revision, approval.digest, approval.operationId).run())
    .rejects.toThrow('routing pointer');
  expect(await store.pointer()).toBeNull();
});
