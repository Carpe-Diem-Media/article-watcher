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

function fixture(company: string, db: D1Database, plannedPublishAt?: string) {
  const job = 'same-job';
  const raw = { id: company + '-raw', parent: company + '-raw-parent' };
  const ready = { id: company + '-ready', parent: company + '-ready-parent' };
  const rawArticle = new TextEncoder().encode([
    '1 - Opskrif', 'Workshop news', '2 - Samevatting van artikel', 'Meet the team.',
    '3 - Subopskrif 1', 'Details', 'Product A costs R99.', '4 - Oproep tot aksie', ...ctaLines,
  ].join('\n'));
  const article = { id: company + '-article', name: 'Original article.txt', bytes: rawArticle };
  const image = { id: company + '-image', name: 'Original image.png', bytes: rawImage };
  const featured = { sourceId: image.id };
  const originals = [article, image].map(file => ({
    id: file.id, name: file.name, parent: raw.id, etag: 'revision-one',
    size: file.bytes.length, sha256: createHash('sha256').update(file.bytes).digest('hex'),
  }));
  const setup: ReadySetup = {
    decision: 'setup-' + company, sourceSha: 'a'.repeat(40), operator: 'operator',
    databaseId: 'isolated-test', company, job, raw, ready, originals, featured,
    plannedPublishAt, language: 'en', inputs: { cta: { authority: 'fixture', lines: ctaLines } },
    editorialRevision: canonicalEditorialRevision({ companyId: company, jobId: job, article,
      media: [image], featured, plannedPublishAt }),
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
