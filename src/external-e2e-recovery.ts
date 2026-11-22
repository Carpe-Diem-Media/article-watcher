import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';
import { isatty } from 'node:tty';
import type { ArticleJob } from './article-pipeline';
import { GraphPackageStore, sha256, sharePoint, stagingEndpoint, stagingOrigin, teamsChannel } from './external-e2e-adapters';
import { openLocalDatabase } from './external-e2e-database';
import { preflightWordPress, readStaging, verifyStagingDraft } from './external-e2e-wordpress';
import { getGraphToken, type ClientConfig, type Env } from './index';
import { LocalArticleJourney, canonicalIntakeSnapshot } from './local-article-journey';
import { canonicalEditorialRevision } from './editorial-preparation';
import { ctaLines } from './synthetic-e2e-fixture';

const jobId = 'e2e-b3660c8db12c4aa9a4afa60d64fb00b8';
const key = 'package:synthetic:' + jobId;
const readyPath = '01-ready-for-wp/synthetic/' + jobId;
const archivePath = '02-drafts-created/synthetic/' + jobId;
const digest = '8fcfaac6136555105a23907054c6e4ccc522ee55ef543aea89598da33de85983';
const revision = '98ab2d882141cb3bed6533000abe4353ef57e4f64cbdbff8f0bb8d355247b2e5';
const rawFolder = '01LCOY4GXCWPNDE7OVPVCINODCB4SVKLP7';
const archiveFolder = '01LCOY4GVIFZ5FSZCO5FBKAFA2EIZZWD5S';
const runBinding = 'efdf51f9b5c28eb7f47ae1a119e055f86178fb27deb72d630878e8aa1da33782';
const ownerDecision = 'b8e80114-5159-49b6-bdaf-83aaac8272b6';
const designReview = '881e2041-d408-40f7-8415-4201ed192dde';
const messageId = '1795337270197';
const channel = encodeURIComponent(teamsChannel.channelId);
const messageUrl = 'https://teams.microsoft.com/l/message/' + channel + '/' + messageId + '?groupId=' + teamsChannel.teamId;
const originals = [
  { id: '01LCOY4GQGVN4CUQ75O5AIM6YIZQPYL5T3', name: 'Synthetic advertiser submission.docx',
    sha256: '19959aebc510311e171f7926b8f24b15522b298fee054571250a73ac45685c6c', etag: '"{2A78AB06-FD43-4077-867B-08CC1F85F67B},2"' },
  { id: '01LCOY4GRF2WGPJ7F5T5FZJEDIHQO23ABY', name: 'Synthetic featured source.png',
    sha256: 'ca9b3f6a5185b96230396dca88491d802b92f983593f1c02f1c483ac67cca1ba', etag: '"{F48CD525-BDFC-4B9F-9490-683C1DAD8038},2"' },
];
const observedTag = '"{F48CD525-BDFC-4B9F-9490-683C1DAD8038},3"';

type Row = Record<string, string | number | null>;
type Reader = Pick<GraphPackageStore, 'packageId' | 'readOriginal' | 'fileNames'>;

function requireEvidence(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function decisionEvidence(receipt: Record<string, unknown>) {
  const binding = { ownerDecision, designReview, jobId, drive: sharePoint.drive, rawFolder, original: originals[1],
    observedTag, manifestDigest: digest };
  for (const [field, value] of Object.entries(binding)) {
    if (field !== 'original') requireEvidence(receipt[field] === value, 'Approval binding mismatch: ' + field);
  }
  const original = receipt.original as Record<string, unknown> | undefined;
  requireEvidence(original && Object.entries(originals[1]).every(([field, value]) => original[field] === value),
    'Approved PNG binding changed');
  const { executionDecision, reviewer } = receipt;
  requireEvidence(typeof executionDecision === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(executionDecision) &&
    executionDecision !== ownerDecision && executionDecision !== designReview &&
    typeof reviewer === 'string' && reviewer.trim(), 'Separate owner execution decision and reviewer required');
  return JSON.stringify({ ...binding, originals, archiveFolder, executionDecision, reviewer, decision: 'content-equivalence',
    reason: 'Current synthetic PNG bytes match the approved SHA-256', historicalProvenance: 'unverified' });
}

export async function verifyRecoverySources(store: Reader, journey: Pick<LocalArticleJourney, 'raw' | 'ready' | 'archive'>) {
  requireEvidence(await store.packageId(journey.raw) === rawFolder &&
    await store.packageId(journey.archive) === archiveFolder && !await store.packageId(journey.ready), 'Recovery folder identity changed');
  const verifiedOriginals: Array<{ id: string; name: string; bytes: Uint8Array }> = [];
  for (const original of originals) {
    const current = await store.readOriginal(journey.raw, original.name);
    const tag = original === originals[1] ? observedTag : original.etag;
    requireEvidence(current.id === original.id && current.name === original.name && current.etag === tag &&
      sha256(current.bytes) === original.sha256, 'Original identity, tag or content changed');
    verifiedOriginals.push(current);
  }
  const names = await store.fileNames(journey.archive);
  const expected = [jobId + '.txt', jobId + '.featured.png', 'preparation.json', 'manifest.json', 'READY'];
  requireEvidence(JSON.stringify(names.sort()) === JSON.stringify(expected.sort()), 'Archive inventory changed');
  return verifiedOriginals;
}

/**
 * Verify the independently approved editorial SOURCE revision using the
 * actual read-back original bytes, never the durable intake digest.
 */
export function verifyRecoveryEditorialRevision(
  verifiedOriginals: readonly { id: string; name: string; bytes: Uint8Array }[],
  approvedManifest: { revision: string; approval: { binding: { revision: string } } },
) {
  requireEvidence(verifiedOriginals.length === originals.length, 'Approved original source inventory changed');
  const [article, image] = verifiedOriginals;
  requireEvidence(canonicalEditorialRevision({
    jobId, companyId: 'synthetic', article, media: [image], featured: { sourceId: image.id },
  }) === revision && approvedManifest.revision === revision &&
    approvedManifest.approval.binding.revision === revision,
  'Approved original editorial revision changed');
}

/**
 * Preserve the near-commit external evidence boundary. WordPress and paginated
 * Teams reads can be slow; recheck RAW identities and archive location LAST,
 * immediately before reconcileExistingJob enters its guarded D1 transaction.
 * This exact ordering is shared by the live recovery callback and stubbed tests.
 */
export async function verifyRecoveryReadbacks(job: ArticleJob, readbacks: {
  archive: () => ReturnType<LocalArticleJourney['verifyArchivedPackage']>;
  wordpress: (job: ArticleJob, approvedText: string, approvedImageHash: string) => Promise<void>;
  teams: () => Promise<void>;
  sharePoint: () => ReturnType<typeof verifyRecoverySources>;
}) {
  const approved = await readbacks.archive();
  requireEvidence(approved.digest === digest && approved.image, 'Approved archive digest or featured image changed');
  await readbacks.wordpress(job, approved.article.text, sha256(approved.image.bytes));
  await readbacks.teams();
  // No additional network awaits between the final SharePoint identity check
  // and the pure editorial digest verification before the D1 compare-and-swap.
  const verifiedOriginals = await readbacks.sharePoint();
  verifyRecoveryEditorialRevision(verifiedOriginals, approved.manifest);
}

export async function reconcileExistingJob(db: D1Database, receipt: Record<string, unknown>,
  verify: (job: ArticleJob) => Promise<void>) {
  const evidence = decisionEvidence(receipt);
  const read = (table: string, column: string, value: string | number) =>
    db.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).bind(value).first<Row>();
  const checkpoints = [
    ['article_jobs', 'file_id', key], ['local_article_journeys', 'job_key', key],
    ['external_run', 'id', 1], ['external_originals', 'job_key', key], ['processed_files', 'file_id', key],
  ] as const;
  const rows = await Promise.all(checkpoints.map(([table, column, value]) => read(table, column, value)));
  requireEvidence(rows.every(row => row !== null), 'Missing existing D1 checkpoint');
  const [job, journey, run, saved, processed] = rows as Row[];
  const existingTable = await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'external_reconciliations'").first();
  const event = existingTable && await read('external_reconciliations', 'job_key', key);
  requireEvidence(!event || event.evidence === evidence, 'Reconciliation decision changed');
  requireEvidence(job.source_etag === digest && job.client_slug === 'synthetic' && job.ready_folder_id === readyPath &&
    job.archive_folder_id === archivePath && job.wp_post_id === 116544 && job.wp_attachment_id === 116545 &&
    job.image_file_id === key + ':featured' && job.image_etag === digest && job.media_status === 'attached' &&
    job.promo_status === 'written' && job.notification_status === 'sent' && job.lease_until === null &&
    job.status === (event ? 'archived' : 'archive_pending') &&
    job.source_move_status === (event ? 'moved' : 'pending') && job.image_move_status === job.source_move_status &&
    (event ? job.retry_after === null : typeof job.retry_after === 'string' && Date.parse(job.retry_after) <= Date.now()) &&
    journey.state === (event ? 'awaiting_editor' : 'ready') && typeof journey.intake_digest === 'string' &&
    journey.manifest_digest === digest && typeof journey.manifest === 'string' && sha256(journey.manifest) === digest &&
    run.binding === runBinding && run.ready_id === archiveFolder && run.message_url === messageUrl &&
    saved.folder_id === rawFolder && typeof saved.files === 'string' &&
    processed.etag === digest && processed.status === 'draft_created' && processed.wp_post_id === 116544,
  'Existing checkpoint or committed recovery state changed');
  const savedFiles = JSON.parse(saved.files);
  requireEvidence(Array.isArray(savedFiles) && savedFiles.length === originals.length &&
    originals.every((file, i) => Object.entries(file).every(([field, value]) => savedFiles[i]?.[field] === value)),
  'Approved originals changed');

  // Reconstruct the original intake snapshot, including the ORIGINAL source eTags.
  // The manifest digest above pins contractDigest; an observed Graph eTag change
  // is handled by the separate approved content-equivalence decision.
  const preservedManifest = JSON.parse(journey.manifest) as { contractDigest?: unknown };
  requireEvidence(typeof preservedManifest.contractDigest === 'string' &&
    journey.intake_digest === sha256(JSON.stringify(canonicalIntakeSnapshot(
      originals, { sourceId: originals[1].id }, undefined, preservedManifest.contractDigest))),
  'Approved original intake digest changed');
  await verify(job as unknown as ArticleJob);

  // A NULL guard value must fail inside batch so a stale snapshot rolls back every statement.
  const guard = (predicate: string, values: unknown[] = []) =>
    db.prepare(`INSERT INTO external_reconciliation_guard (ok) SELECT CASE WHEN ${predicate} THEN 1 END`).bind(...values);
  const snapshot = checkpoints.map(([table], i) => {
    const fields = Object.entries(rows[i]!);
    requireEvidence(fields.every(([name]) => /^[a-z_]+$/.test(name)), 'Unexpected checkpoint schema');
    return guard(`(SELECT count(*) FROM ${table} WHERE ${fields.map(([name]) => name + ' IS ?').join(' AND ')}) = 1`,
      fields.map(([, value]) => value));
  });
  if (event) {
    // Verify that local state stayed unchanged during the external read-back.
    const current = await Promise.all(checkpoints.map(([table, column, value]) => read(table, column, value)));
    requireEvidence(JSON.stringify(current) === JSON.stringify(rows), 'Checkpoint changed during replay');
    requireEvidence((await read('external_reconciliations', 'job_key', key))?.evidence === evidence, 'Reconciliation event changed');
    return;
  }

  const now = new Date().toISOString();
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS external_reconciliations (job_key TEXT PRIMARY KEY, evidence TEXT NOT NULL, recorded_at TEXT NOT NULL)'),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS external_reconciliation_no_update BEFORE UPDATE ON external_reconciliations
      BEGIN SELECT RAISE(ABORT, 'Reconciliation evidence is immutable'); END`),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS external_reconciliation_no_delete BEFORE DELETE ON external_reconciliations
      BEGIN SELECT RAISE(ABORT, 'Reconciliation evidence is immutable'); END`),
    db.prepare('CREATE TABLE external_reconciliation_guard (ok INTEGER NOT NULL)'),
    ...snapshot,
    db.prepare(`UPDATE article_jobs SET status = 'archived', source_move_status = 'moved', image_move_status = 'moved',
      retry_after = NULL, last_error = NULL, updated_at = ? WHERE file_id = ? AND status = 'archive_pending'`).bind(now, key),
    guard('changes() = 1'),
    db.prepare(`UPDATE local_article_journeys SET state = 'awaiting_editor', evidence = ?
      WHERE job_key = ? AND state = 'ready'`).bind(JSON.stringify({ postId: 116544 }), key),
    guard('changes() = 1'),
    db.prepare('INSERT INTO external_reconciliations VALUES (?, ?, ?)').bind(key, evidence, now),
    db.prepare('DROP TABLE external_reconciliation_guard'),
  ]);
  try {
    await verify(job as unknown as ArticleJob);
  } catch (error) {
    throw new Error('Recovery committed, but post-commit read-back failed: ' +
      (error instanceof Error ? error.message : 'unconfirmed external evidence'));
  }
}

type TeamsMessage = {
  id: string;
  deletedDateTime?: string;
  channelIdentity?: { teamId: string; channelId: string };
  body?: { content?: string };
  attachments?: Array<{ content?: string }>;
};

export async function verifyRecoveryTeams(token: string, request = fetch) {
  const base = 'https://graph.microsoft.com/v1.0/teams/' + teamsChannel.teamId + '/channels/' + channel + '/messages';
  let url = base + '?$top=50';
  const matches: TeamsMessage[] = [];
  for (let page = 0; url && page < 100; page++) {
    requireEvidence(url.startsWith(base + '?'), 'Unexpected Teams pagination URL');
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token } });
    requireEvidence(response.ok, 'Teams channel read failed');
    const data = await response.json() as { value?: TeamsMessage[]; '@odata.nextLink'?: string };
    requireEvidence(Array.isArray(data.value), 'Teams channel response incomplete');
    for (const message of data.value) {
      const content = [message.body?.content, ...(message.attachments ?? []).map(attachment => attachment.content)];
      if (!message.deletedDateTime && content.some(text => text?.includes(jobId))) matches.push(message);
    }
    url = data['@odata.nextLink'] ?? '';
  }
  const [card] = matches;
  requireEvidence(!url && matches.length === 1 && card.id === messageId &&
    card.channelIdentity?.teamId === teamsChannel.teamId && card.channelIdentity.channelId === teamsChannel.channelId &&
    card.attachments?.some(attachment => attachment.content?.includes(jobId) &&
      attachment.content.includes('#116544') && attachment.content.includes(stagingOrigin + '/wp-admin/post.php?post=116544&action=edit')),
  'Exact existing Teams card could not be verified');
}

export async function runExistingRecovery(args: string[]) {
  const [configFile, directory, receiptFile] = args;
  requireEvidence(args.length === 3 && isAbsolute(directory),
    'Usage: --reconcile-existing <targets.json> <absolute-private-state-dir> <approved-execution-receipt.json>');
  requireEvidence(isatty(stdin.fd) && isatty(stdout.fd), 'Recovery requires an interactive TTY on stdin and stdout');
  const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
  decisionEvidence(receipt);

  const confirmation = `CONFIRM ${jobId} ${originals[1].etag} -> ${observedTag} ${receipt.executionDecision}`;
  const terminal = createInterface({ input: stdin, output: stdout });
  const answer = await new Promise<string | undefined>(resolve => {
    terminal.once('close', () => resolve(undefined));
    terminal.once('SIGINT', () => terminal.close());
    terminal.question('Verify the separate owner execution decision in Plane. Then type this exact line:\n' +
      confirmation + '\n> ', resolve);
  }).finally(() => terminal.close());
  requireEvidence(answer === confirmation, 'Recovery confirmation cancelled or did not match');

  const targets = JSON.parse(await readFile(configFile, 'utf8'));
  requireEvidence(targets.jobId === jobId && targets.drive === sharePoint.drive && targets.site === sharePoint.site &&
    targets.root === sharePoint.root && Object.entries(sharePoint.lanes).every(([name, id]) => targets.lanes?.[name] === id) &&
    targets.staging?.origin === stagingOrigin && targets.staging.endpoint === stagingEndpoint && targets.staging.category === 673 &&
    targets.teams?.teamId === teamsChannel.teamId && targets.teams.channelId === teamsChannel.channelId,
  'Recovery targets changed');
  const need = (name: string) => {
    const value = process.env[name];
    requireEvidence(value, 'Missing environment variable ' + name);
    return value;
  };
  const clientId = need('MS_CLIENT_ID');
  const tenantId = need('MS_TENANT_ID');
  requireEvidence(/^[a-f0-9-]{36}$/i.test(clientId) && /^[a-f0-9-]{36}$/i.test(tenantId) &&
    targets.entra?.clientId === clientId && targets.entra.tenantId === tenantId, 'Recovery Entra binding changed');
  const client: ClientConfig = {
    company_slug: 'synthetic', company_name: 'SYNTHETIC TEST ' + jobId, wp_site_url: stagingOrigin,
    novamira_mcp_url: stagingEndpoint, default_category_id: 673, style_notes: null, request_redirect: 'error',
    wp_auth_header: need('ARTICLE_WATCHER_STAGING_WP_AUTH'),
  };
  const state = await lstat(directory);
  requireEvidence(state.isDirectory() && (state.mode & 0o777) === 0o700 && state.uid === process.getuid?.(),
    'Use the existing owner-only state directory');
  const lock = await open(directory + '/runner.lock', 'wx', 0o600);
  try {
    await lock.writeFile(String(process.pid));
    const token = await getGraphToken({ MS_CLIENT_ID: clientId, MS_TENANT_ID: tenantId,
      MS_CLIENT_SECRET: need('MS_CLIENT_SECRET') } as Env);
    const teamsToken = need('ARTICLE_WATCHER_TEAMS_READ_TOKEN');
    const store = new GraphPackageStore(jobId, token, (input, init) => {
      requireEvidence(!init?.method || init.method === 'GET', 'Recovery Graph writes are disabled');
      return fetch(input, { ...init, signal: AbortSignal.timeout(15000) });
    });
    await store.preflight();
    const fingerprints = await preflightWordPress(client);
    requireEvidence(fingerprints.database === targets.verification?.database && fingerprints.uploads === targets.verification?.uploads &&
      sha256(JSON.stringify({ jobId, sharePoint, staging: targets.staging, teams: targets.teams, entra: targets.entra, fingerprints })) === runBinding,
    'Recovery staging or destination binding changed');
    const { db, close } = await openLocalDatabase(directory, true);
    try {
      const disabled = async (): Promise<never> => { throw new Error('Recovery mutations are disabled'); };
      const journey = new LocalArticleJourney({ watcher_state: db } as Env, client, jobId, store, {
        graphToken: disabled, extract: disabled, format: disabled, createDraft: disabled,
        attachImage: disabled, writePromotion: disabled, notify: disabled,
      }, { findDraft: disabled, verifyDraft: disabled, authorize: disabled, schedule: disabled,
        observe: disabled, verifyPublished: disabled }, { cta: { authority: 'synthetic-e2e-fixture', lines: ctaLines } });
      await reconcileExistingJob(db, receipt, job => verifyRecoveryReadbacks(job, {
        archive: () => journey.verifyArchivedPackage(),
        wordpress: async (verifiedJob, approvedText, approvedImageHash) => {
          await verifyStagingDraft(client, verifiedJob, approvedText, approvedImageHash);
          const media = await readStaging<{ verified: boolean }>(client, `
            $ids = get_posts(['post_type' => 'attachment', 'post_status' => array_values(get_post_stati()), 'numberposts' => 2,
              'fields' => 'ids', 'meta_key' => '_article_watcher_source_image_id', 'meta_value' => '${key}:featured']);
            return ['verified' => array_map('intval', $ids) === [116545] &&
              (int) wp_get_post_parent_id(116545) === 116544];
          `);
          requireEvidence(media.verified === true, 'Existing staging attachment identity is ambiguous');
        },
        teams: () => verifyRecoveryTeams(teamsToken),
        sharePoint: () => verifyRecoverySources(store, journey),
      }));
      console.log(JSON.stringify({ jobId, status: 'awaiting_editor', postId: 116544, attachmentId: 116545, messageId }));
    } finally {
      await close();
    }
  } finally {
    await lock.close();
    await unlink(directory + '/runner.lock');
  }
}
