import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readDispatchRecoverySnapshot, dispatchRecoverySnapshotDigest, type Entry } from '../src/ready-dispatch';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { openLocalDatabase } from '../src/external-e2e-database';
import { composeTrustedReady } from '../src/trusted-ready-provider';
import type { ReadySetup } from '../src/trusted-ready';
import { parseAdvertorial } from '../src/article-content';
import type { DispatchCompositionOptions } from '../src/dispatch-provider';
import { cleanup, hash, signed, json, temp, setupFor, world, preparedPair, providerTransports, composition,
  type World, type ReadyFile, type WordPressState, payload } from './support/two-company-fixture';

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it('composes signed READY evidence into two verified staging drafts and archives the same folders', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const dispatch = built.create();
  const first = await dispatch.run();
  expect(first.map(result => result.status === 'rejected' ? String(result.reason) : result.value.outcome)).toEqual(['archived', 'archived']);
  expect(first.every(result => result.status === 'fulfilled' && result.value.outcome === 'archived')).toBe(true);
  expect(first.map(result => result.status === 'fulfilled' ? result.value.job?.client_slug : '')).toEqual(['company-1', 'company-2']);
  expect(first.map(result => result.status === 'fulfilled' ? result.value.job?.wp_post_id : 0)).toEqual([1001, 1002]);
  expect(first.map(result => result.status === 'fulfilled' ? result.value.job?.wp_attachment_id : 0)).toEqual([2001, 2002]);

  const states = built.transports.states;
  for (const entry of f.entries) {
    const state = states.get(entry.setup.company)!;
    const source = f.worlds.find(value => value.setup.company === entry.setup.company)!.source;
    const promo = parseAdvertorial(new TextDecoder().decode(source[0])).promotion;
    if (promo.kind !== 'structured') throw new Error('Fixture CTA is not structured');
    const { heading, body, url, buttonLabel, image, closingText } = promo.value;
    expect(state.draft).toMatchObject({ category: entry.setup.destination.category });
    expect(state.media).toMatchObject({ sourceId: entry.setup.originals[1].id,
      sourceETag: entry.setup.originals[1].etag, sha256: hash(source[1]), parent: state.postId });
    expect(state.acf).toEqual({ sourceId: `package:${entry.setup.company}:${entry.setup.job}`,
      sourceETag: entry.manifestDigest, heading, body, url, buttonLabel, imageId: state.attachmentId,
      closingText, active: 1, placement: 'auto' });
    expect(state.writes).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1 });
    expect(state.cards).toHaveLength(1);
    expect(JSON.stringify(state.cards[0])).toContain(`${entry.setup.destination.wpOrigin}/wp-admin/post.php`);
    expect(state.php.some(code => code.includes('wp_publish_post') || code.includes('wp_schedule_single_event'))).toBe(false);
    const writer = state.php.find(code => code.includes("'promo_status' => 'written'"));
    expect(writer).toBeDefined();
    for (const field of ['field_vg_promo_v1_active', 'field_vg_promo_v1_heading', 'field_vg_promo_v1_body',
      'field_vg_promo_v1_url', 'field_vg_promo_v1_button', 'field_vg_promo_v1_image', 'field_vg_promo_v1_closing'])
      expect(writer).toContain(field);
    expect(entry.setup.originals.map(original => original.id)).toEqual(source.map((_bytes, index) =>
      `${entry.setup.company}-source-${index}`));
    expect(f.worlds.find(value => value.setup.company === entry.setup.company)!.archiveMoves()).toBe(1);
    const archived = f.worlds.find(value => value.setup.company === entry.setup.company)!.folders.get(entry.setup.ready.id)!;
    expect(archived.id).toBe(entry.setup.ready.id);
    expect(archived.parentReference.id).toBe(entry.setup.destination.archiveParent);
  }
  expect(states.get('company-1')!.draft?.category).not.toBe(states.get('company-2')!.draft?.category);
  expect(states.get('company-1')!.cards[0]).not.toEqual(states.get('company-2')!.cards[0]);

  const writesBeforeReplay = structuredClone([...states].map(([company, state]) => [company, state.writes, state.cards]));
  const replay = await dispatch.run();
  expect(replay).toEqual(first);
  expect([...states].map(([company, state]) => [company, state.writes, state.cards])).toEqual(writesBeforeReplay);
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([1, 1]);
});

it('rejects a wrong-company approval before any provider mutation', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const changed = f.entries.map(entry => structuredClone(entry));
  changed[0].setup.company = 'company-2';
  const approval = JSON.stringify(changed);
  const approvalDigest = hash(approval);
  const invalidApproval = signed({ kind: 'article-watcher-dispatch-approval-v1', databaseId: 'pilot-d1',
    sourceSha: 'b'.repeat(40), approvalDigest, operator: 'operator', approval }, built.authorityKeys.approval.privateKey);
  const invalidAttempt = { ...built.attempt, approvalDigest };
  const executionReceipt = signed({ ...invalidAttempt, kind: 'article-watcher-dispatch-execution-v1' },
    built.authorityKeys.execution.privateKey);
  expect(() => built.create({ approval, approvalReceipt: invalidApproval, executionReceipt })).toThrow('DISPATCH_PAIR_INVALID');
  expect([...built.transports.states.values()].every(state => Object.values(state.writes).every(count => count === 0))).toBe(true);
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([0, 0]);
});

it('holds a lost archive response and never repeats the move on replay', async () => {
  const f = await preparedPair();
  f.worlds[0].loseNextMoveResponse();
  const built = composition(f);
  const dispatch = built.create();
  const first = await dispatch.run();
  expect(first[0].status).toBe('rejected');
  expect(first[1].status).toBe('fulfilled');
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([1, 1]);
  const writes = structuredClone([...built.transports.states].map(([company, state]) => [company, state.writes]));
  await expect(dispatch.run()).rejects.toThrow('DISPATCH_OWNERSHIP_BUSY');
  expect([...built.transports.states].map(([company, state]) => [company, state.writes])).toEqual(writes);
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([1, 1]);
});

it('rejects a replacement Teams message during terminal replay', async () => {
  const f = await preparedPair();
  const built = composition(f);
  expect((await built.create().run()).every(item => item.status === 'fulfilled' && item.value.outcome === 'archived')).toBe(true);
  built.transports.states.get('company-2')!.cards[0].id = 'replacement-message';
  await expect(built.create().run()).rejects.toThrow(/Teams.*identity/);
});

it.each([999, null])('rejects durable attachment ID %s during terminal replay', async attachmentId => {
  const f = await preparedPair();
  const built = composition(f);
  expect((await built.create().run()).every(item => item.status === 'fulfilled' && item.value.outcome === 'archived')).toBe(true);
  await f.db.prepare('UPDATE article_jobs SET wp_attachment_id = ? WHERE client_slug = ?').bind(attachmentId, 'company-2').run();
  await expect(built.create().run()).rejects.toThrow(/WordPress draft/);
});

it('rejects a regular file occupying the company 2 archive name before provider writes', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const dispatch = built.create({ graph(entry) {
    const transport = built.options.graph(entry);
    return { ...transport, async graph(url, init) {
      if (entry.setup.company === 'company-2' && new URL(url).pathname.endsWith('/company-2-archive/children'))
        return json({ value: [{ id: 'archive-collision', name: entry.setup.job.toUpperCase(),
          eTag: 'collision', file: {}, size: 1,
          parentReference: { id: entry.setup.destination.archiveParent, driveId: entry.setup.destination.drive } }] });
      return transport.graph(url, init);
    } };
  } });
  await expect(dispatch.run()).rejects.toThrow(/colli/i);
  for (const state of built.transports.states.values())
    expect(state.writes).toEqual({ draft: 0, media: 0, promotion: 0, teams: 0 });
});

const childDirectory = process.env.VAW46_INTERRUPTED_DISPATCH_DIRECTORY;
it.skipIf(!childDirectory)('records both claims in the interrupted dispatch subprocess', async () => {
  const f = await preparedPair(childDirectory!);
  const mode = process.env.VAW46_INTERRUPTION_MODE ?? 'claims';
  const built = composition(f);
  if (mode === 'archive') for (const world of f.worlds) world.loseNextMoveResponse();
  const result = await (mode === 'claims' ? built.create({ db: {

    prepare(sql: string) {
      const statement = f.db.prepare(sql);
      if (!sql.includes('AND NOT EXISTS (SELECT 1 FROM article_jobs WHERE file_id = ?)')) return statement;
      return {
        bind(...args: unknown[]) {
          return { async run() {
            await statement.bind(...args).run();
            throw new Error('Simulated interruption after durable claim');
          } };
        },
      };
    },
  } as D1Database }) : built.create({ wordpressTeams(entry) {
    const transport = built.options.wordpressTeams(entry);
    return { ...transport, async request(url, init) {
      const response = await transport.request(url, init);
      if (mode === 'teams' && url === built.transports.forEntry(entry).workflowUrl)
        throw new Error('Response lost after Teams delivered');
      return response;
    } };
  } })).run();
  expect(result.every(item => item.status === 'rejected' || item.value.outcome === 'held')).toBe(true);
  if (mode === 'claims') expect(result.map(item => item.status === 'rejected' ? item.reason.message : item.status))
    .toEqual(Array(2).fill('Simulated interruption after durable claim'));
  await writeFile(join(f.directory, 'stopped-dispatch-fixture.json'), JSON.stringify({
    entries: f.entries, attemptId: built.attempt.id, approvalReceipt: built.options.approvalReceipt,
    approvalSigner: built.options.approvalKey.export({ type: 'spki', format: 'pem' }),
    producer: f.keys.producer.publicKey.export({ type: 'spki', format: 'pem' }),
    editor: f.keys.editor.publicKey.export({ type: 'spki', format: 'pem' }),
    providerStates: [...built.transports.states.values()],
    folders: f.worlds.map(world => world.folders.get(world.setup.ready.id)),
    ready: f.worlds.map(world => [...world.readyItems.values()].map(file => ({ ...file, bytes: [...file.bytes] }))),
  }), { mode: 0o600 });
});

async function dispatchSubprocess(directory: string, mode: string, name: string) {
  await promisify(execFile)(process.execPath, ['node_modules/vitest/vitest.mjs', '--config', 'vitest.node.config.mts',
    '--run', 'test/dispatch-composition.node.spec.ts', '-t', name],
  { env: { ...process.env, VAW46_INTERRUPTED_DISPATCH_DIRECTORY: directory,
    VAW46_INTERRUPTION_MODE: mode }, timeout: 30_000 });
}

async function recoverStoppedDispatch(directory: string, mode: string) {
  const saved = JSON.parse(await readFile(join(directory, 'stopped-dispatch-fixture.json'), 'utf8')) as {
    entries: Entry[]; attemptId: string; producer: string; editor: string;
    approvalReceipt: DispatchCompositionOptions['approvalReceipt']; approvalSigner: string;
    ready: Array<Array<Omit<ReadyFile, 'bytes'> & { bytes: number[] }>>;
    providerStates: WordPressState[]; folders: Array<NonNullable<ReturnType<World['folders']['get']>>>;
  };
  const local = await openLocalDatabase(join(directory, 'd1'), true);
  cleanup.push(local.close);
  const keys = { authority: generateKeyPairSync('ed25519'),
    producer: { ...generateKeyPairSync('ed25519'), publicKey: createPublicKey(saved.producer) },
    editor: { ...generateKeyPairSync('ed25519'), publicKey: createPublicKey(saved.editor) } };
  const pair = saved.entries.map(entry => entry.setup) as [ReadySetup, ReadySetup];
  const worlds = await Promise.all(saved.entries.map(async ({ setup }, index) => {
    const { source } = await setupFor(setup.company as 'company-1' | 'company-2');
    const restored = await world(setup, source, local.db, directory, pair, keys);
    for (const file of saved.ready[index]) restored.readyItems.set(file.id, { ...file, bytes: Uint8Array.from(file.bytes) });
    restored.folders.set(setup.ready.id, saved.folders[index]);
    return restored;
  }));
  const f = { directory, db: local.db, keys, entries: saved.entries, worlds };
  const transports = providerTransports(f);
  for (const [index, entry] of f.entries.entries())
    Object.assign(transports.states.get(entry.setup.company)!, saved.providerStates[index]);
  const resumed = composition(f, transports, 'recovery-' + mode.replaceAll(' ', '-'));
  const recoveryKey = generateKeyPairSync('ed25519');
  const recoveries: NonNullable<DispatchCompositionOptions['recoveries']> = {};
  const ownershipRecoveries: typeof recoveries = {};
  const recoveryEvidence: typeof recoveries = {};
  const now = resumed.options.now();
  const times = { issuedAt: now - 100, expiresAt: now + 10_000 };
  for (const [index, entry] of f.entries.entries()) {
    const { setup } = entry;
    const key = resumed.attempt.keys[index];
    const snapshot = await readDispatchRecoverySnapshot(f.db, key);
    expect(snapshot.claim).toBeTruthy();
    if (mode === 'teams') expect(snapshot.job?.status).toBe('notification_unknown');
    else if (mode === 'archive') expect(snapshot.job?.status).toBe('archive_pending');
    else expect(snapshot.job).toBeNull();
    const lockScope = hash(JSON.stringify({ namespace: 'article-watcher-dispatch-v1', databaseId: setup.databaseId, company: setup.company, job: setup.job }));
    const lock = await readFile(join(directory, 'dispatch-' + lockScope + '.lock'));
    const binding = { databaseId: setup.databaseId, key, operator: setup.operator };
    const ownership = signed({ kind: 'dispatch-ownership-recovery-v1', ...binding, lockDigest: hash(lock),
      stoppedWriter: true, ...times }, recoveryKey.privateKey);
    ownershipRecoveries[key] = ownership;
    const ordered = <T extends { id: string }>(items: T[]) => items.sort((a, b) => a.id.localeCompare(b.id));
    const inventory = ordered([...worlds[index].readyItems.values()]).map(file => ({
      id: file.id, parent: file.parentReference.id, name: file.name, etag: file.eTag, size: file.size, sha256: hash(file.bytes),
    }));
    const rawInventory = ordered([...setup.originals]).map(({ id, parent, name, etag, size, sha256 }) =>
      ({ id, parent, name, etag, size, sha256 }));
    const state = transports.states.get(setup.company)!;
    const folder = worlds[index].folders.get(setup.ready.id)!;
    const committed = mode === 'teams' || mode === 'archive';
    const inspection = committed ? {
      draft: { postId: state.postId, attachmentId: state.attachmentId, mediaVerified: true, promotionVerified: true },
      notification: { count: 1, postId: state.postId, messageId: state.cards[0].id },
    } : { draft: null, notification: { count: 0 } };
    const remainingEffects = mode === 'archive' ? [] : mode === 'teams' ? ['archive'] : resumed.attempt.effects;
    const readbackDigest = hash(JSON.stringify({
      inspection,
      location: { state: mode === 'archive' ? 'archived' : 'ready',
        folder: { id: setup.ready.id, parent: folder.parentReference.id, name: setup.job, etag: folder.eTag },
        inventory, rawInventory },
    }));
    const decision = { ...binding, sourceSha: resumed.attempt.sourceSha, approvalDigest: resumed.approvalDigest,
      attemptId: resumed.attempt.id, ...times, checkpointDigest: dispatchRecoverySnapshotDigest(snapshot),
      readbackDigest, settledEffects: resumed.attempt.effects, settledEvidenceRefs: ['offline-claim-only-readback'] };
    const history = snapshot.events.filter(event => event.stage === 'dispatch:recovered')
      .map(event => JSON.parse(event.evidence).recoveryAttemptId as string);
    const hasPriorRecovery = mode === 'history' || mode === 'stale history';
    expect(history).toEqual(hasPriorRecovery ? ['recover-' + setup.company] : []);
    recoveries[key] = signed({ kind: 'dispatch-recovery-v1', ...decision, originalAttemptId: saved.attemptId,
      previousRecoveryAttempts: mode === 'stale history' ? [] : history, previousOwnerStopped: true, lockRecoveryReceiptDigest: hash(JSON.stringify(ownership)),
      plan: { recoveryAttemptId: (hasPriorRecovery ? 'recover-again-' : 'recover-') + setup.company, remainingEffects,
        ...(committed ? { observedPostId: state.postId, observedAttachmentId: state.attachmentId,
          promotionVerified: true, notificationMessageId: state.cards[0].id } : {}),
        ...(mode === 'archive' ? { archived: true } : {}) } },
    recoveryKey.privateKey);
    const current = await resumed.options.currentAuthority({ approval: resumed.approval, approvalDigest: resumed.approvalDigest,
      attempt: resumed.attempt, entry, key });
    recoveryEvidence[key] = signed({ ...JSON.parse(current.payload), ...decision,
      kind: 'article-watcher-dispatch-recovery-evidence-v1' }, resumed.authorityKeys.evidence.privateKey);
  }
  const recoveryOptions = { approvalReceipt: saved.approvalReceipt, approvalKey: createPublicKey(saved.approvalSigner),
    recoveryKey: recoveryKey.publicKey, recoveries, ownershipRecoveries, recoveryEvidence };
  const replaceFile = () => {
    const files = worlds[0].readyItems;
    const file = [...files.values()].find(item => item.name === 'preparation.json')!;
    files.delete(file.id);
    const id = file.id + '-replacement';
    files.set(id, { ...file, id, eTag: file.eTag + '-replacement' });
  };
  const firstKey = resumed.attempt.keys[0];
  if (mode === 'release drift') {
    const dispatch = resumed.create({ ...recoveryOptions, async currentAuthority(context) {
      if (context.key === firstKey) replaceFile();
      return resumed.options.currentAuthority(context);
    } });
    await expect(dispatch.releaseStoppedOwner(firstKey)).rejects.toThrow('RECOVERY_READBACK_CHANGED');
    await expect(dispatch.run()).rejects.toThrow(/OWNERSHIP_RECOVERY_IN_PROGRESS|DISPATCH_OWNERSHIP_BUSY/);
    return;
  }
  const dispatch = resumed.create(recoveryOptions);
  if (mode === 'stale history') {
    await expect(dispatch.releaseStoppedOwner(firstKey)).rejects.toThrow('RECOVERY_AUTHORIZATION_INVALID');
    const snapshot = await readDispatchRecoverySnapshot(f.db, firstKey);
    expect(snapshot.job).toBeNull();
    expect(snapshot.events.filter(event => event.stage === 'dispatch:recovered')).toHaveLength(1);
    return;
  }
  for (const key of resumed.attempt.keys) await dispatch.releaseStoppedOwner(key);
  if (mode === 'interrupt recovery') {
    const interrupted = resumed.create({ ...recoveryOptions, db: {
      prepare: f.db.prepare.bind(f.db),
      async batch(statements: D1PreparedStatement[]) {
        await f.db.batch(statements);
        throw new Error('Simulated interruption after durable recovery event');
      },
    } as D1Database });
    const outcome = await interrupted.run();
    expect(outcome.map(item => item.status === 'rejected' ? item.reason.message : item.status))
      .toEqual(Array(2).fill('Simulated interruption after durable recovery event'));
    for (const key of resumed.attempt.keys) {
      const snapshot = await readDispatchRecoverySnapshot(f.db, key);
      expect(snapshot.job).toBeNull();
      expect(snapshot.events.filter(event => event.stage === 'dispatch:recovered')).toHaveLength(1);
    }
    return;
  }
  if (mode === 'repair drift') {
    let validations = 0;
    const drift = resumed.create({ ...recoveryOptions, async currentAuthority(context) {
      if (context.key === firstKey && ++validations === 2) replaceFile();
      return resumed.options.currentAuthority(context);
    } });
    const result = await drift.run();
    expect(result[0]).toMatchObject({ status: 'rejected', reason: { message: 'RECOVERY_READBACK_CHANGED' } });
    const snapshot = await readDispatchRecoverySnapshot(f.db, firstKey);
    expect(snapshot.job).toBeNull();
    expect(snapshot.events.some(event => event.stage === 'dispatch:recovered')).toBe(false);
    expect(transports.states.get('company-1')!.writes).toEqual({ draft: 0, media: 0, promotion: 0, teams: 0 });
    return;
  }
  const first = await dispatch.run();
  expect(first.map(item => item.status === 'rejected' ? item.reason.message : item.value.outcome))
    .toEqual(['archived', 'archived']);
  for (const key of resumed.attempt.keys) {
    const snapshot = await readDispatchRecoverySnapshot(f.db, key);
    expect(snapshot.job?.status).toBe('archived');
    expect(snapshot.journey?.state).toBe('awaiting_editor');
    expect(snapshot.events.filter(event => event.stage === 'dispatch:recovered')
      .map(event => JSON.parse(event.evidence).recoveryAttemptId)).toEqual(
        mode === 'history' ? ['recover-' + snapshot.job.client_slug, 'recover-again-' + snapshot.job.client_slug] :
          ['recover-' + snapshot.job.client_slug]);
  }
  expect(await dispatch.run()).toEqual(first);
  for (const state of resumed.transports.states.values())
    expect(state.writes).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1 });
  expect(worlds.map(world => world.archiveMoves())).toEqual(mode === 'archive' ? [0, 0] : [1, 1]);
}

it.skipIf(!childDirectory)('interrupts a recovery subprocess after its audit commits', async () => {
  await recoverStoppedDispatch(childDirectory!, 'interrupt recovery');
});

it.skipIf(!!childDirectory).each(['claims', 'teams', 'archive', 'release drift', 'repair drift', 'history', 'stale history'])(
  'recovers or holds a stopped dispatch after %s through the real importer', async mode => {
    const directory = await mkdtemp(join(tmpdir(), 'vaw46-stopped-dispatch-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    await dispatchSubprocess(directory, mode === 'teams' || mode === 'archive' ? mode : 'claims',
      'records both claims in the interrupted dispatch subprocess');
    if (mode.endsWith('history')) await dispatchSubprocess(directory, 'interrupt recovery',
      'interrupts a recovery subprocess after its audit commits');
    await recoverStoppedDispatch(directory, mode);
  }, 40_000);

it('rejects a second Teams card for the same scoped job with a conflicting digest', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const dispatch = built.create();
  expect((await dispatch.run()).every(item => item.status === 'fulfilled' && item.value.outcome === 'archived')).toBe(true);
  const entry = f.entries[1];
  const cards = built.transports.states.get(entry.setup.company)!.cards;
  const attachments = JSON.parse(JSON.stringify(cards[0].attachments).replace(entry.manifestDigest, '0'.repeat(64)));
  cards.push({ id: 'conflicting-card', attachments });
  await expect(dispatch.run()).rejects.toThrow(/Teams card identity/);
});
