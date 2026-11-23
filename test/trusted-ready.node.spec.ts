import { parseAdvertorial } from '../src/article-content';
import { dispatchReadyPair } from '../src/ready-dispatch';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openLocalDatabase } from '../src/external-e2e-database';
import { canonicalEditorialRevision } from '../src/editorial-preparation';
import { rawImage, ctaLines } from '../src/synthetic-e2e-fixture';
import { prepareTrustedReady, type ProducerCheckpoint, type ReadySetup } from '../src/trusted-ready';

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
  return { setup, deps, run: () => prepareTrustedReady(setup, deps), files, write, metadata, review };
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
  f.deps.storage.createReadyFile = async (binding, name, bytes) => {
    if (name === 'READY') throw new Error('Interrupted before marker');
    await create(binding, name, bytes);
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

it('blocks marker release when the durable Ready update fails', async () => {
  const db = await database();
  const f = fixture('company-a', db);
  await db.prepare(`CREATE TRIGGER block_ready BEFORE UPDATE ON local_article_journeys
    WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'Ready update failed'); END`).run();
  await expect(f.run()).rejects.toThrow('Ready update failed');
  expect(f.files.has('READY')).toBe(false);
  expect(await db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('needs_attention');
  await expect(f.run()).rejects.toThrow('No matching trusted Ready checkpoint');
  expect(f.review).toHaveBeenCalledTimes(1);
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
