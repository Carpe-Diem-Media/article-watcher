import type { ArticleJob } from './article-pipeline';
import type { LockedOriginals } from './notification-recovery-evidence';
import {
  archivePath, articleName, digest, imageName, isDecision, isDigest, key, originals, preparedFolder,
  rawFolder, readyPath, requireEvidence,
} from './notification-recovery-scope';

type Row = Record<string, string | number | null>;
const tables = [
  'article_jobs', 'local_article_journeys', 'external_run', 'external_originals', 'processed_files',
  'local_article_events', 'external_created_company_folders',
] as const;
const auditTable = 'external_notification_recovery';
type Snapshot = Record<typeof tables[number], Row[]> & { audit: Row[]; auditExists: boolean };

export type Approval = { decision: string; evidenceDigest: string };
export type Verification = {
  jobId: string; operator: string; sourceCommit: string; inputDigest: string; databaseIdentity: string;
  backupDigest: string; checkpointDigest: string; manifestDigest: string; messageId: string;
  postId: number; attachmentId: number; providersDigest: string; safeguardsDigest: string;
};
export type Receipt = { approval: Approval; verification: Verification };
export type VerifiedDelivery = { message: { link: string }; location: 'ready' | 'archived'; providersDigest: string };
type Audit = { receipt: Receipt; baseline: Snapshot; message: VerifiedDelivery['message'] };

export async function readRecoverySnapshot(db: D1Database): Promise<Snapshot> {
  const exists = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('external_notification_recovery','external_reconciliations') ORDER BY name",
  ).all<{ name: string }>();
  requireEvidence(!exists.results.some(table => table.name === 'external_reconciliations'), 'Historical recovery state is outside this command');
  const auditExists = exists.results.some(table => table.name === auditTable);
  const result = await db.batch<Row>([...tables.map(table =>
    db.prepare('SELECT * FROM ' + table + (table === 'local_article_events' ? ' ORDER BY sequence' :
      table === 'external_created_company_folders' ? ' ORDER BY id' : ''))),
    ...(auditExists ? [db.prepare('SELECT * FROM ' + auditTable)] : []),
  ]);
  const normalize = (rows: Row[]) => rows.map(row => Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))));
  return {
    article_jobs: normalize(result[0].results), local_article_journeys: normalize(result[1].results),
    external_run: normalize(result[2].results), external_originals: normalize(result[3].results),
    processed_files: normalize(result[4].results), local_article_events: normalize(result[5].results),
    external_created_company_folders: normalize(result[6].results), auditExists,
    audit: auditExists ? normalize(result[7].results) : [],
  };
}

export function inspectRecovery(snapshot: Snapshot, runBinding: string) {
  const [job] = snapshot.article_jobs;
  const [journey] = snapshot.local_article_journeys;
  const [run] = snapshot.external_run;
  const [saved] = snapshot.external_originals;
  const [processed] = snapshot.processed_files;
  const initial = job?.status === 'notification_unknown';
  const pending = job?.status === 'archive_pending';
  const completed = job?.status === 'archived';
  const digestValue = journey?.manifest_digest;
  const positiveId = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  requireEvidence(initial || pending || completed, 'D1 job is outside the permitted recovery phases');
  requireEvidence([snapshot.article_jobs, snapshot.local_article_journeys, snapshot.external_run, snapshot.external_originals]
    .every(rows => rows.length === 1) &&
    job.file_id === key && job.client_slug === 'synthetic' && job.source_name === articleName &&
    job.ready_folder_id === readyPath && job.archive_folder_id === archivePath &&
    job.source_etag === digestValue && job.image_file_id === key + ':featured' && job.image_etag === digestValue &&
    job.image_name === imageName && job.editorial_status === 'approved_canonical' &&
    job.media_status === 'attached' && job.promo_status === 'written' &&
    positiveId(job.wp_post_id) && positiveId(job.wp_attachment_id) && job.wp_post_id !== job.wp_attachment_id &&
    job.lease_until === null && job.retry_after === null &&
    job.notification_status === (initial ? 'unknown' : 'sent') &&
    job.source_move_status === (completed ? 'moved' : 'pending') && job.image_move_status === job.source_move_status &&
    journey.job_key === key && journey.state === (completed ? 'awaiting_editor' : 'ready') &&
    isDigest(digestValue) && isDigest(journey.intake_digest) && typeof journey.manifest === 'string' &&
    run.id === 1 && run.binding === runBinding && run.ready_id === preparedFolder &&
    saved.job_key === key && saved.folder_id === rawFolder && typeof saved.files === 'string' &&
    snapshot.local_article_events.length > 0 && snapshot.local_article_events.every(event => event.job_key === key),
  'D1 identity, lifecycle or approved package checkpoint changed');
  const locked: LockedOriginals = JSON.parse(saved.files);
  requireEvidence(Array.isArray(locked) && locked.length === originals.length && locked.every((file, i) =>
    Object.keys(file).length === 4 && typeof file.etag === 'string' && file.etag.length > 0 &&
    Object.entries(originals[i]).every(([field, value]) => file[field as keyof typeof file] === value)),
  'Locked original identity or SHA-256 changed');
  let audit: Audit | undefined;
  if (initial) {
    requireEvidence(run.message_url === null && !snapshot.auditExists && !snapshot.processed_files.length &&
      snapshot.local_article_events.at(-1)?.stage === 'import:notification_unknown', 'D1 held notification checkpoint changed');
  } else {
    const [event] = snapshot.audit;
    requireEvidence(snapshot.audit.length === 1 && event.job_key === key && typeof event.evidence === 'string' &&
      snapshot.processed_files.length === 1 && processed.file_id === key && processed.etag === digestValue &&
      processed.wp_post_id === job.wp_post_id && processed.status === 'draft_created', 'Recovery evidence or processed checkpoint changed');
    audit = JSON.parse(event.evidence) as Audit;
    compareCommitted(snapshot, audit, completed);
  }
  return {
    phase: initial ? 'held' as const : pending ? 'pending' as const : 'complete' as const,
    job: job as unknown as ArticleJob,
    locked: locked.map(({ id, name, sha256, etag }) => ({ id, name, sha256, etag })),
    checkpoint: { manifest: journey.manifest, manifest_digest: digestValue },
    manifestDigest: digestValue, intakeDigest: journey.intake_digest, audit,
  };
}

function compareCommitted(snapshot: Snapshot, audit: Audit, completed: boolean) {
  const base = audit.baseline;
  const [job] = snapshot.article_jobs;
  const timestamp = snapshot.audit[0].recorded_at;
  const processed = { etag: job.source_etag, file_id: key, processed_at: timestamp, status: 'draft_created', wp_post_id: job.wp_post_id };
  const stages = completed ? ['import:archive_pending', 'import:archived', 'awaiting_editor'] : ['import:archive_pending'];
  const events = snapshot.local_article_events.slice(base.local_article_events.length);
  const { status, notification_status, updated_at, last_error, source_move_status, image_move_status, ...protectedJob } = job;
  const protectedBaseline = { ...base.article_jobs[0] };
  for (const name of ['status', 'notification_status', 'updated_at', 'last_error', 'source_move_status', 'image_move_status'])
    delete protectedBaseline[name];
  const expectedJourney = completed ? { ...base.local_article_journeys[0],
    state: 'awaiting_editor', evidence: JSON.stringify({ postId: job.wp_post_id }) } : base.local_article_journeys[0];
  requireEvidence(audit.receipt.verification.checkpointDigest === digest(base) &&
    digest(protectedJob) === digest(protectedBaseline) && last_error === null &&
    (completed || updated_at === timestamp) && snapshot.external_run[0].message_url === audit.message.link &&
    digest(snapshot.external_run[0]) === digest({ ...base.external_run[0], message_url: audit.message.link }) &&
    digest(snapshot.external_originals) === digest(base.external_originals) &&
    digest(snapshot.external_created_company_folders) === digest(base.external_created_company_folders) &&
    digest(snapshot.processed_files) === digest([processed]) &&
    digest(snapshot.local_article_journeys[0]) === digest(expectedJourney) &&
    digest(snapshot.local_article_events.slice(0, base.local_article_events.length)) === digest(base.local_article_events) &&
    events.length === stages.length && events.every((row, i) => {
      if (row.stage !== stages[i]) return false;
      if (row.stage === 'awaiting_editor') return row.evidence === expectedJourney.evidence;
      const details = JSON.parse(String(row.evidence));
      return details.postId === job.wp_post_id && details.attachmentId === job.wp_attachment_id &&
        details.media === 'attached' && details.cta === 'written' && details.notification === 'sent' &&
        details.attempt === job.attempts && details.error === null &&
        details.at === (i === 0 ? timestamp : updated_at);
    }), 'Committed recovery checkpoint or event history changed');
}

function verifyReceipt(receipt: Receipt, baseline: Snapshot, delivery: VerifiedDelivery) {
  requireEvidence(isDecision(receipt.approval.decision) &&
    receipt.approval.evidenceDigest === digest(receipt.verification) &&
    receipt.verification.checkpointDigest === digest(baseline) &&
    receipt.verification.providersDigest === delivery.providersDigest,
  'Receipt, provider evidence or D1 checkpoint differs from the new owner approval');
}

function transaction(db: D1Database, snapshot: Snapshot, writes: D1PreparedStatement[], start: D1PreparedStatement[] = []) {
  const guard = (predicate: string, values: unknown[] = []) =>
    db.prepare('INSERT INTO notification_recovery_guard SELECT CASE WHEN ' + predicate + ' THEN 1 END').bind(...values);
  const protect = (name: string, rows: Row[]) => [
    guard('(SELECT count(*) FROM ' + name + ') = ?', [rows.length]),
    ...rows.map(row => {
      const fields = Object.keys(row);
      requireEvidence(fields.every(field => /^[a-z_]+$/.test(field)), 'Unexpected D1 column name');
      return guard('(SELECT count(*) FROM ' + name + ' WHERE ' + fields.map(field => field + ' IS ?').join(' AND ') + ') = 1',
        Object.values(row));
    }),
  ];
  return db.batch([
    ...start,
    db.prepare('CREATE TABLE notification_recovery_guard (ok INTEGER NOT NULL)'),
    ...tables.flatMap(table => protect(table, snapshot[table])), ...protect(auditTable, snapshot.audit),
    ...writes.flatMap(statement => [statement, guard('changes() = 1')]),
    db.prepare('DROP TABLE notification_recovery_guard'),
  ]);
}

export async function recoverVerifiedNotification(db: D1Database, runBinding: string, receipt: Receipt, operations: {
  verify(snapshot: Snapshot): Promise<VerifiedDelivery>;
  move(): Promise<void>;
}) {
  let snapshot = await readRecoverySnapshot(db);
  let state = inspectRecovery(snapshot, runBinding);
  const check = async () => {
    const verified = await operations.verify(snapshot);
    verifyReceipt(receipt, state.audit?.baseline ?? snapshot, verified);
    requireEvidence(!state.audit || digest(state.audit.receipt) === digest(receipt) && digest(state.audit.message) === digest(verified.message),
      'The committed owner decision or Teams message changed');
    requireEvidence(state.phase !== 'held' || verified.location === 'ready', 'Archive exists before notification reconciliation');
    requireEvidence(state.phase !== 'complete' || verified.location === 'archived', 'Completed archive is not present');
    return verified;
  };
  let verified = await check();
  if (state.phase === 'complete') {
    requireEvidence(digest(await readRecoverySnapshot(db)) === digest(snapshot), 'D1 changed during replay');
    return { status: 'awaiting_editor', moved: false };
  }
  if (state.phase === 'held') {
    const stamp = new Date().toISOString();
    const evidence: Audit = { receipt, baseline: snapshot, message: verified.message };
    await transaction(db, snapshot, [
      db.prepare('INSERT INTO ' + auditTable + ' VALUES (?, ?, ?)').bind(key, JSON.stringify(evidence), stamp),
      db.prepare(`UPDATE external_run SET message_url = ? WHERE id = 1 AND message_url IS NULL`).bind(verified.message.link),
      db.prepare(`INSERT INTO processed_files (file_id, etag, status, wp_post_id, processed_at)
        VALUES (?, ?, 'draft_created', ?, ?)`).bind(key, state.manifestDigest, state.job.wp_post_id, stamp),
      db.prepare(`UPDATE article_jobs SET notification_status = 'sent', status = 'archive_pending', updated_at = ?,
        last_error = NULL WHERE file_id = ? AND status = 'notification_unknown'`).bind(stamp, key),
    ], [
      db.prepare(`CREATE TABLE ${auditTable} (job_key TEXT PRIMARY KEY, evidence TEXT NOT NULL, recorded_at TEXT NOT NULL)`),
      ...['UPDATE', 'DELETE'].map(action => db.prepare(`CREATE TRIGGER external_notification_no_${action.toLowerCase()}
        BEFORE ${action} ON ${auditTable} BEGIN SELECT RAISE(ABORT, 'Notification recovery evidence is immutable'); END`)),
    ]);
    snapshot = await readRecoverySnapshot(db);
    state = inspectRecovery(snapshot, runBinding);
    verified = await check();
  }

  let moved = false;
  if (verified.location === 'ready') {
    requireEvidence(digest(await readRecoverySnapshot(db)) === digest(snapshot), 'D1 changed before archive move');
    try {
      await operations.move();
      moved = true;
    } catch {
      // A lost PATCH response is uncertain. Read back once and never retry PATCH here.
      verified = await check();
      requireEvidence(verified.location === 'archived', 'Move unconfirmed; preserve archive_pending for supervised replay');
    }
    verified = await check();
  }
  requireEvidence(verified.location === 'archived', 'Same-folder archive readback required before completion');
  await transaction(db, snapshot, [
    db.prepare(`UPDATE article_jobs SET status = 'archived', source_move_status = 'moved', image_move_status = 'moved',
      updated_at = ? WHERE file_id = ? AND status = 'archive_pending'`).bind(new Date().toISOString(), key),
    db.prepare(`UPDATE local_article_journeys SET state = 'awaiting_editor', evidence = ?
      WHERE job_key = ? AND state = 'ready'`).bind(JSON.stringify({ postId: state.job.wp_post_id }), key),
  ]);
  inspectRecovery(await readRecoverySnapshot(db), runBinding);
  return { status: 'awaiting_editor', moved };
}
