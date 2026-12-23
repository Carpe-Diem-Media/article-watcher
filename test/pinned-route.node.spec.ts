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

it('hands off two independently approved sponsors using their exact pinned child categories', async () => {
  const first = await createPinnedRouteFixture({ slot: 'first' });
  open.push(first);
  const second = await createPinnedRouteFixture({ slot: 'second', db: first.db });
  open.push(second);

  const firstReady = await first.prepare();
  const secondReady = await second.prepare();
  // Both jobs already have immutable pins when the active policy changes the first sponsor's category.
  await first.supersede(true);

  const posts = [];
  for (const [fixture, prepared, category] of [[first, firstReady, 82002], [second, secondReady, 82003]] as const) {
    const originals = async () => Promise.all((await fixture.provider.files(fixture.setup.raw.id)).map(async file => ({
      file, bytes: await fixture.provider.read(file.id, file.size),
    })));
    const before = await originals();
    expect(JSON.parse(prepared.manifest).route.decision.child.termId).toBe(category);
    const result = await fixture.dispatch();
    expect(result).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
    const { draft, cards } = fixture.providerState();
    expect(draft).toMatchObject({ packageKey: prepared.key, manifestDigest: prepared.manifestDigest,
      status: 'draft', categoryIds: [category], contentVerified: true, mediaVerified: true, promotionVerified: true });
    posts.push(draft!.postId);
    expect(cards).toBe(1);
    expect(await fixture.provider.folder(fixture.setup.ready.id)).toMatchObject({
      id: fixture.setup.ready.id, parent: fixture.setup.destination.archiveParent,
    });
    expect(await originals()).toEqual(before);
    expect(await first.db.prepare('SELECT state FROM local_article_journeys WHERE job_key = ?')
      .bind(prepared.key).first('state')).toBe('awaiting_editor');
    expect(await fixture.dispatch()).toEqual(result);
    expect(fixture.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });
  }
  expect(new Set(posts).size).toBe(2);
});

it('stops before editorial handoff when WordPress returns an extra parent category', async () => {
  const fixture = await createPinnedRouteFixture();
  open.push(fixture);
  await fixture.prepare();
  fixture.hooks.afterProviderMutation = effect => {
    if (effect === 'draft') fixture.editorChangesCategories([82002, 82001], false);
  };
  const [result] = await fixture.dispatch();
  expect(result.status).toBe('rejected');
  if (result.status === 'rejected') expect(result.reason.message).toMatch(/category differs from the pinned singleton/);
  expect(fixture.effects()).toEqual({ draft: 1, media: 0, promotion: 0, teams: 0, archive: 0 });
  expect(fixture.providerState()).toMatchObject({ cards: 0, archived: false });
});


it('uses only top-level Promosies for the isolated pilot standard post with a verified promotion', async () => {
  const f = await createPinnedRouteFixture({ slot: 'first', rootSponsor: true });
  open.push(f);
  const prepared = await f.prepare();
  expect(JSON.parse(prepared.manifest).route.decision).toMatchObject({
    company: 'offline-sponsor-01', profile: 'sponsored', child: { taxonomy: 'category', termId: 673, parentId: 0 }, parent: null,
  });
  const result = await f.dispatch();
  expect(result).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
  expect(f.providerState().draft).toMatchObject({
    status: 'draft', categoryIds: [673], mediaVerified: true, promotionVerified: true,
  });
  expect(await f.db.prepare('SELECT state FROM local_article_journeys WHERE job_key = ?')
    .bind(prepared.key).first('state')).toBe('awaiting_editor');
  expect(await f.dispatch()).toEqual(result);
  expect(f.effects()).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1, archive: 1 });
});
