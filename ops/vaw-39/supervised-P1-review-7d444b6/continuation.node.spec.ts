/* Copy beside continuation.mjs into test/support on an isolated certified checkout. */
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import * as session from '../../src/dispatch-session';
import * as dispatch from '../../src/ready-dispatch';
import { createPinnedRouteFixture } from './pinned-route-fixture';
import { assertRecoveryAttempt, runRecovery } from './recovery-caller.mjs';
import { classifyPromotion, readRecoveryGrant } from './recovery-grant.mjs';

vi.setConfig({ testTimeout: 30000 });

const intercept = vi.hoisted(() => ({ run: undefined as undefined | ((...args: any[]) => any) }));
vi.mock('../../src/ready-dispatch', async original => {
  const core = await original<typeof import('../../src/ready-dispatch')>();
  return { ...core, dispatchReadyPair: (...args: Parameters<typeof core.dispatchReadyPair>) =>
    intercept.run ? intercept.run(core, ...args) : core.dispatchReadyPair(...args) };
});
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  intercept.run = undefined;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

async function arrange(already: 'none' | 'promotion' | 'teams' = 'none') {
  const first = await createPinnedRouteFixture({ slot: 'first' });
  cleanups.push(first.close);
  const peer = await createPinnedRouteFixture({ slot: 'second', db: first.db, initializePolicy: false });
  await first.prepare();
  await peer.prepare();
  first.hooks.beforeProviderMutation = effect => { if (effect === 'promotion' && already === 'none') throw Error('Fixture stop before CTA'); };
  first.hooks.afterProviderMutation = effect => { if (effect === (already === 'teams' ? 'promotion' : already)) throw Error('Fixture response lost'); };
  await first.dispatch();
  first.hooks.beforeProviderMutation = undefined;
  first.hooks.afterProviderMutation = undefined;
  const key = `package:${first.setup.company}:${first.setup.job}`;
  const peerKey = `package:${peer.setup.company}:${peer.setup.job}`;
  const read = (selected: string) => dispatch.readDispatchRecoverySnapshot(first.db, selected);
  const original = await read(key), untouched = await read(peerKey);
  expect(original.job).toMatchObject({ wp_post_id: 88201, wp_attachment_id: 88202, media_status: 'attached' });
  const prior = JSON.parse(original.claim!).attempt;
  const directory = await mkdtemp(join(tmpdir(), 'vaw39-offline-continuation-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const bundle = join(directory, 'session.cjs');
  await build({ entryPoints: ['src/dispatch-session.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' });
  const child = spawnSync(process.execPath, ['-e',
    `require(process.argv[1]).withDispatchOwnership({directory:process.argv[2],databaseId:process.argv[3],keys:[process.argv[4]],assertAuthority:async()=>{}},async()=>{throw Error('fixture stop')}).catch(()=>process.exit(23))`,
    bundle, directory, first.setup.databaseId, key], { env: {} });
  expect(child.status).toBe(23);
  const lock = (await readdir(directory)).find(x => x.endsWith('.lock'))!;
  const lockDigest = sha(await readFile(join(directory, lock)));
  // Model the explicit response of a synthetic ACF presence probe. A false
  // promotionVerified field on the draft is never used to infer absence.
  let probe: any = already === 'none' ? { present: false, verified: false } : { present: true, verified: true };
  let rawChanged = false;
  const originalReady = await first.provider.files(first.setup.ready.id);
  const observed = async () => {
    if (rawChanged) throw Error('RECOVERY_FIXTURE_RAW_DRIFT');
    expect(await first.provider.files(first.setup.ready.id)).toEqual(originalReady);
    expect((await first.provider.inspectRouteMedia({
      site: (await first.provider.inspectRoute!()).site, packageKey: key,
      manifestDigest: original.journey!.manifest_digest, postId: 88201,
      sourceId: first.setup.originals[1].id, sourceETag: first.setup.originals[1].etag,
      sha256: first.setup.originals[1].sha256,
    })).matches).toHaveLength(1);

    const data = await first.provider.inspect!();
    const route = await first.provider.inspectRoute!();
    const [draft] = route.matches;
    return { postId: data.draft?.postId, attachmentId: data.draft?.attachmentId,
      status: draft?.status, categoryIds: draft?.categoryIds, contentVerified: draft?.contentVerified,
      mediaVerified: draft?.mediaVerified, notificationCount: data.notification.count,
      promotion: classifyPromotion(probe),
      notificationId: data.notification.messageId ?? null, archived: first.providerState().archived };
  };
  if (already === 'teams') await first.provider.writes.notify(...([null, null, first.setup.job + '.txt', 88201] as any));
  const facts = await observed();
  let time = Math.max(prior.expiresAt, Date.parse(original.job?.retry_after ?? "") || 0) + 1;
  const decision = { databaseId: first.setup.databaseId, sourceSha: prior.sourceSha, key, peerKey,
    startsAt: time, expiresAt: time + 1200000, attemptId: 'fixture-continuation', priorAttemptId: prior.id,
    lockDigest, snapshotDigest: dispatch.dispatchRecoverySnapshotDigest(original),
    peerSnapshotDigest: dispatch.dispatchRecoverySnapshotDigest(untouched), manifestDigest: original.journey!.manifest_digest,
    postId: 88201, attachmentId: 88202, observed: facts,
    effects: [...(facts.promotion === 'VERIFIED_ABSENT' ? ['promotion'] : []), ...(facts.notificationId ? [] : ['teams']), 'archive'],
  };
  const { startsAt, expiresAt, attemptId, ...baseSubject } = decision;
  const lockBytes = await readFile(join(directory, lock));
  const writer = JSON.parse(lockBytes.toString());
  const grant = {
    kind: 'supervised-recovery-v1', admission: { allocation: {}, targets: {}, recipient: {}, tools: {nodeDigest:'a'.repeat(64),wranglerDigest:'b'.repeat(64)} }, startup: {envDigest:'e'.repeat(64),caDigest:'c'.repeat(64),caPath:'/offline/cert.pem'}, osOperator: { uid: 1000, username: 'fixture-operator' }, writerSettled: true, attemptId, startsAt, expiresAt,
    operator: prior.operator,
    owner: { actor: 'fixture-owner', approvedAt: new Date(startsAt - 1).toISOString(),
      reference: 'https://app.plane.so/symphony-development/browse/VAW-39#comment-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' },
    subject: { ...baseSubject, claimDigest: sha(original.claim!), sourceTree: 'a'.repeat(40),
      writerPid: writer.pid, writerIdentityDigest: sha(writer.processIdentity),
      ...Object.fromEntries(['privateSourceDigest', 'originalApprovalDigest', 'journalDigest', 'peerJournalDigest',
        'policyDigest', 'routeDigest', 'initialPassDigest', 'finalPassDigest', 'destinationsDigest',
        'providerEvidenceDigest'].map(name => [name, sha(name)])),
    },
  };
  const expected = { operator: prior.operator, ownerActor: 'fixture-owner', ownerReference: grant.owner.reference,
    subject: { databaseId: first.setup.databaseId, sourceSha: prior.sourceSha, key, peerKey } };
  const pin = { path: join(directory, 'grant.json'), digest: '' };
  const issue = async () => {
    const bytes = JSON.stringify(grant);
    await writeFile(pin.path, bytes, { mode: 0o600 });
    pin.digest = sha(bytes);
  };
  await issue();
  const opts = { observe: observed, assertBaseline: async () => {} };
  const run = async (configure = (dependencies: any) => dependencies, transform = (core: any) => core) => {
    const claimApproval = JSON.parse(original.claim!).approval;
    intercept.run = (core, _bytes, _attempt, dependencies) => runRecovery(pin, {
      core: transform({ ...core, ...session }), expected, now: () => time,
      assertBaseline: opts.assertBaseline,
      compose: async (loaded: typeof grant) => ({
        dependencies: configure({ ...dependencies, originalApproval: claimApproval, now: () => time,
          async verifyAuthority(bytes: string, attempt: any, selected?: string, effect?: string) {
            assertRecoveryAttempt(loaded, claimApproval, bytes, attempt, selected, effect);
            await dependencies.verifyAuthority(bytes, attempt, selected, effect);
          } }),
        directory, observe: opts.observe, close: async () => {},
      }),
    });
    try { return await first.dispatch(); } finally { intercept.run = undefined; }
  };
  return { first, peer, original, untouched, opts, directory, lock, lockBytes, pin, grant, issue, expected, run, read, key, peerKey,
    advance: (ms: number) => { time += ms; }, now: () => time, changeProbe: (value: any) => { probe = value; }, changeRaw: () => { rawChanged = true; },
    expire: () => { time = grant.expiresAt; } };
}

it.each(['none', 'promotion', 'teams'] as const)('recovers media_complete with %s already applied and replays without effects', async already => {
  const f = await arrange(already);
  expect(f.original.job?.status).toBe('media_complete');
  expect(await f.run()).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });
  expect((await f.read(f.key)).journey?.state).toBe('awaiting_editor');
  expect(await f.read(f.peerKey)).toEqual(f.untouched);
  expect(await f.first.dispatch()).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });
});

it.each(['snapshot', 'lock', 'expired', 'ambiguous CTA', 'conflicting CTA', 'authority'] as const)('holds without releasing ownership when %s changes', async cause => {
  const f = await arrange();
  if (cause === 'snapshot') f.grant.subject.snapshotDigest = '1'.repeat(64);
  if (cause === 'lock') f.grant.subject.lockDigest = '2'.repeat(64);
  if (cause === 'expired') f.expire();
  if (cause === 'ambiguous CTA') f.changeProbe({ verified: false });
  if (cause === 'conflicting CTA') f.changeProbe({ present: true, verified: false });
  if (cause === 'authority') f.opts.assertBaseline = async () => { throw Error('Owner withdrawn'); };
  if (cause === 'snapshot' || cause === 'lock') await f.issue();
  await expect(f.run()).rejects.toThrow();
  expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(f.original);
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 0, teams: 0, archive: 0 });
});

it('holds the new owner if interrupted after the CTA write, preserving all observed effects', async () => {
  const f = await arrange();
  f.first.hooks.afterProviderMutation = effect => { if (effect === 'promotion') throw Error('Fixture interruption'); };
  await expect(f.run()).rejects.toThrow('CONTINUATION_HELD');
  expect(await readdir(f.directory)).toContain(f.lock);
  expect((await f.read(f.key)).journey?.state).toBe('ready');
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 0, archive: 0 });
  expect(await f.read(f.peerKey)).toEqual(f.untouched);
});

it.each(['wrong category', 'changed prepared bytes', 'changed RAW', 'duplicate media'] as const)('fails before provider mutation on %s', async cause => {
  const f = await arrange();
  if (cause === 'wrong category') f.first.editorChangesCategories([99999], false);
  if (cause === 'changed prepared bytes') f.first.readyBytes.set('manifest.json', new Uint8Array([99]));
  if (cause === 'duplicate media') f.first.addMatchingMedia();
  if (cause === 'changed RAW') f.changeRaw();
  await expect(f.run()).rejects.toThrow();
  expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(f.original);
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 0, teams: 0, archive: 0 });
});

it.each(['digest', 'permissions', 'symlink', 'STOP', 'withdrawn', 'future window', 'scope', 'missing'] as const)
('denies an unsafe ordinary grant (%s) before touching the old lock', async cause => {
  const f = await arrange();
  if (cause === 'digest') f.pin.digest = '0'.repeat(64);
  if (cause === 'permissions') await chmod(f.pin.path, 0o644);
  if (cause === 'symlink') {
    await writeFile(join(f.directory, 'other'), JSON.stringify(f.grant), { mode: 0o600 });
    await rm(f.pin.path);
    await symlink(join(f.directory, 'other'), f.pin.path);
  }
  if (cause === 'STOP' || cause === 'withdrawn') await writeFile(join(f.directory, cause === 'STOP' ? cause : 'WITHDRAWN'), '', { mode: 0o600 });
  if (cause === 'future window') { f.grant.startsAt++; f.grant.expiresAt++; await f.issue(); }
  if (cause === 'scope') { f.grant.subject.databaseId = 'other'; await f.issue(); }
  if (cause === 'missing') await rm(f.pin.path);
  await expect(f.run()).rejects.toThrow();
  expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(f.original);
});

it('rechecks STOP before release after readback', async () => {
  const f = await arrange();
  const observe = f.opts.observe;
  f.opts.observe = async () => {
    const facts = await observe();
    await writeFile(join(f.directory, 'STOP'), '', { mode: 0o600 });
    return facts;
  };
  await expect(f.run()).rejects.toThrow('RECOVERY_STOPPED');
  expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(f.original);
});

it('enforces exact recovery attempt and effect subset independently of the old attempt', async () => {
  const f = await arrange();
  const grant = await readRecoveryGrant(f.pin, f.expected, f.now);
  const original = JSON.parse(f.original.claim!);
  const attempt = { ...original.attempt, id: grant.attemptId, validFrom: grant.startsAt,
    expiresAt: grant.expiresAt, effects: grant.subject.effects };
  expect(() => assertRecoveryAttempt(grant, original.approval, original.approval, attempt, f.key, 'archive')).not.toThrow();
  expect(() => assertRecoveryAttempt(grant, original.approval, original.approval, original.attempt, f.key)).toThrow('RECOVERY_ATTEMPT_SCOPE');
  expect(() => assertRecoveryAttempt(grant, original.approval, original.approval, attempt, f.key, 'media')).toThrow('RECOVERY_ATTEMPT_SCOPE');
});

it.each(['peer drift', 'unknown Teams'])('holds %s before releasing the old lock', async cause => {
  const f = await arrange();
  if (cause === 'peer drift') await f.first.db.prepare("UPDATE local_article_journeys SET state = 'needs_attention' WHERE job_key = ?").bind(f.peerKey).run();
  if (cause === 'unknown Teams') {
    await f.first.db.prepare("UPDATE article_jobs SET notification_status = 'unknown' WHERE file_id = ?").bind(f.key).run();
    f.grant.subject.snapshotDigest = dispatch.dispatchRecoverySnapshotDigest(await f.read(f.key));
    await f.issue();
  }
  const before = await f.read(f.key);
  await expect(f.run()).rejects.toThrow('CONTINUATION_CHECKPOINT_CHANGED');
  expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(before);
});

it('does not acquire a replacement lock after STOP lands at the release boundary', async () => {
  const f = await arrange();
  await expect(f.run(undefined, core => ({ ...core,
    async releaseStoppedDispatchOwner(options: any) {
      await core.releaseStoppedDispatchOwner(options);
      await writeFile(join(f.directory, 'STOP'), '', { mode: 0o600 });
    },
  }))).rejects.toThrow('RECOVERY_STOPPED');
  expect(await readdir(f.directory)).not.toContain(f.lock);
  expect(await f.read(f.key)).toEqual(f.original);
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 0, teams: 0, archive: 0 });
});

it('does not displace an owner that races into the release/acquire gap', async () => {
  const f = await arrange();
  let competing: Buffer | undefined;
  await expect(f.run(undefined, core => ({ ...core,
    async releaseStoppedDispatchOwner(options: any) {
      await core.releaseStoppedDispatchOwner(options);
      await expect(core.withDispatchOwnership({ ...options, keys: [f.key], assertAuthority: async () => {} }, async () => {
        competing = await readFile(join(f.directory, f.lock));
        throw Error('Synthetic competing writer held the lock');
      })).rejects.toThrow('Synthetic competing writer');
    },
  }))).rejects.toThrow();
  expect(competing).toBeDefined();
  expect(await readFile(join(f.directory, f.lock))).toEqual(competing);
  expect(competing).not.toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(f.original);
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 0, teams: 0, archive: 0 });
});

it('rejects a still-live writer without changing its lock or checkpoints', async () => {
  const f = await arrange();
  const path = join(f.directory, f.lock);
  const stat = await readFile('/proc/self/stat', 'utf8');
  const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const current = JSON.stringify({ ...JSON.parse(f.lockBytes.toString()), pid: process.pid,
    processIdentity: boot + ':' + stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] });
  await writeFile(path, current, { mode: 0o600 });
  f.grant.subject.lockDigest = sha(current);
  await f.issue();
  await expect(f.run()).rejects.toThrow('PREVIOUS_WRITER_STILL_RUNNING');
  expect(await readFile(path, 'utf8')).toBe(current);
  expect(await f.read(f.key)).toEqual(f.original);
});

it('rejects semantic D1 and original-claim conflicts even when the synthetic snapshot is repinned', async () => {
  const f = await arrange();
  const db = f.first.db;
  const originalClaim = JSON.parse(f.original.claim!);
  const claimEvent = f.original.events.find(x => x.stage === 'dispatch:claimed')!;
  const cases = [
    { apply: "UPDATE article_jobs SET promo_status='written' WHERE file_id=?", undo: "UPDATE article_jobs SET promo_status='pending' WHERE file_id=?" },
    { apply: "UPDATE article_jobs SET lease_until='2099-01-01' WHERE file_id=?", undo: "UPDATE article_jobs SET lease_until=NULL WHERE file_id=?" },
    { apply: "UPDATE article_jobs SET retry_after='2099-01-01' WHERE file_id=?", undo: "UPDATE article_jobs SET retry_after=NULL WHERE file_id=?" },
    { apply: "INSERT INTO processed_files VALUES (?,'etag','draft_created',88201,'2026-01-01')", undo: "DELETE FROM processed_files WHERE file_id=?" },
    { apply: "INSERT INTO local_article_events(job_key,stage,evidence) VALUES (?,'dispatch:notification_verified','{}')", undo: "DELETE FROM local_article_events WHERE job_key=? AND stage='dispatch:notification_verified'" },
    { apply: "INSERT INTO local_article_events(job_key,stage,evidence) VALUES (?,'dispatch:claimed','{}')", undo: "DELETE FROM local_article_events WHERE job_key=? AND stage='dispatch:claimed' AND evidence='{}'" },
  ];
  async function deny() {
    const snapshot = await f.read(f.key);
    f.grant.subject.snapshotDigest = dispatch.dispatchRecoverySnapshotDigest(snapshot);
    f.grant.subject.claimDigest = sha(snapshot.claim!);
    await f.issue();
    await expect(f.run()).rejects.toThrow();
    expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
    expect(await f.read(f.key)).toEqual(snapshot);
    expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 0, teams: 0, archive: 0 });
  }
  for (const { apply, undo } of cases) {
    await db.prepare(apply).bind(f.key).run();
    await deny();
    await db.prepare(undo).bind(f.key).run();
  }
  const changedEntry = JSON.parse(originalClaim.approval);
  changedEntry[0].rowDigest = '0'.repeat(64);
  const changedApproval = JSON.stringify(changedEntry);
  for (const claim of [
    { ...originalClaim, attempt: { ...originalClaim.attempt, operator: 'other operator' } },
    { ...originalClaim, approval: changedApproval, attempt: { ...originalClaim.attempt, approvalDigest: sha(changedApproval) } },
  ]) {
    await db.prepare('UPDATE local_article_events SET evidence=? WHERE sequence=?')
      .bind(JSON.stringify(claim), claimEvent.sequence).run();
    await deny();
  }
});

it('preserves the original lock if the peer changes during pre-release observations', async () => {
  const f = await arrange();
  const observe = f.opts.observe;
  f.opts.observe = async () => {
    const facts = await observe();
    await f.first.db.prepare("UPDATE local_article_journeys SET state='needs_attention' WHERE job_key=?").bind(f.peerKey).run();
    return facts;
  };
  await expect(f.run()).rejects.toThrow('CONTINUATION_CHECKPOINT_CHANGED');
  expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(f.original);
});

it('holds the new owner and blocks further writes if the peer changes after the CTA', async () => {
  const f = await arrange();
  f.first.hooks.afterProviderMutation = async effect => {
    if (effect === 'promotion') await f.first.db.prepare("UPDATE local_article_journeys SET state='needs_attention' WHERE job_key=?").bind(f.peerKey).run();
  };
  await expect(f.run()).rejects.toThrow();
  expect(await readFile(join(f.directory, f.lock))).not.toEqual(f.lockBytes);
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 0, archive: 0 });
});

it('retains the exact stopped lock if reconciliation consumes the release reserve', async () => {
  const f = await arrange();
  const observe = f.opts.observe;
  let reads = 0;
  f.opts.observe = async () => {
    if (++reads === 2) f.advance(6 * 60 * 1000);
    return observe();
  };
  await expect(f.run()).rejects.toThrow('CONTINUATION_RELEASE_BUDGET');
  expect(await readFile(join(f.directory, f.lock))).toEqual(f.lockBytes);
  expect(await f.read(f.key)).toEqual(f.original);
});
