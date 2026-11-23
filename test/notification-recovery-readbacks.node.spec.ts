import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { openLocalDatabase } from '../src/external-e2e-database';
import { sha256, stagingEndpoint, stagingOrigin, teamsChannel } from '../src/external-e2e-adapters';
import type { ClientConfig, Env } from '../src/index';
import { LocalArticleJourney, type LocalPackageStore } from '../src/local-article-journey';
import { verifyNotificationDraft, verifyNotificationPackage, verifyTeamsNotification } from '../src/notification-recovery-evidence';
import {
  archivePath, digest, inputDigest, jobId, messageId, messageTime, operator, originals, preparedFolder, rawFolder,
  rawPath, readyPath, tenantId,
} from '../src/notification-recovery-scope';
import { inspectRecovery, readRecoverySnapshot, recoverVerifiedNotification, type Receipt } from '../src/notification-recovery-state';
import { body, ctaLines, rawDocument, rawImage } from '../src/synthetic-e2e-fixture';

const fixture = vi.hoisted(() => ({ candidateHash: '' }));
// The original bytes in this suite are public test fixtures, never the held job's files.
vi.mock(import('../src/notification-recovery-scope'), async original => {
  const scope = await original();
  const { rawDocument, rawImage } = await import('../src/synthetic-e2e-fixture');
  const { sha256 } = await import('../src/external-e2e-adapters');
  return { ...scope, get candidateDigest() { return fixture.candidateHash; },
    originals: scope.originals.map((file, i) => ({ ...file, sha256: sha256([rawDocument, rawImage][i]) })) };
});

const posts = { postId: 41, attachmentId: 42 };
const runBinding = digest('disposable destinations');
const lockedOriginals = originals.map(file => ({ ...file, etag: '"approved"' }));
const sourceSizes = [rawDocument.byteLength, rawImage.byteLength];
const url = 'https://teams.microsoft.com/l/message/' + encodeURIComponent(teamsChannel.channelId) + '/' + messageId +
  '?groupId=' + teamsChannel.teamId + '&tenantId=' + tenantId;
const blocked = async () => { throw new Error('Unexpected content or delivery capability'); };
const client: ClientConfig = {
  company_slug: 'synthetic', company_name: 'SYNTHETIC TEST ' + jobId, wp_site_url: stagingOrigin,
  novamira_mcp_url: stagingEndpoint, default_category_id: 673, style_notes: null, wp_auth_header: 'mock auth',
  request_redirect: 'error',
};

let directory: string;
let db: D1Database;
let close: () => Promise<void>;
let journey: LocalArticleJourney;
let receipt: Receipt;
let fault: string;
let moved = false;
const folders = new Map<string, Map<string, Uint8Array>>();
const store: LocalPackageStore = {
  async put(path, name, bytes) {
    const files = folders.get(path) ?? new Map();
    files.set(name, bytes);
    folders.set(path, files);
  },
  async putInExistingFolder(path, name, bytes) { await this.put(path, name, bytes); },
  async read(path, name) {
    if (path !== rawPath && fault === name) return Uint8Array.of(255);
    const bytes = folders.get(path)?.get(name);
    if (!bytes) throw new Error('Missing mock item');
    return bytes;
  },
  async location(ready, archive) {
    if (folders.has(ready) === folders.has(archive)) throw new Error('Ambiguous mock item');
    return folders.has(ready) ? 'ready' : 'archived';
  },
  async move(ready, archive) {
    expect(folders.has(archive)).toBe(false);
    folders.set(archive, folders.get(ready)!);
    folders.delete(ready);
    moved = true;
  },
};
const reader = {
  read: store.read.bind(store),
  async packageId(path: string) {
    if (path === archivePath && fault === 'archive collision') return 'different';
    if (!folders.has(path)) return null;
    return path === rawPath ? rawFolder : fault === 'READY identity' ? 'different' : preparedFolder;
  },
  async fileNames(path: string) {
    const names = [...folders.get(path)!.keys()];
    if (path === readyPath && fault === 'extra file') names.push('unapproved.txt');
    if (path === readyPath && fault === 'missing file') names.pop();
    return names;
  },
  async observeFreshOriginal(file: { id: string; parentId: string; name: string; uploadETag: string }) {
    expect(file.parentId).toBe(rawFolder);
    expect(originals.map(item => item.id)).toContain(file.id);
    const bytes = fault === 'raw bytes' ? Uint8Array.of(1) : await store.read(rawPath, file.name);
    return { bytes, eTags: [file.uploadETag, file.uploadETag, file.uploadETag, fault === 'raw eTag' ? 'drift' : file.uploadETag] };
  },
};

const verifyTeams = async (input: RequestInfo | URL, init?: RequestInit) => {
  expect(String(input)).toContain('https://graph.microsoft.com/v1.0/teams/');
  expect(init?.method).toBe('GET');
  return Response.json({ value: [{ id: messageId, createdDateTime: messageTime, webUrl: url,
    from: { application: { displayName: 'Workflows' } }, channelIdentity: teamsChannel,
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: JSON.stringify({
      type: 'AdaptiveCard', body: [
        { type: 'TextBlock', text: 'New WordPress Draft Ready — ' + client.company_name },
        { type: 'FactSet', facts: [{ title: 'WP Post ID:', value: '#' + posts.postId },
          { title: 'Source File:', value: jobId + '.txt' }, { title: 'Article Title:', value: body[0] }] },
      ],
      actions: [{ type: 'Action.OpenUrl', url: stagingOrigin + '/wp-admin/post.php?post=' + posts.postId + '&action=edit' }],
    }) }],
  }] });
};

const verifyWordPress = async (input: RequestInfo | URL, init?: RequestInit) => {
  expect(input).toBe(stagingEndpoint);
  const rpc = JSON.parse(String(init?.body));
  if (rpc.method === 'initialize') return Response.json({ result: {} });
  expect(rpc.params.arguments.ability_name).toBe('novamira/execute-php');
  const php = rpc.params.arguments.parameters.code as string;
  expect(php).not.toMatch(/\b(?:wp_insert_post|wp_update_post|set_post_thumbnail|update_field|update_post_meta|media_handle_sideload)\s*\(/);
  if (php.includes("get_field('vg_promo_mode'")) {
    expect(php).toContain("get_field('vg_promo_ctas'");
    expect(php).toContain("return ['verified' =>");
    const payload = JSON.parse(Buffer.from(php.match(/base64_decode\('([^']+)'(?:, true)?\)/)![1], 'base64').toString());
    expect(payload).toMatchObject({ imageId: 42, promo: { heading: 'Shop', body: 'See the range.',
      url: 'https://example.com/range', buttonLabel: 'Browse', closingText: 'Visit the shop.', image: 'featured' } });
    return response({ verified: fault !== 'CTA' });
  }
  if (php.includes('get_post_thumbnail_id')) {
    expect(php).toContain('wp_get_post_categories(41)');
    expect(php).toContain('wp_get_original_image_path(42)');
    const expected = JSON.parse(Buffer.from(php.match(/base64_decode\('([^']+)'(?:, true)?\)/)![1], 'base64').toString());
    expect(expected).toMatchObject({ title: body[0], category: 673, hash: sha256(rawImage) });
    return response({ verified: !['category', 'media digest', 'post content'].includes(fault) });
  }
  if (php.includes('get_post_meta($p->ID')) {
    const post = { id: fault === 'different post' ? 43 : 41,
      status: fault === 'published' ? 'publish' : 'draft',
      digest: await db.prepare('SELECT manifest_digest FROM local_article_journeys').first('manifest_digest') };
    return response({ matches: fault === 'duplicate posts' ? [post, post] : [post] });
  }
  if (php.includes('$p->post_parent')) {
    const image = { id: fault === 'different attachment' ? 43 : 42, parent: fault === 'attachment parent' ? 43 : 41 };
    return response({ images: fault === 'duplicate attachments' ? [image, image] : [image] });
  }
  throw new Error('Unexpected WordPress ability payload');
};

const response = (return_value: unknown) => Response.json({ result: { structuredContent: { data: { return_value } } } });
const verify = async (snapshot: Awaited<ReturnType<typeof readRecoverySnapshot>>) => {
  const state = inspectRecovery(snapshot, runBinding);
  const approved = await verifyNotificationPackage(reader, journey, state.locked, state.intakeDigest, sourceSizes, state.checkpoint);
  await verifyNotificationDraft(client, state.job, approved.text, approved.imageDigest);
  const message = await verifyTeamsNotification('mock read token', state.job.wp_post_id!, state.job.article_title!, verifyTeams);
  return { message, location: approved.location, providersDigest: digest({ message, ...posts, manifestDigest: approved.manifestDigest }) };
};
const recover = async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(verifyWordPress);
  try {
    return await recoverVerifiedNotification(db, runBinding, receipt, { verify, move: () => store.move(readyPath, archivePath) });
  } finally { fetch.mockRestore(); }
};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'article-watcher-mock-delivery-'));
  ({ db, close } = await openLocalDatabase(directory));
  fault = '';
  const env = { watcher_state: db } as Env;
  // Prepare real canonical artifacts and drive the ordinary pipeline to the held
  // state entirely in disposable storage before checking recovery operations.
  journey = new LocalArticleJourney(env, client, jobId, store, {
    graphToken: blocked, extract: blocked, format: blocked,
    createDraft: async () => posts.postId, attachImage: async () => posts.attachmentId,
    writePromotion: async () => {}, notify: async () => { throw new Error('Fixture delivery outcome unknown'); },
  }, { findDraft: async () => null, verifyDraft: async () => {}, authorize: blocked,
    schedule: blocked, observe: blocked, verifyPublished: blocked }, { cta: { authority: 'mock CTA reference', lines: ctaLines } });
  const source = (i: number) => ({ ...originals[i], bytes: [rawDocument, rawImage][i] });
  await journey.prepare({ jobId, companyId: 'synthetic', article: source(0), media: [source(1)], featured: { sourceId: originals[1].id } },
    Object.fromEntries(lockedOriginals.map(file => [file.id, file.etag])), {
      profiles: { synthetic: 'en' }, authorize: () => true,
      async propose(request) {
        return JSON.stringify({ version: 1, kind: 'proposal', diagnostics: [],
          blocks: body.map((text, paragraph) => ({
            role: ['headline', 'summary', 'heading', 'body', 'body'][paragraph], text,
            refs: [{ paragraph, run: 0, start: 0, end: request.paragraphs[paragraph].runs[0].length }],
          })),
        });
      },
    }, async binding => {
      fixture.candidateHash = binding.candidateHash;
      return { actor: operator, action: 'approve', reason: 'Mock editorial approval', binding };
    }, Date.now());
  env.TEAMS_WEBHOOK_URL = 'mock ordinary run only';
  expect((await journey.ingest()).status).toBe('notification_unknown');
  delete env.TEAMS_WEBHOOK_URL;
  await db.prepare('INSERT INTO external_run VALUES (1, ?, ?, NULL)').bind(runBinding, preparedFolder).run();
  await db.prepare('INSERT INTO external_originals VALUES (?, ?, ?)').bind(journey.key, rawFolder,
    JSON.stringify(lockedOriginals.map(({ id, etag, name, sha256 }) => ({ id, etag, name, sha256 })))).run();
  const snapshot = await readRecoverySnapshot(db);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(verifyWordPress);
  try {
    const provider = await verify(snapshot);
    const verification = { jobId, operator, inputDigest, messageId, ...posts, sourceCommit: 'mock merged commit',
      checkpointDigest: digest(snapshot), manifestDigest: String(snapshot.local_article_journeys[0].manifest_digest),
      databaseIdentity: digest('db'), backupDigest: digest('backup'), providersDigest: provider.providersDigest,
      safeguardsDigest: digest('mock safeguards') };
    receipt = { verification, approval: { decision: '00000000-0000-4000-8000-000000000020', evidenceDigest: digest(verification) } };
  } finally { fetch.mockRestore(); }
}, 15000);

afterAll(async () => {
  await close?.();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('holds the real prepared package on every source, package or WordPress discrepancy', async () => {
  const baseline = await readRecoverySnapshot(db);
  for (fault of ['raw eTag', 'raw bytes', 'READY identity', 'archive collision', 'extra file', 'missing file', 'READY',
    'manifest.json', 'preparation.json', jobId + '.txt', jobId + '.featured.png', 'different post', 'duplicate posts',
    'published', 'post content', 'category', 'media digest', 'different attachment', 'attachment parent',
    'duplicate attachments', 'CTA']) {
    await expect(recover(), fault).rejects.toThrow();
    expect(moved, fault).toBe(false);
    expect(await readRecoverySnapshot(db), fault).toEqual(baseline);
  }
  fault = '';
}, 20000);

it('moves and verifies the already prepared package with the existing mock draft and card, then replays read-only', async () => {
  await expect(recover()).resolves.toEqual({ status: 'awaiting_editor', moved: true });
  expect(moved).toBe(true);
  const snapshot = await readRecoverySnapshot(db);
  expect(snapshot.article_jobs[0]).toMatchObject({ status: 'archived', wp_post_id: posts.postId, wp_attachment_id: posts.attachmentId });
  expect(snapshot.external_run[0].message_url).toBe(url);
  expect(snapshot.local_article_journeys[0].state).toBe('awaiting_editor');
  await expect(recover()).resolves.toEqual({ status: 'awaiting_editor', moved: false });
  expect(await readRecoverySnapshot(db)).toEqual(snapshot);
});
