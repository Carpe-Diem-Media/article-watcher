/** Source-only composition for the approved two-company READY dispatch. */
import { createHash, verify, type KeyObject } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { createDispatchGraph, type DispatchGraphTransport } from './dispatch-graph';
import { recoverDispatchOwnership, withDispatchOwnership } from './dispatch-session';
import { createDispatchWordPressTeams, type DispatchTransport } from './dispatch-wordpress-teams';
import { dispatchRecoverySnapshotDigest, dispatchReadyPair, readDispatchRecoverySnapshot,
  type Attempt, type BoundProviders, type DispatchInspection, type DispatchRecoveryPlan,
  type DispatchRecoverySnapshot, type Effect, type Entry } from './ready-dispatch';
import { createReadyAuthority, type ProducerRecord, type SignedReceipt } from './trusted-ready-provider';
import type { ProducerCheckpoint, ReadySetup } from './trusted-ready';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const effects: Effect[] = ['draft', 'media', 'promotion', 'teams', 'archive'];
const fixtureJobs = {
  'company-1': 'e2e-20261123-company-1',
  'company-2': 'e2e-20261123-company-2',
} as const;
const requiredPermissions = {
  preflight: ['sharepoint:read', 'wordpress:read', 'teams:read'],
  draft: ['wordpress:draft'],
  media: ['wordpress:media'],
  promotion: ['wordpress:promotion'],
  teams: ['teams:send'],
  archive: ['sharepoint:move'],
} as const;

export type DispatchCurrentAuthorityContext = {
  approval: string;
  approvalDigest: string;
  attempt: Attempt;
  entry?: Entry;
  key?: string;
  effect?: Effect;
};
type CurrentContext = DispatchCurrentAuthorityContext;

export class HeldDispatchResults extends Error {
  constructor(readonly results: Awaited<ReturnType<typeof dispatchReadyPair>>) { super('DISPATCH_RESULTS_HELD'); }
}

export interface DispatchCompositionOptions {
  /** Exact, canonical UTF-8 JSON array passed to dispatchReadyPair. */
  approval: string;
  approvalReceipt: SignedReceipt;
  executionReceipt: SignedReceipt;
  approvalKey: KeyObject;
  executionKey: KeyObject;
  /** Signs fresh scanner, grant, permission and target evidence for each check. */
  evidenceKey: KeyObject;
  /** Must be independent from the approval, execution and evidence keys. */
  producerKey: KeyObject;
  editorKey: KeyObject;
  directory: string;
  db: D1Database;
  databaseId: string;
  sourceSha: string;
  now(): number;
  currentAuthority(context: CurrentContext): Promise<SignedReceipt>;
  graph(entry: Entry): DispatchGraphTransport;
  wordpressTeams(entry: Entry): DispatchTransport;
  /** The digest stays in the injected runtime and is never written to D1 or public evidence. */
  workflowSha256(entry: Entry): string;
  /** Maximum lifetime accepted for a freshly signed authority observation. Defaults to one minute. */
  maxAuthorityAgeMs?: number;
  /** Signed per-key decisions for interrupted attempts. */
  recoveries?: Record<string, SignedReceipt>;
  /** Separate stopped-writer receipts used to clear the exact prior lock. */
  ownershipRecoveries?: Record<string, SignedReceipt>;
  /** Fresh signed read-back and settled-effect evidence for each recovery decision. */
  recoveryEvidence?: Record<string, SignedReceipt>;
  /** Fresh owner approval for zero-effect replay after the execution window closes. */
  readOnlyReceipt?: SignedReceipt;
  recoveryKey?: KeyObject;
}

interface ApprovalPayload {
  kind: 'article-watcher-dispatch-approval-v1';
  databaseId: string;
  sourceSha: string;
  approvalDigest: string;
  operator: string;
  approval: string;
}

interface ExecutionPayload extends Attempt {
  kind: 'article-watcher-dispatch-execution-v1';
  approvalDigest: string;
}

interface ReadOnlyPayload {
  kind: 'article-watcher-dispatch-readonly-v1';
  databaseId: string;
  sourceSha: string;
  approvalDigest: string;
  keys: string[];
  operator: string;
  historicalAttemptId: string;
  issuedAt: number;
  expiresAt: number;
}

interface RecoveryPayload {
  kind: 'dispatch-recovery-v1';
  approvalDigest: string;
  databaseId: string;
  sourceSha: string;
  key: string;
  attemptId: string;
  originalAttemptId: string | null;
  previousRecoveryAttempts: string[];
  checkpointDigest: string;
  readbackDigest: string;
  operator: string;
  issuedAt: number;
  expiresAt: number;
  previousOwnerStopped: true;
  lockRecoveryReceiptDigest: string;
  settledEffects: Effect[];
  settledEvidenceRefs: string[];
  plan: DispatchRecoveryPlan;
}

interface RecoveryEvidencePayload extends Omit<CurrentAuthorityPayload, 'kind'> {
  kind: 'article-watcher-dispatch-recovery-evidence-v1';
  checkpointDigest: string;
  readbackDigest: string;
  settledEffects: Effect[];
  settledEvidenceRefs: string[];
}

interface CurrentAuthorityPayload {
  kind: 'article-watcher-dispatch-current-authority-v1';
  databaseId: string;
  sourceSha: string;
  approvalDigest: string;
  attemptId: string;
  operator: string;
  key?: string;
  effect?: Effect;
  entryDigest?: string;
  issuedAt: number;
  expiresAt: number;
  scannerExcluded: true;
  operatorGrant: true;
  editorGrant: true;
  permissions: string[];
  databaseFingerprint?: string;
  uploadsFingerprint?: string;
  workflowSha256?: string;
  teamsCredentialReference?: string;
  tenant?: string;
  team?: string;
  channel?: string;
}

function fail(code: string): never { throw new Error(code); }

function signed<T>(receipt: SignedReceipt, key: KeyObject): T {
  if (!receipt || typeof receipt.payload !== 'string' || receipt.payload.length > 1024 * 1024 ||
      typeof receipt.signature !== 'string' || key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from(receipt.payload), key, Buffer.from(receipt.signature, 'base64'))) {
    fail('RECEIPT_SIGNATURE_INVALID');
  }
  try {
    const value = JSON.parse(receipt.payload) as T;
    if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== receipt.payload)
      fail('RECEIPT_PAYLOAD_INVALID');
    return value;
  } catch (error) {
    if (error instanceof Error && error.message === 'RECEIPT_PAYLOAD_INVALID') throw error;
    return fail('RECEIPT_PAYLOAD_INVALID');
  }
}

function entryList(bytes: string): Entry[] {
  let value: unknown;
  try { value = JSON.parse(bytes); } catch { return fail('DISPATCH_APPROVAL_INVALID'); }
  if (!Array.isArray(value) || JSON.stringify(value) !== bytes) fail('DISPATCH_APPROVAL_INVALID');
  if (value.length !== 2) fail('DISPATCH_PAIR_INVALID');
  const entries = value as Entry[];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const expectedCompany = index === 0 ? 'company-1' : 'company-2';
    const setup = entry?.setup;
    if (setup?.admissionMode !== undefined && setup.admissionMode !== 'legacy-v1') fail('ROUTED_PROVIDER_WRITES_DISABLED');
  if (!setup || setup.company !== expectedCompany || setup.job !== fixtureJobs[expectedCompany] ||
        !setup.operator || !setup.editor || !setup.databaseId || !setup.sourceSha ||
        !entry.manifestDigest || !entry.rowDigest || !entry.ctaDigest || !entry.teamsCredentialReference) {
      fail('DISPATCH_PAIR_INVALID');
    }
  }
  const [first, second] = entries;
  if (first!.setup.company === second!.setup.company || first!.setup.operator !== second!.setup.operator ||
      first!.setup.editor !== second!.setup.editor || first!.setup.sourceSha !== second!.setup.sourceSha ||
      first!.setup.databaseId !== second!.setup.databaseId) fail('DISPATCH_PAIR_INVALID');
  const firstDestination = first!.setup.destination;
  const secondDestination = second!.setup.destination;
  if (firstDestination.wpOrigin !== secondDestination.wpOrigin || firstDestination.wpEndpoint !== secondDestination.wpEndpoint ||
      firstDestination.databaseFingerprint !== secondDestination.databaseFingerprint ||
      firstDestination.uploadsFingerprint !== secondDestination.uploadsFingerprint ||
      firstDestination.category === secondDestination.category || firstDestination.category <= 1 ||
      secondDestination.category <= 1 || !firstDestination.databaseFingerprint || !firstDestination.uploadsFingerprint)
    fail('DISPATCH_WORDPRESS_PAIR_BINDING_INVALID');
  return structuredClone(entries);
}

function keyFor(entry: Entry) { return preparedArticleKey(entry.setup.company, entry.setup.job); }

function validateApproval(options: DispatchCompositionOptions, entries: Entry[], approvalDigest: string) {
  const value = signed<ApprovalPayload>(options.approvalReceipt, options.approvalKey);
  if (value.kind !== 'article-watcher-dispatch-approval-v1' || value.databaseId !== options.databaseId ||
      value.sourceSha !== options.sourceSha || value.sourceSha !== entries[0]!.setup.sourceSha ||
      value.approvalDigest !== approvalDigest ||
      value.approval !== options.approval || !value.operator ||
      entries.some(entry => entry.setup.operator !== value.operator || entry.setup.databaseId !== value.databaseId ||
        entry.setup.sourceSha !== value.sourceSha)) fail('DISPATCH_APPROVAL_BINDING_INVALID');
  return value;
}

function validateExecution(options: DispatchCompositionOptions, entries: Entry[], approvalDigest: string): Attempt {
  const value = signed<ExecutionPayload>(options.executionReceipt, options.executionKey);
  const expectedKeys = entries.map(keyFor);
  const attempt: Attempt = {
    id: typeof value.id === 'string' ? value.id : '',
    operator: typeof value.operator === 'string' ? value.operator : '',
    sourceSha: typeof value.sourceSha === 'string' ? value.sourceSha : '',
    approvalDigest: typeof value.approvalDigest === 'string' ? value.approvalDigest : '',
    keys: Array.isArray(value.keys) && value.keys.every(item => typeof item === 'string') ? value.keys as string[] : [],
    validFrom: typeof value.validFrom === 'number' ? value.validFrom : NaN,
    expiresAt: typeof value.expiresAt === 'number' ? value.expiresAt : NaN,
    effects: Array.isArray(value.effects) && value.effects.every(item => typeof item === 'string') ? value.effects as Effect[] : [],
  };
  if (value.kind !== 'article-watcher-dispatch-execution-v1' || attempt.approvalDigest !== approvalDigest ||
      attempt.sourceSha !== options.sourceSha || attempt.operator !== entries[0]!.setup.operator ||
      !attempt.id || new Set(attempt.keys).size !== 2 ||
      !isDeepStrictEqual([...attempt.keys].sort(), [...expectedKeys].sort()) ||
      !isDeepStrictEqual([...attempt.effects].sort(), [...effects].sort()) ||
      !Number.isSafeInteger(attempt.validFrom) || !Number.isSafeInteger(attempt.expiresAt) ||
      attempt.expiresAt <= attempt.validFrom) fail('EXECUTION_AUTHORIZATION_INVALID');
  return attempt;
}

function validateReadOnly(options: DispatchCompositionOptions, entries: Entry[], approvalDigest: string, attempt: Attempt) {
  if (!options.readOnlyReceipt) fail('READ_ONLY_AUTHORIZATION_REQUIRED');
  const value = signed<ReadOnlyPayload>(options.readOnlyReceipt, options.executionKey);
  const keys = entries.map(keyFor);
  const now = options.now();
  const maxAge = options.maxAuthorityAgeMs ?? 60_000;
  if (value.kind !== 'article-watcher-dispatch-readonly-v1' || value.databaseId !== options.databaseId ||
      value.sourceSha !== options.sourceSha || value.approvalDigest !== approvalDigest ||
      !isDeepStrictEqual(value.keys, keys) || value.operator !== attempt.operator ||
      value.historicalAttemptId !== attempt.id || !Number.isSafeInteger(value.issuedAt) ||
      !Number.isSafeInteger(value.expiresAt) || !Number.isSafeInteger(now) || value.issuedAt > now ||
      value.expiresAt <= now || value.expiresAt <= value.issuedAt || value.expiresAt - value.issuedAt > maxAge ||
      now - value.issuedAt > maxAge) fail('READ_ONLY_AUTHORIZATION_INVALID');
}

function scopeDigest(databaseId: string, setup: ReadySetup) {
  return digest({ databaseId, company: setup.company, job: setup.job });
}

export function checkpointRowDigest(checkpoint: ProducerCheckpoint): string {
  const manifestDigest = hash(checkpoint.manifest);
  return digest({ job_key: checkpoint.key, intake_digest: checkpoint.intakeDigest, state: 'ready',
    manifest: checkpoint.manifest, manifest_digest: manifestDigest,
    evidence: JSON.stringify({ decision: checkpoint.decision, manifestDigest }) });
}

async function privateDirectory(directory: string) {
  if (!isAbsolute(directory) || await realpath(directory) !== directory) fail('PRIVATE_DIRECTORY_REQUIRED');
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid?.())
    fail('PRIVATE_DIRECTORY_REQUIRED');
}

async function readJournal(directory: string, databaseId: string, entry: Entry, producerKey: KeyObject,
  approvalReceipt: SignedReceipt, approvalKey: KeyObject, editorKey: KeyObject, now: () => number): Promise<ProducerCheckpoint | null> {
  await privateDirectory(directory);
  const setup = entry.setup;
  const scope = scopeDigest(databaseId, setup);
  const path = join(directory, scope + '.journal');
  let text: string;
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
          (stat.mode & 0o777) !== 0o600 || stat.size > 1024 * 1024) fail('PRODUCER_JOURNAL_INVALID');
      text = await handle.readFile('utf8');
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let receipt: SignedReceipt;
  try { receipt = JSON.parse(text) as SignedReceipt; }
  catch { return fail('PRODUCER_JOURNAL_INVALID'); }
  const record = signed<ProducerRecord>(receipt, producerKey);
  const checkpoint = record.checkpoint;
  if (record.kind !== 'article-watcher-producer-v1' || record.scope !== scope || !checkpoint ||
      record.databaseId !== databaseId || record.sourceSha !== setup.sourceSha ||
      typeof checkpoint.key !== 'string' || typeof checkpoint.setupDigest !== 'string' ||
      typeof checkpoint.intakeDigest !== 'string' || typeof checkpoint.manifest !== 'string' ||
      !checkpoint.decision || typeof checkpoint.decision !== 'object' ||
      record.rowDigest !== checkpointRowDigest(checkpoint) || checkpoint.key !== keyFor(entry) ||
      checkpoint.setupDigest !== digest(setup) || !record.proof) fail('PRODUCER_JOURNAL_BINDING_INVALID');
  const authority = createReadyAuthority({ setup, grant: approvalReceipt, authorityKey: approvalKey, editorKey,
    now, requestDecision: async () => fail('HISTORICAL_DECISION_ONLY') });
  const decision = authority.validateHistoricalDecision(record.proof);
  if (!isDeepStrictEqual(decision, checkpoint.decision)) fail('PRODUCER_EDITOR_PROOF_INVALID');
  return structuredClone(checkpoint);
}

// Ready setup already binds the source SHA. Keeping the lookup in one helper makes
// the journal check explicit without accepting a second caller supplied value.
function entryInputs(entry: Entry, graph: ReturnType<typeof createDispatchGraph>, webhookSha256: string) {
  return (async () => {
    const setup = entry.setup;
    const articleName = setup.job + '.txt';
    const files = await graph.files(setup.ready.id);
    const article = files.find(file => file.name === articleName);
    if (!article) fail('READY_ARTICLE_MISSING');
    const canonical = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await graph.read(article.id, article.size));
    const featured = setup.featured;
    if ('sourceId' in featured) {
      const imageName = setup.job + '.featured.jpg';
      const imageFile = files.find(file => file.name === imageName);
      const original = setup.originals.find(value => value.id === featured.sourceId);
      if (!imageFile || !original || !('sourceETag' in featured)) fail('READY_IMAGE_PROVENANCE_INVALID');
      return { canonical, webhookSha256, image: { name: imageName, bytes: await graph.read(imageFile.id, imageFile.size),
        sourceId: original.id, sourceETag: original.etag, sha256: original.sha256 } };
    }
    return { canonical, webhookSha256 };
  })();
}

export async function bindDispatchProviders(entry: Entry, providers: Pick<DispatchCompositionOptions,
  'graph' | 'wordpressTeams' | 'workflowSha256'>, guard: (effect: Effect) => Promise<void>) {
  const graph = createDispatchGraph(entry, providers.graph(structuredClone(entry)), guard);
  const inputs = await entryInputs(entry, graph, providers.workflowSha256(structuredClone(entry)));
  const wordpressTeams = createDispatchWordPressTeams(entry, inputs,
    providers.wordpressTeams(structuredClone(entry)), guard);
  return { ...graph, ...wordpressTeams, writes: {
    ...wordpressTeams.writes,
    async attachImage(client, postId, sourceId, sourceETag, filename, bytes) {
      if (!inputs.image || sourceId !== keyFor(entry) + ':featured' || sourceETag !== entry.manifestDigest)
        fail('IMPORT_MEDIA_CHECKPOINT_INVALID');
      return wordpressTeams.writes.attachImage(client, postId, inputs.image.sourceId, inputs.image.sourceETag, filename, bytes);
    },
  } } satisfies BoundProviders & typeof graph;
}

function recoveryHistory(snapshot: DispatchRecoverySnapshot): string[] {
  const history: string[] = [];
  for (const event of snapshot.events) {
    if (event.stage !== 'dispatch:recovered') continue;
    let evidence: unknown;
    try { evidence = JSON.parse(event.evidence); } catch { fail('RECOVERY_HISTORY_INVALID'); }
    const id = (evidence as { recoveryAttemptId?: unknown } | null)?.recoveryAttemptId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) fail('RECOVERY_HISTORY_INVALID');
    history.push(id);
  }
  return history;
}

function originalAttemptId(claim: string, approval: string): string {
  let value: unknown;
  try { value = JSON.parse(claim); } catch { return fail('DISPATCH_CLAIM_INVALID'); }
  const record = value as { approval?: unknown; attempt?: { id?: unknown } } | null;
  if (!record || record.approval !== approval || typeof record.attempt?.id !== 'string' || !record.attempt.id)
    fail('DISPATCH_CLAIM_INVALID');
  return record.attempt.id;
}

async function recoveryReadback(entry: Entry, graph: ReturnType<typeof createDispatchGraph>,
  provider: BoundProviders) {
  if (!provider.inspect) fail('RECOVERY_INSPECTION_UNAVAILABLE');
  const { setup } = entry;
  const inspection = await provider.inspect();
  if (!Number.isSafeInteger(inspection.notification.count) || inspection.notification.count < 0 ||
      inspection.notification.count > 1) fail('RECOVERY_READBACK_AMBIGUOUS');

  const folder = await graph.folder(setup.ready.id);
  const [readyChildren, archiveChildren] = await Promise.all([
    graph.folders(setup.ready.parent), graph.folders(setup.destination.archiveParent),
  ]);
  const collides = (items: readonly { id: string; name: string }[]) => items.filter(item =>
    item.id === setup.ready.id || item.name.toLowerCase() === setup.job.toLowerCase());
  const atReady = folder.parent === setup.ready.parent;
  const atArchive = folder.parent === setup.destination.archiveParent;
  if (folder.id !== setup.ready.id || folder.name !== setup.job || !folder.etag || atReady === atArchive ||
      !(atReady || atArchive) || !isDeepStrictEqual(collides(atReady ? readyChildren : archiveChildren), [folder]) ||
      collides(atReady ? archiveChildren : readyChildren).length) fail('RECOVERY_FOLDER_LOCATION_INVALID');

  const packageFiles = [...await graph.files(setup.ready.id)].sort((a, b) => a.id.localeCompare(b.id));
  const rawFiles = [...await graph.files(setup.raw.id)].sort((a, b) => a.id.localeCompare(b.id));
  const expectedNames = [setup.job + '.txt', 'preparation.json', 'manifest.json', 'READY',
    ...('sourceId' in setup.featured ? [setup.job + '.featured.jpg'] : [])].sort();
  if (!isDeepStrictEqual(packageFiles.map(file => file.name).sort(), expectedNames) ||
      rawFiles.length !== setup.originals.length) fail('RECOVERY_PACKAGE_INVENTORY_INVALID');

  const bytesByName = new Map<string, Uint8Array>();
  const inventory = [];
  for (const file of packageFiles) {
    const bytes = await graph.read(file.id, file.size);
    bytesByName.set(file.name, bytes);
    inventory.push({ id: file.id, parent: file.parent, name: file.name, etag: file.etag, size: file.size, sha256: hash(bytes) });
  }
  const rawInventory = [];
  for (const file of rawFiles) {
    const original = setup.originals.find(value => value.id === file.id);
    if (!original || file.parent !== setup.raw.id || file.name !== original.name || file.etag !== original.etag ||
        file.size !== original.size) fail('RECOVERY_RAW_INVENTORY_INVALID');
    const bytes = await graph.read(file.id, file.size);
    if (hash(bytes) !== original.sha256) fail('RECOVERY_RAW_CONTENT_INVALID');
    rawInventory.push({ id: file.id, parent: file.parent, name: file.name, etag: file.etag,
      size: file.size, sha256: hash(bytes) });
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const manifestBytes = bytesByName.get('manifest.json');
  const articleBytes = bytesByName.get(setup.job + '.txt');
  const reportBytes = bytesByName.get('preparation.json');
  const markerBytes = bytesByName.get('READY');
  if (!manifestBytes || !articleBytes || !reportBytes || !markerBytes) fail('RECOVERY_PACKAGE_INCOMPLETE');
  let manifest: Record<string, any>;
  try { manifest = JSON.parse(decoder.decode(manifestBytes)) as Record<string, any>; }
  catch { return fail('RECOVERY_MANIFEST_INVALID'); }
  const manifestDigest = hash(manifestBytes);
  if (manifestDigest !== entry.manifestDigest || decoder.decode(markerBytes) !== manifestDigest ||
      decoder.decode(markerBytes).length !== 64 || manifest.company !== setup.company || manifest.job !== setup.job ||
      manifest.version !== 1 || manifest.article?.sha256 !== hash(articleBytes) ||
      manifest.report?.sha256 !== hash(reportBytes) ||
      !isDeepStrictEqual(manifest.originals, setup.originals.map(({ id, name, sha256, etag }) => ({ id, name, sha256, etag }))))
    fail('RECOVERY_PACKAGE_BINDING_INVALID');
  if ('sourceId' in setup.featured) {
    const { sourceId } = setup.featured;
    const image = bytesByName.get(setup.job + '.featured.jpg');
    const original = setup.originals.find(value => value.id === sourceId);
    if (!image || !original || manifest.featured?.sourceId !== original.id ||
        manifest.featured?.sourceETag !== original.etag || manifest.featured?.sha256 !== original.sha256 ||
        hash(image) !== original.sha256) fail('RECOVERY_MEDIA_BINDING_INVALID');
  } else if (!isDeepStrictEqual(manifest.featured, setup.featured)) fail('RECOVERY_MEDIA_WAIVER_INVALID');

  const location = {
    state: atReady ? 'ready' : 'archived', folder: { id: folder.id, parent: folder.parent, name: folder.name, etag: folder.etag },
    inventory, rawInventory,
  };
  return { inspection, location };
}

function authorityPayload(options: DispatchCompositionOptions, value: SignedReceipt,
  context: CurrentContext, expectedEntry?: Entry): CurrentAuthorityPayload {
  const payload = signed<CurrentAuthorityPayload>(value, options.evidenceKey);
  const now = options.now();
  const maximumAge = options.maxAuthorityAgeMs ?? 60_000;
  const entry = expectedEntry;
  const entryDigest = entry ? digest(entry) : undefined;
  const needs = [...requiredPermissions.preflight, ...(context.effect ? requiredPermissions[context.effect] : [])].sort();
  const permissions = payload.permissions;
  if (payload.kind !== 'article-watcher-dispatch-current-authority-v1' ||
      payload.databaseId !== options.databaseId || payload.sourceSha !== options.sourceSha ||
      payload.approvalDigest !== context.approvalDigest || payload.attemptId !== context.attempt.id ||
      payload.operator !== context.attempt.operator || payload.key !== context.key || payload.effect !== context.effect ||
      payload.entryDigest !== entryDigest || payload.scannerExcluded !== true || payload.operatorGrant !== true ||
      payload.editorGrant !== true || !Array.isArray(permissions) ||
      !isDeepStrictEqual([...permissions].sort(), needs) ||
      !Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.expiresAt) ||
      !Number.isSafeInteger(now) || payload.issuedAt > now || payload.expiresAt <= now ||
      payload.expiresAt <= payload.issuedAt || payload.expiresAt - payload.issuedAt > maximumAge ||
      now - payload.issuedAt > maximumAge ||
      (entry && (payload.databaseFingerprint !== entry.setup.destination.databaseFingerprint ||
        payload.uploadsFingerprint !== entry.setup.destination.uploadsFingerprint ||
        payload.workflowSha256 !== options.workflowSha256(structuredClone(entry)) ||
        payload.teamsCredentialReference !== entry.teamsCredentialReference ||
        payload.tenant !== entry.setup.destination.tenant || payload.team !== entry.setup.destination.team ||
        payload.channel !== entry.setup.destination.channel || !/^[a-f0-9]{64}$/.test(payload.workflowSha256 ?? ''))))
    fail('CURRENT_AUTHORITY_INVALID');
  return payload;
}

function redactFailure(reason: unknown): unknown {
  if ((reason as NodeJS.ErrnoException | null)?.code === 'EEXIST') return new Error('DISPATCH_OWNERSHIP_BUSY');
  if (!(reason instanceof Error)) return new Error('DISPATCH_PROVIDER_FAILURE');
  if (/https?:\/\/|\b(?:bearer|authorization|webhook|token|secret|sig)=?/i.test(reason.message))
    return new Error('DISPATCH_PROVIDER_FAILURE');
  const message = reason.message.replace(/https?:\/\/[^\s"'<>]+/gi, '[URL REDACTED]')
    .replace(/(authorization|webhook|token|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  return new Error(message || 'DISPATCH_PROVIDER_FAILURE');
}

/**
 * Verifies the immutable pair and its signed attempt before any provider adapter
 * is created. Each run takes durable per-key locks and calls `dispatchReadyPair`.
 */
/**
 * A pair is terminal only when its job archived and its journey reached awaiting_editor. Terminal pairs replay
 * read-only. The operator verify stage uses this same check first, so a pending pair never reaches a dispatch claim.
 */
export async function isTerminalReplay(db: D1Database, key: string) {
  const [job, journey] = await Promise.all([
    db.prepare('SELECT status FROM article_jobs WHERE file_id = ?').bind(key).first<{ status: string }>(),
    db.prepare('SELECT state FROM local_article_journeys WHERE job_key = ?').bind(key).first<{ state: string }>(),
  ]);
  return job?.status === 'archived' && journey?.state === 'awaiting_editor';
}

export function createDispatchComposition(options: DispatchCompositionOptions) {
  options = { ...options };
  if (!/^[a-f0-9]{40}$/.test(options.sourceSha) || !options.databaseId || !options.directory ||
      !options.currentAuthority || !options.graph || !options.wordpressTeams || !options.workflowSha256)
    fail('DISPATCH_COMPOSITION_INVALID');
  const maxAuthorityAgeMs = options.maxAuthorityAgeMs ?? 60_000;
  if (!Number.isSafeInteger(maxAuthorityAgeMs) || maxAuthorityAgeMs <= 0 || maxAuthorityAgeMs > 60_000)
    fail('CURRENT_AUTHORITY_MAX_AGE_INVALID');
  const approvalDigest = hash(options.approval);
  const entries = entryList(options.approval);
  validateApproval(options, entries, approvalDigest);
  const attempt = validateExecution(options, entries, approvalDigest);
  if (options.approvalKey.asymmetricKeyType !== 'ed25519' || options.executionKey.asymmetricKeyType !== 'ed25519' ||
      options.evidenceKey.asymmetricKeyType !== 'ed25519' || options.editorKey.asymmetricKeyType !== 'ed25519' ||
      options.producerKey.asymmetricKeyType !== 'ed25519') fail('DISPATCH_SIGNING_KEYS_INVALID');
  const producerPublic = options.producerKey.export({ type: 'spki', format: 'pem' }).toString();
  const otherPublic = [options.approvalKey, options.executionKey, options.evidenceKey, options.editorKey]
    .map(key => key.export({ type: 'spki', format: 'pem' }).toString());
  if (otherPublic.includes(producerPublic)) fail('PRODUCER_KEY_MUST_BE_INDEPENDENT');
  const byKey = new Map(entries.map(entry => [keyFor(entry), entry]));

  const current = async (context: Omit<CurrentContext, 'approval' | 'approvalDigest' | 'attempt'>) => {
    const entry = context.key ? byKey.get(context.key) : undefined;
    if (context.key && !entry) fail('AUTHORITY_SCOPE_INVALID');
    const full: CurrentContext = { approval: options.approval, approvalDigest, attempt: structuredClone(attempt),
      ...(entry ? { entry } : {}), ...context };
    const receipt = await options.currentAuthority(structuredClone(full));
    authorityPayload(options, receipt, full, entry);
    return receipt;
  };

  const bind = async (entry: Entry, guard: (effect: Effect) => Promise<void>) => {
    const approved = byKey.get(keyFor(entry));
    if (!approved || !isDeepStrictEqual(approved, entry)) fail('DISPATCH_ENTRY_CHANGED');
    return bindDispatchProviders(entry, options, guard);
  };

  const validateRecovery = async (key: string, provider: Awaited<ReturnType<typeof bind>>,
    snapshot: DispatchRecoverySnapshot) => {
    const entry = byKey.get(key);
    const decision = options.recoveries?.[key];
    const evidence = options.recoveryEvidence?.[key];
    const ownership = options.ownershipRecoveries?.[key];
    if (!entry || !decision || !evidence || !ownership || !options.recoveryKey)
      fail('RECOVERY_AUTHORIZATION_REQUIRED');
    const recovery = signed<RecoveryPayload>(decision, options.recoveryKey);
    const observation = signed<RecoveryEvidencePayload>(evidence, options.evidenceKey);
    const { checkpointDigest, readbackDigest, settledEffects, settledEvidenceRefs, kind, ...authority } = observation;
    const snapshotDigest = dispatchRecoverySnapshotDigest(snapshot);
    const readback = await recoveryReadback(entry, provider, provider);
    const history = recoveryHistory(snapshot);
    const plan = recovery.plan;
    const check = () => {
      const now = options.now();
      if (kind !== 'article-watcher-dispatch-recovery-evidence-v1' ||
          authority.databaseId !== options.databaseId || authority.sourceSha !== options.sourceSha ||
          authority.approvalDigest !== approvalDigest || authority.attemptId !== attempt.id ||
          authority.operator !== attempt.operator || authority.key !== key || authority.entryDigest !== digest(entry) ||
          authority.scannerExcluded !== true || authority.operatorGrant !== true || authority.editorGrant !== true ||
          !Number.isSafeInteger(authority.issuedAt) || !Number.isSafeInteger(authority.expiresAt) ||
          authority.issuedAt > now || authority.expiresAt <= now || now - authority.issuedAt > maxAuthorityAgeMs ||
          recovery.kind !== 'dispatch-recovery-v1' || recovery.databaseId !== options.databaseId ||
          recovery.sourceSha !== options.sourceSha || recovery.approvalDigest !== approvalDigest ||
          recovery.attemptId !== attempt.id || recovery.operator !== attempt.operator || recovery.key !== key ||
          recovery.previousOwnerStopped !== true || recovery.lockRecoveryReceiptDigest !== digest(ownership) ||
          recovery.originalAttemptId !== (snapshot.claim ? originalAttemptId(snapshot.claim, options.approval) : null) ||
          !isDeepStrictEqual(recovery.previousRecoveryAttempts, history) ||
          !Number.isSafeInteger(recovery.issuedAt) || !Number.isSafeInteger(recovery.expiresAt) ||
          recovery.issuedAt > now || recovery.expiresAt <= now || now >= attempt.expiresAt ||
          checkpointDigest !== snapshotDigest || recovery.checkpointDigest !== checkpointDigest ||
          readbackDigest !== digest(readback) || recovery.readbackDigest !== readbackDigest ||
          !Array.isArray(settledEffects) || !isDeepStrictEqual(recovery.settledEffects, settledEffects) ||
          !Array.isArray(settledEvidenceRefs) || !settledEvidenceRefs.length ||
          settledEvidenceRefs.some(ref => typeof ref !== 'string' || !ref.trim()) ||
          !isDeepStrictEqual(recovery.settledEvidenceRefs, settledEvidenceRefs) ||
          !plan || !/^[a-zA-Z0-9_-]{1,128}$/.test(plan.recoveryAttemptId) || history.includes(plan.recoveryAttemptId) ||
          !Array.isArray(plan.remainingEffects) ||
          new Set(plan.remainingEffects).size !== plan.remainingEffects.length ||
          (!snapshot.claim && (snapshot.job || snapshot.processed || readback.inspection.draft ||
            readback.inspection.notification.count !== 0 || readback.location.state !== 'ready' ||
            plan.remainingEffects.length !== 0)) ||
          plan.remainingEffects.some(effect => !attempt.effects.includes(effect) || !settledEffects.includes(effect)))
        fail('RECOVERY_AUTHORIZATION_INVALID');
    };
    check();
    await current({ key });
    check();
    return { plan, check, async recheckReadback() {
      const latest = await recoveryReadback(entry, provider, provider);
      if (digest(latest) !== readbackDigest) fail('RECOVERY_READBACK_CHANGED');
      check();
    } };
  };

  const releaseStoppedOwner = async (key: string) => {
    const entry = byKey.get(key);
    const receipt = options.ownershipRecoveries?.[key];
    if (!entry || !receipt || !options.recoveryKey) fail('RECOVERY_AUTHORIZATION_REQUIRED');
    await recoverDispatchOwnership({ directory: options.directory, databaseId: options.databaseId,
      key, receipt, authorityKey: options.recoveryKey, now: options.now, async reconcile() {
        const snapshot = await readDispatchRecoverySnapshot(options.db, key);
        const provider = await bind(entry, async () => fail('RECOVERY_READ_ONLY'));
        const validated = await validateRecovery(key, provider, snapshot);
        await validated.recheckReadback();
        const latest = await readDispatchRecoverySnapshot(options.db, key);
        validated.check();
        return dispatchRecoverySnapshotDigest(latest) === dispatchRecoverySnapshotDigest(snapshot);
      },
    });
  };

  const run = async () => {
    const keys = entries.map(keyFor);
    const states = await Promise.all(entries.map(entry => isTerminalReplay(options.db, keyFor(entry))));
    const terminalReplay = states.every(Boolean);
    const now = options.now();
    if (!Number.isSafeInteger(now) || now < attempt.validFrom) fail('EXECUTION_AUTHORIZATION_NOT_YET_VALID');
    // Verify supplies a receipt on every invocation. Authenticate it before any provider read, even while the
    // historical execution authorization remains active. Only terminal pairs may use read-only replay.
    if (options.readOnlyReceipt) {
      if (!terminalReplay) fail('READ_ONLY_AUTHORIZATION_INVALID');
      validateReadOnly(options, entries, approvalDigest, attempt);
    } else if (now >= attempt.expiresAt) {
      if (!terminalReplay) fail('EXECUTION_AUTHORIZATION_EXPIRED');
      validateReadOnly(options, entries, approvalDigest, attempt);
    }
    await current({});
    const recoveryChecks = new Map<string, Awaited<ReturnType<typeof validateRecovery>>>();
    let result: Awaited<ReturnType<typeof dispatchReadyPair>>;
    try {
      result = await withDispatchOwnership({ directory: options.directory, databaseId: options.databaseId,
        keys, assertAuthority: async () => { await current({}); } }, async session => {
        const deps: Parameters<typeof dispatchReadyPair>[2] = {
          db: options.db, databaseId: options.databaseId, sourceSha: options.sourceSha, now: options.now,
          async verifyAuthority(exactApproval, currentAttempt, key, effect) {
            if (exactApproval !== options.approval || !isDeepStrictEqual(currentAttempt, attempt))
              fail('DISPATCH_AUTHORITY_CHANGED');
            await session.assertOwner();
            const evidence = await current({ ...(key ? { key } : {}), ...(effect ? { effect } : {}) });
            await session.assertLockOwner();
            authorityPayload(options, evidence, { approval: options.approval, approvalDigest,
              attempt: structuredClone(attempt), ...(key ? { key } : {}), ...(effect ? { effect } : {}),
              ...(key ? { entry: byKey.get(key)! } : {}) }, key ? byKey.get(key) : undefined);
            if (key) recoveryChecks.get(key)?.check();
            if (!effect && terminalReplay && (options.readOnlyReceipt || options.now() >= attempt.expiresAt))
              validateReadOnly(options, entries, approvalDigest, attempt);
          },
          producer: async key => {
            const entry = byKey.get(key);
            if (!entry) fail('PRODUCER_SCOPE_INVALID');
            return readJournal(options.directory, options.databaseId, entry, options.producerKey,
              options.approvalReceipt, options.approvalKey, options.editorKey, options.now);
          },
          bind,
          ...(options.recoveries ? {
            async recover({ key, snapshot, entry }) {
              const provider = await bind(entry, async () => fail('RECOVERY_READ_ONLY'));
              const recovery = await validateRecovery(key, provider, snapshot);
              recoveryChecks.set(key, recovery);
              return structuredClone(recovery.plan);
            },
            async assertRecoveryOwner(key: string) {
              const recovery = recoveryChecks.get(key);
              if (!recovery) fail('RECOVERY_AUTHORIZATION_REQUIRED');
              await session.assertOwner();
              await recovery.recheckReadback();
              await session.assertLockOwner();
              recovery.check();
            },
          } : {}),
        };
        const results = await dispatchReadyPair(options.approval, structuredClone(attempt), deps);
        if (results.some(item => item.status === 'rejected' || item.value.outcome === 'held'))
          throw new HeldDispatchResults(results);
        return results;
      });
    } catch (error) {
      if (error instanceof HeldDispatchResults) result = error.results;
      else throw redactFailure(error);
    }
    return result.map(outcome => outcome.status === 'rejected' ? { ...outcome, reason: redactFailure(outcome.reason) } : outcome);
  };

  return { approvalDigest, entries: structuredClone(entries), attempt: structuredClone(attempt), run, releaseStoppedOwner };
}
