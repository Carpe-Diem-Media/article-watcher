import { env } from 'cloudflare:test';
import { beforeAll, expect, it, vi } from 'vitest';
import { importPreparedArticle, runArticlePipeline, type PipelineDependencies } from '../src/article-pipeline';
import type { ClientConfig, Env } from '../src/index';
// @ts-expect-error Vitest loads this SQL fixture as text.
import checkpoints from '../migrations/0002_article_pipeline.sql?raw';
// @ts-expect-error Vitest loads this SQL fixture as text.
import promotions from '../migrations/0003_article_promotion.sql?raw';

beforeAll(async () => {
  const db = env.watcher_state;
  const createProcessed = `CREATE TABLE processed_files (
    file_id TEXT PRIMARY KEY, etag TEXT, status TEXT, wp_post_id INTEGER, processed_at TEXT)`;
  const statements = [createProcessed, checkpoints, promotions].join(';')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  for (const statement of statements) await db.prepare(statement).run();
});

it('runs the prepared-package entry point against D1 inside the isolated Worker runtime', async () => {

  const client: ClientConfig = {
    company_slug: 'synthetic', company_name: 'Synthetic advertiser', wp_site_url: 'https://wordpress.test',
    novamira_mcp_url: 'https://wordpress.test/mcp', wp_auth_header: '', default_category_id: 73, style_notes: null,
  };
  const forbidden = () => { throw new Error('Legacy discovery, extraction or formatting called'); };
  const adapters: PipelineDependencies = {
    graphToken: forbidden, extract: forbidden, format: forbidden, attachImage: forbidden,
    createDraft: vi.fn(async () => 21),
    writePromotion: vi.fn(async () => {}),
    notify: vi.fn(async () => {}),
  };
  const packageInput = {
    key: 'package:synthetic:worker-fixture', digest: 'fixture-digest', requestedDate: null,
    readyFolder: '01-ready-for-wp/synthetic/worker-fixture',
    archiveFolder: '02-drafts-created/synthetic/worker-fixture',
    article: { name: 'worker-fixture.txt', text: [
      '1 - Opskrif', 'Workshop', '2 - Samevatting van artikel', 'Meet the team.',
      '3 - Subopskrif 1', 'Details', 'Product A costs R99.',
      '4 - Oproep tot aksie', 'CTA opskrif: Shop', 'CTA teks: See the range.',
      'CTA bestemming: https://example.com/range', 'CTA knoppie: Browse',
      'CTA slot: Visit the shop.', 'CTA beeld: none', '',
    ].join('\n') },
    findDraft: vi.fn(async () => null),
    verifyDraft: vi.fn(async () => {}),
    archive: vi.fn(async () => {}),
  };
  const bindings: Env = { ...env, TEAMS_WEBHOOK_URL: 'https://teams.test/hook' };
  const execute = () => importPreparedArticle(bindings, client, packageInput, adapters);
  expect(await execute()).toMatchObject({ wp_post_id: 21, status: 'archived', promo_status: 'written' });
  expect(await execute()).toMatchObject({ wp_post_id: 21, status: 'archived' });
  expect(adapters.createDraft).toHaveBeenCalledTimes(1);
  expect(adapters.writePromotion).toHaveBeenCalledTimes(1);
  expect(packageInput.verifyDraft).toHaveBeenCalledTimes(1);
  expect(adapters.notify).toHaveBeenCalledTimes(1);
  expect(packageInput.archive).toHaveBeenCalledTimes(1);
});

it('resumes legacy jobs without claiming prepared rows ahead of the recovery limit', async () => {
  const db = env.watcher_state;
  await db.prepare('CREATE TABLE clients (company_slug TEXT PRIMARY KEY, default_category_id INTEGER)').run();
  await db.prepare("INSERT INTO clients VALUES ('mixed', 73)").run();
  const preparedIds = Array.from({ length: 5 }, (_, index) => 'package:mixed:pending-' + index);
  const legacyId = 'ordinary-graph-item';
  const seed = db.prepare(`INSERT INTO article_jobs
    (file_id, source_etag, source_name, client_slug, ready_folder_id, archive_folder_id, source_created_at,
     created_at, updated_at, status, wp_post_id, media_status, promo_status, notification_status)
    VALUES (?, 'etag', 'article.txt', 'mixed', 'ready', 'archive', ?, ?, ?, 'archive_pending', 21,
      'missing', 'not_provided', 'sent')`);
  const earlier = '2026-01-01T00:00:00.000Z';
  const later = '2026-01-02T00:00:00.000Z';
  await db.batch([
    ...preparedIds.map(id => seed.bind(id, earlier, earlier, earlier)),
    seed.bind(legacyId, later, later, later),
  ]);
  const graphCalls: string[] = [];
  const graph = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const endpoint = new URL(String(url));
    expect(endpoint.origin).toBe('https://graph.microsoft.com');
    const path = decodeURIComponent(endpoint.pathname);
    graphCalls.push(path);
    if (path.endsWith('/mixed-folder:/01-ready-for-wp')) return Response.json({ id: 'ready' });
    if (path.endsWith('/mixed-folder:/02-drafts-created')) return Response.json({ id: 'archive' });
    if (path.endsWith('/ready/children')) return Response.json({ value: [] });
    if (path.endsWith('/children')) return Response.json({ value: [{ id: 'mixed-folder', name: 'mixed', folder: {} }] });
    if (path.endsWith('/' + legacyId)) return Response.json({ parentReference: { id: 'archive' } });
    throw new Error('Unexpected Graph item: ' + path);
  });
  const forbidden = () => { throw new Error('Archive recovery must not repeat earlier stages'); };
  try {
    const result = await runArticlePipeline({ ...env, DRIVE_ID: 'fixture-drive' }, {
      companySlug: 'mixed', maxFiles: 1,
    }, {
      graphToken: async () => 'fixture', extract: forbidden, format: forbidden, createDraft: forbidden,
      attachImage: forbidden, writePromotion: forbidden, notify: forbidden,
    });
    expect(result).toMatchObject({ attemptedCount: 1, processedCount: 1 });
    expect(graphCalls.some(path => path.includes('/package:'))).toBe(false);
    const columns = 'SELECT status, attempts, lease_until, last_error FROM article_jobs WHERE file_id = ?';
    expect(await db.prepare(columns).bind(legacyId).first()).toMatchObject({ status: 'archived', attempts: 1 });
    for (const id of preparedIds) {
      expect(await db.prepare(columns).bind(id).first()).toEqual({
        status: 'archive_pending', attempts: 0, lease_until: null, last_error: null,
      });
    }
  } finally {
    graph.mockRestore();
  }
});
