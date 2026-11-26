import { readFile } from 'node:fs/promises';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { expect, it, vi } from 'vitest';
import { unstable_splitSqlQuery } from 'wrangler';
import { RoutePackages, selectPackageMode } from '../src/routing/route-package';
import { LocalArticleJourney } from '../src/local-article-journey';
import type { ReadySetup } from '../src/trusted-ready';

// Each D1 case starts a fresh workerd runtime and applies the local schema.
vi.setConfig({ testTimeout: 30_000 });

it('requires independent mode authority for a versioned setup', async () => {
  const setup = { admissionMode: 'route-aware-v2' } as ReadySetup;
  await expect(selectPackageMode(setup)).rejects.toThrow('admission');
  expect(RoutePackages).toBeDefined();
});

it('requires the previous READY update to have changed exactly one row in isolated D1', async () => {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response() } }',
    compatibilityDate: '2026-11-18', d1Databases: { watcher_state: 'pin-isolated' },
  }));
  try {
    const db = await runtime.getD1Database('watcher_state') as unknown as D1Database;
    for (const name of ['migrations/0004_routing_policies.sql', 'test/fixtures/e2e/local-schema.sql', 'migrations/0005_pinned_routes.sql']) {
      if (name.includes('local-schema')) await db.prepare('CREATE TABLE article_jobs (file_id TEXT PRIMARY KEY)').run();
      const sql = await readFile(new URL('../' + name, import.meta.url), 'utf8');
      await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
    }
    const tables = await db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'clients'").all();
    expect(tables.results).toEqual([]);
    await db.prepare("INSERT INTO local_article_journeys VALUES ('package:fixture:job', 'intake', 'awaiting_review', NULL, NULL, '{}')").run();
    await expect(db.batch([
      db.prepare("UPDATE local_article_journeys SET state = 'ready' WHERE job_key = 'package:fixture:job'"),
      db.prepare("INSERT INTO routing_job_pins (job_key) VALUES (NULL)"),
    ])).rejects.toThrow();
    expect(await db.prepare("SELECT state FROM local_article_journeys WHERE job_key = 'package:fixture:job'").first('state'))
      .toBe('awaiting_review');
  } finally { await runtime.dispose(); }
});

// An authenticated v2 singleton must reach pin validation in the existing dispatcher.
it('admits the v2 singleton shape only with authenticated routing configuration', async () => {
  const { dispatchReadyPair } = await import('../src/ready-dispatch');
  const setup = { company: 'fixture', job: 'job', admissionMode: 'route-aware-v2' } as ReadySetup;
  await expect(dispatchReadyPair(JSON.stringify([{ setup }]), {} as never, {} as never))
    .rejects.toThrow('route-aware dispatch authority');
});

it('keeps routed jobs at draft handoff and denies publication entry points before provider access', async () => {
  const journey = new LocalArticleJourney({} as never, {
    company_slug: 'fixture', wp_site_url: 'https://fixture.test',
    novamira_mcp_url: 'https://fixture.test/mcp', default_category_id: 82002,
  } as never, 'job', {} as never, {} as never, {} as never, {}, {
    route: { decision: { child: { termId: 82002 } }, decisionDigest: 'a'.repeat(64) } as never,
  });
  await expect(journey.schedule('session', 1, '2026-11-26T12:00:00.000Z', 0)).rejects.toThrow('draft handoff');
  await expect(journey.reconcilePublication()).rejects.toThrow('draft handoff');
});
