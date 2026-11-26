import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDatabase } from '../src/external-e2e-database';
import { dispatchReadyPair, dispatchRecoverySnapshotDigest, readDispatchRecoverySnapshot,
  type Attempt, type BoundProviders, type DispatchInspection, type DispatchRecoveryPlan, type Entry, type File, type Folder } from '../src/ready-dispatch';
import { LocalArticleJourney } from '../src/local-article-journey';
import { parseAdvertorial } from '../src/article-content';
import { evaluatePublication } from '../src/editorial-preparation';
import type { ReadySetup } from '../src/trusted-ready';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const encoder = new TextEncoder();
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'dispatch-recovery-'));
  const runtime = await openLocalDatabase(directory);
  const { db } = runtime;
  const companies = ['company-1', 'company-2'] as const;
  const entries: Entry[] = [];
  const artifacts = new Map<string, Uint8Array>();
  const providerByCompany = new Map<string, BoundProviders>();
  const inspections = new Map<string, DispatchInspection>();
  const sourceBundles = new Map<string, { source: Uint8Array[]; sourceNames: string[]; setup: ReadySetup;
    manifest: Record<string, unknown>; article: string; image: Uint8Array; report: Uint8Array; marker: Uint8Array }>();

  for (const company of companies) {
    const job = `e2e-20261123-${company}`;
    const sourceNames = company === 'company-1' ? ['article-1.txt', 'image-1.jpg'] : ['article-2.txt', 'image-2.jpg'];
    const source = await Promise.all(sourceNames.map(name => readFile(`test/fixtures/vaw-44/${company}/${name}`)));
    const article = new TextDecoder().decode(source[0]!);
    const revision = 'b'.repeat(64);
    const setup = {
      decision: 'decision-' + company, sourceSha: 'a'.repeat(40), operator: 'operator', databaseId: 'dispatch-test-d1',
      company, job, raw: { id: company + '-raw', parent: company + '-raw-lane' },
      ready: { id: company + '-ready', parent: company + '-ready-lane' },
      originals: sourceNames.map((name, index) => ({ id: `${company}-source-${index}`, name,
        sha256: sha(source[index]!), etag: `${company}-source-rev-${index}`, size: source[index]!.length,
        parent: `${company}-raw` })),
      featured: { sourceId: `${company}-source-1` }, plannedPublishAt: undefined, evaluatedAt: Date.parse('2026-11-24T00:00:00Z'),
      editorialRevision: revision, editor: 'editor', language: 'en',
      inputs: { cta: { authority: 'fixture', lines: article.split('\n').filter(line => line.startsWith('CTA ')) } },
      destination: { tenant: 'tenant', site: 'site-' + company, drive: 'drive-' + company,
        archiveParent: company + '-archive-lane', wpOrigin: `https://${company}.staging.example`,
        wpEndpoint: `https://${company}.staging.example/mcp`, category: company === 'company-1' ? 42 : 43,
        databaseFingerprint: 'db-' + company, uploadsFingerprint: 'uploads-' + company,
        team: 'team-' + company, channel: 'channel-' + company, mode: 'workflows-webhook' as const },
    } as ReadySetup;
    const report = encoder.encode(JSON.stringify({ company, report: 'approved' }));
    const binding = { companyId: company, jobId: job, revision, attempt: 1,
      candidateHash: sha(source[0]!), reportHash: sha(report) };
    const manifest = {
      version: 1, company, job, revision, contractDigest: 'c'.repeat(64),
      originals: setup.originals.map(({ id, name, sha256, etag }) => ({ id, name, etag, sha256 })),
      article: { name: job + '.txt', sha256: sha(source[0]!) },
      featured: { name: job + '.featured.jpg', sha256: sha(source[1]!), sourceId: setup.originals[1]!.id,
        sourceETag: setup.originals[1]!.etag }, report: { name: 'preparation.json', sha256: sha(report) },
      approval: { actor: 'editor', binding },
      publication: { requested: null, exception: evaluatePublication(undefined, setup.evaluatedAt).exception },
    };
    const manifestText = JSON.stringify(manifest);
    const manifestDigest = sha(manifestText);
    const marker = encoder.encode(manifestDigest);
    artifacts.set(`${company}-ready-article`, source[0]!);
    artifacts.set(`${company}-ready-image`, source[1]!);
    artifacts.set(`${company}-ready-report`, report);
    artifacts.set(`${company}-ready-manifest`, encoder.encode(manifestText));
    artifacts.set(`${company}-ready-marker`, marker);
    artifacts.set(`${company}-source-0`, source[0]!);
    artifacts.set(`${company}-source-1`, source[1]!);
    const parsed = parseAdvertorial(article).promotion;
    if (parsed.kind !== 'structured') throw new Error('Fixture CTA is missing');
    const cta = parsed.value;
    const entry: Entry = { setup, manifestDigest, rowDigest: '',
      ctaDigest: sha(JSON.stringify([cta.heading, cta.body, cta.url, cta.buttonLabel, cta.image, cta.closingText])),
      teamsCredentialReference: company + '-teams' };
    entries.push(entry);
    sourceBundles.set(company, { source, sourceNames, setup, manifest, article, image: source[1]!, report, marker });
  }

  for (const entry of entries) {
    const { setup, manifest } = sourceBundles.get(entry.setup.company)!;
    const key = `package:${setup.company}:${setup.job}`;
    const row = { job_key: key, intake_digest: 'intake-' + setup.company, state: 'ready',
      manifest: JSON.stringify(manifest), manifest_digest: entry.manifestDigest,
      evidence: JSON.stringify({ decision: { action: 'approve', actor: 'editor', reason: 'approved', binding: manifest.approval.binding },
        manifestDigest: entry.manifestDigest }) };
    entry.rowDigest = sha(JSON.stringify(row));
  }

  const approval = JSON.stringify(entries);
  const recoveryInspection: DispatchInspection = {
    draft: { postId: 1001, attachmentId: 2001, mediaVerified: true, promotionVerified: true },
    notification: { count: 1, postId: 1001, messageId: 'message-1' },
  };
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const { setup, manifest, article, image, source, sourceNames, report, marker } = sourceBundles.get(entry.setup.company)!;
    const key = `package:${setup.company}:${setup.job}`;
    const row = { job_key: key, intake_digest: 'intake-' + setup.company, state: 'ready',
      manifest: JSON.stringify(manifest), manifest_digest: entry.manifestDigest,
      evidence: JSON.stringify({ decision: { action: 'approve', actor: 'editor', reason: 'approved', binding: manifest.approval.binding },
        manifestDigest: entry.manifestDigest }) };
    await db.prepare('INSERT INTO local_article_journeys (job_key,intake_digest,state,manifest,manifest_digest,evidence) VALUES (?,?,?,?,?,?)')
      .bind(row.job_key, row.intake_digest, row.state, row.manifest, row.manifest_digest, row.evidence).run();
    await db.prepare(`INSERT INTO article_jobs (file_id,source_etag,source_name,client_slug,ready_folder_id,archive_folder_id,
      source_created_at,status,wp_post_id,article_title,article_excerpt,suggested_publish_iso,editorial_status,image_file_id,
      image_etag,image_name,wp_attachment_id,media_status,promo_status,notification_status,source_move_status,image_move_status,
      attempts,retry_after,last_error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(key, entry.manifestDigest, `${setup.job}.txt`, setup.company, setup.ready.id, setup.destination.archiveParent,
        '2026-11-23T00:00:00.000Z', 'notification_unknown', 1001, 'title', 'excerpt', 'No approved publication date',
        'approved_canonical', key + ':featured', entry.manifestDigest, `${setup.job}.featured.jpg`, 2001,
        'attached', 'written', 'unknown', 'pending', 'pending', 1, null, 'lost Teams response', '2026-11-23T00:00:00.000Z', '2026-11-23T00:00:00.000Z').run();
    const attempt: Attempt = { id: 'prior-' + setup.company, operator: 'operator', sourceSha: setup.sourceSha,
      approvalDigest: sha(approval), keys: entries.map(item => `package:${item.setup.company}:${item.setup.job}`),
      validFrom: 0, expiresAt: Date.parse('2027-01-01T00:00:00Z'), effects: ['archive'] };
    const ownership = JSON.stringify({ approval, attempt, owner: 'stopped-owner-' + setup.company });
    await db.prepare('INSERT INTO local_article_events (job_key,stage,evidence) VALUES (?,?,?)')
      .bind(key, 'dispatch:claimed', ownership).run();
    const folders = new Map<string, Folder>([
      [setup.raw.id, { id: setup.raw.id, parent: setup.raw.parent, name: setup.job, etag: 'raw-rev' }],
      [setup.ready.id, { id: setup.ready.id, parent: setup.ready.parent, name: setup.job, etag: 'ready-rev' }],
    ]);
    const originals: File[] = setup.originals.map(original => ({ id: original.id, name: original.name,
      parent: setup.raw.id, etag: original.etag, size: original.size, kind: 'file' }));
    const packageFiles: File[] = [
      { id: `${setup.company}-ready-article`, name: setup.job + '.txt', parent: setup.ready.id, etag: 'a1', size: source[0]!.length, kind: 'file' },
      { id: `${setup.company}-ready-image`, name: setup.job + '.featured.jpg', parent: setup.ready.id, etag: 'a2', size: image.length, kind: 'file' },
      { id: `${setup.company}-ready-report`, name: 'preparation.json', parent: setup.ready.id, etag: 'a3', size: report.length, kind: 'file' },
      { id: `${setup.company}-ready-manifest`, name: 'manifest.json', parent: setup.ready.id, etag: 'a4', size: encoder.encode(JSON.stringify(manifest)).length, kind: 'file' },
      { id: `${setup.company}-ready-marker`, name: 'READY', parent: setup.ready.id, etag: 'a5', size: marker.length, kind: 'file' },
    ];
    const provider: BoundProviders = {
      folder: async id => { const value = folders.get(id); if (!value) throw new Error('Unknown folder'); return value; },
      folders: async parent => parent === setup.ready.parent ? [folders.get(setup.ready.id)!] : [],
      files: async folder => folder === setup.raw.id ? originals : packageFiles,
      read: async id => artifacts.get(id)!,
      wordpress: { findDraft: async () => null, verifyDraft: async () => {} },
      writes: { createDraft: vi.fn(async () => 1001), attachImage: vi.fn(async () => 2001),
        writePromotion: vi.fn(async () => {}), notify: vi.fn(async () => {}) },
      verifyNotification: vi.fn(async () => 'message-1'), inspect: vi.fn(async () => structuredClone(recoveryInspection)),
      move: vi.fn(async current => { folders.set(setup.ready.id, { ...current, parent: setup.destination.archiveParent }); }),
    };
    providerByCompany.set(setup.company, provider);
    inspections.set(setup.company, recoveryInspection);
  }
  vi.spyOn(LocalArticleJourney.prototype, 'verifyReleasedPackage').mockImplementation(async function(_expected, row) {
    const bundle = sourceBundles.get(this['client'].company_slug)!;
    return { manifest: bundle.manifest as never, article: { name: bundle.setup.job + '.txt', text: bundle.article },
      image: { name: bundle.setup.job + '.featured.jpg', bytes: bundle.image } } as never;
  });
  vi.spyOn(LocalArticleJourney.prototype, 'ingest').mockResolvedValue({ status: 'media_complete' } as never);
  const now = Date.parse('2026-11-25T00:00:00Z');
  const authorization: Attempt = { id: 'recovery-execution', operator: 'operator', sourceSha: 'a'.repeat(40),
    approvalDigest: sha(approval), keys: entries.map(entry => `package:${entry.setup.company}:${entry.setup.job}`),
    validFrom: now - 1000, expiresAt: now + 60_000, effects: ['archive'] };
  const deps = {
    db, databaseId: 'dispatch-test-d1', sourceSha: authorization.sourceSha, now: () => now,
    verifyAuthority: vi.fn(async (_approval: string, _attempt: Attempt, _key?: string, effect?: string) => {
      if (effect && effect !== 'archive') throw new Error('Unauthorized recovery effect');
    }),
    producer: async (key: string) => {
      const entry = entries.find(item => `package:${item.setup.company}:${item.setup.job}` === key)!;
      const bundle = sourceBundles.get(entry.setup.company)!;
      const decision = { action: 'approve', actor: 'editor', reason: 'approved', binding: bundle.manifest.approval.binding };
      return { key, setupDigest: sha(JSON.stringify(entry.setup)), intakeDigest: 'intake-' + entry.setup.company,
        manifest: JSON.stringify(bundle.manifest), decision } as never;
    },
    bind: async (entry: Entry) => providerByCompany.get(entry.setup.company)!,
    assertRecoveryOwner: vi.fn(async () => {}),
    recover: vi.fn(async ({ key, snapshot, snapshotDigest }: { key: string; snapshot: unknown; snapshotDigest: string }) => {
      expect(snapshotDigest).toBe(dispatchRecoverySnapshotDigest(snapshot as never));
      return { recoveryAttemptId: 'recover-' + key.split(':')[1], observedPostId: 1001, observedAttachmentId: 2001,
        promotionVerified: true, notificationMessageId: 'message-1', remainingEffects: ['archive'] } satisfies DispatchRecoveryPlan;
    }),
  };
  return { db, close: runtime.close, directory, entries, approval, authorization, deps, providerByCompany, inspections };
}

it('binds a signed recovery plan to the full D1 snapshot and adopts only a uniquely verified card', async () => {
  const f = await fixture();
  try {
    const key = `package:company-1:e2e-20261123-company-1`;
    const before = await readDispatchRecoverySnapshot(f.db, key);
    expect(dispatchRecoverySnapshotDigest(before)).toBe(sha(JSON.stringify(before)));
    const result = await dispatchReadyPair(f.approval, f.authorization, f.deps as never);
    expect(result.map(item => item.status === 'rejected' ? String(item.reason) : item.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(f.deps.recover).toHaveBeenCalledTimes(2);
    expect(f.deps.assertRecoveryOwner).toHaveBeenCalled();
    for (const entry of f.entries) {
      const job = await f.db.prepare('SELECT status,notification_status,wp_post_id,wp_attachment_id,media_status,promo_status FROM article_jobs WHERE file_id = ?')
        .bind(`package:${entry.setup.company}:${entry.setup.job}`).first();
      expect(job).toMatchObject({ status: 'archive_pending', notification_status: 'sent', wp_post_id: 1001,
        wp_attachment_id: 2001, media_status: 'attached', promo_status: 'written' });
      const events = await f.db.prepare("SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:recovered'")
        .bind(`package:${entry.setup.company}:${entry.setup.job}`).all();
      expect(JSON.parse(events.results[0]!.evidence as string)).toMatchObject({ recoveryAttemptId: 'recover-' + entry.setup.company });
      const provider = f.providerByCompany.get(entry.setup.company)!;
      expect(provider.writes.notify).not.toHaveBeenCalled();
      expect(provider.move).not.toHaveBeenCalled();
    }
  } finally { await f.close(); await rm(f.directory, { recursive: true, force: true }); }
});

it('rejects an absent card for notification_unknown and leaves all checkpoints unchanged', async () => {
  const f = await fixture();
  try {
    const key = `package:company-1:e2e-20261123-company-1`;
    const before = await readDispatchRecoverySnapshot(f.db, key);
    f.providerByCompany.get('company-1')!.inspect = vi.fn(async () => ({ draft: {
      postId: 1001, attachmentId: 2001, mediaVerified: true, promotionVerified: true,
    }, notification: { count: 0 } }));
    const recoverPeer = f.deps.recover;
    // The pair preflights concurrently. Keep the peer valid so this test observes
    // the missing-card guard for the job whose read-back was changed.
    f.deps.recover = vi.fn(async context => context.key === key
      ? { recoveryAttemptId: 'recover-company-1', observedPostId: 1001,
        observedAttachmentId: 2001, promotionVerified: true, remainingEffects: ['archive'] }
      : recoverPeer(context));
    await expect(dispatchReadyPair(f.approval, f.authorization, f.deps as never)).rejects.toThrow('Unknown Teams delivery');
    expect(dispatchRecoverySnapshotDigest(await readDispatchRecoverySnapshot(f.db, key)))
      .toBe(dispatchRecoverySnapshotDigest(before));
    expect(f.providerByCompany.get('company-1')!.writes.notify).not.toHaveBeenCalled();
  } finally { await f.close(); await rm(f.directory, { recursive: true, force: true }); }
});

it('rejects a recovery plan that expands the attempt effect set', async () => {
  const f = await fixture();
  try {
    f.deps.recover = vi.fn(async () => ({ recoveryAttemptId: 'bad-plan', observedPostId: 1001,
      observedAttachmentId: 2001, promotionVerified: true, notificationMessageId: 'message-1',
      remainingEffects: ['teams'] }));
    await expect(dispatchReadyPair(f.approval, f.authorization, f.deps as never)).rejects.toThrow('Recovery effects exceed');
    for (const provider of f.providerByCompany.values()) expect(provider.writes.notify).not.toHaveBeenCalled();
  } finally { await f.close(); await rm(f.directory, { recursive: true, force: true }); }
});

it('uses a full-row snapshot compare-and-swap before recovery writes', async () => {
  const f = await fixture();
  try {
    const key = `package:company-1:e2e-20261123-company-1`;
    f.deps.recover = vi.fn(async () => {
      await f.db.prepare('UPDATE article_jobs SET lease_until = ? WHERE file_id = ?').bind('changed', key).run();
      return { recoveryAttemptId: 'drift', observedPostId: 1001, observedAttachmentId: 2001,
        promotionVerified: true, notificationMessageId: 'message-1', remainingEffects: ['archive'] };
    });
    const result = await dispatchReadyPair(f.approval, f.authorization, f.deps as never);
    expect(result[0]!.status).toBe('rejected');
    expect(await f.db.prepare('SELECT status, notification_status FROM article_jobs WHERE file_id = ?').bind(key).first())
      .toMatchObject({ status: 'notification_unknown', notification_status: 'unknown' });
  } finally { await f.close(); await rm(f.directory, { recursive: true, force: true }); }
});
