import { afterEach, expect, it, vi } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import { canonicalEditorialRevision } from '../src/editorial-source-revision';
import { canonicalIntakeSnapshot } from '../src/local-article-journey';
import { canonicalJson, sha256 } from '../src/routing/canonical';
import type { IntakeDependencies } from '../src/routing/intake';
import { RoutePackages } from '../src/routing/route-package';
import type { Effect } from '../src/ready-dispatch';
import type { ProducerDependencies } from '../src/trusted-ready';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';

// Each D1 case starts a fresh workerd runtime and applies the local schema.
vi.setConfig({ testTimeout: 30_000 });

type Fixture = Awaited<ReturnType<typeof createPinnedRouteFixture>>;
const open: Fixture[] = [];
async function fixture() {
  const value = await createPinnedRouteFixture();
  open.push(value);
  return value;
}
afterEach(async () => { await Promise.all(open.splice(0).map(value => value.close())); });

const zeroEffects = { draft: 0, media: 0, promotion: 0, teams: 0, archive: 0 };
const pending = (f: Fixture) => f.db.prepare('SELECT state, intake_digest, manifest, manifest_digest FROM local_article_journeys').first();
const pinCount = (f: Fixture) => f.db.prepare('SELECT count(*) AS count FROM routing_job_pins').first<number>('count');
const events = (f: Fixture) => f.db.prepare('SELECT stage, evidence FROM local_article_events ORDER BY sequence').all();
function afterJournal(f: Fixture, run: () => Promise<void>) {
  const exclusive = f.producer.exclusive;
  f.producer.exclusive = <T>(key: string, work: Parameters<ProducerDependencies['exclusive']>[1]) =>
    exclusive(key, session => work({
      ...session, record: async checkpoint => { await session.record(checkpoint); await run(); },
    })) as Promise<T>;
}
async function stopPin(f: Fixture) {
  await f.db.prepare(`CREATE TRIGGER interrupt_first_pin BEFORE INSERT ON routing_job_pins
    BEGIN SELECT RAISE(ABORT, 'injected pin write failure'); END`).run();
  await expect(f.prepare()).rejects.toThrow();
  await f.db.prepare('DROP TRIGGER interrupt_first_pin').run();
  expect(await pending(f)).toMatchObject({ state: 'needs_attention', manifest: null, manifest_digest: null });
  expect(await pinCount(f)).toBe(0);
  expect((await events(f)).results.map(row => row.stage)).not.toContain('ready');
  expect(f.readyBytes.has('manifest.json')).toBe(false);
  expect(f.readyBytes.has('READY')).toBe(false);
  expect(f.getCheckpoint()).not.toBeNull();
}

it('resolves the current policy when no durable intake exists', async () => {
  const f = await fixture();
  await f.supersede();
  const record = await f.prepare();
  expect(JSON.parse(record.manifest).route.decision.policy.revision).toBe('revision-2');
  expect(await pinCount(f)).toBe(1);
});

it('holds an unapproved existing intake under a superseded policy without rebinding', async () => {
  const f = await fixture();
  f.producer.review = async () => { throw new Error('Review stopped'); };
  await expect(f.prepare()).rejects.toThrow('Review stopped');
  const before = await pending(f);
  const history = await events(f);
  await f.supersede();
  await expect(f.prepare()).rejects.toThrow();
  expect(await pending(f)).toEqual(before);
  expect((await events(f)).results).toEqual(history.results);
  expect(f.getCheckpoint()).toBeNull();
  expect(f.readyBytes.size).toBe(0);
  expect(await pinCount(f)).toBe(0);
});

it('preserves the candidate approval and stops staged writes on supersession before journaling', async () => {
  const f = await fixture();
  f.hooks.afterReadyCreate = async name => {
    if (name.endsWith('.txt')) await f.supersede();
  };
  await expect(f.prepare()).rejects.toThrow();
  const evidence = (await events(f)).results;
  expect(evidence.find(row => row.stage === 'route:approved')).toBeDefined();
  expect(f.readyBytes.size).toBe(1);
  expect(f.getCheckpoint()).toBeNull();
  expect(await pinCount(f)).toBe(0);
  await expect(f.prepare()).rejects.toThrow();
  expect((await events(f)).results).toEqual(evidence);
});

it('preserves the exact journal and staged artifacts when policy changes before first pin', async () => {
  const f = await fixture();
  afterJournal(f, () => f.supersede());
  await expect(f.prepare()).rejects.toThrow();
  const checkpoint = f.getCheckpoint();
  expect(checkpoint).not.toBeNull();
  const originalIntake = await pending(f);
  const files = [...f.readyBytes];
  expect(await pinCount(f)).toBe(0);
  expect(f.readyBytes.has('manifest.json')).toBe(false);
  await expect(f.prepare()).rejects.toThrow();
  expect(await pending(f)).toEqual(originalIntake);
  expect([...f.readyBytes]).toEqual(files);
  expect(f.getCheckpoint()).toEqual(checkpoint);
});

it('rolls back READY on failed pin and recovers the exact same journal with the same active policy', async () => {
  const f = await fixture();
  await stopPin(f);
  const checkpoint = f.getCheckpoint();
  const result = await f.prepare();
  expect(result.manifest).toBe(checkpoint?.manifest);
  expect(f.getCheckpoint()).toEqual(checkpoint);
  expect(await pinCount(f)).toBe(1);
  expect(f.readyBytes.has('READY')).toBe(true);
});

it.each(['approval', 'owner', 'source'] as const)('refuses stale %s at first pin with no partial state', async kind => {
  const f = await fixture();
  afterJournal(f, async () => {
    if (kind === 'approval') f.denyRouteAuthority(true);
    if (kind === 'owner') await f.db.prepare("UPDATE routing_job_owners SET fence = 'stale-owner'").run();
    if (kind === 'source') {
      const original = f.producer.storage.originals;
      f.producer.storage.originals = async setup => (await original(setup)).map(item => ({ ...item, etag: 'changed-etag' }));
      f.denyIntake(true);
    }
  });
  await expect(f.prepare()).rejects.toThrow();
  expect(await pending(f)).toMatchObject({ manifest: null, manifest_digest: null });
  expect(await pinCount(f)).toBe(0);
  expect((await events(f)).results.map(row => row.stage)).not.toContain('ready');
  expect(f.getCheckpoint()).not.toBeNull();
  expect(f.readyBytes.has('READY')).toBe(false);
});

it('admits one concurrent preparation and pin without duplicating approval or READY evidence', async () => {
  const f = await fixture();
  const attempts = await Promise.allSettled([f.prepare(), f.prepare()]);
  expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toHaveLength(1);
  expect(await pinCount(f)).toBe(1);
  const history = (await events(f)).results;
  expect(history.filter(row => row.stage === 'route:approved')).toHaveLength(1);
  expect(history.filter(row => row.stage === 'ready')).toHaveLength(1);
});

it('repairs incomplete release and dispatches the exact historical pin after supersession', async () => {
  const f = await fixture();
  f.hooks.beforeReadyCreate = async name => { if (name === 'manifest.json') throw new Error('Cold stop after pin'); };
  await expect(f.prepare()).rejects.toThrow('Cold stop after pin');
  expect(await pinCount(f)).toBe(1);
  const checkpoint = f.getCheckpoint();
  await f.supersede();
  f.hooks.beforeReadyCreate = undefined;
  const result = await f.prepare();
  expect(result.manifest).toBe(checkpoint?.manifest);
  expect(JSON.parse(result.manifest).route.decision.policy.revision).toBe('revision-1');
  expect(await f.dispatch()).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  expect(f.providerState().draft?.categoryIds).toEqual([82002]);
});

const deny = async (f: Fixture, cause: 'drift' | 'revocation') => {
  if (cause === 'drift') f.setTaxonomyDrift('parent-identity');
  else await f.revoke();
};

it.each(['drift', 'revocation'] as const)('blocks first-pin journal recovery on %s', async cause => {
  const f = await fixture();
  await stopPin(f);
  const journal = f.getCheckpoint();
  await deny(f, cause);
  await expect(f.prepare()).rejects.toThrow();
  expect(f.getCheckpoint()).toEqual(journal);
  expect(await pinCount(f)).toBe(0);
  expect(f.readyBytes.has('READY')).toBe(false);
});

it.each([
  ['manifest.json', 'drift'], ['manifest.json', 'revocation'], ['READY', 'drift'], ['READY', 'revocation'],
] as const)('blocks %s release at its write boundary on %s', async (filename, cause) => {
  const f = await fixture();
  f.hooks.beforeReadyCreate = async name => { if (filename === name) await deny(f, cause); };
  await expect(f.prepare()).rejects.toThrow();
  expect(await pinCount(f)).toBe(1);
  expect(f.readyBytes.has('READY')).toBe(false);
  expect(f.readyBytes.has('manifest.json')).toBe(filename === 'READY');
});

it.each(['drift', 'revocation'] as const)('blocks marker repair on %s', async cause => {
  const f = await fixture();
  f.hooks.beforeReadyCreate = async name => { if (name === 'READY') throw new Error('Marker interrupted'); };
  await expect(f.prepare()).rejects.toThrow('Marker interrupted');
  const manifest = f.readyBytes.get('manifest.json');
  f.hooks.beforeReadyCreate = undefined;
  await deny(f, cause);
  await expect(f.prepare()).rejects.toThrow();
  expect(f.readyBytes.get('manifest.json')).toEqual(manifest);
  expect(f.readyBytes.has('READY')).toBe(false);
});

it.each(['drift', 'revocation'] as const)('blocks dispatch admission on %s', async cause => {
  const f = await fixture();
  await f.prepare();
  await deny(f, cause);
  await expect(f.dispatch()).rejects.toThrow();
  expect(f.effects()).toEqual(zeroEffects);
  expect((await events(f)).results.map(row => row.stage)).not.toContain('dispatch:claimed');
});

const effects: Effect[] = ['draft', 'media', 'promotion', 'teams', 'archive'];
for (const cause of ['drift', 'revocation'] as const) {
  it.each(effects)('holds at the %s provider mutation boundary on ' + cause, async target => {
    const f = await fixture();
    await f.prepare();
    f.hooks.beforeProviderMutation = async effect => { if (effect === target) await deny(f, cause); };
    const outcome = (await f.dispatch())[0];
    expect(outcome.status === 'rejected' || outcome.value.outcome === 'held').toBe(true);
    expect(f.effects()).toEqual(Object.fromEntries(effects.map((effect, i) => [effect, i < effects.indexOf(target) ? 1 : 0])));
  });
}

it.each(['drift', 'revocation'] as const)('retains the observed draft and stops subsequent effects on in-flight %s', async cause => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = async effect => { if (effect === 'draft') await deny(f, cause); };
  await f.dispatch();
  expect(f.effects()).toEqual({ ...zeroEffects, draft: 1 });
  expect(f.providerState().draft?.categoryIds).toEqual([82002]);
  expect(await f.db.prepare('SELECT wp_post_id FROM article_jobs').first('wp_post_id')).toBe(f.providerState().draft?.postId);
  await expect(f.dispatch()).rejects.toThrow();
  expect(f.effects()).toEqual({ ...zeroEffects, draft: 1 });
});

it('holds before verified handoff when archive completed during revocation', async () => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = async effect => { if (effect === 'archive') await f.revoke(); };
  const outcome = (await f.dispatch())[0];
  expect(outcome.status).toBe('rejected');
  expect(f.providerState()).toMatchObject({ archived: true, cards: 1 });
  expect(await pending(f)).toMatchObject({ state: 'ready' });
  expect(await f.db.prepare('SELECT status FROM article_jobs').first('status')).toBe('archived');
});

it.each(['extra parent', 'missing', 'duplicate', 'wrong key'] as const)('rejects %s in draft read-back before downstream effects', async problem => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = async effect => {
    if (effect !== 'draft') return;
    const inspect = f.provider.inspectRoute!;
    f.provider.inspectRoute = async () => {
      const result = await inspect();
      const first = result.matches[0];
      const matches = problem === 'extra parent' ? [{ ...first, categoryIds: [82002, 82001] }] :
        problem === 'missing' ? [] : problem === 'duplicate' ? [first, first] : [{ ...first, packageKey: 'other-key' }];
      return { ...result, matches };
    };
  };
  expect((await f.dispatch())[0].status).toBe('rejected');
  expect(f.effects()).toEqual({ ...zeroEffects, draft: 1 });
});

it('rejects a crafted v1 journal for v2 and a missing pin before effects', async () => {
  const f = await fixture();
  await f.prepare();
  const original = f.getCheckpoint()!;
  const { route: _route, routeDecisionDigest: _digest, ...rest } = JSON.parse(original.manifest);
  f.setCheckpoint({ ...original, manifest: JSON.stringify({ ...rest, version: 1 }) });
  await expect(f.dispatch()).rejects.toThrow('trusted READY checkpoint');
  f.setCheckpoint(original);
  await f.db.prepare('DROP TRIGGER routing_pin_no_delete').run();
  await f.db.prepare('DELETE FROM routing_job_pins').run();
  await expect(f.dispatch()).rejects.toThrow('pinned READY checkpoint');
  expect(f.effects()).toEqual(zeroEffects);
});

it('rejects a mismatched dispatch company, job or approved manifest digest before claiming the pin', async () => {
  const f = await fixture();
  await f.prepare();
  const before = await events(f);
  await expect(f.dispatch({}, entry => { entry.setup.company = 'different-company'; }))
    .rejects.toThrow('admission authority');
  await expect(f.dispatch({}, entry => { entry.setup.job = 'different-job'; }))
    .rejects.toThrow('admission authority');
  await expect(f.dispatch({}, entry => { entry.manifestDigest = '0'.repeat(64); }))
    .rejects.toThrow('pinned READY checkpoint');
  expect((await events(f)).results).toEqual(before.results);
  expect(f.effects()).toEqual(zeroEffects);
});

it.each(['missing mode', 'swapped mode', 'numeric category'] as const)('refuses %s on routed setup admission', async problem => {
  const f = await fixture();
  if (problem === 'missing mode') delete f.setup.admissionMode;
  if (problem === 'swapped mode') f.setup.admissionMode = 'legacy-v1';
  if (problem === 'numeric category') f.setup.destination.category = 82001;
  await expect(f.prepare()).rejects.toThrow();
  expect(await pending(f)).toBeNull();
  expect(f.readyBytes.size).toBe(0);
  expect(await pinCount(f)).toBe(0);
});

it('rejects a crafted v1 journal during first-pin recovery', async () => {
  const f = await fixture();
  await stopPin(f);
  const original = f.getCheckpoint()!;
  const { route: _route, routeDecisionDigest: _digest, ...rest } = JSON.parse(original.manifest);
  f.setCheckpoint({ ...original, manifest: JSON.stringify({ version: 1, ...rest }) });
  await expect(f.prepare()).rejects.toThrow();
  expect(await pinCount(f)).toBe(0);
  expect(await pending(f)).toMatchObject({ state: 'needs_attention', manifest: null, manifest_digest: null });
  expect(f.readyBytes.has('manifest.json')).toBe(false);
  expect(f.readyBytes.has('READY')).toBe(false);
});

it('reconciles a lost create response with the exact existing pinned draft under recovery authority', async () => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = async effect => {
    if (effect === 'draft') throw new Error('Draft response lost after request');
  };
  expect((await f.dispatch())[0].status).toBe('rejected');
  const draft = f.providerState().draft!;
  expect(draft.categoryIds).toEqual([82002]);
  expect(f.effects()).toEqual({ ...zeroEffects, draft: 1 });
  expect((await f.dispatch())[0]).toMatchObject({ status: 'fulfilled', value: { outcome: 'held' } });
  f.hooks.afterProviderMutation = undefined;
  expect((await f.dispatch({
    recover: async () => ({
      recoveryAttemptId: 'recover-exact-created-draft', observedPostId: draft.postId,
      remainingEffects: ['media', 'promotion', 'teams', 'archive'],
    }),
    assertRecoveryOwner: async () => {},
  }))[0]).toMatchObject({ status: 'fulfilled', value: { outcome: 'archived' } });
  expect(f.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });
});

it('records exact read-only evidence for an effect completed before revocation was observed', async () => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = async effect => { if (effect === 'draft') await f.revoke(); };
  await f.dispatch();
  const draft = f.providerState().draft!;
  const recovery = {
    recover: async () => ({
      recoveryAttemptId: 'read-only-after-revocation', observedPostId: draft.postId, remainingEffects: [] as Effect[],
    }),
    assertRecoveryOwner: async () => {},
  };
  expect((await f.dispatch(recovery))[0]).toMatchObject({ status: 'fulfilled', value: { outcome: 'held' } });
  expect((await f.dispatch(recovery))[0]).toMatchObject({ status: 'fulfilled', value: { outcome: 'held' } });
  expect(f.effects()).toEqual({ ...zeroEffects, draft: 1 });
  expect(await pending(f)).toMatchObject({ state: 'ready' });
  const reconciled = (await events(f)).results.filter(row => row.stage === 'dispatch:reconciled_hold:read-only-after-revocation');
  expect(reconciled).toHaveLength(1);
  expect(JSON.parse(String(reconciled[0].evidence))).toMatchObject({ inspection: { draft: { postId: draft.postId } } });
});

it('holds unexplained content drift during authorized editorial category reconciliation', async () => {
  const f = await fixture();
  await f.prepare();
  expect((await f.dispatch())[0]).toMatchObject({ status: 'fulfilled', value: { outcome: 'archived' } });
  f.editorChangesCategories([1234]);
  const inspect = f.provider.inspectRoute!;
  f.provider.inspectRoute = async () => {
    const result = await inspect();
    return { ...result, matches: result.matches.map(draft => ({ ...draft, contentVerified: false })) };
  };
  const before = await events(f);
  await expect(f.dispatch()).rejects.toThrow('Pinned draft identity changed');
  expect((await events(f)).results).toEqual(before.results);
  expect(f.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });
});

it('reads back an exact READY/pin pair after an ambiguous D1 commit response', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  const fault = vi.spyOn(f.db, 'batch').mockImplementationOnce(async statements => {
    await batch(statements);
    throw new Error('D1 response lost after commit');
  });
  try {
    const prepared = await f.prepare();
    expect(fault).toHaveBeenCalledTimes(1);
    expect(await pinCount(f)).toBe(1);
    expect(await pending(f)).toMatchObject({ state: 'ready', manifest_digest: prepared.manifestDigest });
    expect((await events(f)).results.filter(row => row.stage === 'ready')).toHaveLength(1);
    expect(await f.prepare()).toEqual(prepared);
  } finally { fault.mockRestore(); }
});

it('rolls back a zero-row READY update when the local owner changes after verification', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  const fault = vi.spyOn(f.db, 'batch').mockImplementationOnce(async statements => {
    await f.db.prepare("UPDATE routing_job_owners SET fence = 'detached-writer'").run();
    return batch(statements);
  });
  try {
    await expect(f.prepare()).rejects.toThrow();
    expect(fault).toHaveBeenCalledTimes(1);
    expect(await pending(f)).toMatchObject({ manifest: null, manifest_digest: null });
    expect(await pinCount(f)).toBe(0);
    expect((await events(f)).results.map(row => row.stage)).not.toContain('ready');
    expect(f.getCheckpoint()).not.toBeNull();
  } finally { fault.mockRestore(); }
});

it('retires a held pre-pin intake under separate evidence and admits one scoped replacement', async () => {
  const f = await fixture();
  await stopPin(f);
  await f.supersede();
  const before = await pending(f);
  const journal = f.getCheckpoint()!;
  const originals = f.intake as IntakeDependencies;
  const old = await originals.lookup(f.setup.company, f.setup.job);
  if (old.kind !== 'approved') throw new Error('Missing original fixture approval');
  const observed = await originals.readSource(old.binding);
  const replacement = structuredClone(f.setup);
  replacement.job = 'fixture-sponsored-replacement';
  replacement.ready.id = 'fixture-replacement-ready';
  replacement.destination.archiveParent = 'fixture-replacement-archive';
  const submission = { ...observed.submission, jobId: replacement.job };
  replacement.editorialRevision = canonicalEditorialRevision(submission);
  const binding = { ...old.binding, job: replacement.job, sourceRevision: replacement.editorialRevision,
    reference: 'separately-approved-replacement',
    location: { ...observed.location, ready: replacement.ready,
      archive: { ...observed.location.archive, id: replacement.destination.archiveParent } },
  };
  const intake: IntakeDependencies = {
    lookup: (company, job) => company === replacement.company && job === replacement.job
      ? Promise.resolve({ kind: 'approved', binding }) : originals.lookup(company, job),
    readSource: grant => grant.job === replacement.job
      ? Promise.resolve({ ...observed, submission, location: binding.location }) : originals.readSource(grant),
  };
  let settled = false;
  const routing = new RoutePackages(f.db, f.policies, intake, {
    mode: async setup => isDeepStrictEqual(setup, f.setup) || isDeepStrictEqual(setup, replacement) ? 'route-aware-v2' : null,
    authorize: async request => request.phase !== 'retire' || settled && request.disposition?.reference === 'retire-approval',
  });
  const disposition = { reference: 'retire-approval', reason: 'Superseded before pin',
    stoppedWriterEvidence: 'owner confirmed stopped', settledEffectsEvidence: 'no unsettled writes',
    journalDigest: await sha256(journal.manifest) };
  await expect(routing.retire(f.setup, replacement, disposition, async () => {})).rejects.toThrow('authority denied');
  expect(await pending(f)).toEqual(before);
  settled = true;
  await routing.retire(f.setup, replacement, disposition, async () => {});
  await expect(f.prepare()).rejects.toThrow('terminal');
  await expect(routing.retire(f.setup, replacement, disposition, async () => {})).rejects.toThrow();
  expect(f.getCheckpoint()).toEqual(journal);
  expect(await pinCount(f)).toBe(0);
  const seeded = await routing.withPreparation(replacement, async () => {}, async run => {
    const destination = { site: replacement.destination.wpOrigin, endpoint: replacement.destination.wpEndpoint,
      category: run.route.decision.child.termId };
    const contractDigest = await sha256(canonicalJson({
      version: 2, inputs: replacement.inputs, destination, routeDecisionDigest: run.route.decisionDigest,
    }));
    const snapshot = canonicalIntakeSnapshot(replacement.originals.map(({ id, name, sha256, etag }) => ({ id, name, sha256, etag })),
      replacement.featured, replacement.plannedPublishAt, contractDigest);
    return run.begin(await sha256(JSON.stringify(snapshot)), JSON.stringify({
      ...snapshot, route: run.route, admissionMode: 'route-aware-v2',
    }));
  });
  expect(seeded).toBe(true);
  expect((await f.db.prepare('SELECT state FROM local_article_journeys ORDER BY job_key').all()).results)
    .toEqual([{ state: 'retired' }, { state: 'received' }]);
  expect((await f.db.prepare('SELECT replacement_key FROM routing_job_replacements').all()).results)
    .toEqual([{ replacement_key: 'package:fictional-sponsor-01:fixture-sponsored-replacement' }]);
});

it('rechecks policy between preparation upload session and byte transfer', async () => {
  const f = await fixture();
  let sessions = 0;
  f.hooks.afterUploadSession = async () => {
    sessions++;
    await f.revoke();
  };
  await expect(f.prepare()).rejects.toThrow();
  expect(sessions).toBe(1);
  expect(f.readyBytes.size).toBe(0);
  expect(f.getCheckpoint()).toBeNull();
  expect(await pinCount(f)).toBe(0);
});

it('rechecks the pinned parent before attaching an in-flight media upload', async () => {
  const f = await fixture();
  await f.prepare();
  let uploads = 0;
  f.hooks.afterMediaUpload = async () => {
    uploads++;
    f.setTaxonomyDrift('parent-identity');
  };
  const result = (await f.dispatch())[0];
  expect(result.status === 'rejected' || result.value.outcome === 'held').toBe(true);
  expect(uploads).toBe(1);
  expect(f.effects()).toEqual({ ...zeroEffects, draft: 1 });
  expect(f.providerState().draft?.attachmentId).toBeNull();
});

it('holds an unexplained terminal category change with no writes', async () => {
  const f = await fixture();
  await f.prepare();
  await f.dispatch();
  f.editorChangesCategories([2200], false);
  const before = await events(f);
  await expect(f.dispatch()).rejects.toThrow('authorized editorial reconciliation');
  expect((await events(f)).results).toEqual(before.results);
  expect(f.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });
});

it('protects immutable pin fields and rejects conflicting stored pin evidence before effects', async () => {
  const f = await fixture();
  await f.prepare();
  const change = "UPDATE routing_job_pins SET source_revision = 'different-source'";
  await expect(f.db.prepare(change).run()).rejects.toThrow('immutable');
  // Simulate out-of-band corruption in this disposable database.
  await f.db.prepare('DROP TRIGGER routing_pin_no_update').run();
  await f.db.prepare(change).run();
  await expect(f.dispatch()).rejects.toThrow('Pin does not match intake and manifest');
  expect(f.effects()).toEqual(zeroEffects);
});
