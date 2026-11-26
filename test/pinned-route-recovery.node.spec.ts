import { afterEach, expect, it, vi } from 'vitest';
import { readDispatchRecoverySnapshot, type DispatchRecoveryPlan } from '../src/ready-dispatch';
import type { ProducerDependencies } from '../src/trusted-ready';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';

vi.setConfig({ testTimeout: 30_000 });

type Fixture = Awaited<ReturnType<typeof createPinnedRouteFixture>>;
const open: Fixture[] = [];
async function fixture() {
  const f = await createPinnedRouteFixture();
  open.push(f);
  return f;
}
afterEach(async () => { await Promise.all(open.splice(0).map(f => f.close())); });

const key = 'package:fictional-sponsor-01:fixture-sponsored-001';
const snapshot = (f: Fixture) => readDispatchRecoverySnapshot(f.db, key);
const pin = (f: Fixture) => f.db.prepare('SELECT * FROM routing_job_pins WHERE job_key = ?').bind(key).first();
const policyState = (f: Fixture) => f.db.prepare("SELECT state FROM routing_policy_versions WHERE revision = 'revision-1'").first('state');
const complete = { draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 };
const draftOnly = { draft: 1, media: 0, promotion: 0, teams: 0, archive: 0 };

function withdrawDuringTaxonomy(f: Fixture, phase: Parameters<NonNullable<Fixture['hooks']['onTaxonomyRead']>>[0]) {
  f.hooks.onTaxonomyRead = actual => { if (actual === phase) f.withdrawPolicyApproval(); };
}

function recovery(f: Fixture, decision: Partial<DispatchRecoveryPlan> = {}, assertRecoveryOwner = async () => {}) {
  return {
    recover: async (): Promise<DispatchRecoveryPlan> => ({
      recoveryAttemptId: 'fixture-recovery', observedPostId: f.providerState().draft?.postId,
      remainingEffects: ['media', 'promotion', 'teams', 'archive'], ...decision,
    }),
    assertRecoveryOwner,
  };
}

it('denies first pin when independent policy approval is withdrawn during final taxonomy', async () => {
  const f = await fixture();
  const exclusive = f.producer.exclusive;
  f.producer.exclusive = <T>(jobKey: string, work: Parameters<ProducerDependencies['exclusive']>[1]) =>
    exclusive(jobKey, session => work({ ...session, record: async checkpoint => {
      await session.record(checkpoint);
      withdrawDuringTaxonomy(f, 'pin');
    } })) as Promise<T>;
  await expect(f.prepare()).rejects.toThrow('Policy activation authorization denied');
  expect(f.getCheckpoint()).not.toBeNull();
  expect(await policyState(f)).toBe('active');
  expect(await pin(f)).toBeNull();
  expect((await snapshot(f)).journey?.manifest).toBeNull();
  expect(f.readyBytes.has('READY')).toBe(false);
});

it.each(['manifest.json', 'READY'])('denies %s repair when historical policy approval is withdrawn during taxonomy', async name => {
  const f = await fixture();
  f.hooks.beforeReadyCreate = filename => { if (filename === name) throw new Error('Release interrupted'); };
  await expect(f.prepare()).rejects.toThrow('Release interrupted');
  const originalPin = await pin(f);
  await f.supersede();
  f.hooks.beforeReadyCreate = filename => { if (filename === name) withdrawDuringTaxonomy(f, 'release'); };
  await expect(f.prepare()).rejects.toThrow('Policy activation authorization denied');
  expect(f.readyBytes.has(name)).toBe(false);
  expect(f.readyBytes.has('READY')).toBe(false);
  expect(await pin(f)).toEqual(originalPin);
  expect(await policyState(f)).toBe('superseded');
});

it('denies the next provider request when historical policy approval is withdrawn during taxonomy', async () => {
  const f = await fixture();
  await f.prepare();
  await f.supersede();
  f.hooks.beforeProviderMutation = effect => { if (effect === 'draft') withdrawDuringTaxonomy(f, 'draft'); };
  expect(await f.dispatch()).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({ message: 'Policy activation authorization denied' }) }]);
  expect(await policyState(f)).toBe('superseded');
  expect(f.effects().draft).toBe(0);
});

it('holds handoff when policy approval is withdrawn during final taxonomy', async () => {
  const f = await fixture();
  await f.prepare();
  withdrawDuringTaxonomy(f, 'handoff');
  expect(await f.dispatch()).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({ message: 'Policy activation authorization denied' }) }]);
  expect(await policyState(f)).toBe('active');
  expect((await snapshot(f)).journey?.state).toBe('ready');
  expect(f.effects()).toEqual(complete);
});

it('rejects expiry during dispatch preflight before claiming work', async () => {
  const f = await fixture();
  await f.prepare();
  let reads = 0;
  f.hooks.onTaxonomyRead = phase => { if (phase === 'dispatch' && ++reads === 2) f.expireAttempt(); };
  expect(await f.dispatch()).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({ message: 'Execution approval is invalid or expired' }) }]);
  expect((await snapshot(f)).claim).toBeNull();
  expect(f.effects().draft).toBe(0);
});

it('rejects expiry in the final recovery guard before changing any operational checkpoints', async () => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = effect => { if (effect === 'draft') throw new Error('Lost draft response'); };
  await f.dispatch();
  f.hooks.afterProviderMutation = undefined;
  let checks = 0;
  const before = await snapshot(f);
  expect(await f.dispatch(recovery(f, {}, async () => { if (++checks === 2) f.expireAttempt(); })))
    .toMatchObject([{ status: 'rejected', reason: expect.objectContaining({ message: 'Execution approval is invalid or expired' }) }]);
  expect(checks).toBe(2);
  expect(await snapshot(f)).toEqual(before);
  expect(f.effects()).toEqual(draftOnly);
});

it.each(['archive response', 'handoff taxonomy'])('preserves an already moved folder when expiry occurs at %s', async boundary => {
  const f = await fixture();
  await f.prepare();
  if (boundary === 'archive response') f.hooks.afterProviderMutation = effect => { if (effect === 'archive') f.expireAttempt(); };
  else f.hooks.onTaxonomyRead = phase => { if (phase === 'handoff') f.expireAttempt(); };
  expect(await f.dispatch()).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({ message: 'Execution approval is invalid or expired' }) }]);
  const before = await snapshot(f);
  expect(before.journey?.state).toBe('ready');
  expect(before.job?.status).toBe('archived');
  expect(before.events.some(e => e.stage === 'awaiting_editor')).toBe(false);
  expect(f.effects()).toEqual(complete);

  expect(await f.dispatch(recovery(f, { archived: true, observedAttachmentId: f.providerState().draft?.attachmentId ?? undefined,
    promotionVerified: true, notificationMessageId: 'fixture-card-001', remainingEffects: [] })))
    .toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
  const after = await snapshot(f);
  expect(after.journey).toEqual(before.journey);
  expect(after.job).toEqual(before.job);
  expect(after.events.at(-1)?.stage).toBe('dispatch:reconciled_hold:fixture-recovery');
  expect(f.effects()).toEqual(complete);
});

it('allows read-only terminal replay after the original execution window expires', async () => {
  const f = await fixture();
  await f.prepare();
  const outcome = await f.dispatch();
  expect(outcome).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  const before = await snapshot(f);
  f.expireAttempt();
  expect(await f.dispatch()).toEqual(outcome);
  expect(await snapshot(f)).toEqual(before);
  expect(f.effects()).toEqual(complete);
});

async function interruptUpload(f: Fixture) {
  await f.prepare();
  f.hooks.afterMediaUpload = () => { throw new Error('Upload persisted; response unavailable'); };
  await f.dispatch();
  f.hooks.afterMediaUpload = undefined;
  expect(f.uploads()).toMatchObject([{ featured: false, parentPostId: null }]);
  expect(f.providerState().draft?.attachmentId).toBeNull();
  expect(f.effects()).toEqual(draftOnly);
}

it.each(['unattached', 'incomplete', 'duplicate', 'wrong scope'])('holds %s uploaded media before any operational recovery', async state => {
  const f = await fixture();
  await interruptUpload(f);
  if (state === 'incomplete') f.makeMediaInventoryIncomplete();
  if (state === 'duplicate') f.addMatchingMedia();
  if (state === 'wrong scope') {
    const inspect = f.provider.inspectRouteMedia;
    f.provider.inspectRouteMedia = async binding => {
      const inventory = await inspect(binding);
      return { ...inventory, binding: { ...inventory.binding, manifestDigest: '0'.repeat(64) } };
    };
  }
  const original = f.uploads();
  const before = await snapshot(f);
  await expect(f.dispatch(recovery(f))).rejects.toThrow('Definitive routed media recovery evidence required');
  expect(await snapshot(f)).toEqual(before);
  expect(f.uploads()).toEqual(original);
  expect(f.effects()).toEqual(draftOnly);
});

it('records exact unattached media evidence with separate read-only recovery even while the policy is active', async () => {
  const f = await fixture();
  await interruptUpload(f);
  const before = await snapshot(f);
  const asset = f.uploads()[0];
  expect(await f.dispatch(recovery(f, { readOnly: true, remainingEffects: [] })))
    .toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
  const after = await snapshot(f);
  expect(after.journey).toEqual(before.journey);
  expect(after.job).toEqual(before.job);
  expect(after.events.at(-1)?.stage).toBe('dispatch:reconciled_hold:fixture-recovery');
  expect(JSON.parse(after.events.at(-1)!.evidence).media).toMatchObject({ kind: 'unattached', assetId: asset.id,
    binding: { postId: f.providerState().draft?.postId, sourceId: asset.sourceId, sourceETag: asset.sourceETag, sha256: asset.sha256 } });
  expect(f.uploads()).toEqual([asset]);
  expect(f.effects()).toEqual(draftOnly);
});

it('attaches an exactly verified unattached asset only with its separate approval', async () => {
  const f = await fixture();
  await interruptUpload(f);
  const original = f.uploads()[0];
  expect(await f.dispatch(recovery(f, { attachExistingMediaId: original.id })))
    .toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  expect(f.uploads()).toEqual([{ ...original, parentPostId: f.providerState().draft?.postId, featured: true }]);
  expect(f.providerState().draft?.attachmentId).toBe(original.id);
  expect(f.effects()).toEqual(complete);
});

it('rejects changed media evidence between recovery approval and checkpoint repair', async () => {
  const f = await fixture();
  await interruptUpload(f);
  const before = await snapshot(f);
  const approval = recovery(f, { attachExistingMediaId: f.uploads()[0].id }, async () => { f.addMatchingMedia(); });
  expect(await f.dispatch(approval)).toMatchObject([{ status: 'rejected',
    reason: expect.objectContaining({ message: 'Recovery media read-back changed before checkpoint repair' }) }]);
  expect(await snapshot(f)).toEqual(before);
  expect(f.uploads()).toHaveLength(2);
  expect(f.effects()).toEqual(draftOnly);
});

it('permits one upload on authoritative scoped absence after a failed pre-upload attempt', async () => {
  const f = await fixture();
  await f.prepare();
  f.hooks.beforeProviderMutation = effect => { if (effect === 'media') throw new Error('Upload never dispatched'); };
  await f.dispatch();
  expect(f.uploads()).toEqual([]);
  expect(f.effects()).toEqual(draftOnly);
  f.hooks.beforeProviderMutation = undefined;
  expect(await f.dispatch(recovery(f))).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  expect(f.uploads()).toHaveLength(1);
  expect(f.effects()).toEqual(complete);
});

it.each(['matching asset', 'incomplete inventory'])('blocks a recovered upload when %s appears just before the final guard', async change => {
  const f = await fixture();
  await f.prepare();
  f.hooks.beforeProviderMutation = effect => { if (effect === 'media') throw new Error('Upload never dispatched'); };
  await f.dispatch();
  expect(f.uploads()).toEqual([]);
  let existing: ReturnType<Fixture['uploads']> | undefined;
  f.hooks.beforeProviderMutation = async effect => {
    if (effect !== 'media' || existing) return;
    expect((await snapshot(f)).events.some(event => event.stage === 'dispatch:recovered')).toBe(true);
    if (change === 'matching asset') f.addMatchingMedia();
    else f.makeMediaInventoryIncomplete();
    existing = f.uploads();
  };
  const outcome = await f.dispatch(recovery(f));
  expect(existing).toHaveLength(change === 'matching asset' ? 1 : 0);
  expect(f.uploads()).toEqual(existing);
  expect(outcome).toMatchObject([{ status: 'rejected' }]);
  const after = await snapshot(f);
  expect(after.events.some(event => event.stage === 'import:media_complete' &&
    JSON.parse(event.evidence).error?.includes('Definitive routed media absence required before upload'))).toBe(true);
  expect(f.providerState().draft?.attachmentId).toBeNull();
  expect(f.effects()).toEqual(draftOnly);
  expect(after.journey?.state).toBe('ready');
});

it.each(['existing', 'newly uploaded'])('blocks ambiguous %s media at the final attachment guard', async path => {
  const f = await fixture();
  let dispatch: () => ReturnType<Fixture['dispatch']>;
  if (path === 'existing') {
    await interruptUpload(f);
    const attachExistingMediaId = f.uploads()[0].id;
    dispatch = () => f.dispatch(recovery(f, { attachExistingMediaId }));
  } else {
    await f.prepare();
    dispatch = () => f.dispatch();
  }
  f.hooks.beforeMediaAttachment = () => { f.addMatchingMedia(); };
  expect(await dispatch()).toMatchObject([{ status: 'rejected' }]);
  const reason = path === 'existing' ? 'Approved existing media identity changed before attachment' :
    'Newly uploaded media identity changed before attachment';
  expect((await snapshot(f)).events.some(event => event.stage === 'import:media_complete' &&
    JSON.parse(event.evidence).error?.includes(reason))).toBe(true);
  expect(f.uploads()).toMatchObject([{ featured: false, parentPostId: null }, { featured: false, parentPostId: null }]);
  expect(f.providerState().draft?.attachmentId).toBeNull();
  expect(f.effects()).toEqual(draftOnly);
});

it('requires the stopped-writer grant again at the recovered media request', async () => {
  const f = await fixture();
  await f.prepare();
  f.hooks.beforeProviderMutation = effect => { if (effect === 'media') throw new Error('Upload never dispatched'); };
  await f.dispatch();
  let ownerCurrent = true;
  f.hooks.beforeProviderMutation = effect => { if (effect === 'media') ownerCurrent = false; };
  expect(await f.dispatch(recovery(f, {}, async () => {
    if (!ownerCurrent) throw new Error('Recovery ownership withdrawn');
  }))).toMatchObject([{ status: 'rejected' }]);
  expect(f.uploads()).toEqual([]);
  expect(f.effects()).toEqual(draftOnly);
  expect((await snapshot(f)).journey?.state).toBe('ready');
});

it.each(['revoked', 'superseded'])('checks exact pin and %s policy inside the workerd recovery transaction', async state => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = effect => { if (effect === 'media') throw new Error('Lost attachment response'); };
  await f.dispatch();
  f.hooks.afterProviderMutation = undefined;
  const original = await snapshot(f);
  const originalPin = await pin(f);
  const decision = { observedAttachmentId: f.providerState().draft?.attachmentId ?? undefined,
    remainingEffects: ['promotion', 'teams', 'archive'] as const };
  if (state === 'superseded') {
    await f.supersede();
    expect(await f.dispatch(recovery(f, { ...decision, remainingEffects: [...decision.remainingEffects] })))
      .toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
    expect(await pin(f)).toEqual(originalPin);
    expect(f.uploads()).toHaveLength(1);
    expect(f.effects()).toEqual(complete);
    return;
  }
  const batch = f.db.batch.bind(f.db);
  const fault = vi.spyOn(f.db, 'batch').mockImplementationOnce(async statements => {
    await f.revoke();
    return batch(statements);
  });
  try {
    expect(await f.dispatch(recovery(f, { ...decision, remainingEffects: [...decision.remainingEffects] })))
      .toMatchObject([{ status: 'rejected' }]);
    expect(fault).toHaveBeenCalledTimes(1);
    expect(await policyState(f)).toBe('revoked');
    expect(await snapshot(f)).toEqual(original);
    expect(await pin(f)).toEqual(originalPin);
    expect(await f.dispatch(recovery(f, { ...decision, remainingEffects: [] })))
      .toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
    const reconciled = await snapshot(f);
    expect(reconciled.events.at(-1)?.stage).toBe('dispatch:reconciled_hold:fixture-recovery');
    expect(reconciled.events.some(e => e.stage === 'dispatch:recovered')).toBe(false);
    expect(reconciled.job).toEqual(original.job);
    expect(f.effects()).toEqual({ ...draftOnly, media: 1 });
  } finally { fault.mockRestore(); }
});

it('rejects a changed pin at the atomic recovery compare-and-swap', async () => {
  const f = await fixture();
  await f.prepare();
  f.hooks.afterProviderMutation = effect => { if (effect === 'draft') throw new Error('Lost draft response'); };
  await f.dispatch();
  f.hooks.afterProviderMutation = undefined;
  const before = await snapshot(f);
  const batch = f.db.batch.bind(f.db);
  const fault = vi.spyOn(f.db, 'batch').mockImplementationOnce(async statements => {
    // Simulate out-of-band corruption in this disposable database.
    await f.db.prepare('DROP TRIGGER routing_pin_no_update').run();
    await f.db.prepare('UPDATE routing_job_pins SET decision_digest = ? WHERE job_key = ?').bind('0'.repeat(64), key).run();
    return batch(statements);
  });
  try {
    expect(await f.dispatch(recovery(f))).toMatchObject([{ status: 'rejected' }]);
    expect(fault).toHaveBeenCalledTimes(1);
    expect(await policyState(f)).toBe('active');
    expect(await snapshot(f)).toEqual(before);
    expect(f.effects()).toEqual(draftOnly);
  } finally { fault.mockRestore(); }
});
