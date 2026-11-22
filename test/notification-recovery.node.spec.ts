import { describe, expect, it } from 'vitest';
import { verifyTeamsNotification } from '../src/notification-recovery-evidence';
import { jobId, messageId, messageTime, tenantId } from '../src/notification-recovery-scope';
import { GraphPackageStore, sharePoint, stagingOrigin, teamsChannel } from '../src/external-e2e-adapters';

const postId = 12345;
const link = `https://teams.cloud.microsoft/l/message/${teamsChannel.channelId}/${messageId}?groupId=${teamsChannel.teamId}&tenantId=${tenantId}`;
function card() {
  return {
    id: messageId, createdDateTime: messageTime, webUrl: link, channelIdentity: teamsChannel,
    from: { application: { displayName: 'Workflows' } },
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: JSON.stringify({
      type: 'AdaptiveCard', body: [
        { type: 'TextBlock', text: 'New WordPress Draft Ready — SYNTHETIC TEST ' + jobId },
        { type: 'FactSet', facts: [{ title: 'WP Post ID:', value: '#' + postId },
          { title: 'Source File:', value: jobId + '.txt' }, { title: 'Article Title:', value: 'Approved title' }] },
      ],
      actions: [{ type: 'Action.OpenUrl', title: 'Review Draft in WordPress',
        url: stagingOrigin + '/wp-admin/post.php?post=' + postId + '&action=edit' }],
    }) }],
  };
}

describe('existing Teams notification', () => {
  it('reads both pages and verifies the exact structured card', async () => {
    let calls = 0;
    const read = async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      const url = new URL(String(input));
      if (++calls === 1) return Response.json({ value: [], '@odata.nextLink': url.origin + decodeURIComponent(url.pathname) + '?$skiptoken=next' });
      return Response.json({ value: [card()] });
    };
    await expect(verifyTeamsNotification('mock-token', postId, 'Approved title', read)).resolves.toMatchObject({ id: messageId, link });
    expect(calls).toBe(2);
  });
  it.each([
    ['missing', () => []],
    ['duplicate', () => [card(), { ...card(), id: '123456789' }]],
    ['deleted', () => [{ ...card(), deletedDateTime: messageTime }]],
    ['wrong channel', () => [{ ...card(), channelIdentity: { ...teamsChannel, channelId: 'wrong' } }]],
    ['wrong team', () => [{ ...card(), channelIdentity: { ...teamsChannel, teamId: 'wrong' } }]],
    ['wrong tenant', () => [{ ...card(), webUrl: link.replace(tenantId, teamsChannel.teamId) }]],
    ['wrong app', () => [{ ...card(), from: { application: { displayName: 'Other' } } }]],
    ['wrong date', () => [{ ...card(), createdDateTime: '2026-11-22T17:25:51Z' }]],
    ['no draft linkage', () => [{ ...card(), attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive',
      content: JSON.stringify({ type: 'AdaptiveCard', body: [{ type: 'TextBlock', text: jobId }] }) }] }]],
  ])('rejects %s', async (_description, messages) => {
    await expect(verifyTeamsNotification('mock-token', postId, 'Approved title',
      async () => Response.json({ value: messages() }))).rejects.toThrow();
  });
  it('rejects an incomplete bounded scan even when the approved card appeared on the first page', async () => {
    let calls = 0;
    await expect(verifyTeamsNotification('mock-token', postId, 'Approved title', async input => {
      const url = new URL(String(input));
      return Response.json({ value: ++calls === 1 ? [card()] : [],
        '@odata.nextLink': url.origin + url.pathname + '?$skiptoken=' + calls });
    })).rejects.toThrow('Incomplete Teams pagination');
    expect(calls).toBe(100);
  });

  it('rejects pagination outside the approved channel and repeated pages', async () => {
    for (const target of ['https://graph.microsoft.com.evil.example/v1.0/messages?$top=50', 'repeat']) {
      await expect(verifyTeamsNotification('mock-token', postId, 'Approved title', async input =>
        Response.json({ value: [card()], '@odata.nextLink': target === 'repeat' ? String(input) : target }))).rejects.toThrow();
    }
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { openLocalDatabase } from '../src/external-e2e-database';
import {
  archivePath, articleName, digest, imageName, inputDigest, key, operator, originalDecision,
  originals, preparedFolder, rawFolder, readyPath,
} from '../src/notification-recovery-scope';
import { readRecoverySnapshot, recoverVerifiedNotification, type Receipt } from '../src/notification-recovery-state';
import { requireNoRunner, snapshotDatabase, verifyPrivateBackup } from '../src/notification-recovery-storage';

describe('held D1 notification lifecycle', () => {
  const binding = 'fixture-run-binding';
  const manifestDigest = digest('mock manifest');
  const providersDigest = digest('mock provider readback');
  let directory: string;
  let db: D1Database;
  let close: () => Promise<void>;
  let receipt: Receipt;
  let location: 'ready' | 'archived';

  async function insert(table: string, row: Record<string, string | number | null>) {
    const columns = Object.keys(row);
    await db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .bind(...Object.values(row)).run();
  }

  const verify = vi.fn(async () => ({ location, message: { link }, providersDigest }));
  const move = vi.fn(async () => { location = 'archived'; });
  const recover = () => recoverVerifiedNotification(db, binding, receipt, { verify, move });

  beforeEach(async () => {
    location = 'ready';
    verify.mockClear();
    move.mockClear();
    directory = await mkdtemp(join(tmpdir(), 'article-watcher-held-job-'));
    ({ db, close } = await openLocalDatabase(directory));
    await insert('local_article_journeys', { job_key: key, intake_digest: digest('mock intake'),
      state: 'ready', manifest: '{}', manifest_digest: manifestDigest, evidence: '{}' });
    await insert('article_jobs', {
      file_id: key, source_etag: manifestDigest, source_name: articleName, client_slug: 'synthetic',
      ready_folder_id: readyPath, archive_folder_id: archivePath, source_created_at: messageTime,
      created_at: messageTime, updated_at: messageTime, status: 'media_complete', wp_post_id: postId, wp_attachment_id: postId + 1,
      article_title: 'Approved title', editorial_status: 'approved_canonical',
      image_file_id: key + ':featured', image_etag: manifestDigest, image_name: imageName, media_status: 'attached',
      promo_status: 'written', notification_status: 'pending', source_move_status: 'pending', image_move_status: 'pending',
      lease_until: null, attempts: 1, retry_after: null, last_error: null,
    });
    await db.prepare("UPDATE article_jobs SET status='notification_unknown', notification_status='unknown'").run();
    await insert('external_run', { id: 1, binding, ready_id: preparedFolder, message_url: null });
    await insert('external_originals', { job_key: key, folder_id: rawFolder,
      files: JSON.stringify(originals.map(file => ({ id: file.id, etag: 'locked', name: file.name, sha256: file.sha256 }))) });
    const verification = {
      jobId, operator, sourceCommit: 'fixture', inputDigest, databaseIdentity: digest('db'),
      backupDigest: digest('backup'), checkpointDigest: digest(await readRecoverySnapshot(db)), manifestDigest,
      messageId, postId, attachmentId: postId + 1, providersDigest, safeguardsDigest: digest('safeguards'),
    };
    receipt = { verification, approval: { decision: '00000000-0000-4000-8000-000000000020', evidenceDigest: digest(verification) } };
  });

  afterEach(async () => {
    await close();
    await rm(directory, { recursive: true, force: true });
  });

  it('archives once after recording proof of the existing Teams card, and completion replay writes nothing', async () => {
    move.mockImplementationOnce(async () => {
      const pending = await readRecoverySnapshot(db);
      expect(pending.article_jobs[0]).toMatchObject({ status: 'archive_pending', notification_status: 'sent' });
      expect(pending.audit).toHaveLength(1);
      expect(pending.external_run[0].message_url).toBe(link);
      expect(pending.processed_files[0]).toMatchObject({ wp_post_id: postId, etag: manifestDigest });
      location = 'archived';
    });
    await expect(recover()).resolves.toEqual({ status: 'awaiting_editor', moved: true });
    const snapshot = await readRecoverySnapshot(db);
    expect(snapshot.article_jobs[0]).toMatchObject({ status: 'archived', wp_post_id: postId,
      wp_attachment_id: postId + 1, source_move_status: 'moved', image_move_status: 'moved' });
    expect(snapshot.local_article_journeys[0].state).toBe('awaiting_editor');
    expect(snapshot.local_article_events.slice(-3).map(event => event.stage)).toEqual([
      'import:archive_pending', 'import:archived', 'awaiting_editor',
    ]);
    await expect(recover()).resolves.toEqual({ status: 'awaiting_editor', moved: false });
    expect(await readRecoverySnapshot(db)).toEqual(snapshot);
    expect(move).toHaveBeenCalledTimes(1);
    await expect(db.prepare('DELETE FROM external_notification_recovery').run()).rejects.toThrow('immutable');
    receipt.approval.decision = '00000000-0000-4000-8000-000000000021';
    await expect(recover()).rejects.toThrow('committed owner decision');
    expect(await readRecoverySnapshot(db)).toEqual(snapshot);
  });

  it('keeps the committed checkpoint when the move did not happen and resumes once', async () => {
    move.mockRejectedValueOnce(new Error('mock connection failed before move'));
    await expect(recover()).rejects.toThrow('Move unconfirmed');
    const pending = await readRecoverySnapshot(db);
    expect(pending.article_jobs[0].status).toBe('archive_pending');
    expect(pending.local_article_journeys[0].state).toBe('ready');
    await expect(recover()).resolves.toEqual({ status: 'awaiting_editor', moved: true });
    expect(move).toHaveBeenCalledTimes(2);
    expect((await readRecoverySnapshot(db)).audit).toEqual(pending.audit);
  });

  it('finishes a previously moved folder after interruption without moving again', async () => {
    verify.mockImplementationOnce(async () => ({ location, message: { link }, providersDigest }))
      .mockImplementationOnce(async () => ({ location, message: { link }, providersDigest }))
      .mockRejectedValueOnce(new Error('interrupted after PATCH'));
    await expect(recover()).rejects.toThrow('interrupted after PATCH');
    expect((await readRecoverySnapshot(db)).article_jobs[0].status).toBe('archive_pending');
    await expect(recover()).resolves.toEqual({ status: 'awaiting_editor', moved: false });
    expect(move).toHaveBeenCalledTimes(1);
  });

  it('reads back a lost PATCH response and completes without another PATCH', async () => {
    move.mockImplementationOnce(async () => {
      location = 'archived';
      throw new Error('response lost');
    });
    await expect(recover()).resolves.toEqual({ status: 'awaiting_editor', moved: false });
    expect(move).toHaveBeenCalledTimes(1);
  });

  it('rolls back audit DDL and every recovery update on a stale compare-and-swap', async () => {
    verify.mockImplementationOnce(async () => {
      // A concurrent writer changes an otherwise valid row during provider readback.
      await db.prepare("UPDATE external_run SET binding = 'other'").run();
      return { location, message: { link }, providersDigest };
    });
    await expect(recover()).rejects.toThrow('NOT NULL');
    const snapshot = await readRecoverySnapshot(db);
    expect(snapshot.auditExists).toBe(false);
    expect(snapshot.processed_files).toEqual([]);
    expect(snapshot.external_run[0].message_url).toBeNull();
    expect(snapshot.article_jobs[0].status).toBe('notification_unknown');
    expect(move).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong notification tuple', async () => db.prepare("UPDATE article_jobs SET notification_status='sent'").run()],
    ['wrong binding', async () => db.prepare("UPDATE external_run SET binding='other'").run()],
    ['conflicting audit', async () => db.prepare('CREATE TABLE external_notification_recovery (job_key TEXT)').run()],
    ['already archived before proof', async () => { location = 'archived'; }],
    ['consumed authorization', async () => { receipt.approval.decision = originalDecision; }],
    ['inconclusive provider proof', async () => { verify.mockRejectedValueOnce(new Error('unconfirmed remote evidence')); }],
    ['changed provider evidence', async () => { verify.mockResolvedValueOnce({ location, message: { link }, providersDigest: 'different' }); }],
  ])('stops on %s without writing', async (_, drift) => {
    await drift();
    const baseline = await readRecoverySnapshot(db);
    await expect(recover()).rejects.toThrow();
    expect(await readRecoverySnapshot(db)).toEqual(baseline);
    expect(move).not.toHaveBeenCalled();
  });

  it('copies the closed private D1 and WAL for read-only verification and pins a backup checksum', async () => {
    await close();
    close = async () => {};
    const copy = await snapshotDatabase(directory);
    expect(digest(copy.snapshot)).toBe(receipt.verification.checkpointDigest);
    const backup = join(directory, 'mock-backup');
    await verifyPrivateBackup(backup, copy, copy.checksum, true);
    await verifyPrivateBackup(backup, copy, copy.checksum, false);
    await expect(verifyPrivateBackup(backup, copy, digest('wrong backup'), false)).rejects.toThrow('backup SHA-256');
    expect((await snapshotDatabase(directory)).checksum).toBe(copy.checksum);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(directory, 'runner.lock'), 'fixture lock', { mode: 0o600 });
    await expect(requireNoRunner(directory)).rejects.toThrow('holds the private D1 lock');
    await expect(snapshotDatabase(directory)).rejects.toThrow('holds the private D1 lock');
  });
});

describe('the guarded SharePoint PATCH', () => {
  const readyLane = sharePoint.lanes['01-ready-for-wp'];
  const archiveLane = sharePoint.lanes['02-drafts-created'];
  function mockGraph() {
    let ready = true;
    let sourceTag = 'before';
    let archiveParent: string | null = 'archive-company';
    const item = (id: string, name: string, parent: string, eTag = 'fixed') => Response.json({
      id, name, eTag, folder: {}, parentReference: { id: parent, driveId: sharePoint.drive },
    });
    const missing = () => new Response(null, { status: 404 });
    const mutations: string[] = [];
    const request = async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.split('/items/')[1];
      if (init?.method && init.method !== 'GET') {
        mutations.push(init.method);
        expect(init.method).toBe('PATCH');
        expect(path).toBe(preparedFolder);
        expect(new Headers(init.headers).get('If-Match')).toBe('before');
        expect(JSON.parse(String(init.body))).toEqual({ parentReference: { id: 'archive-company' } });
        ready = false;
        return item(preparedFolder, jobId, 'archive-company');
      }
      if (path === readyLane + ':/synthetic') return item('ready-company', 'synthetic', readyLane);
      if (path === archiveLane + ':/synthetic') return archiveParent ? item(archiveParent, 'synthetic', archiveLane) : missing();
      if (path === 'ready-company:/' + jobId) return ready ? item(preparedFolder, jobId, 'ready-company', sourceTag) : missing();
      if (path === archiveParent + ':/' + jobId) return ready ? missing() : item(preparedFolder, jobId, archiveParent);
      throw new Error('Unexpected SharePoint request');
    };
    return { store: new GraphPackageStore(jobId, 'mock Graph token', request), mutations,
      changeTag() { sourceTag = 'after'; }, changeParent() { archiveParent = 'substituted-company'; },
      removeParent() { archiveParent = null; } };
  }
  it('moves the same verified folder with If-Match and never creates a folder', async () => {
    const { store, mutations } = mockGraph();
    const guard = await store.guardExistingArchiveMove(readyPath, archivePath, preparedFolder);
    expect(mutations).toEqual([]);
    await store.move(readyPath, archivePath, guard);
    await store.move(readyPath, archivePath, guard);
    expect(await store.packageId(archivePath)).toBe(preparedFolder);
    expect(mutations).toEqual(['PATCH']);
  });

  it.each(['changeTag', 'changeParent', 'removeParent'] as const)('proves that %s cannot authorize a PATCH', async change => {
    const graph = mockGraph();
    const guard = await graph.store.guardExistingArchiveMove(readyPath, archivePath, preparedFolder);
    graph[change]();
    await expect(graph.store.move(readyPath, archivePath, guard)).rejects.toThrow();
    expect(graph.mutations).toEqual([]);
  });
});
