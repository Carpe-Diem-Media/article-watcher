import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharePoint, teamsChannel } from '../src/external-e2e-adapters';
import { openLocalDatabase } from '../src/external-e2e-database';
import { canonicalEditorialRevision } from '../src/editorial-preparation';
import { canonicalIntakeSnapshot } from '../src/local-article-journey';
import { reconcileExistingJob, verifyRecoveryEditorialRevision, verifyRecoveryReadbacks, verifyRecoverySources, verifyRecoveryTeams } from '../src/external-e2e-recovery';
import { rawDocument, rawImage } from '../src/synthetic-e2e-fixture';
import checkpoint from './fixtures/e2e/reconciliation-checkpoint.json';

const jobId = 'e2e-b3660c8db12c4aa9a4afa60d64fb00b8';
const key = checkpoint.original.job_key;
const digest = checkpoint.journey.manifest_digest;
const manifest = JSON.parse(checkpoint.journey.manifest);
const receipt = {
  jobId, drive: sharePoint.drive, rawFolder: checkpoint.original.folder_id,
  ownerDecision: 'b8e80114-5159-49b6-bdaf-83aaac8272b6',
  designReview: '881e2041-d408-40f7-8415-4201ed192dde',
  executionDecision: '00000000-0000-4000-8000-000000000001', reviewer: 'fixture reviewer',
  original: { id: checkpoint.original.files[1].id, name: checkpoint.original.files[1].name,
    sha256: checkpoint.original.files[1].sha256, etag: checkpoint.original.files[1].etag },
  observedTag: '"{F48CD525-BDFC-4B9F-9490-683C1DAD8038},3"', manifestDigest: digest,
};

let directory: string;
let db: D1Database;
let close: () => Promise<void>;

async function insert(table: string, row: Record<string, unknown>) {
  const fields = Object.keys(row);
  await db.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
    .bind(...Object.values(row)).run();
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'article-watcher-reconcile-'));
  ({ db, close } = await openLocalDatabase(directory));
  await insert('article_jobs', { ...checkpoint.job, client_slug: 'synthetic', source_name: jobId + '.txt',
    ready_folder_id: '01-ready-for-wp/synthetic/' + jobId, archive_folder_id: '02-drafts-created/synthetic/' + jobId, source_created_at: '2026-11-22', created_at: '2026-11-22', updated_at: '2026-11-22' });
  await insert('local_article_journeys', { ...checkpoint.journey, job_key: key, evidence: '{}' });
  await insert('external_run', checkpoint.run);
  await insert('external_originals', { ...checkpoint.original, files: JSON.stringify(checkpoint.original.files) });
  await insert('processed_files', { file_id: key, etag: digest, status: 'draft_created', wp_post_id: 116544 });
});

afterEach(async () => {
  await close();
  await rm(directory, { recursive: true, force: true });
});

const state = () => db.prepare('SELECT status, source_etag, source_move_status, image_move_status FROM article_jobs').first();
const recoveryTable = () => db.prepare("SELECT name FROM sqlite_master WHERE name = 'external_reconciliations'").first();

/** Read-only source identities used to construct the real approved editorial revision. */
const verifiedOriginals = () => [
  { ...checkpoint.original.files[0], bytes: rawDocument },
  { ...checkpoint.original.files[1], bytes: rawImage },
];

it('keeps the preserved canonical intake digest separate from the editorial revision', () => {
  // The manifest preserves the canonical {id, name, sha256, etag} property order.
  // JSON hashing must not inherit the different key order of the readback fixture.
  const intake = canonicalIntakeSnapshot(manifest.originals,
    { sourceId: checkpoint.original.files[1].id }, undefined, manifest.contractDigest);
  const intakeDigest = createHash('sha256').update(JSON.stringify(intake)).digest('hex');
  expect(intakeDigest).toBe('b372ebbaedb9c8da72afea193336872cb1e251c487a8cae0e41fcf3815988ff1');
  expect(checkpoint.journey.intake_digest).toBe(intakeDigest);
  expect(intakeDigest).not.toBe(manifest.revision);

  const [article, image] = verifiedOriginals();
  expect(canonicalEditorialRevision({
    jobId, companyId: 'synthetic', article, media: [image], featured: { sourceId: image.id },
  })).toBe('98ab2d882141cb3bed6533000abe4353ef57e4f64cbdbff8f0bb8d355247b2e5');
  expect(() => verifyRecoveryEditorialRevision(verifiedOriginals(), manifest)).not.toThrow();
});

it('rejects a substituted intake digest before external verification or recovery writes', async () => {
  await db.prepare('UPDATE local_article_journeys SET intake_digest = ? WHERE job_key = ?')
    .bind(manifest.revision, key).run();
  const verify = vi.fn();
  await expect(reconcileExistingJob(db, receipt, verify)).rejects.toThrow('Approved original intake digest changed');
  expect(verify).not.toHaveBeenCalled();
  expect(await state()).toMatchObject({ status: 'archive_pending', source_move_status: 'pending' });
  expect(await recoveryTable()).toBeNull();
});

it.each(['article-bytes', 'image-bytes', 'image-id', 'manifest-revision', 'approval-revision'])(
  'rejects changed %s in the editorial revision binding', fault => {
    const verified = verifiedOriginals();
    const approved = structuredClone(manifest);
    if (fault === 'article-bytes') verified[0] = { ...verified[0], bytes: Uint8Array.of(0) };
    if (fault === 'image-bytes') verified[1] = { ...verified[1], bytes: Uint8Array.of(0) };
    if (fault === 'image-id') verified[1] = { ...verified[1], id: 'replaced-original' };
    if (fault === 'manifest-revision') approved.revision = 'different-editorial-revision';
    if (fault === 'approval-revision') approved.approval.binding.revision = 'different-editorial-revision';
    expect(() => verifyRecoveryEditorialRevision(verified, approved))
      .toThrow('Approved original editorial revision changed');
  },
);

/**
 * Exercise the SAME orchestration called by runExistingRecovery. No credentials,
 * network calls or persisted production state are involved.
 */
function stubbedRecoveryReadbacks(trace: string[], drift: 'none' | 'raw-etag' | 'archive-location') {
  const journey = { raw: 'raw', archive: 'archive', ready: 'ready' };
  let teamsFinished = false;

  const store = {
    async packageId(path: string) {
      if (path === journey.raw) return receipt.rawFolder;
      if (path === journey.archive) {
        return teamsFinished && drift === 'archive-location' ? 'moved-after-teams' : checkpoint.run.ready_id;
      }
      return null;
    },
    async fileNames() {
      return [manifest.article.name, manifest.featured.name, 'preparation.json', 'manifest.json', 'READY'];
    },
    async readOriginal(_: string, name: string) {
      const image = name === receipt.original.name;
      const original = checkpoint.original.files[image ? 1 : 0];
      return { id: original.id, name: original.name,
        etag: image ? teamsFinished && drift === 'raw-etag' ? 'changed-after-teams' : receipt.observedTag : original.etag,
        bytes: image ? rawImage : rawDocument };
    },
  };

  return async (job: Parameters<typeof verifyRecoveryReadbacks>[0]) => verifyRecoveryReadbacks(job, {
    archive: async () => {
      trace.push('archive');
      return { digest, article: { name: manifest.article.name, text: 'approved fixture' },
        image: { name: manifest.featured.name, bytes: rawImage }, manifest };
    },
    wordpress: async (verifiedJob, articleText, imageHash) => {
      trace.push('wordpress');
      expect(verifiedJob.wp_post_id).toBe(116544);
      expect(articleText).toBe('approved fixture');
      expect(imageHash).toBe(checkpoint.original.files[1].sha256);
    },
    teams: async () => {
      trace.push('teams');
      teamsFinished = true; // Model drift DURING the earlier paginated Teams read.
    },
    sharePoint: async () => {
      trace.push('sharepoint');
      return verifyRecoverySources(store, journey);
    },
  });
}

it.each([
  ['raw-etag', 'Original identity, tag or content changed'],
  ['archive-location', 'Recovery folder identity changed'],
] as const)('blocks D1 commit when %s drifts after Teams but before final SharePoint read-back',
  async (drift, message) => {
    const trace: string[] = [];
    await expect(reconcileExistingJob(db, receipt, stubbedRecoveryReadbacks(trace, drift)))
      .rejects.toThrow(message);
    expect(trace).toEqual(['archive', 'wordpress', 'teams', 'sharepoint']);
    expect(await state()).toMatchObject({
      status: 'archive_pending', source_move_status: 'pending', image_move_status: 'pending',
    });
    expect(await db.prepare('SELECT state FROM local_article_journeys').first()).toEqual({ state: 'ready' });
    expect(await recoveryTable()).toBeNull();
  });

it('commits with stubbed real ordered external checks, and repeats them post-commit', async () => {
  const trace: string[] = [];
  await reconcileExistingJob(db, receipt, stubbedRecoveryReadbacks(trace, 'none'));
  expect(trace).toEqual([
    'archive', 'wordpress', 'teams', 'sharepoint',
    'archive', 'wordpress', 'teams', 'sharepoint',
  ]);
  expect(await state()).toMatchObject({ status: 'archived', source_move_status: 'moved', image_move_status: 'moved' });
  expect(await db.prepare('SELECT count(*) AS n FROM external_reconciliations').first()).toEqual({ n: 1 });
});

it('commits one immutable event and preserves intake, manifest and prior evidence across restart', async () => {
  const verify = vi.fn(async () => {});
  const oldEvents = await db.prepare('SELECT * FROM local_article_events').all();
  await reconcileExistingJob(db, receipt, verify);
  expect(verify).toHaveBeenCalledTimes(2);
  await close();
  ({ db, close } = await openLocalDatabase(directory, true));
  await reconcileExistingJob(db, receipt, verify);
  expect(verify).toHaveBeenCalledTimes(3);
  expect(await state()).toEqual({ status: 'archived', source_etag: digest, source_move_status: 'moved', image_move_status: 'moved' });
  expect(await db.prepare('SELECT * FROM local_article_journeys').first()).toMatchObject({
    state: 'awaiting_editor', manifest: checkpoint.journey.manifest, manifest_digest: digest,
    intake_digest: checkpoint.journey.intake_digest,
  });
  expect((await db.prepare('SELECT * FROM local_article_events ORDER BY sequence').all()).results.slice(0, 1)).toEqual(oldEvents.results);
  expect(JSON.parse((await db.prepare('SELECT evidence FROM external_reconciliations').first<{ evidence: string }>())!.evidence))
    .toMatchObject({ historicalProvenance: 'unverified', observedTag: receipt.observedTag, original: receipt.original });
  expect(await db.prepare('SELECT count(*) AS n FROM external_reconciliations').first()).toEqual({ n: 1 });
  await expect(db.prepare('DELETE FROM external_reconciliations').run()).rejects.toThrow();
});

it('rejects missing authorization before read-back or SQL writes', async () => {
  const verify = vi.fn();
  await expect(reconcileExistingJob(db, { ...receipt, ownerDecision: undefined }, verify)).rejects.toThrow('Approval');
  await expect(reconcileExistingJob(db, { ...receipt, executionDecision: receipt.ownerDecision }, verify)).rejects.toThrow('Separate owner');
  expect(verify).not.toHaveBeenCalled();
  expect(await recoveryTable()).toBeNull();
});

it.each(['article_jobs', 'local_article_journeys'])('rolls back when the %s compare-and-swap updates zero rows', async table => {
  await db.prepare(`CREATE TRIGGER force_zero BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`).run();
  await expect(reconcileExistingJob(db, receipt, async () => {})).rejects.toThrow('NOT NULL');
  expect(await state()).toMatchObject({ status: 'archive_pending', source_move_status: 'pending' });
  expect(await db.prepare('SELECT state FROM local_article_journeys').first()).toEqual({ state: 'ready' });
  expect(await recoveryTable()).toBeNull();
  await db.prepare('DROP TRIGGER force_zero').run();
  await reconcileExistingJob(db, receipt, async () => {});
  expect(await state()).toMatchObject({ status: 'archived' });
});

it('rejects concurrent checkpoint changes and does not certify post-commit read-back failures', async () => {
  await expect(reconcileExistingJob(db, receipt, async () => {
    await db.prepare("UPDATE external_run SET binding = 'different'").run();
  })).rejects.toThrow('NOT NULL');
  expect(await recoveryTable()).toBeNull();
  await db.prepare('UPDATE external_run SET binding = ?').bind(checkpoint.run.binding).run();
  const verify = vi.fn(async () => {}).mockRejectedValueOnce(undefined);
  await expect(reconcileExistingJob(db, receipt, verify)).rejects.toBeUndefined();
  expect(await recoveryTable()).toBeNull();
  verify.mockResolvedValueOnce().mockRejectedValueOnce(new Error('post-commit drift'));
  await expect(reconcileExistingJob(db, receipt, verify)).rejects.toThrow('post-commit drift');
  expect(await state()).toMatchObject({ status: 'archived' });
  await reconcileExistingJob(db, receipt, async () => {});
});

it('rejects a modified approved manifest before any external read', async () => {
  await db.prepare("UPDATE local_article_journeys SET manifest = '{}'").run();
  const verify = vi.fn();
  await expect(reconcileExistingJob(db, receipt, verify)).rejects.toThrow('checkpoint');
  expect(verify).not.toHaveBeenCalled();
});

it.each(['bytes', 'id', 'parent', 'tag', 'archive'])('rejects changed %s from the source read-back', async fault => {
  const journey = { raw: 'raw', archive: 'archive', ready: 'ready' };
  const store = {
    async packageId(path: string) {
      return path === 'raw' ? fault === 'parent' ? 'wrong' : receipt.rawFolder :
        path === 'archive' ? checkpoint.run.ready_id : null;
    },
    async fileNames() {
      return [manifest.article.name, manifest.featured.name, 'preparation.json', 'manifest.json',
        fault === 'archive' ? 'wrong' : 'READY'];
    },
    async readOriginal(_: string, name: string) {
      const isPng = name === receipt.original.name;
      const saved = checkpoint.original.files[isPng ? 1 : 0];
      return { name, id: isPng && fault === 'id' ? 'wrong' : saved.id,
        etag: isPng ? fault === 'tag' ? 'wrong' : receipt.observedTag : saved.etag,
        bytes: isPng ? fault === 'bytes' ? new Uint8Array([1]) : rawImage : rawDocument };
    },
  };
  await expect(reconcileExistingJob(db, receipt, () => verifyRecoverySources(store, journey))).rejects.toThrow();
  expect(await recoveryTable()).toBeNull();
});

it('checks the entire Teams read-back and rejects a second card', async () => {
  const card = { id: '1795337270197', channelIdentity: teamsChannel,
    attachments: [{ content: jobId + ' #116544 http://localhost:10059/wp-admin/post.php?post=116544&action=edit' }] };
  const read = (cards: unknown[]) => vi.fn(async () => Response.json({ value: cards }));
  const one = read([card]);
  await verifyRecoveryTeams('fixture', one);
  expect(one.mock.calls).toHaveLength(1);
  await expect(verifyRecoveryTeams('fixture', read([card, { ...card, id: 'duplicate' }]))).rejects.toThrow('Teams card');
});

it('rejects headless recovery even when stdin contains the exact confirmation', async () => {
  const { spawnSync } = await import('node:child_process');
  const { writeFile } = await import('node:fs/promises');
  const receiptFile = join(directory, 'receipt.json');
  await writeFile(receiptFile, JSON.stringify(receipt));
  const result = spawnSync(process.execPath, ['scripts/external-e2e.mjs', '--reconcile-existing',
    join(directory, 'unread-targets.json'), directory, receiptFile], {
    encoding: 'utf8', timeout: 5000,
    input: `CONFIRM ${jobId} ${receipt.original.etag} -> ${receipt.observedTag} ${receipt.executionDecision}\n`,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Recovery requires an interactive TTY');
  expect(await state()).toMatchObject({ status: 'archive_pending' });
  expect(await db.prepare('SELECT state FROM local_article_journeys').first()).toEqual({ state: 'ready' });
  expect(await recoveryTable()).toBeNull();
});

it.each([['empty', '\n'], ['mismatched', 'CONFIRM wrong-job\n'], ['cancelled', '\x03'], ['end of input', '\x04']])(
  'rejects %s confirmation in a pseudo-terminal before checkpoint writes', async (_, answer) => {
    const { spawn } = await import('node:child_process');
    const { writeFile } = await import('node:fs/promises');
    const receiptFile = join(directory, 'receipt.json');
    await writeFile(receiptFile, JSON.stringify(receipt));
    const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
    const command = [process.execPath, 'scripts/external-e2e.mjs', '--reconcile-existing',
      join(directory, 'unread-targets.json'), directory, receiptFile].map(quote).join(' ');
    const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], { timeout: 5000 });
    let output = '';
    let answered = false;
    const code = await new Promise<number | null>((resolve, reject) => {
      child.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        if (!answered && output.includes('\n> ')) {
          answered = true;
          child.stdin.write(answer);
        }
      });
      child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect(code, output).toBe(1);
    expect(output).toContain(`CONFIRM ${jobId} ${receipt.original.etag} -> ${receipt.observedTag} ${receipt.executionDecision}`);
    expect(output).toContain('Recovery confirmation cancelled or did not match');
    expect(await state()).toMatchObject({ status: 'archive_pending' });
    expect(await db.prepare('SELECT state FROM local_article_journeys').first()).toEqual({ state: 'ready' });
    expect(await recoveryTable()).toBeNull();
  }, 8000);
