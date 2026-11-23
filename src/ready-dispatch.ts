/** Supervised, injected-provider entry point. No scanner or Worker route calls it. */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseAdvertorial } from './article-content';
import { preparedArticleKey, type ArticleJob, type PipelineDependencies } from './article-pipeline';
import { evaluatePublication } from './editorial-preparation';
import type { ClientConfig, Env } from './index';
import { LocalArticleJourney, type LocalWordPress } from './local-article-journey';
import { validateImage } from './pipeline-utils';
import type { ProducerCheckpoint, ReadySetup } from './trusted-ready';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const unavailable = async (): Promise<never> => { throw new Error('Capability unavailable during dispatch'); };
const CLAIM = 'dispatch:claimed';
type Entry = {
  setup: ReadySetup;
  manifestDigest: string;
  rowDigest: string;
  ctaDigest: string;
  teamsCredentialReference: string;
};
type Effect = 'draft' | 'media' | 'promotion' | 'teams' | 'archive';
type Attempt = {
  id: string;
  operator: string;
  sourceSha: string;
  approvalDigest: string;
  keys: string[];
  validFrom: number;
  expiresAt: number;
  effects: Effect[];
};
type Folder = { id: string; parent: string; name: string; etag: string };
type File = { id: string; parent: string; name: string; etag: string; size: number; kind: 'file' | 'folder' };
type MutationProviders = Pick<PipelineDependencies, 'createDraft' | 'attachImage' | 'writePromotion' | 'notify'>;

interface BoundProviders {
  folder(id: string): Promise<Folder>;
  /** Return the complete listing or throw. */
  folders(parent: string): Promise<readonly Folder[]>;
  files(folder: string): Promise<readonly File[]>;
  read(id: string, limit: number): Promise<Uint8Array>;
  wordpress: Pick<LocalWordPress, 'findDraft' | 'verifyDraft'>;
  writes: MutationProviders;
  /** Verify the exact card, edit link and uniqueness with complete bounded pagination. */
  verifyNotification(key: string, postId: number): Promise<void>;
  /** Conditional move of the same ID from the supplied parent and revision. */
  move(folder: Folder, archiveParent: string): Promise<void>;
}
interface Dependencies {
  db: D1Database;
  databaseId: string;
  sourceSha: string;
  now(): number;
  /** Authenticate exact approval bytes, attempt, grants, current target fingerprints and scanner exclusion. */
  verifyAuthority(approval: string, attempt: Attempt, key?: string): Promise<void>;
  /** Read the independent immutable producer journal. */
  producer(key: string): Promise<ProducerCheckpoint | null>;
  /** Bind every capability to the verified entry. Binding itself is read-only. */
  bind(entry: Entry): Promise<BoundProviders>;
}
type Row = { job_key: string; state: string; manifest: string; manifest_digest: string; intake_digest: string; evidence: string };

function requireMatch(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function dispatchReadyPair(approval: string, authorization: Attempt, deps: Dependencies) {
  const attempt = structuredClone(authorization);
  const entries: Entry[] = JSON.parse(approval);
  requireMatch(Array.isArray(entries) && entries.length === 2, 'Exactly two dispatch entries required');
  const keys = entries.map(({ setup }) => preparedArticleKey(setup.company, setup.job));
  requireMatch(entries[0].setup.company !== entries[1].setup.company, 'Companies must be distinct');
  const effects: Effect[] = ['draft', 'media', 'promotion', 'teams', 'archive'];
  requireMatch(attempt.id && attempt.operator && attempt.sourceSha === deps.sourceSha &&
    /^[a-f0-9]{40}$/.test(attempt.sourceSha) && attempt.approvalDigest === hash(approval) &&
    isDeepStrictEqual([...attempt.keys].sort(), [...keys].sort()), 'Attempt does not bind the approved pair');

  const graphIds = new Set<string>();
  const wpCategories = new Set<string>();
  for (const { setup, teamsCredentialReference } of entries) {
    const { destination: d, raw, ready } = setup;
    const origin = new URL(d.wpOrigin);
    const endpoint = new URL(d.wpEndpoint);
    requireMatch(setup.databaseId === deps.databaseId && deps.databaseId && Number.isFinite(setup.evaluatedAt) &&
      origin.origin === d.wpOrigin && origin.protocol === 'https:' && endpoint.origin === origin.origin &&
      !endpoint.username && !endpoint.password && !endpoint.hash && !endpoint.search &&
      Number.isSafeInteger(d.category) && d.category > 1 && d.mode === 'workflows-webhook' &&
      [d.tenant, d.site, d.drive, d.team, d.channel, d.databaseFingerprint, d.uploadsFingerprint,
        teamsCredentialReference].every(Boolean), 'Incomplete or invalid destination binding');
    const category = JSON.stringify([d.wpOrigin, d.category]);
    requireMatch(!wpCategories.has(category), 'Shared WordPress category');
    wpCategories.add(category);
    for (const id of [raw.id, raw.parent, ready.id, ready.parent, d.archiveParent, ...setup.originals.map(file => file.id)]) {
      const scoped = JSON.stringify([d.tenant, d.drive, id]);
      requireMatch(id && !graphIds.has(scoped), 'Shared or invalid Graph identity');
      graphIds.add(scoped);
    }
  }
  const authorize = async (key?: string, effect?: Effect) => {
    await deps.verifyAuthority(approval, structuredClone(attempt), key);
    if (effect) requireMatch(attempt.effects.includes(effect), 'Operation is outside execution approval');
    if (effect || !key) requireMatch(Number.isFinite(attempt.validFrom) && Number.isFinite(attempt.expiresAt) &&
      attempt.validFrom <= deps.now() && deps.now() < attempt.expiresAt &&
      effects.every(operation => attempt.effects.includes(operation)), 'Execution approval is invalid or expired');
  };
  // At entry the authority checker also validates read-only terminal replay.
  await deps.verifyAuthority(approval, structuredClone(attempt));
  const jobs = await Promise.all(entries.map(async (entry, index) => {
    const { setup, manifestDigest, rowDigest, ctaDigest } = entry;
    const key = keys[index];
    const readRow = () => deps.db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?').bind(key).first<Row>();
    const readJob = () => deps.db.prepare('SELECT * FROM article_jobs WHERE file_id = ?').bind(key).first<ArticleJob>();
    const readClaim = () => deps.db.prepare('SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = ?')
      .bind(key, CLAIM).first<string>('evidence');
    const provider = await deps.bind(structuredClone(entry));
    const d = setup.destination;
    const client: ClientConfig = {
      company_slug: setup.company, company_name: setup.company, wp_site_url: d.wpOrigin,
      novamira_mcp_url: d.wpEndpoint, default_category_id: d.category, wp_auth_header: '', style_notes: null,
    };
    const rawPath = '00-raw-unedited/' + setup.company + '/' + setup.job;
    const readyPath = '01-ready-for-wp/' + setup.company + '/' + setup.job;
    const archivePath = '02-drafts-created/' + setup.company + '/' + setup.job;
    const location = async () => {
      const folder = await provider.folder(setup.ready.id);
      const [ready, archive] = await Promise.all([provider.folders(setup.ready.parent), provider.folders(d.archiveParent)]);
      const matching = (folders: readonly Folder[]) => folders.filter(item =>
        item.id === setup.ready.id || item.name.toLowerCase() === setup.job.toLowerCase());
      requireMatch(folder.id === setup.ready.id && folder.name === setup.job && folder.etag, 'Prepared folder identity changed');
      const atReady = folder.parent === setup.ready.parent;
      requireMatch((atReady || folder.parent === d.archiveParent) &&
        isDeepStrictEqual(matching(atReady ? ready : archive), [folder]) &&
        !matching(atReady ? archive : ready).length, 'Prepared folder missing or collides with archive');
      return atReady ? 'ready' as const : 'archived' as const;
    };
    const guardedRead = async (folder: string, name: string) => {
      const raw = folder === rawPath;
      const id = raw ? setup.raw.id : setup.ready.id;
      if (!raw) requireMatch(await location() === (folder === readyPath ? 'ready' : 'archived'), 'Prepared folder moved');
      const before = (await provider.files(id)).filter(file => file.name === name);
      requireMatch(before.length === 1 && before[0].parent === id && before[0].kind === 'file' &&
        before[0].etag && before[0].id && Number.isSafeInteger(before[0].size) && before[0].size > 0 &&
        before[0].size <= 4 * 1024 * 1024, 'Invalid package file');
      const file = before[0];
      const bytes = (await provider.read(file.id, file.size)).slice();
      requireMatch(bytes.length === file.size && isDeepStrictEqual(before,
        (await provider.files(id)).filter(candidate => candidate.name === name)), 'File changed during read');
      if (raw) {
        const expected = setup.originals.find(original => original.name === name);
        requireMatch(expected && file.id === expected.id && file.etag === expected.etag &&
          hash(bytes) === expected.sha256, 'RAW identity or bytes changed');
      }
      return bytes;
    };

    let guard: (effect: Effect) => Promise<void> = unavailable;
    const guarded = <Args extends unknown[], Result>(effect: Effect, write: (...args: Args) => Promise<Result>) =>
      async (...args: Args) => {
        await guard(effect);
        return write(...args);
      };
    const journey = new LocalArticleJourney({ watcher_state: deps.db, TEAMS_WEBHOOK_URL: 'injected' } as Env,
      client, setup.job, {
        put: unavailable, putInExistingFolder: unavailable, location, read: guardedRead,
        move: async () => {
          const folder = await provider.folder(setup.ready.id);
          requireMatch(folder.parent === setup.ready.parent && folder.id === setup.ready.id &&
            folder.name === setup.job && folder.etag, 'Move precondition changed');
          const job = await readJob();
          const { manifest } = await preflight(false);
          requireMatch(job?.notification_status === 'sent' && job.wp_post_id, 'Archive requires confirmed notification');
          await provider.wordpress.verifyDraft(job, manifest);
          await provider.verifyNotification(key, job.wp_post_id);
          await guard('archive');
          await provider.move(folder, d.archiveParent);
        },
      }, {
        graphToken: unavailable, extract: unavailable, format: unavailable,
        createDraft: guarded('draft', (...args) => provider.writes.createDraft(...args)),
        attachImage: guarded('media', (...args) => provider.writes.attachImage(...args)),
        writePromotion: async (...args) => {
          const job = await readJob();
          requireMatch(job?.media_status === 'attached' || job?.media_status === 'missing',
            'Promotion requires a confirmed media checkpoint');
          await guard('promotion');
          await provider.writes.writePromotion(...args);
        },
        notify: guarded('teams', async (...args) => {
          await provider.writes.notify(...args);
          await provider.verifyNotification(key, args[3]);
        }),
      }, {
        findDraft: async (key, digest) => {
          requireMatch(await provider.wordpress.findDraft(key, digest) === null,
            'An existing draft requires separately approved reconciliation');
          return null;
        },
        verifyDraft: provider.wordpress.verifyDraft.bind(provider.wordpress),
        authorize: unavailable, schedule: unavailable, observe: unavailable, verifyPublished: unavailable,
      }, setup.inputs);

    const preflight = async (terminal: boolean, archived = terminal) => {
      await authorize(key);
      const [row, journal, raw] = await Promise.all([readRow(), deps.producer(key), provider.folder(setup.raw.id)]);
      requireMatch(journal && row && row.state === (terminal ? 'awaiting_editor' : 'ready') &&
        journal.key === key && journal.setupDigest === hash(JSON.stringify(setup)) &&
        row.manifest === journal.manifest && row.manifest_digest === manifestDigest &&
        hash(journal.manifest) === manifestDigest && row.intake_digest === journal.intakeDigest,
      'Missing or conflicting trusted READY checkpoint');
      const decision = journal.decision;
      const reviewedEvidence = JSON.stringify({ decision, manifestDigest });
      const originalRow = { ...row, state: 'ready', evidence: reviewedEvidence };
      requireMatch(hash(JSON.stringify(originalRow)) === rowDigest && (terminal || row.evidence === reviewedEvidence),
        'READY database row does not match approved producer evidence');
      requireMatch(raw.id === setup.raw.id && raw.parent === setup.raw.parent && raw.name === setup.job,
        'RAW folder identity changed');
      const listOriginals = async () => [...await provider.files(setup.raw.id)].sort((a, b) => a.id.localeCompare(b.id));
      const originalFiles = await listOriginals();
      requireMatch(originalFiles.length === setup.originals.length && setup.originals.every(original =>
        originalFiles.some(file => file.kind === 'file' && file.id === original.id && file.name === original.name &&
          file.parent === original.parent && file.etag === original.etag && file.size === original.size)),
      'RAW inventory changed');
      const { manifest, article, image } = await journey.verifyReleasedPackage(archived ? 'archived' : 'ready', row);
      requireMatch(JSON.stringify(manifest) === row.manifest && decision.action === 'approve' &&
        decision.actor === setup.editor && decision.reason.trim() &&
        isDeepStrictEqual(manifest.approval, { actor: decision.actor, binding: decision.binding }) &&
        decision.binding.companyId === setup.company && decision.binding.jobId === setup.job &&
        decision.binding.revision === setup.editorialRevision &&
        decision.binding.reportHash === manifest.report.sha256 &&
        isDeepStrictEqual(manifest.originals, setup.originals.map(({ id, name, sha256, etag }) => ({ id, name, sha256, etag }))),
      'Exact editorial approval or RAW provenance mismatch');
      requireMatch(manifest.article.name === setup.job + '.txt' && manifest.report.name === 'preparation.json' &&
        manifest.publication.requested === (setup.plannedPublishAt ?? null) &&
        manifest.publication.exception === evaluatePublication(setup.plannedPublishAt, setup.evaluatedAt).exception,
      'Approved package shape or publication exception changed');
      if (image) {
        requireMatch('sourceId' in setup.featured && 'sourceId' in manifest.featured &&
          manifest.featured.sourceId === setup.featured.sourceId &&
          image.name.startsWith(setup.job + '.featured.'), 'Wrong selected image');
        validateImage(image.bytes, image.name);
      } else {
        requireMatch('waiver' in setup.featured && isDeepStrictEqual(manifest.featured, setup.featured) &&
          setup.featured.waiver.trim(), 'Missing approved image waiver');
      }
      const names = [article.name, manifest.report.name, 'manifest.json', 'READY', ...(image ? [image.name] : [])];
      const inventory = await provider.files(setup.ready.id);
      requireMatch(inventory.length === names.length && new Set(inventory.map(file => file.id)).size === names.length &&
        names.every(name => !/[\\/]/.test(name) && inventory.filter(file =>
          file.kind === 'file' && file.parent === setup.ready.id && file.name === name).length === 1),
      'Unexpected prepared folder inventory');
      const promotion = parseAdvertorial(article.text).promotion;
      requireMatch(promotion.kind === 'structured' && (promotion.value.image !== 'featured' || image), 'Invalid approved CTA');
      const { heading, body, url, buttonLabel, image: imagePolicy, closingText } = promotion.value;
      requireMatch(hash(JSON.stringify([heading, body, url, buttonLabel, imagePolicy, closingText])) === ctaDigest,
        'CTA does not match approval');
      requireMatch(isDeepStrictEqual(raw, await provider.folder(setup.raw.id)) &&
        isDeepStrictEqual(originalFiles, await listOriginals()), 'RAW folder changed during preflight');
      return { row, manifest };
    };

    const current = await readJob();
    const claim = await readClaim();
    const terminal = current?.status === 'archived' && (await readRow())?.state === 'awaiting_editor';
    if (claim) requireMatch(JSON.parse(claim).approval === approval, 'Conflicting dispatch claim');
    requireMatch(!current || claim, 'Import exists outside the guarded dispatch');
    const verified = await preflight(terminal, terminal || (Boolean(claim) && await location() === 'archived'));
    const verifyTerminal = async () => {
      const job = await readJob();
      const { row, manifest } = await preflight(true);
      const processed = await deps.db.prepare('SELECT etag, status, wp_post_id FROM processed_files WHERE file_id = ?')
        .bind(key).first();
      requireMatch(job?.status === 'archived' && job.client_slug === setup.company &&
        job.source_etag === manifestDigest && job.notification_status === 'sent' && job.wp_post_id &&
        job.source_move_status === 'moved' && job.promo_status === 'written' &&
        row.evidence === JSON.stringify({ postId: job.wp_post_id }) &&
        processed?.etag === manifestDigest && processed.status === 'draft_created' && processed.wp_post_id === job.wp_post_id,
      'Terminal import not confirmed');
      await provider.wordpress.verifyDraft(job, manifest);
      await provider.verifyNotification(key, job.wp_post_id);
      return job;
    };
    if (terminal) await verifyTerminal();
    if (!claim) {
      await authorize();
      requireMatch(await provider.wordpress.findDraft(key, manifestDigest) === null,
        'An existing draft requires separately approved reconciliation');
    }
    return async () => {
      if (terminal) return { key, outcome: 'archived' as const, job: await verifyTerminal() };
      if (claim) return { key, outcome: 'held' as const, job: current };
      await authorize();
      const ownership = JSON.stringify({ approval, attempt, owner: randomUUID() });
      // A sticky claim has no expiry takeover. An interrupted attempt always needs separate reconciliation.
      const inserted = await deps.db.prepare(`INSERT INTO local_article_events (job_key, stage, evidence)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = ?)
        AND EXISTS (SELECT 1 FROM local_article_journeys WHERE job_key = ? AND state = 'ready'
          AND manifest = ? AND evidence = ?)
        AND NOT EXISTS (SELECT 1 FROM article_jobs WHERE file_id = ?)`)
        .bind(key, CLAIM, ownership, key, CLAIM, key, verified.row.manifest, verified.row.evidence, key).run();
      if (!inserted.meta.changes) return { key, outcome: 'held' as const, job: await readJob() };
      guard = async effect => {
        await preflight(false);
        await authorize(key, effect);
        requireMatch(await readClaim() === ownership && deps.now() < attempt.expiresAt, 'Dispatch ownership or authorization lost');
      };
      try {
        await preflight(false);
        await authorize();
        const job = await journey.ingest({ now: deps.now });
        if (job.status !== 'archived') return { key, outcome: 'held' as const, job };
        return { key, outcome: 'archived' as const, job: await verifyTerminal() };
      } finally {
        guard = unavailable;
      }
    };
  }));
  return Promise.allSettled(jobs.map(run => run()));
}
