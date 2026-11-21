import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { LocalArticleJourney, type LocalPackageStore } from '../src/local-article-journey';
import type { PipelineDependencies } from '../src/article-pipeline';
import type { Submission } from '../src/editorial-preparation';
import type { Binding, TransformInputs, TransformOptions } from '../src/editorial-transform';
import { sendTeamsAdaptiveCard, type ClientConfig, type Env, type FormattedArticle } from '../src/index';
import type { PromotionSpec } from '../src/promo-cta';

const body = ['Workshop news', 'Meet the team.', 'Details', 'Product A costs R99.', 'Our team can help.'];
const rawDocument = zipSync({
  '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
  '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
  'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body.map(line => '<w:p><w:r><w:t>' + line + '</w:t></w:r></w:p>').join('') + '</w:body></w:document>'),
});
const rawImage = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwaDgAAAKEAYEml6crAAAAAElFTkSuQmCC', 'base64',
));
const ctaLines = ['CTA opskrif: Shop', 'CTA teks: See the range.', 'CTA bestemming: https://example.com/range',
  'CTA knoppie: Browse', 'CTA slot: Visit the shop.', 'CTA beeld: featured'];
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const client: ClientConfig = {
  company_slug: 'synthetic', company_name: 'Synthetic advertiser', wp_site_url: 'https://wordpress.test',
  novamira_mcp_url: 'https://wordpress.test/mcp', wp_auth_header: '', default_category_id: 73, style_notes: null,
};
const now = Date.parse('2026-11-21T12:00:00.000Z');
const future = '2026-11-22T12:00:00.000Z';
let runtime: Miniflare;
let db: D1Database;
let persistence: string;

async function startDatabase() {
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response(null, { status: 404 }); } }',
    compatibilityDate: '2026-11-18', d1Databases: { watcher_state: 'local-e2e' }, resourcePersistencePath: persistence,
  }));
  db = await runtime.getD1Database('watcher_state') as unknown as D1Database;
}

beforeAll(async () => {
  persistence = await mkdtemp(join(tmpdir(), 'article-watcher-e2e-'));
  await startDatabase();
  const sql = async (name: string) => readFile(new URL(name, import.meta.url), 'utf8');
  await db.prepare(`CREATE TABLE processed_files (
    file_id TEXT PRIMARY KEY, etag TEXT, status TEXT, wp_post_id INTEGER, processed_at TEXT)`).run();
  for (const path of ['../migrations/0001_article_claims.sql', '../migrations/0002_article_pipeline.sql',
    '../migrations/0003_article_promotion.sql', './fixtures/e2e/local-schema.sql']) {
    const statements = (await sql(path)).replace(/^--.*$/gm, '').trim().split(/;\s*(?=(?:CREATE|ALTER|$))/);
    for (const statement of statements.filter(Boolean)) await db.prepare(statement).run();
  }
});

afterAll(async () => {
  await runtime?.dispose();
  if (persistence) await rm(persistence, { recursive: true });
});

function fixture(jobId: string, failure?: 'draft' | 'move' | 'teams' | 'marker' | 'manifest' | 'unknown-draft' | 'stage') {
  const storage = new Map<string, Map<string, Uint8Array>>();
  const posts = new Map<string, {
    id: number; digest: string; article: FormattedArticle; category: number; image?: Uint8Array;
    cta?: PromotionSpec; featured?: number | null; at?: string; status: 'draft' | 'future' | 'publish';
  }>();
  const notifications: number[] = [];
  const writes: string[] = [];
  const forbidden = () => { throw new Error('Legacy discovery, extraction or formatting called'); };
  const store: LocalPackageStore = {
    async put(folder, name, bytes) {
      if ((name === 'READY' && failure === 'marker') ||
          (name === 'manifest.json' && failure === 'manifest') ||
          (name === 'preparation.json' && failure === 'stage')) {
        failure = undefined;
        throw new Error('Interrupted before ' + name);
      }
      const files = storage.get(folder) ?? new Map();
      const prior = files.get(name);
      if (prior && hash(prior) !== hash(bytes)) throw new Error('Immutable artifact conflict');
      files.set(name, Uint8Array.from(bytes));
      storage.set(folder, files);
      writes.push(folder + '/' + name);
    },
    async putInExistingFolder(folder, name, bytes) {
      if (!storage.has(folder)) throw new Error('Prepared folder was moved');
      await this.put(folder, name, bytes);
    },
    async read(folder, name) {
      const bytes = storage.get(folder)?.get(name);
      if (!bytes) throw new Error('Missing artifact: ' + name);
      return Uint8Array.from(bytes);
    },
    async location(ready, archive) {
      if (storage.has(ready) === storage.has(archive)) throw new Error('Package location ambiguous');
      return storage.has(archive) ? 'archived' : 'ready';
    },
    async move(ready, archive) {
      const files = storage.get(ready);
      if (!files || storage.has(archive)) throw new Error('Unresolved move');
      storage.set(archive, files);
      storage.delete(ready);
      if (failure === 'move') {
        failure = undefined;
        throw new Error('Lost move response');
      }
    },
  };
  const post = () => [...posts.values()][0];
  const importer: PipelineDependencies = {
    graphToken: forbidden, extract: forbidden, format: forbidden,
    createDraft: vi.fn(async (config, article, key, digest) => {
      if (posts.has(key)) throw new Error('Draft created twice');
      posts.set(key, { id: 21, article, digest, status: 'draft', category: config.default_category_id });
      if (failure === 'draft' || failure === 'unknown-draft') {
        if (failure === 'draft') failure = undefined;
        throw new Error('Lost draft response');
      }
      return 21;
    }),
    async attachImage(_, postId, __, ___, name, bytes) {
      expect(postId).toBe(post().id);
      expect(name).toBe(jobId + '.featured.png');
      post().image = bytes;
      return 31;
    },
    async writePromotion(_, postId, __, ___, spec, attachment) {
      expect(postId).toBe(post().id);
      post().cta = spec;
      post().featured = attachment;
    },
    async notify(...args) {
      const [env, config, , postId] = args;
      expect(config.company_slug).toBe(client.company_slug);
      expect(post().image).toEqual(rawImage);
      expect(post().cta?.url).toBe('https://example.com/range');
      const webhook = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        expect(url).toBe(env.TEAMS_WEBHOOK_URL);
        expect(init?.method).toBe('POST');
        const card = JSON.parse(String(init?.body)).attachments[0].content;
        expect(card.actions).toEqual([{
          type: 'Action.OpenUrl', title: 'Review Draft in WordPress',
          url: 'https://wordpress.test/wp-admin/post.php?post=21&action=edit',
        }]);
        expect(card.body[1].facts).toContainEqual({
          title: 'Editorial QA:', value: 'Approved canonical package; WordPress editorial scheduling pending',
        });
        notifications.push(postId);
        if (failure === 'teams') throw new Error('Lost Teams response');
        return new Response(null, { status: 204 });
      });
      try {
        await sendTeamsAdaptiveCard(...args);
      } finally {
        webhook.mockRestore();
      }
    },
  };
  const verifyContent = () => {
    expect(post().category).toBe(73);
    expect(post().article).toMatchObject({ title: 'Workshop news', excerpt: 'Meet the team.' });
    expect(post().article.content_html).toContain('Product A costs R99.');
    expect(post().image).toEqual(rawImage);
    expect(post().featured).toBe(31);
    expect(post().cta).toEqual({
      heading: 'Shop', body: 'See the range.', url: 'https://example.com/range', buttonLabel: 'Browse',
      closingText: 'Visit the shop.', image: 'featured', placement: 'auto',
    });
  };
  const wp: ConstructorParameters<typeof LocalArticleJourney>[5] = {
    async findDraft(key, digest) {
      if (failure === 'unknown-draft' && posts.has(key)) throw new Error('WordPress lookup unavailable');
      const found = posts.get(key);
      if (found && found.digest !== digest) throw new Error('Draft revision mismatch');
      return found?.id ?? null;
    },
    async verifyDraft(job) {
      expect(job).toMatchObject({ wp_post_id: 21, wp_attachment_id: 31, promo_status: 'written' });
      expect(post().status).toBe('draft');
      verifyContent();
    },
    async authorize(session, company, postId) {
      return session === 'editor-session' && company === client.company_slug && postId === 21 ? 'fixture-editor' : null;
    },
    schedule: vi.fn(async (postId, at) => {
      expect(postId).toBe(post().id);
      post().at = at;
      post().status = 'future';
    }),
    async observe() { return { status: post().status, at: post().at, url: 'https://wordpress.test/article' }; },
    async verifyPublished(postId, url) {
      expect(postId).toBe(post().id);
      expect(url).toBe('https://wordpress.test/article');
      expect(post().status).toBe('publish');
      verifyContent();
    },
  };
  const currentInputs = (): TransformInputs => ({ cta: { authority: 'fixture-campaign', lines: ctaLines } });
  const open = (config = client, inputs = currentInputs()) => new LocalArticleJourney(
    { watcher_state: db, TEAMS_WEBHOOK_URL: 'https://teams.test/hook' } as Env, config, jobId, store, importer, wp, inputs,
  );
  function advanceScheduler(time: number) {
    const draft = post();
    if (draft.status === 'future' && draft.at && time >= Date.parse(draft.at)) draft.status = 'publish';
  }
  const source: Submission = {
    companyId: client.company_slug, jobId,
    article: { id: 'original-doc', name: 'Advertiser submission 21 Nov.docx', bytes: rawDocument },
    media: [{ id: 'original-image', name: 'Use this image please.png', bytes: rawImage }],
    featured: { sourceId: 'original-image' },
  };
  const options: TransformOptions = {
    profiles: { synthetic: 'en' },
    authorize: decision => decision.actor === 'fixture-editor',
    propose: vi.fn(async request => JSON.stringify({
      version: 1, kind: 'proposal',
      blocks: body.map((text, paragraph) => ({
        role: ['headline', 'summary', 'heading', 'body', 'body'][paragraph], text,
        refs: [{ paragraph, run: 0, start: 0, end: request.paragraphs[paragraph].runs[0].length }],
      })),
      diagnostics: [],
    })),
  };
  const prepare = (action: 'approve' | 'reject' = 'approve', lines = ctaLines,
    inputs: TransformInputs = { cta: { authority: 'fixture-campaign', lines } }, config = client) =>
    open(config, inputs).prepare(source, { 'original-doc': 'doc-etag', 'original-image': 'image-etag' },
      options,
      async (binding: Binding) => ({ binding, actor: 'fixture-editor', reason: 'Reviewed exact package', action }), now);
  const retry = () => db.prepare('UPDATE article_jobs SET retry_after = NULL WHERE file_id = ?').bind(open().key).run();
  const history = () => db.prepare('SELECT stage, evidence FROM local_article_events WHERE job_key = ? ORDER BY sequence')
    .bind(open().key).all<{ stage: string; evidence: string }>();
  return { advanceScheduler, store, storage, posts, post, open, prepare, source, options, notifications, writes, importer, wp, retry, history };
}

it('runs raw DOCX through approved package, draft and independently observed publication', async () => {
  const f = fixture('whole-job');
  expect(await f.prepare()).toBe('ready');
  expect(await f.prepare()).toBe('ready');
  expect(f.options.propose).toHaveBeenCalledTimes(1);
  const journey = f.open();
  expect(f.writes.at(-1)).toBe(journey.ready + '/READY');
  const manifest = JSON.parse(Buffer.from(await f.store.read(journey.ready, 'manifest.json')).toString());
  expect(manifest).toMatchObject({
    version: 1, company: 'synthetic', job: 'whole-job', article: { name: 'whole-job.txt' },
    featured: { name: 'whole-job.featured.png', sha256: hash(rawImage), sourceId: 'original-image', sourceETag: 'image-etag' },
    originals: [
      { name: f.source.article.name, sha256: hash(rawDocument), etag: 'doc-etag' },
      { name: f.source.media[0].name, sha256: hash(rawImage), etag: 'image-etag' },
    ],
    publication: { exception: 'date_missing' },
  });
  expect((await journey.ingest()).status).toBe('archived');
  expect(f.storage.has(journey.ready)).toBe(false);
  expect(f.storage.get(journey.archive)?.size).toBe(5);
  expect(f.notifications).toEqual([21]);
  expect((await f.open().ingest()).status).toBe('archived');
  expect(f.notifications).toEqual([21]);
  await expect(journey.schedule('viewer', 21, future, now)).rejects.toThrow('not authorized');
  await expect(journey.schedule('editor-session', 22, future, now)).rejects.toThrow('not authorized');
  await expect(journey.schedule('editor-session', 21, '', now)).rejects.toThrow('future UTC');
  expect(f.wp.schedule).not.toHaveBeenCalled();
  await journey.schedule('editor-session', 21, future, now);
  await expect(journey.schedule('editor-session', 21, future, now)).rejects.toThrow('not awaiting');
  expect(f.wp.schedule).toHaveBeenCalledTimes(1);
  // The stub scheduler advances after its configured time, independently of the journey.
  f.advanceScheduler(Date.parse(future) - 1);
  expect(f.post().status).toBe('future');
  f.advanceScheduler(Date.parse(future));
  await f.open().reconcilePublication();
  expect(f.posts.size).toBe(1);
  expect(await f.store.read(journey.raw, f.source.article.name)).toEqual(rawDocument);
  expect(await f.store.read(journey.raw, f.source.media[0].name)).toEqual(rawImage);
  const { results } = await f.history();
  expect(results.map(event => event.stage)).toEqual(expect.arrayContaining([
    'received', 'awaiting_review', 'ready', 'import:draft_created', 'import:media_complete',
    'import:notification_sent', 'import:archived', 'awaiting_editor', 'schedule_requested', 'scheduled', 'published',
  ]));
  expect(JSON.parse(results.at(-1)!.evidence)).toMatchObject({ actor: 'fixture-editor', postId: 21, at: future });
});

it.each(['draft', 'move'] as const)('reconciles an interrupted %s with the same draft and package', async failure => {
  const f = fixture('retry-' + failure, failure);
  await f.prepare();
  await expect(f.open().ingest()).rejects.toThrow('Lost ' + failure + ' response');
  await f.retry();
  expect((await f.open().ingest()).status).toBe('archived');
  expect(f.importer.createDraft).toHaveBeenCalledTimes(1);
  expect(f.options.propose).toHaveBeenCalledTimes(1);
  expect(f.notifications).toEqual([21]);
});

it.each([
  ['marker', 'READY'],
  ['manifest', 'manifest.json'],
] as const)('recovers persisted approval after restart with missing %s', async (failure, name) => {
  const f = fixture(failure, failure);
  await expect(f.prepare()).rejects.toThrow('Interrupted before ' + name);
  await expect(f.open().ingest()).rejects.toThrow('Missing artifact: ' + name);
  await runtime.dispose();
  await startDatabase();
  expect(await f.prepare()).toBe('ready');
  expect((await f.open().ingest()).status).toBe('archived');
  expect(f.options.propose).toHaveBeenCalledTimes(1);
});

it('holds when a prior draft outcome cannot be verified', async () => {
  const f = fixture('ambiguous-draft', 'unknown-draft');
  await f.prepare();
  await expect(f.open().ingest()).rejects.toThrow('Lost draft response');
  await f.retry();
  await expect(f.open().ingest()).rejects.toThrow('lookup unavailable');
  expect(f.importer.createDraft).toHaveBeenCalledTimes(1);
  expect(f.notifications).toEqual([]);
});

it('preserves notification_unknown and never re-sends an ambiguous Teams notification', async () => {
  const f = fixture('ambiguous-teams', 'teams');
  await f.prepare();
  expect((await f.open().ingest()).status).toBe('notification_unknown');
  expect((await f.open().ingest()).status).toBe('notification_unknown');
  expect(f.notifications).toEqual([21]);
  await expect(f.open().schedule('editor-session', 21, future, now)).rejects.toThrow('Verified draft');
});

it('rejects changed intake under the same job identity', async () => {
  const f = fixture('duplicate-intake');
  await f.prepare();
  f.source.article.name = 'Different revision.docx';
  await expect(f.prepare()).rejects.toThrow('different intake revision');
  expect(f.options.propose).toHaveBeenCalledTimes(1);
});

it('blocks rejected proposals and malformed CTA or media before Ready or draft creation', async () => {
  const rejected = fixture('rejected');
  expect(await rejected.prepare('reject')).toBe('rejected');
  await expect(rejected.open().ingest()).rejects.toThrow('no approved Ready');
  const badCta = fixture('bad-cta');
  await expect(badCta.prepare('approve', ['CTA bestemming: http://example.com'])).rejects.toThrow('invalid_cta');
  const badMedia = fixture('bad-media');
  badMedia.source.media[0].bytes = Uint8Array.of(1, 2);
  await expect(badMedia.prepare()).rejects.toThrow('invalid_media');
  for (const f of [rejected, badCta, badMedia]) {
    expect(f.storage.has(f.open().ready)).toBe(false);
    expect(f.posts.size).toBe(0);
  }
});

it('rejects altered package media before any WordPress action', async () => {
  const f = fixture('tampered');
  await f.prepare();
  const journey = f.open();
  f.storage.get(journey.ready)!.set('tampered.featured.png', Uint8Array.of(1));
  await expect(journey.ingest()).rejects.toThrow('Package artifact changed');
  expect(f.posts.size).toBe(0);
});

it('allows safe draft ingestion for a late publication date', async () => {
  const f = fixture('late-date');
  f.source.plannedPublishAt = '2026-11-20T12:00:00.000Z';
  await f.prepare();
  const journey = f.open();
  const manifest = JSON.parse(Buffer.from(await f.store.read(journey.ready, 'manifest.json')).toString());
  expect(manifest.publication.exception).toBe('late_submission');
  expect((await journey.ingest()).status).toBe('archived');
  expect(f.post().status).toBe('draft');
  await expect(journey.schedule('editor-session', 21, f.source.plannedPublishAt, now)).rejects.toThrow('future UTC');
});

it('records an actionable hold when staging fails before durable approval', async () => {
  const f = fixture('stage-error', 'stage');
  await expect(f.prepare()).rejects.toThrow('Interrupted before preparation.json');
  expect(await f.prepare()).toBe('needs_attention');
  expect(f.storage.get(f.open().ready)?.has('READY')).toBe(false);
  await expect(f.open().ingest()).rejects.toThrow('no approved Ready package');
  const { results } = await f.history();
  expect(results.at(-1)).toMatchObject({ stage: 'needs_attention', evidence: expect.stringContaining('preparation.json') });
});

it('uses one ingestion claim when two callers attempt the same Ready package', async () => {
  const f = fixture('concurrent');
  await f.prepare();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = f.wp.findDraft;
  f.wp.findDraft = async (key, digest) => {
    entered.resolve();
    await release.promise;
    return original(key, digest);
  };
  const first = f.open().ingest();
  await entered.promise;
  try {
    expect((await f.open().ingest()).status).toBe('claimed');
    expect(f.importer.createDraft).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    expect((await first).status).toBe('archived');
  }
  expect(f.importer.createDraft).toHaveBeenCalledTimes(1);
});

it.each([
  ['value', { cta: { authority: 'fixture-campaign', lines: ctaLines.map(line => line.replace('/range', '/new')) } }],
  ['authority', { cta: { authority: 'different-authority', lines: ctaLines } }],
  ['protected-literals', { cta: { authority: 'fixture-campaign', lines: ctaLines }, protectedLiterals: ['R99'] }],
] satisfies [string, TransformInputs][])('holds a duplicate intake with changed authoritative %s', async (field, inputs) => {
  const f = fixture('changed-' + field, 'marker');
  await expect(f.prepare()).rejects.toThrow('Interrupted before READY');
  await expect(f.prepare('approve', ctaLines, inputs))
    .rejects.toThrow('reconciliation');
  expect(f.storage.get(f.open().ready)?.has('READY')).toBe(false);
  expect(await f.prepare()).toBe('ready');
  await expect(f.open(client, inputs).ingest()).rejects.toThrow('reconciliation');
  expect(f.options.propose).toHaveBeenCalledTimes(1);
  expect(f.posts.size).toBe(0);
});

it.each([
  ['site', { wp_site_url: 'https://different.test' }],
  ['endpoint', { novamira_mcp_url: 'https://different.test/mcp' }],
  ['category', { default_category_id: 74 }],
] as const)('blocks a fresh journey using a different WordPress %s', async (field, change) => {
  const f = fixture('changed-' + field);
  await f.prepare();
  const config = { ...client, ...change };
  await expect(f.open(config).ingest()).rejects.toThrow('reconciliation');
  await expect(f.prepare('approve', ctaLines, undefined, config)).rejects.toThrow('reconciliation');
  expect(f.posts.size).toBe(0);
  expect((await f.open().ingest()).status).toBe('archived');
  await expect(f.open(config).ingest()).rejects.toThrow('reconciliation');
  expect(f.posts.size).toBe(1);
});

it('checks the destination before recovering a lost create response using the same job key', async () => {
  const f = fixture('changed-after-create', 'draft');
  await f.prepare();
  await expect(f.open().ingest()).rejects.toThrow('Lost draft response');
  await f.retry();
  const changed = f.open({ ...client, novamira_mcp_url: 'https://different.test/mcp' });
  await expect(changed.ingest()).rejects.toThrow('reconciliation');
  expect(f.importer.createDraft).toHaveBeenCalledTimes(1);
  expect(f.notifications).toEqual([]);
  const sameDestination = f.open({ ...client, wp_auth_header: 'fixture-rotated-auth' });
  expect((await sameDestination.ingest()).status).toBe('archived');
  expect(f.importer.createDraft).toHaveBeenCalledTimes(1);
});
