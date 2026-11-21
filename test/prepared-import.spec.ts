import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { importPreparedArticle, type PipelineDependencies } from '../src/article-pipeline';
import type { ClientConfig, Env } from '../src/index';
// @ts-expect-error Vitest loads this SQL fixture as text.
import checkpoints from '../migrations/0002_article_pipeline.sql?raw';
// @ts-expect-error Vitest loads this SQL fixture as text.
import promotions from '../migrations/0003_article_promotion.sql?raw';

it('runs the prepared-package entry point against D1 inside the isolated Worker runtime', async () => {
  const db = env.watcher_state;
  const createProcessed = `CREATE TABLE processed_files (
    file_id TEXT PRIMARY KEY, etag TEXT, status TEXT, wp_post_id INTEGER, processed_at TEXT)`;
  const statements = [createProcessed, checkpoints, promotions].join(';')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  for (const statement of statements) await db.prepare(statement).run();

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
