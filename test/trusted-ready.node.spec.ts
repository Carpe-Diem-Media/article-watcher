import { spawnSync } from 'node:child_process';
import { preflightStagingPair, readStagingReadyRow } from '../src/staging-preflight';
import { sharePoint, sha256, stagingOrigin, stagingEndpoint } from '../src/external-e2e-adapters';
import { parseAdvertorial } from '../src/article-content';
import { dispatchReadyPair } from '../src/ready-dispatch';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { chmod, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createStagingReadAdapter, observeLoopback } from '../scripts/staging-read-adapter.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openLocalDatabase } from '../src/external-e2e-database';
import { canonicalEditorialRevision } from '../src/editorial-preparation';
import { rawImage, ctaLines } from '../src/synthetic-e2e-fixture';
import { prepareTrustedReady, DefinitiveReadyCreateError, type ProducerCheckpoint, type ReadySetup } from '../src/trusted-ready';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

const privateHttpsOrigin = 'https://localhost:10443';
const privateHttpsEndpoint = privateHttpsOrigin + '/wp-json/mcp/novamira';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function database() {
  const directory = await mkdtemp(join(tmpdir(), 'trusted-ready-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const database = await openLocalDatabase(directory);
  cleanup.push(database.close);
  return database.db;
}

function fixture(company: string, db: D1Database, plannedPublishAt?: string, waiver?: string) {
  const job = 'same-job';
  const raw = { id: company + '-raw', parent: company + '-raw-parent' };
  const ready = { id: company + '-ready', parent: company + '-ready-parent' };
  const promotionLines = waiver ? ctaLines.map(line => line === 'CTA beeld: featured' ? 'CTA beeld: none' : line) : ctaLines;
  const rawArticle = new TextEncoder().encode([
    '1 - Opskrif', 'Workshop news', '2 - Samevatting van artikel', 'Meet the team.',
    '3 - Subopskrif 1', 'Details', 'Product A costs R99.', '4 - Oproep tot aksie', ...promotionLines,
  ].join('\n'));
  const article = { id: company + '-article', name: 'Original article.txt', bytes: rawArticle };
  const image = { id: company + '-image', name: 'Original image.png', bytes: rawImage };
  const featured = waiver ? { waiver } : { sourceId: image.id };
  const media = waiver ? [] : [image];
  const originals = [article, ...media].map(file => ({
    id: file.id, name: file.name, parent: raw.id, etag: 'revision-one',
    size: file.bytes.length, sha256: createHash('sha256').update(file.bytes).digest('hex'),
  }));
  const setup: ReadySetup = {
    decision: 'setup-' + company, sourceSha: 'a'.repeat(40), operator: 'operator',
    databaseId: 'isolated-test', company, job, raw, ready, originals, featured,
    plannedPublishAt, language: 'en', inputs: { cta: { authority: 'fixture', lines: promotionLines } },
    editorialRevision: canonicalEditorialRevision({ companyId: company, jobId: job, article,
      media, featured, plannedPublishAt }),
    evaluatedAt: Date.parse('2026-11-23T00:00:00Z'), editor: 'editor',
    destination: { tenant: 'tenant', site: 'site', drive: 'drive', archiveParent: company + '-archive',
      wpOrigin: 'https://' + company + '.test', wpEndpoint: 'https://' + company + '.test/mcp',
      category: 42, databaseFingerprint: company + '-db', uploadsFingerprint: company + '-uploads',
      team: 'team', channel: company + '-channel', mode: 'workflows-webhook' },
  };
  const bytes = new Map([[article.id, rawArticle], [image.id, rawImage]]);
  const files = new Map<string, Uint8Array>();
  const metadata = structuredClone(originals);
  const write = vi.fn(async (name: string, content: Uint8Array) => { files.set(name, content.slice()); });
  const review = vi.fn(async (candidate: { binding: ProducerCheckpoint['decision']['binding'] }) => ({
    binding: candidate.binding, actor: 'editor', reason: 'Reviewed exact copy', action: 'approve' as const,
  }));
  let checkpoint: ProducerCheckpoint | null = null;
  let locked = false;
  const deps: Parameters<typeof prepareTrustedReady>[1] = {
    db, databaseId: setup.databaseId, verifySetup: async () => {},
    review, storage: {
      folder: async (_, id) => id === raw.id ? raw : ready,
      originals: async () => metadata,
      readOriginal: async (_, id) => bytes.get(id)!,
      readyNames: async () => [...files.keys()],
      readReady: async (_, name) => files.get(name) ?? null,
      createReadyFile: async (_, name, content) => { await write(name, content); },
    },
    exclusive: async (_, work) => {
      if (locked) throw new Error('Busy');
      locked = true;
      try {
        return await work({ assertOwner: async () => {}, read: async () => checkpoint,
          record: async value => { if (checkpoint) throw new Error('Conflicting producer checkpoint'); checkpoint = structuredClone(value); } });
      } finally { locked = false; }
    },
  };
  return { setup, deps, run: () => prepareTrustedReady(setup, deps), files, write, metadata, review,
    checkpoint: () => checkpoint, replaceCheckpoint: (value: ProducerCheckpoint | null) => { checkpoint = value; } };
}

it('prepares two isolated companies with the same local job and filenames', async () => {
  const db = await database();
  const a = fixture('company-a', db);
  const b = fixture('company-b', db, '2026-11-22T00:00:00Z');
  const results = await Promise.all([a.run(), b.run()]);
  expect(results.map(result => result.key)).toEqual(['package:company-a:same-job', 'package:company-b:same-job']);
  expect(results.map(result => result.readyFolderId)).toEqual(['company-a-ready', 'company-b-ready']);
  expect(results.map(result => JSON.parse(result.manifest).publication.exception)).toEqual(['date_missing', 'late_submission']);
  expect(results.every(result => result.intakeDigest !== result.decision.binding.revision)).toBe(true);
  expect([...a.files.keys()].at(-1)).toBe('READY');
  expect(await a.run()).toEqual(results[0]);
  expect(a.review).toHaveBeenCalledTimes(1);
  expect(a.write).toHaveBeenCalledTimes(5);
  const events = await db.prepare('SELECT stage FROM local_article_events WHERE job_key = ? ORDER BY sequence')
    .bind(results[0].key).all();
  expect(events.results.map(event => event.stage)).toEqual(['received', 'awaiting_review', 'ready']);
  expect(await db.prepare('SELECT count(*) AS count FROM article_jobs').first('count')).toBe(0);
});

it.each(['id', 'parent', 'etag', 'missing'] as const)('rejects RAW %s drift before preparation', async field => {
  const f = fixture('company-a', await database());
  if (field === 'missing') f.metadata.pop();
  else f.metadata[0][field] = 'different';
  await expect(f.run()).rejects.toThrow(/RAW/);
  expect(f.write).not.toHaveBeenCalled();
});

it('reconciles a marker interruption without repeating approval', async () => {
  const f = fixture('company-a', await database());
  const create = f.deps.storage.createReadyFile;
  f.deps.storage.createReadyFile = async (binding, name, bytes, assertOwner) => {
    if (name === 'READY') throw new Error('Interrupted before marker');
    await create(binding, name, bytes, assertOwner);
  };
  await expect(f.run()).rejects.toThrow('Interrupted before marker');
  expect(f.files.has('READY')).toBe(false);
  f.deps.storage.createReadyFile = create;
  await expect(f.run()).resolves.toMatchObject({ readyFolderId: f.setup.ready.id });
  expect(f.review).toHaveBeenCalledTimes(1);
});

it('rejects a setup outside the verified company allowlist', async () => {
  const f = fixture('company-a', await database());
  f.deps.verifySetup = async setup => {
    if (setup.company !== 'company-b') throw new Error('Unapproved company');
  };
  await expect(f.run()).rejects.toThrow('Unapproved company');
  expect(f.write).not.toHaveBeenCalled();
});

it('blocks an editorial decision for a different report', async () => {
  const f = fixture('company-a', await database());
  f.deps.review = async candidate => ({
    ...await f.review(candidate), binding: { ...candidate.binding, reportHash: 'wrong-report' },
  });
  await expect(f.run()).rejects.toThrow('Editor decision conflicts');
  expect(f.write).not.toHaveBeenCalled();
});

it('rechecks originals after the human review', async () => {
  const f = fixture('company-a', await database());
  f.deps.review = async candidate => {
    f.metadata[0].etag = 'changed-after-review';
    return f.review(candidate);
  };
  await expect(f.run()).rejects.toThrow('RAW inventory or metadata changed');
  expect(f.write).not.toHaveBeenCalled();
});

it('rejects a forged row even when its manifest digest is internally consistent', async () => {
  const db = await database();
  const original = fixture('company-a', db);
  await original.run();
  const untrusted = fixture('company-a', db);
  await expect(untrusted.run()).rejects.toThrow('No matching trusted Ready checkpoint');
  expect(untrusted.write).not.toHaveBeenCalled();
});

it('blocks a changed durable manifest even with the original producer checkpoint', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  await f.run();
  await db.prepare("UPDATE local_article_journeys SET manifest = 'invalid'").run();
  await expect(f.run()).rejects.toThrow('No matching trusted Ready checkpoint');
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('blocks extra artifacts on replay', async () => {
  const f = fixture('company-a', await database());
  await f.run();
  f.files.set('extra.txt', new Uint8Array([1]));
  await expect(f.run()).rejects.toThrow('Unexpected READY inventory');
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('reconciles a lost successful write response by read-back', async () => {
  const f = fixture('company-a', await database());
  const create = f.deps.storage.createReadyFile;
  f.deps.storage.createReadyFile = async (...args) => {
    await create(...args);
    throw new Error('Response lost');
  };
  await expect(f.run()).resolves.toMatchObject({ readyFolderId: f.setup.ready.id });
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('recovers a journaled approval after the durable Ready update fails', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  await db.prepare(`CREATE TRIGGER block_ready BEFORE UPDATE ON local_article_journeys
    WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'Ready update failed'); END`).run();
  await expect(f.run()).rejects.toThrow('Ready update failed');
  expect(f.files.has('READY')).toBe(false);
  expect(await db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('needs_attention');
  await db.prepare('DROP TRIGGER block_ready').run();
  await expect(f.run()).resolves.toMatchObject({ readyFolderId: f.setup.ready.id });
  expect(f.files.has('READY')).toBe(true);
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('rejects a changed journal checkpoint before repairing D1', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  await db.prepare(`CREATE TRIGGER block_ready BEFORE UPDATE ON local_article_journeys
    WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'Ready update failed'); END`).run();
  await expect(f.run()).rejects.toThrow('Ready update failed');
  const checkpoint = structuredClone(f.checkpoint()!);
  checkpoint.decision.binding.candidateHash = '0'.repeat(64);
  f.replaceCheckpoint(checkpoint);
  await db.prepare('DROP TRIGGER block_ready').run();
  await expect(f.run()).rejects.toThrow('Producer checkpoint does not match the approved setup');
  expect(await db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('needs_attention');
  expect(f.files.has('READY')).toBe(false);
});

it('holds recovery when RAW metadata changes after approval was journaled', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  await db.prepare(`CREATE TRIGGER block_ready BEFORE UPDATE ON local_article_journeys
    WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'Ready update failed'); END`).run();
  await expect(f.run()).rejects.toThrow('Ready update failed');
  f.metadata[0].etag = 'changed-after-journal';
  await db.prepare('DROP TRIGGER block_ready').run();
  await expect(f.run()).rejects.toThrow('RAW inventory or metadata changed');
  expect(await db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('needs_attention');
  expect(f.files.has('READY')).toBe(false);
});

it('reconciles a lost D1 ready response from the committed row and checkpoint', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  const prepare = db.prepare.bind(db);
  let loseResponse = true;
  f.deps.db = Object.assign(Object.create(db), {
    prepare(sql: string) {
      const statement = prepare(sql);
      if (!sql.includes("SET state = 'ready'")) return statement;
      return {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          return { run: async () => {
            const result = await bound.run();
            if (loseResponse) { loseResponse = false; throw new Error('D1 response lost'); }
            return result;
          } };
        },
      };
    },
  }) as D1Database;
  await expect(f.run()).rejects.toThrow('D1 response lost');
  expect(await db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('ready');
  expect(f.files.has('READY')).toBe(false);
  await expect(f.run()).resolves.toMatchObject({ readyFolderId: f.setup.ready.id });
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.files.has('READY')).toBe(true);
});

it('serializes racing duplicate attempts', async () => {
  const f = fixture('company-a', await database());
  const outcomes = await Promise.allSettled([f.run(), f.run()]);
  expect(outcomes.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('rejects a claimant that loses ownership at approval', async () => {
  const f = fixture('company-a', await database());
  let stale = false;
  f.deps.exclusive = async (_, work) => work({
    read: async () => null,
    record: async () => { throw new Error('Stale claimant tried to record'); },
    assertOwner: async () => { if (stale) throw new Error('Claim ownership lost'); },
  });
  f.deps.review = async candidate => {
    stale = true;
    return f.review(candidate);
  };
  await expect(f.run()).rejects.toThrow('Claim ownership lost');
  expect(f.write).not.toHaveBeenCalled();
});

it('rejects a changed intake even if the original bytes are unchanged', async () => {
  const f = fixture('company-a', await database());
  await f.run();
  f.setup.plannedPublishAt = '2026-11-10T00:00:00Z';
  await expect(f.run()).rejects.toThrow('Editorial source revision changed');
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('rejects a different READY folder with the same parent', async () => {
  const f = fixture('company-a', await database());
  await f.run();
  const folder = f.deps.storage.folder;
  f.deps.storage.folder = async (setup, id) => {
    const found = await folder(setup, id);
    return id === setup.ready.id ? { ...found, id: 'replacement' } : found;
  };
  await expect(f.run()).rejects.toThrow('Approved folder identity changed');
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('does not replace a conflicting READY marker', async () => {
  const f = fixture('company-a', await database());
  await f.run();
  f.files.set('READY', new TextEncoder().encode('forged'));
  await expect(f.run()).rejects.toThrow('Missing approved Ready marker');
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('does not repair missing artifacts behind an existing completion marker', async () => {
  const f = fixture('company-a', await database());
  await f.run();
  f.files.delete('manifest.json');
  await expect(f.run()).rejects.toThrow('Missing READY artifact');
  expect(f.write).toHaveBeenCalledTimes(5);
});

it('records rejection without a Ready transition in the editorial evidence', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  f.deps.review = async candidate => ({ ...await f.review(candidate), action: 'reject' });
  await expect(f.run()).rejects.toThrow('Preparation held in state rejected');
  const events = await db.prepare('SELECT stage, evidence FROM local_article_events ORDER BY sequence')
    .all<{ stage: string; evidence: string }>();
  expect(events.results.map(event => event.stage)).toEqual(['received', 'awaiting_review', 'rejected']);
  for (const event of events.results.slice(1)) {
    expect(JSON.parse(event.evidence).history.map((entry: { state: string }) => entry.state)).not.toContain('ready');
  }
  expect(f.write).not.toHaveBeenCalled();
});

it('binds approval to the exact reviewed and persisted report bytes', async () => {
  const f = fixture('company-a', await database());
  let reviewedReport = '';
  f.deps.review = async candidate => {
    reviewedReport = candidate.report;
    return f.review(candidate);
  };
  const result = await f.run();
  const report = f.files.get('preparation.json')!;
  expect(new TextDecoder().decode(report)).toBe(reviewedReport);
  const digest = createHash('sha256').update(report).digest('hex');
  expect(result.decision.binding.reportHash).toBe(digest);
  expect(JSON.parse(result.manifest).report.sha256).toBe(digest);
  f.files.set('preparation.json', new TextEncoder().encode(reviewedReport + '\n'));
  await expect(f.run()).rejects.toThrow('Package artifact changed: preparation.json');
});

it('rejects approval for altered report bytes before staging', async () => {
  const f = fixture('company-a', await database());
  f.deps.review = async candidate => ({
    ...await f.review(candidate),
    binding: {
      ...candidate.binding,
      reportHash: createHash('sha256').update(candidate.report + '\n').digest('hex'),
    },
  });
  await expect(f.run()).rejects.toThrow('Editor decision conflicts');
  expect(f.write).not.toHaveBeenCalled();
});

async function dispatchFixture(waiver?: string, conflictingCta = false) {
  const db = await database();
  const companies = [fixture('company-a', db, undefined, waiver), fixture('company-b', db, '2026-11-24T00:00:00Z')];
  const journals = await Promise.all(companies.map(company => company.run()));
  const digest = (data: string) => createHash('sha256').update(data).digest('hex');
  if (conflictingCta) {
    // Keep all approval digests consistent so this fixture reaches the semantic CTA guard.
    const { setup, files } = companies[0];
    const journal = journals[0];
    const articleName = setup.job + '.txt';
    const article = new TextDecoder().decode(files.get(articleName)).replace('CTA beeld: none', 'CTA beeld: featured');
    const manifest = JSON.parse(journal.manifest);
    const row = await db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?').bind(journal.key).first();
    manifest.article.sha256 = digest(article);
    journal.decision.binding.candidateHash = manifest.article.sha256;
    manifest.approval.binding = journal.decision.binding;
    journal.manifest = JSON.stringify(manifest);
    journal.manifestDigest = digest(journal.manifest);
    const evidence = JSON.stringify({ decision: journal.decision, manifestDigest: journal.manifestDigest });
    journal.rowDigest = digest(JSON.stringify({ ...row, manifest: journal.manifest,
      manifest_digest: journal.manifestDigest, evidence }));
    await db.prepare('UPDATE local_article_journeys SET manifest = ?, manifest_digest = ?, evidence = ? WHERE job_key = ?')
      .bind(journal.manifest, journal.manifestDigest, evidence, journal.key).run();
    const encode = new TextEncoder();
    files.set(articleName, encode.encode(article));
    files.set('manifest.json', encode.encode(journal.manifest));
    files.set('READY', encode.encode(journal.manifestDigest));
  }
  const entries = companies.map(({ setup, files }, i) => {
    const article = new TextDecoder().decode(files.get(setup.job + '.txt'));
    const promo = parseAdvertorial(article).promotion;
    if (promo.kind !== 'structured') throw new Error('Fixture CTA missing');
    const { heading, body, url, buttonLabel, image, closingText } = promo.value;
    return {
      setup, manifestDigest: journals[i].manifestDigest, rowDigest: journals[i].rowDigest,
      ctaDigest: digest(JSON.stringify([heading, body, url, buttonLabel, image, closingText])),
      teamsCredentialReference: setup.company + '-fixture-channel',
    };
  });
  type Deps = Parameters<typeof dispatchReadyPair>[2];
  const acf = new Map<string, Array<{ heading: string; body: string; url: string; buttonLabel: string;
    closingText: string; imageId: number; active: boolean; placement: string }>>();
  const cards: Array<{ id: string; team: string; channel: string; key: string; editUrl: string; mediaMessage: string }> = [];
  const providers = companies.map(({ setup, files, deps, metadata }, i): Awaited<ReturnType<Deps['bind']>> => {
    const folder = { ...setup.ready, name: setup.job, etag: 'ready-revision' };
    const expectedPost = 100 + i;
    const hasImage = 'sourceId' in setup.featured;
    const expectedImage = hasImage ? 200 + i : null;
    const postKey = setup.destination.wpOrigin + '/' + expectedPost;
    const editUrl = setup.destination.wpOrigin + '/wp-admin/post.php?post=' + expectedPost + '&action=edit';
    let attached = false;
    let draft: { postId: number; category: number; origin: string; key: string; digest: string } | undefined;
    return {
      folder: async id => id === setup.raw.id ? { ...setup.raw, name: setup.job, etag: 'raw' } : { ...folder },
      folders: async parent => parent === folder.parent ? [{ ...folder }] : [],
      files: async id => id === setup.raw.id
        ? metadata.map(file => ({ ...file, kind: 'file' as const }))
        : [...files].map(([name, bytes]) => ({
          id: name, parent: id, name, size: bytes.length, etag: 'artifact', kind: 'file',
        })),
      read: async id => files.get(id) ?? await deps.storage.readOriginal(setup, id, 0),
      move: vi.fn(async (current, parent) => {
        expect(current).toEqual(folder);
        expect(parent).toBe(setup.destination.archiveParent);
        folder.parent = parent;
      }),
      wordpress: {
        findDraft: async () => draft?.postId ?? null,
        verifyDraft: async job => {
          expect(draft).toEqual({
            postId: expectedPost, category: setup.destination.category, origin: setup.destination.wpOrigin,
            key: journals[i].key, digest: journals[i].manifestDigest,
          });
          expect(attached).toBe(hasImage);
          expect(acf.get(postKey)).toEqual([{
            heading: 'Shop', body: 'See the range.', url: 'https://example.com/range',
            buttonLabel: 'Browse', closingText: 'Visit the shop.', imageId: expectedImage ?? 0,
            active: true, placement: 'auto',
          }]);
          expect(job).toMatchObject({ file_id: journals[i].key, client_slug: setup.company,
            wp_post_id: expectedPost, wp_attachment_id: expectedImage, promo_status: 'written' });
        },
      },
      writes: {
        createDraft: vi.fn(async (client, article, key, hash) => {
          expect(client).toMatchObject({ company_slug: setup.company, wp_site_url: setup.destination.wpOrigin,
            novamira_mcp_url: setup.destination.wpEndpoint, default_category_id: setup.destination.category });
          expect(article).toMatchObject({ title: 'Workshop news', excerpt: 'Meet the team.',
            suggested_publish_iso: 'No approved publication date' });
          expect(article.content_html).toContain('Product A costs R99.');
          expect([key, hash]).toEqual([journals[i].key, journals[i].manifestDigest]);
          draft = { postId: expectedPost, category: client.default_category_id, origin: client.wp_site_url,
            key, digest: hash };
          return expectedPost;
        }),
        attachImage: vi.fn(async (client, post, key, hash, name, bytes) => {
          expect([client.company_slug, post, key, hash, name, bytes]).toEqual([setup.company, expectedPost,
            journals[i].key + ':featured', journals[i].manifestDigest, setup.job + '.featured.png', rawImage]);
          attached = true;
          return 200 + i;
        }),
        writePromotion: vi.fn(async (client, post, key, hash, promo, image) => {
          expect([client.company_slug, post, key, hash, image]).toEqual([setup.company, expectedPost,
            journals[i].key, journals[i].manifestDigest, expectedImage]);
          expect(digest(JSON.stringify([promo.heading, promo.body, promo.url, promo.buttonLabel,
            promo.image, promo.closingText]))).toBe(entries[i].ctaDigest);
          const rows = acf.get(client.wp_site_url + '/' + post) ?? [];
          const { heading, body, url, buttonLabel, closingText } = promo;
          rows.push({ heading, body, url, buttonLabel, closingText,
            imageId: promo.image === 'featured' ? image ?? 0 : 0, active: true, placement: 'auto' });
          acf.set(client.wp_site_url + '/' + post, rows);
        }),
        notify: vi.fn(async (_env, client, _name, post, _article, mediaMessage) => {
          expect([client.company_slug, post]).toEqual([setup.company, expectedPost]);
          cards.push({ id: 'card-' + (cards.length + 1), team: setup.destination.team, channel: setup.destination.channel, key: journals[i].key,
            editUrl: client.wp_site_url + '/wp-admin/post.php?post=' + post + '&action=edit', mediaMessage });
        }),
      },
      verifyNotification: async (key, post) => {
        expect(post).toBe(expectedPost);
        const delivered = cards.filter(card => card.key === key || card.editUrl === editUrl);
        expect(delivered).toEqual([expect.objectContaining({
          id: expect.stringMatching(/^card-\d+$/), key: journals[i].key, editUrl, team: setup.destination.team, channel: setup.destination.channel,
        })]);
        return delivered[0].id;
      },
    };
  });
  const approval = JSON.stringify(entries);
  const authorization: Parameters<typeof dispatchReadyPair>[1] = {
    id: 'attempt', operator: 'operator', sourceSha: 'b'.repeat(40), approvalDigest: digest(approval),
    validFrom: 0, expiresAt: Date.parse('2026-11-27T00:00:00Z'), keys: journals.map(journal => journal.key),
    effects: ['draft', 'media', 'promotion', 'teams', 'archive'],
  };
  const deps: Deps = {
    db, databaseId: companies[0].setup.databaseId, sourceSha: authorization.sourceSha,
    now: () => Date.parse('2026-11-25T00:00:00Z'),
    verifyAuthority: async (record, attempt) => {
      if (record !== approval || attempt.id !== authorization.id) throw new Error('Unapproved authority');
    },
    producer: async key => journals.find(journal => journal.key === key) ?? null,
    bind: async entry => providers[entries.findIndex(item => item.setup.company === entry.setup.company)],
  };
  return { companies, deps, db, providers, approval, authorization, acf, cards, run: () => dispatchReadyPair(approval, authorization, deps) };
}

it('dispatches identical local filenames concurrently and verifies terminal replay', async () => {
  const f = await dispatchFixture();
  const result = await f.run();
  expect(result).toMatchObject([{ value: { outcome: 'archived' } }, { value: { outcome: 'archived' } }]);
  const rows = await f.db.prepare('SELECT state FROM local_article_journeys ORDER BY job_key').all();
  expect(rows.results).toEqual([{ state: 'awaiting_editor' }, { state: 'awaiting_editor' }]);
  expect(f.acf.size).toBe(2);
  expect(f.cards).toHaveLength(2);
  const persisted = structuredClone({ acf: f.acf, cards: f.cards });
  expect(await f.run()).toEqual(result);
  expect({ acf: f.acf, cards: f.cards }).toEqual(persisted);
  for (const provider of f.providers) {
    for (const write of [...Object.values(provider.writes), provider.move]) expect(write).toHaveBeenCalledTimes(1);
  }
});

it.each(['destination', 'producer', 'source', 'extra-file', 'approval'] as const)(
  'blocks both companies on invalid %s', async fault => {
    const f = await dispatchFixture();
    if (fault === 'destination') f.deps.verifyAuthority = async () => { throw new Error('Wrong destination'); };
    if (fault === 'producer') f.deps.producer = async () => null;
    if (fault === 'source') f.companies[1].metadata[0].etag = 'changed';
    if (fault === 'extra-file') f.companies[1].files.set('extra', new Uint8Array([1]));
    if (fault === 'approval') await f.db.prepare("UPDATE local_article_journeys SET evidence = 'forged' WHERE job_key = ?")
      .bind(f.authorization.keys[1]).run();
    await expect(f.run()).rejects.toThrow();
    for (const provider of f.providers) {
      for (const write of [...Object.values(provider.writes), provider.move]) expect(write).not.toHaveBeenCalled();
    }
    expect(await f.db.prepare('SELECT count(*) FROM article_jobs').first('count(*)')).toBe(0);
  },
);

it('keeps the exclusive dispatch claim after the import lease expires', async () => {
  const f = await dispatchFixture();
  const create = f.providers[0].writes.createDraft;
  let entered!: () => void;
  let resume!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  f.providers[0].writes.createDraft = vi.fn(async (...args) => {
    entered();
    await blocked;
    return create(...args);
  });
  const first = f.run();
  await started;
  await f.db.prepare("UPDATE article_jobs SET lease_until = '2000-01-01' WHERE file_id = ?")
    .bind(f.authorization.keys[0]).run();
  try {
    const duplicate = await f.run();
    expect(duplicate[0]).toMatchObject({ value: { outcome: 'held' } });
  } finally { resume(); }
  await first;
  expect(create).toHaveBeenCalledTimes(1);
});

it.each(['draft', 'media', 'teams', 'archive'] as const)(
  'holds after an ambiguous %s effect and never repeats it', async effect => {
    const f = await dispatchFixture();
    const provider = f.providers[0];
    const lost = () => { throw new Error('Lost provider response'); };
    if (effect === 'draft') {
      const create = provider.writes.createDraft;
      provider.writes.createDraft = vi.fn(async (...args) => { await create(...args); return lost(); });
    } else if (effect === 'media') {
      const attach = provider.writes.attachImage;
      provider.writes.attachImage = vi.fn(async (...args) => { await attach(...args); return lost(); });
    } else if (effect === 'teams') {
      const notify = provider.writes.notify;
      provider.writes.notify = vi.fn(async (...args) => { await notify(...args); return lost(); });
    } else {
      const move = provider.move;
      provider.move = vi.fn(async (...args) => { await move(...args); return lost(); });
    }
    expect((await f.run())[1]).toMatchObject({ value: { outcome: 'archived' } });
    expect((await f.run())[0]).toMatchObject({ value: { outcome: 'held' } });
    expect(await f.db.prepare('SELECT status FROM article_jobs WHERE file_id = ?')
      .bind(f.authorization.keys[0]).first('status')).toBe({
      draft: 'claimed', media: 'media_complete', teams: 'notification_unknown', archive: 'archive_pending',
    }[effect]);
    for (const write of [provider.writes.createDraft, provider.writes.attachImage, provider.writes.notify, provider.move])
      expect(vi.mocked(write).mock.calls.length).toBeLessThanOrEqual(1);
  },
);

it('stops issuing provider writes when approval expires during draft creation', async () => {
  const f = await dispatchFixture();
  const provider = f.providers[0];
  const create = provider.writes.createDraft;
  provider.writes.createDraft = vi.fn(async (...args) => {
    const post = await create(...args);
    f.deps.now = () => f.authorization.expiresAt;
    return post;
  });
  await f.run();
  expect(provider.writes.attachImage).not.toHaveBeenCalled();
  expect(provider.writes.writePromotion).not.toHaveBeenCalled();
  expect(provider.writes.notify).not.toHaveBeenCalled();
  expect(provider.move).not.toHaveBeenCalled();
});

it('persists the hold if import insertion is interrupted after dispatch admission', async () => {
  const f = await dispatchFixture();
  await f.db.prepare(`CREATE TRIGGER interrupt_import BEFORE INSERT ON article_jobs
    WHEN NEW.client_slug = 'company-a' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`).run();
  expect((await f.run())[0].status).toBe('rejected');
  await f.db.prepare('DROP TRIGGER interrupt_import').run();
  expect((await f.run())[0]).toMatchObject({ value: { outcome: 'held', job: null } });
  expect(f.providers[0].writes.createDraft).not.toHaveBeenCalled();
});

it('holds a company when RAW drifts after draft creation and lets the other finish', async () => {
  const f = await dispatchFixture();
  const provider = f.providers[0];
  const create = provider.writes.createDraft;
  provider.writes.createDraft = vi.fn(async (...args) => {
    const post = await create(...args);
    f.companies[0].metadata[0].etag = 'changed after draft';
    return post;
  });
  const results = await f.run();
  expect(results[0].status).toBe('rejected');
  expect(results[1]).toMatchObject({ value: { outcome: 'archived' } });
  for (const write of [provider.writes.attachImage, provider.writes.writePromotion, provider.writes.notify, provider.move])
    expect(write).not.toHaveBeenCalled();
});

it('records the approved image waiver in the Teams handoff and persists an image-free CTA', async () => {
  const f = await dispatchFixture('Editor approved text-only handoff');
  const result = await f.run();
  expect(result[0]).toMatchObject({ value: { outcome: 'archived', job: {
    media_status: 'missing', wp_attachment_id: null,
  } } });
  expect(f.providers[0].writes.attachImage).not.toHaveBeenCalled();
  expect(f.acf.get('https://company-a.test/100')).toEqual([expect.objectContaining({ imageId: 0 })]);
  expect(f.cards.find(card => card.key === f.authorization.keys[0])?.mediaMessage)
    .toBe('Featured image waived by editorial approval');
  const persisted = structuredClone({ acf: f.acf, cards: f.cards });
  expect(await f.run()).toEqual(result);
  expect({ acf: f.acf, cards: f.cards }).toEqual(persisted);
});

it('blocks both companies when an image waiver conflicts with a featured-image CTA', async () => {
  const f = await dispatchFixture('Editor approved text-only handoff', true);
  await expect(f.run()).rejects.toThrow('Invalid approved CTA');
  for (const provider of f.providers) {
    for (const write of [...Object.values(provider.writes), provider.move]) expect(write).not.toHaveBeenCalled();
  }
});

async function preflightFixture(transport: boolean | 'https' = false, conflict?: 'database' | 'uploads') {
  const db = await database();
  const companies = [fixture('company-a', db), fixture('company-b', db)];
  type Dependencies = Parameters<typeof preflightStagingPair>[2];
  const items = new Map<string, { id: string; name: string; eTag: string; parentReference: { id: string; driveId: string };
    folder?: object; file?: object; size?: number }>();
  const payloads = new Map<string, Uint8Array>();
  const paths: string[] = [];
  const folder = (id: string, name: string, parent: string) => {
    items.set(id, { id, name, eTag: 'folder-v1', parentReference: { id: parent, driveId: sharePoint.drive }, folder: {} });
  };
  const file = (id: string, name: string, parent: string, eTag: string, bytes: Uint8Array) => {
    payloads.set(id, bytes);
    items.set(id, { id, name, size: bytes.length, eTag, parentReference: { id: parent, driveId: sharePoint.drive }, file: {} });
    return { id, name, etag: eTag, size: bytes.length, sha256: sha256(bytes) };
  };
  folder(sharePoint.root, 'promosie-artikels', 'workflow');
  for (const [lane, id] of Object.entries(sharePoint.lanes)) folder(id, lane, sharePoint.root);
  const entries = await Promise.all(companies.map(async ({ setup, run, files, deps }, i) => {
    Object.assign(setup.destination, {
      site: sharePoint.site, drive: sharePoint.drive, channel: '19:' + setup.company + '@thread.tacv2',
      databaseFingerprint: sha256(setup.company + '-db'),
      uploadsFingerprint: sha256(setup.company + '-uploads'), category: 42 + i,
      ...(transport ? { wpOrigin: transport === 'https' ? privateHttpsOrigin : stagingOrigin,
        wpEndpoint: transport === 'https' ? privateHttpsEndpoint : stagingEndpoint,
        databaseFingerprint: sha256('pilot-db'), uploadsFingerprint: sha256('pilot-uploads') } : {}),
    });
    if (i === 1 && conflict === 'database') setup.destination.databaseFingerprint = sha256('other-database');
    if (i === 1 && conflict === 'uploads') setup.destination.uploadsFingerprint = sha256('other-uploads');
    const journal = await run();
    const parents = {
      '00-raw-unedited': setup.raw.parent, '01-ready-for-wp': setup.ready.parent,
      '02-drafts-created': setup.destination.archiveParent,
    };
    for (const lane of Object.keys(parents) as (keyof typeof parents)[])
      folder(parents[lane], setup.company, sharePoint.lanes[lane]);
    folder(setup.raw.id, setup.job, setup.raw.parent);
    folder(setup.ready.id, setup.job, setup.ready.parent);
    for (const original of setup.originals)
      file(original.id, original.name, setup.raw.id, original.etag, await deps.storage.readOriginal(setup, original.id, original.size));
    const artifacts = [...files].map(([name, bytes]) => file(setup.company + '-' + name, name, setup.ready.id, 'v1', bytes));
    return { setup, journal, target: { setup, companyFolders: parents, artifacts,
      manifestDigest: journal.manifestDigest, rowDigest: journal.rowDigest,
      ctaDigest: sha256(JSON.stringify(['Shop', 'See the range.', 'https://example.com/range', 'Browse', 'featured', 'Visit the shop.'])),
      downloadOrigins: ['https://approved-download.test'] } };
  }));
  const teamsPagination = { next: null as ((path: string) => string) | null };
  const faults = { page: false, download: false, redirect: false, teams: false, denied: false, messages: false };
  const request: typeof fetch = vi.fn(async (input, init) => {
    expect(init?.method).toBe('GET');
    const url = new URL(String(input));
    expect(url.origin).toBe('https://graph.microsoft.com');
    paths.push(url.pathname + url.search);
    if (faults.denied) return new Response(null, { status: 403 });
    const parts = url.pathname.split('/').map(decodeURIComponent);
    if (parts[2] === 'sites') return Response.json({ id: sharePoint.drive });
    if (parts[2] === 'teams' && parts.at(-1) === 'messages' && teamsPagination.next) {
      const message = { id: url.search ? 'second-card' : 'first-card',
        channelIdentity: { teamId: parts[3], channelId: parts[5] } };
      return Response.json(url.search ? { value: [message] } : { value: [message],
        '@odata.nextLink': teamsPagination.next(url.pathname) });
    }
    if (parts[2] === 'teams')
      return Response.json(parts.at(-1) === 'messages'
        ? { value: faults.messages ? [{ id: 'card', channelIdentity: { teamId: 'other-team', channelId: parts[5] } }] : [] }
        : { id: faults.teams ? 'wrong' : parts[5] });
    if (parts[4] === 'root:') return Response.json(items.get(sharePoint.root));
    const id = parts[5];
    if (parts[6] === 'children') {
      const value = [...items.values()].filter(item => item.parentReference.id === id);
      if (value.length > 1 && !url.search) return Response.json({ value: value.slice(0, 1),
        '@odata.nextLink': (faults.page ? 'https://unapproved.test' : url.origin) + url.pathname + '?\$skiptoken=fixture' });
      return Response.json({ value: url.search ? value.slice(1) : value });
    }
    if (parts[6] === 'content') return faults.download || faults.redirect
      ? new Response(null, { status: 302, headers: { location: faults.download ? 'https://unapproved.test/private'
          : 'https://approved-download.test/' + encodeURIComponent(id) + '?signature=fixture' } })
      : new Response(payloads.get(id));
    return items.has(id) ? Response.json(items.get(id)) : new Response(null, { status: 404 });
  });
  const approval = JSON.stringify(entries.map(entry => entry.target));
  const authority = { operator: 'operator', decision: 'owner-fixture', digest: sha256(approval) };
  const deps: Dependencies = {
    databaseId: 'isolated-test',
    verifyAuthority: async (bytes, decision) => bytes === approval && decision.decision === authority.decision,
    graph: async () => ({ tenant: 'tenant', request }),
    wordpress: async d => ({
      origin: d.wpOrigin, endpoint: d.wpEndpoint, category: d.category, database: d.databaseFingerprint,
      uploads: d.uploadsFingerprint, draftOnly: true, acf: true, permitted: true, draft: null,
    }),
    readyRow: key => readStagingReadyRow(db, key),
    producer: async key => entries.find(entry => entry.journal.key === key)?.journal ?? null,
  };
  const download = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://approved-download.test');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
    expect(init?.headers).toBeUndefined();
    return new Response(payloads.get(decodeURIComponent(url.pathname.slice(1))));
  });
  const run = () => preflightStagingPair(approval, authority, deps, download);
  return { db, run, items, payloads, paths, faults, request, deps, authority, download, teamsPagination, approval, entries };
}

it('preflights two company lanes with identical names, complete pagination and zero writes', async () => {
  const f = await preflightFixture();
  const snapshot = () => f.db.prepare('SELECT * FROM local_article_events ORDER BY sequence').all();
  const before = (await snapshot()).results;
  expect(await f.run()).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED', companies: [
    { key: 'package:company-a:same-job', issues: [], folders: [{ id: 'company-a-raw' }, { id: 'company-a-ready' }] },
    { key: 'package:company-b:same-job', issues: [], folders: [{ id: 'company-b-raw' }, { id: 'company-b-ready' }] },
  ] });
  expect(f.paths.some(path => path.includes('skiptoken'))).toBe(true);
  expect((await snapshot()).results).toEqual(before);
  expect(await f.db.prepare('SELECT count(*) AS count FROM article_jobs').first('count')).toBe(0);
  expect(f.download).not.toHaveBeenCalled();
});

it.each([
  ['page', 'GRAPH_PAGINATION_INCOMPLETE'], ['download', 'GRAPH_DOWNLOAD_ORIGIN_UNAPPROVED'],
  ['teams', 'TEAMS_CHANNEL_MISMATCH'], ['denied', 'GRAPH_READ_PERMISSION_MISSING'], ['messages', 'TEAMS_MESSAGE_SCOPE_MISMATCH'],
] as const)('blocks %s evidence and redacts provider details', async (fault, code) => {
  const f = await preflightFixture();
  f.faults[fault] = true;
  const result = await f.run();
  expect(result).toMatchObject({ status: 'BLOCKED', writes: 'WRITES_DISABLED' });
  expect(result.companies.flatMap(company => company.issues)).toEqual(expect.arrayContaining([expect.objectContaining({ code })]));
  expect(JSON.stringify(result)).not.toContain('unapproved.test');
  expect(f.download).not.toHaveBeenCalled();
});

it.each(['category', 'database', 'acf'] as const)('blocks mismatched WordPress %s evidence', async field => {
  const f = await preflightFixture();
  const verify = f.deps.wordpress;
  f.deps.wordpress = async (...args) => ({ ...await verify(...args), [field]: false });
  expect(await f.run()).toMatchObject({ status: 'BLOCKED' });
});

it.each([
  ['missing', 'GRAPH_FOLDER_MISSING_OR_COLLISION'], ['swapped', 'GRAPH_FOLDER_MISSING_OR_COLLISION'],
  ['stale', 'GRAPH_FILE_IDENTITY_STALE'], ['hash', 'GRAPH_FILE_DIGEST_MISMATCH'],
  ['archive', 'GRAPH_FOLDER_MISSING_OR_COLLISION'], ['unprepared', 'NOT_PREPARED'], ['forged', 'READY_PROVENANCE_MISMATCH'],
] as const)('blocks %s package evidence', async (fault, code) => {
  const f = await preflightFixture();
  if (fault === 'missing') f.items.delete('company-a-ready');
  if (fault === 'swapped') f.items.get('company-a-ready')!.parentReference.id = 'company-b-ready-parent';
  if (fault === 'stale') f.items.get('company-a-article')!.eTag = 'changed';
  if (fault === 'hash') f.payloads.get('company-a-article')![0] ^= 1;
  if (fault === 'archive') f.items.set('archive-collision', { ...f.items.get('company-a-ready')!,
    id: 'archive-collision', parentReference: { id: 'company-a-archive', driveId: sharePoint.drive } });
  if (fault === 'unprepared') f.deps.readyRow = async () => null;
  if (fault === 'forged') await f.db.prepare("UPDATE local_article_journeys SET evidence = 'forged'").run();
  const result = await f.run();
  expect(result.status).toBe('BLOCKED');
  expect(result.companies[0].issues).toEqual(expect.arrayContaining([expect.objectContaining({ code })]));
});

it('requires owner authority before any provider reads and blocks the exact loopback mismatch', async () => {
  const f = await preflightFixture(true);
  expect((await f.run()).issues).toContainEqual({
    guard: 'WORDPRESS', code: 'OWNER_WP_HTTPS_BINDING_DECISION_REQUIRED',
  });
  f.request.mockClear();
  f.authority.digest = '0'.repeat(64);
  expect(await f.run()).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'APPROVAL_DIGEST_MISMATCH' }] });
  expect(f.request).not.toHaveBeenCalled();
});

it('downloads approved signed content without forwarding Graph credentials', async () => {
  const f = await preflightFixture();
  f.faults.redirect = true;
  const result = await f.run();
  expect(result.status).toBe('PASS');
  expect(f.download).toHaveBeenCalledTimes(14);
  expect(JSON.stringify(result)).not.toContain('signature=fixture');
});

it('returns a machine-readable CLI block without implicit staging configuration', () => {
  const cli = spawnSync(process.execPath, ['scripts/external-e2e.mjs', '--preflight-two-company'], { encoding: 'utf8' });
  expect(cli.status).toBe(1);
  expect(cli.stderr).toBe('');
  expect(JSON.parse(cli.stdout)).toMatchObject({ status: 'BLOCKED', writes: 'WRITES_DISABLED',
    issues: [{ code: 'OPERATOR_APPROVAL_OR_READ_ADAPTER_UNAVAILABLE' }] });
});


const teamsContinuationToken = '?$skiptoken=%5b%22page%2b2%22%5d';

it('accepts Graph Teams continuation links with the literal channel ID and preserves the token', async () => {
  const f = await preflightFixture();
  f.teamsPagination.next = path => 'https://graph.microsoft.com' + decodeURIComponent(path) + teamsContinuationToken;
  expect(await f.run()).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  expect(f.paths.filter(path => path.endsWith('/messages' + teamsContinuationToken)).sort()).toEqual([
    '/v1.0/teams/team/channels/19:company-a@thread.tacv2/messages' + teamsContinuationToken,
    '/v1.0/teams/team/channels/19:company-b@thread.tacv2/messages' + teamsContinuationToken,
  ]);
});

it.each([
  ['cross-channel', (path: string) => path.replace(/19:[^/]+/, '19:other@thread.tacv2')],
  ['encoded separator', (path: string) => path.replace('/messages', '%2f/messages')],
  ['encoded backslash', (path: string) => path.replace('/messages', '%5c/messages')],
  ['encoded traversal', (path: string) => path.replace('/messages', '/other/%2e%2e/messages')],
  ['wrong origin', (path: string) => 'https://wrong.test' + path],
])('rejects a Teams continuation with %s before requesting it', async (_, rewrite) => {
  const f = await preflightFixture();
  f.teamsPagination.next = path => {
    const next = rewrite(decodeURIComponent(path));
    return (next.startsWith('https://') ? next : 'https://graph.microsoft.com' + next) + teamsContinuationToken;
  };
  const result = await f.run();
  expect(result.status).toBe('BLOCKED');
  for (const company of result.companies)
    expect(company.issues).toContainEqual(expect.objectContaining({ guard: 'TEAMS', code: 'GRAPH_PAGINATION_INCOMPLETE' }));
  expect(f.paths.some(path => path.endsWith(teamsContinuationToken))).toBe(false);
});


async function loopbackFixture(transport: true | 'https' = true, conflict?: 'database' | 'uploads') {
  const f = await preflightFixture(transport, conflict);
  const now = Date.now();
  const sourceSha = 'a'.repeat(40);
  const binding = { processId: 123, processStart: 'fixture-start', owner: 'staging-owner', namespace: 'staging-net' };
  const exception = {
    origin: stagingOrigin, endpoint: stagingEndpoint, sourceSha, evidenceDigest: sha256('fixture isolation record'),
    validFrom: now - 3_600_000, expiresAt: now + 60_000, listener: binding,
  };
  const authority = { ...f.authority, loopback: exception };
  const evidence = {
    evidenceDigest: exception.evidenceDigest, origin: stagingOrigin, endpoint: stagingEndpoint,
    observedAt: now - 50, expiresAt: now + 60_000, operatorNamespace: binding.namespace,
    sockets: ['127.0.0.1', '::1'].map(address => ({ address, port: 10059, ...binding })),
    resolvedAddresses: ['127.0.0.1', '::1'],
    externallyAccessible: false, stagingOnly: true,
    database: sha256('pilot-db'), uploads: sha256('pilot-uploads'),
  };
  const client = vi.fn(async (target: ReadySetup['destination']) => ({
    company_slug: '', company_name: '', wp_site_url: target.wpOrigin, novamira_mcp_url: target.wpEndpoint,
    default_category_id: target.category, wp_auth_header: 'fixture-only', request_redirect: 'follow' as const,
  }));
  const signedAuthority = structuredClone(authority);
  const authenticate = vi.fn(async (bytes: string, input: Parameters<typeof preflightStagingPair>[1]) =>
    bytes === f.approval && isDeepStrictEqual(input, signedAuthority));
  const verifyIsolation = vi.fn(async (): Promise<typeof evidence | null> => evidence);
  const deps = { ...f.deps, loopback: { sourceSha, authenticate, verifyIsolation, client } };
  const response = { state: true, database: evidence.database, uploads: evidence.uploads };
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    expect(url).toBe(stagingEndpoint);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    const rpc = JSON.parse(String(init?.body));
    if (rpc.method === 'initialize') return Response.json({});
    const php: string = rpc.params.arguments.parameters.code;
    expect(rpc.params.arguments.ability_name).toBe('novamira/execute-php');
    expect(php).not.toMatch(/wp_insert_post|update_field|wp_update_post/);
    return Response.json({ result: { structuredContent: { data: {
      return_value: php.includes('get_posts(') ? { matches: [] } : response,
    } } } });
  });
  return { ...f, authority, deps, evidence, response, fetch, client, now,
    run: () => preflightStagingPair(f.approval, authority, deps, f.download) };
}

it('admits only the authenticated and independently attested loopback pair', async () => {
  const f = await loopbackFixture();
  const events = async () => (await f.db.prepare('SELECT * FROM local_article_events ORDER BY sequence').all()).results;
  const before = await events();
  vi.stubGlobal('fetch', f.fetch);
  try {
    expect(await f.run()).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
    expect(await events()).toEqual(before);
    expect(f.deps.loopback.authenticate).toHaveBeenCalledWith(f.approval, f.authority);
    expect(f.deps.loopback.verifyIsolation).toHaveBeenCalledTimes(1);
    expect(f.client).toHaveBeenCalledTimes(2);
    expect(f.fetch).toHaveBeenCalledTimes(8);
    expect(await f.db.prepare('SELECT count(*) AS count FROM article_jobs').first('count')).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  ['owner', 'WP_LOOPBACK_AUTHORITY_REQUIRED'], ['signature', 'WP_LOOPBACK_AUTHORITY_REQUIRED'],
  ['source', 'WP_LOOPBACK_AUTHORITY_REQUIRED'], ['expired owner', 'WP_LOOPBACK_AUTHORITY_REQUIRED'],
  ['absent', 'WP_LOOPBACK_ISOLATION_UNVERIFIED'],
  ['stale', 'WP_LOOPBACK_ISOLATION_UNVERIFIED'], ['digest', 'WP_LOOPBACK_ISOLATION_UNVERIFIED'],
  ['process', 'WP_LOOPBACK_LISTENER_MISMATCH'], ['owner-change', 'WP_LOOPBACK_LISTENER_MISMATCH'],
  ['namespace', 'WP_LOOPBACK_LISTENER_MISMATCH'], ['wildcard', 'WP_LOOPBACK_EXPOSURE_UNSAFE'],
  ['dns', 'WP_LOOPBACK_EXPOSURE_UNSAFE'], ['external', 'WP_LOOPBACK_EXPOSURE_UNSAFE'],
  ['production', 'WP_LOOPBACK_BACKEND_MISMATCH'], ['database', 'WP_LOOPBACK_BACKEND_MISMATCH'],
  ['uploads', 'WP_LOOPBACK_BACKEND_MISMATCH'],
] as const)('blocks loopback %s before obtaining WordPress credentials', async (fault, code) => {
  const f = await loopbackFixture();
  if (fault === 'owner') f.deps.loopback.authenticate.mockResolvedValue(false);
  if (fault === 'signature') f.authority.operator = 'other-operator';
  if (fault === 'source') f.deps.loopback.sourceSha = 'b'.repeat(40);
  if (fault === 'expired owner') f.authority.loopback.expiresAt = f.now;
  if (fault === 'absent') f.deps.loopback.verifyIsolation.mockResolvedValue(null);
  if (fault === 'stale') f.evidence.expiresAt = f.now;
  if (fault === 'digest') f.evidence.evidenceDigest = sha256('different record');
  if (fault === 'process') f.evidence.sockets[0].processId++;
  if (fault === 'owner-change') f.evidence.sockets[0].owner = 'other-owner';
  if (fault === 'namespace') f.evidence.operatorNamespace = 'other-namespace';
  if (fault === 'wildcard') f.evidence.sockets[0].address = '0.0.0.0';
  if (fault === 'dns') f.evidence.resolvedAddresses = ['127.0.0.1', '192.0.2.1'];
  if (fault === 'external') f.evidence.externallyAccessible = true;
  if (fault === 'production') f.evidence.stagingOnly = false;
  if (fault === 'database') f.evidence.database = sha256('wrong database');
  if (fault === 'uploads') f.evidence.uploads = sha256('wrong uploads');
  const result = await f.run();
  expect(result.status).toBe('BLOCKED');
  expect(result.issues).toContainEqual(expect.objectContaining({ code }));
  expect(f.client).not.toHaveBeenCalled();
});

it('rejects a WordPress redirect without following it', async () => {
  const f = await loopbackFixture();
  f.fetch.mockImplementation(async (url, init) => {
    expect(url).toBe(stagingEndpoint);
    expect(init?.redirect).toBe('error');
    return new Response(null, { status: 302, headers: { location: 'https://production.test' } });
  });
  vi.stubGlobal('fetch', f.fetch);
  try {
    expect(await f.run()).toMatchObject({ status: 'BLOCKED' });
    expect(f.fetch).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});


it.each([
  ['http://127.0.0.1:10059', '/wp-json/mcp/novamira'],
  ['http://localhost:10060', '/wp-json/mcp/novamira'],
  ['http://localhost:10059', '/wp-json/mcp/other'],
  ['http://production.test', '/wp-json/mcp/novamira'],
])('rejects unapproved HTTP WordPress binding %s%s before any provider calls', async (origin, path) => {
  const f = await loopbackFixture();
  const targets = JSON.parse(f.approval);
  targets[0].setup.destination.wpOrigin = origin;
  targets[0].setup.destination.wpEndpoint = origin + path;
  const bytes = JSON.stringify(targets);
  expect(await preflightStagingPair(bytes, { ...f.authority, digest: sha256(bytes) }, f.deps, f.download))
    .toMatchObject({ status: 'BLOCKED', issues: [{ code: 'WP_HTTPS_REQUIRED' }] });
  expect(f.client).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

it.each(['category', 'ACF', 'database', 'uploads'] as const)(
  'blocks loopback when fixed WordPress read-back rejects %s', async fault => {
    const f = await loopbackFixture();
    if (fault === 'category' || fault === 'ACF') f.response.state = false;
    if (fault === 'database') f.response.database = sha256('unapproved database');
    if (fault === 'uploads') f.response.uploads = sha256('unapproved uploads');
    vi.stubGlobal('fetch', f.fetch);
    try {
      expect(await f.run()).toMatchObject({ status: 'BLOCKED' });
      expect(f.fetch).toHaveBeenCalledTimes(4); // No scoped draft lookup on an unverified backend.
    } finally { vi.unstubAllGlobals(); }
  });


it('blocks both loopback credentials when the approved targets disagree on staging identity', async () => {
  const f = await loopbackFixture();
  const targets = JSON.parse(f.approval);
  targets[1].setup.destination.uploadsFingerprint = sha256('other uploads');
  const bytes = JSON.stringify(targets);
  f.deps.verifyAuthority = async () => true;
  f.deps.loopback.authenticate.mockResolvedValue(true);
  expect(await preflightStagingPair(bytes, { ...f.authority, digest: sha256(bytes) }, f.deps, f.download))
    .toMatchObject({ status: 'BLOCKED', issues: [{ code: 'WP_LOOPBACK_BACKEND_MISMATCH' }] });
  expect(f.client).not.toHaveBeenCalled();
});

it('rejects a loopback credential configuration with the wrong category before making a request', async () => {
  const f = await loopbackFixture();
  f.client.mockImplementation(async target => ({
    company_slug: '', company_name: '', wp_site_url: target.wpOrigin, novamira_mcp_url: target.wpEndpoint,
    default_category_id: 99, wp_auth_header: 'fixture-only', request_redirect: 'follow',
  }));
  vi.stubGlobal('fetch', f.fetch);
  try {
    expect(await f.run()).toMatchObject({ status: 'BLOCKED', companies: [
      { issues: [{ code: 'WP_LOOPBACK_TARGET_MISMATCH' }] },
      { issues: [{ code: 'WP_LOOPBACK_TARGET_MISMATCH' }] },
    ] });
    expect(f.fetch).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it('keeps the dispatch HTTPS guard for the exact loopback preflight endpoint', async () => {
  const f = await dispatchFixture();
  const entries = JSON.parse(f.approval);
  entries[0].setup.destination.wpOrigin = stagingOrigin;
  entries[0].setup.destination.wpEndpoint = stagingEndpoint;
  const bytes = JSON.stringify(entries);
  await expect(dispatchReadyPair(bytes, { ...f.authorization, approvalDigest: sha256(bytes) }, f.deps))
    .rejects.toThrow('Incomplete or invalid destination binding');
  for (const provider of f.providers) {
    for (const operation of [...Object.values(provider.writes), provider.move]) expect(operation).not.toHaveBeenCalled();
  }
});


it.each([
  ['split IPv4/IPv6 processes', 'WP_LOOPBACK_LISTENER_MISMATCH'],
  ['wrong IPv6 socket port', 'WP_LOOPBACK_LISTENER_MISMATCH'],
  ['missing IPv6 socket evidence', 'WP_LOOPBACK_EXPOSURE_UNSAFE'],
  ['duplicate socket evidence', 'WP_LOOPBACK_EXPOSURE_UNSAFE'],
  ['old observation under active approval', 'WP_LOOPBACK_ISOLATION_UNVERIFIED'],
] as const)('rejects %s before requesting credentials', async (fault, code) => {
  const f = await loopbackFixture();
  if (fault === 'split IPv4/IPv6 processes') f.evidence.sockets[1].processId++;
  if (fault === 'wrong IPv6 socket port') f.evidence.sockets[1].port++;
  if (fault === 'missing IPv6 socket evidence') f.evidence.sockets.pop();
  if (fault === 'duplicate socket evidence') f.evidence.sockets.push(f.evidence.sockets[0]);
  if (fault === 'old observation under active approval') f.evidence.observedAt = f.now - 60_000;
  vi.stubGlobal('fetch', f.fetch);
  try {
    expect(await f.run()).toMatchObject({ status: 'BLOCKED', issues: [{ code }] });
    expect(f.client).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

async function readAdapterFixture(transport: true | 'https' = true, conflict?: 'database' | 'uploads') {
  const f = await loopbackFixture(transport, conflict);
  const dir = await mkdtemp(join(tmpdir(), 'vaw35-adapter-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const window = { validFrom: now - 60_000, expiresAt: now + 60_000 };
  const [ownerKey, reviewerKey, producerKey] = Array.from({ length: 3 }, () => generateKeyPairSync('ed25519'));
  const pem = (pair: typeof ownerKey) => pair.publicKey.export({ type: 'spki', format: 'pem' });
  const put = async (name: string, data: string) => {
    const path = join(dir, name);
    await writeFile(path, data, { mode: 0o600 });
    return path;
  };
  const signed = (value: object, pair: typeof ownerKey) => {
    const payload = JSON.stringify(value);
    return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), pair.privateKey).toString('base64') });
  };
  const fileGrant = { ...window, subject: f.authority.operator, tenant: 'tenant', audience: 'https://graph.microsoft.com',
    clientId: 'fixture-reader', mode: 'delegated', scopes: ['Files.Read'], digest: sha256('file-token') };
  const teamsGrant = { ...fileGrant, scopes: ['ChannelMessage.Read.All', 'Channel.ReadBasic.All'], digest: sha256('teams-token') };
  const https = transport === 'https';
  const policy = { origin: https ? privateHttpsOrigin : stagingOrigin, endpoint: https ? privateHttpsEndpoint : stagingEndpoint,
    listener: f.authority.loopback.listener,
    database: f.evidence.database, uploads: f.evidence.uploads };
  f.authority.loopback.evidenceDigest = sha256(JSON.stringify(policy));
  const databaseId = f.deps.databaseId;
  // The physical snapshot is synthetic test setup. The adapter only opens it read-only.
  const snapshot = join(dir, 'pilot.sqlite');
  const fixtureDb = new DatabaseSync(snapshot);
  try {
    fixtureDb.exec('CREATE TABLE local_article_journeys (job_key PRIMARY KEY, intake_digest, state, manifest, manifest_digest, evidence)');
    for (const { journal } of f.entries) {
      const row = await f.deps.readyRow(journal.key);
      fixtureDb.prepare('INSERT INTO local_article_journeys VALUES (?, ?, ?, ?, ?, ?)')
        .run(row!.job_key, row!.intake_digest, row!.state, row!.manifest, row!.manifest_digest, row!.evidence);
    }
  } finally { fixtureDb.close(); }
  await chmod(snapshot, 0o600);
  const { loopback, ...authority } = f.authority;
  const owner = { kind: 'article-watcher-read-only-v1', ...window, authority: https ? authority : f.authority,
    ...(https ? { httpsPolicyDigest: sha256(JSON.stringify(policy)) } : {}),
    sourceSha: f.authority.loopback.sourceSha, databaseId, snapshotDigest: sha256(await readFile(snapshot)) };
  const review = { kind: 'article-watcher-review-v1', ...window, ownerDigest: sha256(JSON.stringify(owner)),
    operator: f.authority.operator, tenant: 'tenant', scannerExcluded: true, pilotIsolated: true,
    editorGrantsVerified: true, operatorGrantVerified: true, graph: { files: fileGrant, teams: teamsGrant },
    wordpress: { ...window, ...policy, operator: f.authority.operator, digest: sha256('fixture-only') } };
  const isolation = { kind: 'article-watcher-isolation-v1', ...window, ownerDigest: review.ownerDigest,
    policy, observedAt: now - 50, stagingOnly: true, externallyAccessible: false };
  const journals = Object.fromEntries(await Promise.all(f.entries.map(async ({ journal, setup }) => [
    journal.key, await put(journal.key + '.json', signed({ kind: 'article-watcher-producer-v1', databaseId,
      sourceSha: setup.sourceSha, rowDigest: journal.rowDigest, checkpoint: journal }, producerKey)),
  ])));
  const config = {
    sourceSha: owner.sourceSha, databaseId, snapshot, journals,
    ownerKey: pem(ownerKey), reviewerKey: pem(reviewerKey), producerKey: pem(producerKey),
    ownerReceipt: await put('owner.json', signed(owner, ownerKey)),
    reviewReceipt: await put('review.json', signed(review, reviewerKey)),
    isolationReceipt: await put('isolation.json', signed(isolation, reviewerKey)),
    graphCredentials: { files: await put('files.credential', 'file-token'), teams: await put('teams.credential', 'teams-token') },
    wordpressCredential: await put('wordpress.credential', 'fixture-only'),
  };
  const observation = { ...f.evidence, observedAt: now - 50, sockets: f.evidence.sockets.map(socket => ({
    ...socket, port: https ? 10443 : socket.port,
  })) };
  const observeLoopback = vi.fn(async () => observation);
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (https && url.origin === privateHttpsOrigin) {
      expect(input).toBe(privateHttpsEndpoint);
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
      expect(headers.get('authorization')).toBe('fixture-only');
      const rpc = JSON.parse(String(init?.body));
      if (rpc.method === 'initialize') return Response.json({});
      expect(rpc.params.arguments.ability_name).toBe('novamira/execute-php');
      const code = rpc.params.arguments.parameters.code;
      expect(code).not.toMatch(/wp_insert_post|update_field|wp_update_post/);
      return Response.json({ result: { structuredContent: { result: code.includes('get_posts(') ? { matches: [] } :
        { state: true, database: policy.database, uploads: policy.uploads } } } });
    }
    expect(init?.method).toBe('GET');
    if (url.origin === 'https://approved-download.test') {
      expect([...headers]).toEqual([]);
      return f.download(input, init);
    }
    expect(url.origin).toBe('https://graph.microsoft.com');
    expect(headers.get('authorization')).toBe(url.pathname.includes('/teams/') ? 'Bearer teams-token' : 'Bearer file-token');
    return f.request(input, init);
  });
  const make = (io = {}) => createStagingReadAdapter(config, { request, observeLoopback, ...io });
  const run = async (adapter = make(), authority = owner.authority) => {
    vi.stubGlobal('fetch', f.fetch);
    try { return await preflightStagingPair(f.approval, authority, adapter.dependencies, adapter.download); }
    finally { vi.unstubAllGlobals(); }
  };
  return { ...f, dir, config, owner, review, isolation, signed, ownerKey, reviewerKey, producerKey, request,
    observation, observeLoopback, make, run, now };
}

it('VAW-35 reads a signed pair through scoped transports and a read-only pilot snapshot', async () => {
  const f = await readAdapterFixture();
  f.faults.redirect = true;
  const before = await readFile(f.config.snapshot);
  const files = await readdir(f.dir);
  expect(await f.run()).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  expect(f.observeLoopback).toHaveBeenCalledTimes(1);
  expect(f.fetch).toHaveBeenCalledTimes(8);
  expect(f.download).toHaveBeenCalledTimes(14);
  expect(f.paths.some(path => path.includes('skiptoken'))).toBe(true);
  expect(await readFile(f.config.snapshot)).toEqual(before);
  expect(await readdir(f.dir)).toEqual(files);
});

it.each(['missing authority', 'wrong tenant', 'expired file grant', 'wrong Teams scope',
  'stale isolation', 'split listener', 'wrong port', 'wrong namespace', 'forged isolation',
  'missing READY', 'forged journal', 'partial pagination', 'category', 'uploads', 'database'] as const)(
  'VAW-35 blocks %s using fixture providers only', async fault => {
    const f = await readAdapterFixture();
    if (fault === 'missing authority') await rm(f.config.ownerReceipt);
    if (fault === 'wrong tenant') f.review.graph.files.tenant = 'other-tenant';
    if (fault === 'expired file grant') f.review.graph.files.expiresAt = f.now;
    if (fault === 'wrong Teams scope') f.review.graph.teams.scopes = ['ChannelMessage.Send'];
    if (fault === 'stale isolation') f.observation.observedAt = f.now - 31_000;
    if (fault === 'split listener') f.observation.sockets[1].processId++;
    if (fault === 'wrong port') f.observation.sockets[1].port++;
    if (fault === 'wrong namespace') f.observation.operatorNamespace = 'unapproved-net';
    if (fault === 'forged isolation') await writeFile(f.config.isolationReceipt, f.signed(f.isolation, f.producerKey));
    if (fault === 'forged journal') {
      const path = Object.values(f.config.journals)[0];
      const envelope = JSON.parse(await readFile(path, 'utf8'));
      envelope.payload = JSON.stringify({ ...JSON.parse(envelope.payload), rowDigest: '0'.repeat(64) });
      await writeFile(path, JSON.stringify(envelope));
    }
    if (fault === 'partial pagination') f.faults.page = true;
    if (fault === 'category') f.response.state = false;
    if (fault === 'uploads') f.response.uploads = sha256('wrong uploads');
    if (fault === 'database') f.response.database = sha256('wrong database');
    await writeFile(f.config.reviewReceipt, f.signed(f.review, f.reviewerKey));
    const result = await f.run(fault === 'missing READY' ? f.make({ readReady: async () => null }) : f.make());
    expect(result.status).toBe('BLOCKED');
    expect(JSON.stringify(result)).not.toMatch(/fixture-only|files\.credential|teams-token|signature=fixture/);
    if (fault === 'missing authority') expect(f.request).not.toHaveBeenCalled();
    if (['missing authority', 'stale isolation', 'split listener', 'wrong port', 'wrong namespace', 'forged isolation'].includes(fault))
      expect(f.fetch).not.toHaveBeenCalled();
  },
);

it('VAW-35 denies cross-company, cross-collection and mutating request attempts', async () => {
  const f = await readAdapterFixture();
  const adapter = f.make();
  const [a, b] = f.entries.map(entry => entry.setup.destination);
  expect(await adapter.dependencies.verifyAuthority(f.approval, f.authority)).toBe(true);
  await expect(adapter.dependencies.graph({ ...a, tenant: 'other' }, 'files')).rejects.toThrow('READ_TARGET_UNAPPROVED');
  await expect(adapter.dependencies.loopback.client(a)).rejects.toThrow('ISOLATION_STALE');
  const files = await adapter.dependencies.graph(a, 'files');
  const teams = await adapter.dependencies.graph(a, 'teams');
  const drive = 'https://graph.microsoft.com/v1.0/drives/' + encodeURIComponent(a.drive);
  const otherItem = drive + '/items/' + encodeURIComponent(f.entries[1].setup.raw.id);
  await expect(files.request(otherItem, { method: 'GET' })).rejects.toThrow('GRAPH_REQUEST_UNAPPROVED');
  await expect(files.request(drive + '/items/' + encodeURIComponent(f.entries[0].setup.raw.id), { method: 'DELETE' }))
    .rejects.toThrow('GRAPH_REQUEST_UNAPPROVED');
  await expect(teams.request('https://graph.microsoft.com/v1.0/teams/' + encodeURIComponent(b.team) +
    '/channels/' + encodeURIComponent(b.channel) + '/messages', { method: 'GET' })).rejects.toThrow('GRAPH_REQUEST_UNAPPROVED');
  await expect(adapter.download('https://wrong.test/signed', { method: 'GET' })).rejects.toThrow('DOWNLOAD_ORIGIN_UNAPPROVED');
  expect(f.request).not.toHaveBeenCalled();
});


it('VAW-35 checks both Linux loopback socket inodes against the approved process', async () => {
  const listener = { processId: 42, processStart: 'boot-fixture:12345', owner: '1000', namespace: 'net:[100]' };
  const tcpLine = (address: string, inode: string) => '0: ' + address +
    ':274B 00000000:0000 0A 0:0 0:0 0 1000 0 ' + inode + '\n';
  const proc = new Map([
    ['/proc/sys/kernel/random/boot_id', 'boot-fixture\n'],
    ['/proc/42/stat', '42 (fixture listener) ' + [...Array(19).fill('0'), '12345'].join(' ')],
    ['/proc/42/status', 'Uid:\t1000\t1000\t1000\t1000\n'],
    ['/proc/net/tcp', 'header\n' + tcpLine('0100007F', '111')],
    ['/proc/net/tcp6', 'header\n' + tcpLine('00000000000000000000000001000000', '222')],
  ]);
  const host = {
    readFile: async (path: string) => proc.get(path),
    readlink: async (path: string) => path.endsWith('/1') ? 'socket:[111]'
      : path.endsWith('/2') ? 'socket:[222]' : listener.namespace,
    readdir: async () => ['1', '2'],
    lookup: async () => [{ address: '127.0.0.1' }, { address: '::1' }],
  };
  expect(await observeLoopback(listener, host)).toMatchObject({ sockets: [
    { ...listener, address: '::1', port: 10059 }, { ...listener, address: '127.0.0.1', port: 10059 },
  ] });
  proc.set('/proc/net/tcp6', 'header\n' + tcpLine('00000000000000000000000001000000', '333'));
  await expect(observeLoopback(listener, host)).rejects.toThrow('LOOPBACK_SOCKET_UNVERIFIED');
  proc.set('/proc/net/tcp6', 'header\n' + tcpLine('00000000000000000000000000000000', '222'));
  await expect(observeLoopback(listener, host)).rejects.toThrow('LOOPBACK_SOCKET_UNVERIFIED');
});

it('VAW-35 rejects a stale signed exposure attestation even with current socket evidence', async () => {
  const f = await readAdapterFixture();
  f.isolation.observedAt = f.now - 31_000;
  await writeFile(f.config.isolationReceipt, f.signed(f.isolation, f.reviewerKey));
  expect(await f.run()).toMatchObject({ status: 'BLOCKED' });
  expect(f.fetch).not.toHaveBeenCalled();
});

it('recovers an interrupted journaled awaiting_review row without repeating review', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  await db.prepare(`CREATE TRIGGER block_ready BEFORE UPDATE ON local_article_journeys
    WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'Ready update failed'); END`).run();
  await expect(f.run()).rejects.toThrow('Ready update failed');
  await db.prepare('DROP TRIGGER block_ready').run();
  await db.prepare("UPDATE local_article_journeys SET state = 'awaiting_review'").run();
  await f.run();
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.files.has('READY')).toBe(true);
});

it('replays a rejected terminal without review or artifact writes', async () => {
  const f = fixture('company-a', await database());
  f.deps.review = async candidate => ({ ...await f.review(candidate), action: 'reject' });
  await expect(f.run()).rejects.toThrow('rejected');
  await expect(f.run()).rejects.toThrow('rejected');
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.write).not.toHaveBeenCalled();
});

it('does not swallow definitive create denial when identical bytes appear during the attempt', async () => {
  const f = fixture('company-a', await database());
  f.deps.storage.createReadyFile = async (_, name, bytes) => {
    f.files.set(name, bytes.slice());
    throw new DefinitiveReadyCreateError('Confirmed conflict');
  };
  await expect(f.run()).rejects.toThrow('Confirmed conflict');
  expect(f.files.has('READY')).toBe(false);
  expect(f.checkpoint()).toBeNull();
});


it('passes the active session assertion into storage and holds when it rejects', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  const exclusive = f.deps.exclusive;
  let owner = true;
  f.deps.exclusive = (key, work) => exclusive(key, session => work({ ...session,
    assertOwner: async () => { if (!owner) throw Error('OWNERSHIP_LOST'); await session.assertOwner(); },
  }));
  f.deps.storage.createReadyFile = async (_, name, bytes, assertOwner) => {
    expect(typeof assertOwner).toBe('function');
    owner = false;
    await assertOwner();
    await f.write(name, bytes);
  };
  await expect(f.run()).rejects.toThrow('OWNERSHIP_LOST');
  expect(f.write).not.toHaveBeenCalled();
  expect(f.checkpoint()).toBeNull();
  expect(await db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('needs_attention');
});

it.each(['verified', 'wrong origin', 'stale listener', 'wrong fingerprint', 'redirect'] as const)(
  'VAW-47 HTTPS read adapter handles %s with only fixed read operations', async mode => {
    const f = await readAdapterFixture();
    const origin = mode === 'wrong origin' ? 'https://elsewhere.test' : 'https://localhost:10443';
    const endpoint = origin + '/wp-json/mcp/novamira';
    const entries = JSON.parse(f.approval);
    for (const { setup } of entries) Object.assign(setup.destination, { wpOrigin: origin, wpEndpoint: endpoint });
    const bytes = JSON.stringify(entries);
    const authority = { operator: f.authority.operator, decision: f.authority.decision, digest: sha256(bytes) };
    const policy = { ...f.isolation.policy, origin, endpoint };
    const owner = { ...f.owner, authority, httpsPolicyDigest: sha256(JSON.stringify(policy)) };
    const ownerDigest = sha256(JSON.stringify(owner));
    const review = { ...f.review, ownerDigest, wordpress: { ...f.review.wordpress, origin, endpoint } };
    const isolation = { ...f.isolation, ownerDigest, policy };
    await writeFile(f.config.ownerReceipt, f.signed(owner, f.ownerKey));
    await writeFile(f.config.reviewReceipt, f.signed(review, f.reviewerKey));
    await writeFile(f.config.isolationReceipt, f.signed(isolation, f.reviewerKey));
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(endpoint);
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
      expect(new Headers(init?.headers).get('authorization')).toBe('fixture-only');
      const rpc = JSON.parse(String(init?.body));
      if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://elsewhere.test' } });
      if (rpc.method === 'initialize') return Response.json({});
      const code = rpc.params.arguments.parameters.code;
      expect(code).not.toMatch(/wp_insert_post|update_field|wp_update_post/);
      return Response.json({ result: { structuredContent: { result: code.includes('get_posts(') ? { matches: [] } :
        { state: true, database: mode === 'wrong fingerprint' ? '0'.repeat(64) : policy.database, uploads: policy.uploads } } } });
    });
    const observeLoopback = vi.fn(async () => ({ ...f.observation,
      observedAt: mode === 'stale listener' ? f.now - 31_000 : Date.now(),
      sockets: f.observation.sockets.map(socket => ({ ...socket, port: 10443 })),
    }));
    const { dependencies } = f.make({ request, observeLoopback });
    if (mode === 'wrong origin') {
      await expect(dependencies.verifyAuthority(bytes, authority)).rejects.toThrow();
      expect(request).not.toHaveBeenCalled();
      return;
    }
    expect(await dependencies.verifyAuthority(bytes, authority)).toBe(true);
    const destination = entries[0].setup.destination;
    const read = dependencies.wordpress(destination, f.entries[0].journal.key, entries[0].manifestDigest);
    if (mode === 'verified') {
      await expect(read).resolves.toMatchObject({ origin, endpoint, draft: null, database: policy.database, uploads: policy.uploads });
      expect(request).toHaveBeenCalledTimes(4);
    } else {
      await expect(read).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(mode === 'stale listener' ? 0 : mode === 'redirect' ? 1 : 2);
    }
  });


it.each(['matching pair', 'database', 'uploads'] as const)('VAW-47 signed HTTPS pair preflight handles %s', async mode => {
  const f = await readAdapterFixture('https', mode === 'matching pair' ? undefined : mode);
  const before = await readFile(f.config.snapshot);
  vi.mocked(open).mockClear();
  const result = await f.run();
  const credentials = vi.mocked(open).mock.calls.filter(([path]) => path === f.config.wordpressCredential);
  const rpcs = f.request.mock.calls.filter(([url]) => url === privateHttpsEndpoint);
  if (mode === 'matching pair') {
    expect(result).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
    expect(result.companies).toHaveLength(2);
    expect(credentials).toHaveLength(2);
    expect(rpcs).toHaveLength(8);
    expect(await readFile(f.config.snapshot)).toEqual(before);
  } else {
    expect(result).toMatchObject({ status: 'BLOCKED', writes: 'WRITES_DISABLED', companies: [] });
    expect(f.request).not.toHaveBeenCalled();
    expect(credentials).toHaveLength(0);
    expect(rpcs).toHaveLength(0);
  }
});
