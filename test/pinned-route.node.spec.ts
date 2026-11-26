import { afterEach, expect, it, vi } from 'vitest';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';

// Each D1 case starts a fresh workerd runtime and applies the local schema.
vi.setConfig({ testTimeout: 30_000 });

const open: Array<Awaited<ReturnType<typeof createPinnedRouteFixture>>> = [];
afterEach(async () => { await Promise.all(open.splice(0).map(fixture => fixture.close())); });

it('prepares, imports, verifies, archives and replays one pinned sponsored route', async () => {
  const f = await createPinnedRouteFixture();
  open.push(f);
  const prepared = await f.prepare();
  expect((await f.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'clients'").all()).results)
    .toEqual([]);
  expect(JSON.parse(prepared.manifest)).toMatchObject({
    version: 2, company: 'fictional-sponsor-01', job: 'fixture-sponsored-001',
    route: { decision: { child: { termId: 82002 }, parent: { termId: 82001 } } },
  });
  expect(await f.db.prepare('SELECT route FROM routing_job_pins WHERE job_key = ?')
    .bind(prepared.key).first()).toBeTruthy();
  const outcomes = await f.dispatch();
  expect(outcomes).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  expect(f.providerState()).toMatchObject({
    draft: { status: 'draft', categoryIds: [82002], contentVerified: true, mediaVerified: true, promotionVerified: true },
    cards: 1, archived: true,
  });
  expect(f.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });

  expect(await f.db.prepare('SELECT source_etag, status FROM article_jobs WHERE file_id = ?')
    .bind(prepared.key).first()).toEqual({ source_etag: prepared.manifestDigest, status: 'archived' });
  const retained = await f.db.prepare('SELECT evidence FROM local_article_journeys WHERE job_key = ?')
    .bind(prepared.key).first<string>('evidence');
  expect(JSON.parse(retained!)).toMatchObject({ categoryIds: [82002], routeDecisionDigest: JSON.parse(prepared.manifest).routeDecisionDigest });
  const eventCount = await f.db.prepare('SELECT count(*) AS count FROM local_article_events').first('count');
  const beforeReplay = f.effects();
  expect(await f.dispatch()).toEqual(outcomes);
  expect(f.effects()).toEqual(beforeReplay);
  expect(f.providerState().cards).toBe(1);

  f.editorChangesCategories([82002, 90001]);
  const replay = await f.dispatch();
  expect(replay).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived',
    editorialCategoryChange: { accepted: [82002], current: [82002, 90001] } } }]);
  expect(f.providerState().draft?.categoryIds).toEqual([82002, 90001]);
  expect(f.effects()).toEqual(beforeReplay);
  expect(await f.db.prepare('SELECT count(*) AS count FROM local_article_events').first('count')).toBe(eventCount);
  expect(await f.db.prepare('SELECT evidence FROM local_article_journeys WHERE job_key = ?')
    .bind(prepared.key).first('evidence')).toBe(retained);
});
