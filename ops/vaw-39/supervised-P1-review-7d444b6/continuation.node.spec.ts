/* Copy beside continuation.mjs into test/support on an isolated certified checkout. */
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import * as session from '../../src/dispatch-session';
import * as dispatch from '../../src/ready-dispatch';
import { createPinnedRouteFixture } from './pinned-route-fixture';
import { continueHeldDispatch } from './continuation.mjs';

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
  const observed = async () => {
    const data = await first.provider.inspect!();
    const route = await first.provider.inspectRoute!();
    const [draft] = route.matches;
    return { postId: data.draft?.postId, attachmentId: data.draft?.attachmentId,
      status: draft?.status, categoryIds: draft?.categoryIds, contentVerified: draft?.contentVerified,
      mediaVerified: draft?.mediaVerified, notificationCount: data.notification.count,
      promotion: data.draft?.promotionVerified ? 'VERIFIED_PRESENT' : 'VERIFIED_ABSENT',
      notificationId: data.notification.messageId ?? null, archived: first.providerState().archived };
  };
  if (already === 'teams') await first.provider.writes.notify(...([null, null, first.setup.job + '.txt', 88201] as any));
  const facts = await observed();
  let time = prior.expiresAt + 1;
  const decision = { databaseId: first.setup.databaseId, sourceSha: prior.sourceSha, key, peerKey,
    startsAt: time, expiresAt: time + 1200000, attemptId: 'fixture-continuation', priorAttemptId: prior.id,
    lockDigest, snapshotDigest: dispatch.dispatchRecoverySnapshotDigest(original),
    peerSnapshotDigest: dispatch.dispatchRecoverySnapshotDigest(untouched), manifestDigest: original.journey!.manifest_digest,
    postId: 88201, attachmentId: 88202, observed: facts,
    effects: [...(facts.promotion === 'VERIFIED_ABSENT' ? ['promotion'] : []), ...(facts.notificationId ? [] : ['teams']), 'archive'],
  };
  const approved = structuredClone(decision);
  const opts = { directory, key, peerKey, decision, observe: observed, assertDecision: async (candidate: unknown) => {
    expect(candidate).toEqual(approved);
  }};
  const run = async (configure = (dependencies: any) => dependencies) => {
    intercept.run = (core, _bytes, _attempt, dependencies) =>
      continueHeldDispatch({ ...core, ...session }, configure({ ...dependencies, now: () => time }), opts);
    try { return await first.dispatch(); } finally { intercept.run = undefined; }
  };
  return { first, peer, original, untouched, opts, directory, lock, run, read, key, peerKey,
    expire: () => { time = decision.expiresAt; } };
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
  if (cause === 'snapshot') f.opts.decision.snapshotDigest = 'changed';
  if (cause === 'lock') f.opts.decision.lockDigest = 'wrong';
  if (cause === 'expired') f.expire();
  if (cause === 'ambiguous CTA') f.opts.observe = async () => ({ ...f.opts.decision.observed, promotion: 'UNKNOWN' });
  if (cause === 'conflicting CTA') f.opts.observe = async () => ({ ...f.opts.decision.observed, promotion: 'CONFLICTING' });
  if (cause === 'authority') f.opts.assertDecision = async () => { throw Error('Owner withdrawn'); };
  // Model a newly issued but wrong snapshot or lock pin. All other cases use the original grant.
  if (cause === 'snapshot' || cause === 'lock') {
    const pinned = structuredClone(f.opts.decision);
    f.opts.assertDecision = async value => { expect(value).toEqual(pinned); };
  }
  await expect(f.run()).rejects.toThrow();
  expect(await readdir(f.directory)).toContain(f.lock);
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
  await expect(f.run(deps => cause !== 'changed RAW' ? deps : {
    ...deps, bind: async (...args: any[]) => {
      const provider = await deps.bind(...args);
      return { ...provider, read: async (id: string, size: number) => id === f.first.setup.originals[0].id ?
        new Uint8Array([99]) : provider.read(id, size) };
    },
  })).rejects.toThrow();
  expect(f.first.effects()).toEqual({ draft: 1, media: 1, promotion: 0, teams: 0, archive: 0 });
});
