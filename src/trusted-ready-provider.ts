/** Supervised Node pilot composition. No credentials, Worker route or automatic editor is provided. */
import { createHash, randomUUID, verify, type KeyObject } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat, readFile, realpath, unlink } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { prepareTrustedReady, type ReadySetup, type ProducerCheckpoint, type ProducerDependencies } from './trusted-ready';
import { createTrustedReadyGraphStorage, type TrustedReadyGraphTransport } from './trusted-ready-graph';
import { preparedArticleKey } from './article-pipeline';
import type { MachineReleaseProvenance, ReviewDecision } from './local-article-journey';

export interface ProducerRecord {
  kind: 'article-watcher-producer-v1'; scope: string; checkpoint: ProducerCheckpoint; proof?: SignedReceipt;
  databaseId: string; sourceSha: string; rowDigest: string;
  provenance?: MachineReleaseProvenance;
}
export interface SignedReceipt { payload: string; signature: string }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message: string): never => { throw new Error(message); };
function checked<T>(receipt: SignedReceipt, key: KeyObject): T {
  if (!receipt || typeof receipt.payload !== 'string' || receipt.payload.length > 1024 * 1024 ||
      typeof receipt.signature !== 'string' || key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from(receipt.payload), key, Buffer.from(receipt.signature, 'base64')))
    fail('RECEIPT_SIGNATURE_INVALID');
  return JSON.parse(receipt.payload) as T;
}
interface Grant {
  kind: 'ready-grant-v1'; setupDigest: string; operator: string; editor: string;
  issuedAt: number; expiresAt: number; permissions: string[]; human: true; pairDigest?: string;
}
interface EditorReceipt {
  kind: 'ready-editor-v1'; setupDigest: string; issuedAt: number; expiresAt: number;
  human: true; decision: ReviewDecision;
}
function current(value: { issuedAt: number; expiresAt: number }, now: number) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(value.issuedAt) || !Number.isSafeInteger(value.expiresAt) ||
      value.issuedAt > now || value.expiresAt <= now || value.expiresAt <= value.issuedAt)
    fail('AUTHORITY_STALE');
}

/** Public keys are anchored by the private, independently reviewed executable wrapper. */
export function createReadyAuthority(options: {
  setup: ReadySetup; pairDigest?: string; grant: SignedReceipt; authorityKey: KeyObject; editorKey: KeyObject;
  now(): number;
  requestDecision(candidate: Parameters<ProducerDependencies['review']>[0]): Promise<SignedReceipt>;
}) {
  options = { ...options };
  const setup = structuredClone(options.setup);
  const grantReceipt = structuredClone(options.grant);
  const grant = () => {
    const value = checked<Grant>(grantReceipt, options.authorityKey);
    current(value, options.now());
    if (value.kind !== 'ready-grant-v1' || value.setupDigest !== digest(setup) || value.human !== true ||
        (options.pairDigest !== undefined && value.pairDigest !== options.pairDigest) ||
        value.operator !== setup.operator || value.editor !== setup.editor || !Array.isArray(value.permissions) ||
        !['raw:read', 'ready:create', 'editor:decide'].every(permission => value.permissions.includes(permission)))
      fail('AUTHORITY_BINDING_INVALID');
    return value;
  };
  const validateDecision = (receipt: SignedReceipt, expected?: Parameters<ProducerDependencies['review']>[0], historical = false) => {
    if (!historical) grant();
    const value = checked<EditorReceipt>(receipt, options.editorKey);
    // A journal preserves a decision accepted while current. Its signed issuance
    // time remains authentic after expiry; expiry does not grant new execution rights.
    if (historical) {
      const now = options.now();
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(value.issuedAt) ||
          !Number.isSafeInteger(value.expiresAt) || value.issuedAt > now || value.expiresAt <= value.issuedAt)
        fail('AUTHORITY_STALE');
    } else {
      current(value, options.now());
    }
    const decision = value.decision;
    if (value.kind !== 'ready-editor-v1' || value.setupDigest !== digest(setup) || value.human !== true ||
        !decision || decision.provenance !== undefined || !['approve', 'reject'].includes(decision.action) || decision.actor !== setup.editor ||
        typeof decision.reason !== 'string' || !decision.reason.trim() ||
        decision.binding.companyId !== setup.company || decision.binding.jobId !== setup.job ||
        decision.binding.revision !== setup.editorialRevision ||
        (expected && (!isDeepStrictEqual(decision.binding, expected.binding) ||
          decision.binding.candidateHash !== createHash('sha256').update(expected.article).digest('hex') ||
          decision.binding.reportHash !== createHash('sha256').update(expected.report).digest('hex') ||
          !isDeepStrictEqual(expected.featured, setup.featured)))) fail('EDITOR_BINDING_INVALID');
    return structuredClone(decision);
  };
  let reviewReceipt: SignedReceipt | undefined;
  return {
    async verifySetup(value: ReadySetup) {
      if (!isDeepStrictEqual(value, setup)) fail('SETUP_CHANGED');
      grant();
    },
    async review(candidate: Parameters<ProducerDependencies['review']>[0]) {
      grant();
      const receipt = structuredClone(await options.requestDecision(structuredClone(candidate)));
      const decision = validateDecision(receipt, candidate);
      reviewReceipt = receipt;
      return decision;
    },
    validateDecision: (receipt: SignedReceipt) => validateDecision(receipt),
    validateHistoricalDecision: (receipt: SignedReceipt) => validateDecision(receipt, undefined, true),
    reviewReceipt: () => reviewReceipt && structuredClone(reviewReceipt),
  };
}

export function checkpointRowDigest(checkpoint: ProducerCheckpoint) {
  const manifestDigest = createHash('sha256').update(checkpoint.manifest).digest('hex');
  return digest({ job_key: checkpoint.key, intake_digest: checkpoint.intakeDigest, state: 'ready',
    manifest: checkpoint.manifest, manifest_digest: manifestDigest,
    evidence: JSON.stringify({ decision: checkpoint.decision, manifestDigest }) });
}

async function processIdentity(pid: number) {
  const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  return boot + ':' + stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

async function privateDirectory(directory: string) {
  if (!isAbsolute(directory) || await realpath(directory) !== directory) fail('PRIVATE_DIRECTORY_REQUIRED');
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 ||
      stat.uid !== process.getuid?.()) fail('PRIVATE_DIRECTORY_REQUIRED');
}
async function syncDirectory(directory: string) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function readPrivate(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 1024 * 1024)
      fail('PRIVATE_FILE_INVALID');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}
async function createPrivate(path: string, bytes: string, directory: string) {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await syncDirectory(directory);
}

async function readProducerRecord(path: string, scope: string, setup: ReadySetup, producerKey?: KeyObject,
  supervised?: ProducerRecord['provenance']) {
  let text: string;
  try { text = await readPrivate(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const parsed = JSON.parse(text);
  const record = supervised ? parsed as ProducerRecord : checked<ProducerRecord>(parsed, producerKey!);
  if (record.kind !== 'article-watcher-producer-v1' || record.scope !== scope ||
      record.checkpoint.key !== preparedArticleKey(setup.company, setup.job) ||
      record.checkpoint.setupDigest !== digest(setup) || record.databaseId !== setup.databaseId ||
      record.sourceSha !== setup.sourceSha || record.rowDigest !== checkpointRowDigest(record.checkpoint) ||
      (supervised && !isDeepStrictEqual(record.provenance, supervised)) ||
      (supervised && (!isDeepStrictEqual(Object.keys(record).sort(),
        ['checkpoint', 'databaseId', 'kind', 'provenance', 'rowDigest', 'scope', 'sourceSha']) ||
        record.checkpoint.decision.action !== 'approve' || record.checkpoint.decision.actor !== (supervised.kind === 'owner-authorized-ai-draft-only'
          ? supervised.machineActor : supervised.ownerActor) ||
        !isDeepStrictEqual(record.checkpoint.decision.provenance, supervised))) ||
      (!supervised && record.provenance !== undefined))
    fail('JOURNAL_BINDING_INVALID');
  return record;
}

/** Reads the immutable producer record without taking a producer lock. */
export async function readFileProducerRecord(directory: string, setup: ReadySetup, producerKey: KeyObject) {
  await privateDirectory(directory);
  if (producerKey.type !== 'public') fail('PRODUCER_TRUST_KEY_INVALID');
  const scope = digest({ databaseId: setup.databaseId, company: setup.company, job: setup.job });
  return readProducerRecord(join(directory, scope + '.journal'), scope, setup, producerKey);
}

/** Reads the owner-authorized machine-release journal without treating it as a signature. */
export async function readSupervisedProducerRecord(directory: string, setup: ReadySetup,
  provenance: NonNullable<ProducerRecord['provenance']>) {
  await privateDirectory(directory);
  const scope = digest({ databaseId: setup.databaseId, company: setup.company, job: setup.job });
  return readProducerRecord(join(directory, scope + '.journal'), scope, setup, undefined, provenance);
}

/** Discover the recorded proposal binding. Authenticate the complete journal after rebuilding setup. */
export async function readMachineDraftCheckpoint(directory: string,
  identity: Pick<ReadySetup, 'databaseId' | 'company' | 'job' | 'sourceSha'>) {
  await privateDirectory(directory);
  const { databaseId, company, job, sourceSha } = identity;
  const scope = digest({ databaseId, company, job });
  let bytes: string;
  try { bytes = await readPrivate(join(directory, scope + '.journal')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const record = JSON.parse(bytes) as ProducerRecord;
  if (record.kind !== 'article-watcher-producer-v1' || record.scope !== scope ||
      record.databaseId !== databaseId || record.sourceSha !== sourceSha ||
      record.provenance?.kind !== 'owner-authorized-ai-draft-only' ||
      record.checkpoint?.key !== preparedArticleKey(company, job) ||
      record.rowDigest !== checkpointRowDigest(record.checkpoint)) fail('JOURNAL_BINDING_INVALID');
  return record.checkpoint;
}

/** A preparing or unsettled producer has not released a READY prerequisite. */
export async function hasProducerOwner(directory: string, setup: ReadySetup) {
  await privateDirectory(directory);
  const scope = digest({ databaseId: setup.databaseId, company: setup.company, job: setup.job });
  const lock = join(directory, scope + '.lock');
  const present = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  return await present(lock) || await present(lock + '.recovery');
}

/** Local pilot only: all writers share one private filesystem directory. Failed runs retain the lock. */
export function createFileProducerSession(options: {
  directory: string; setup: ReadySetup; producerKey?: KeyObject;
  signCheckpoint?(payload: ProducerRecord): Promise<SignedReceipt>;
  supervisedProvenance?: ProducerRecord['provenance'];
  assertAuthorization?(): Promise<void>;
  checkpointProof?(): SignedReceipt | undefined;
  validateCheckpoint(checkpoint: ProducerCheckpoint, proof: SignedReceipt | undefined, purpose: 'record' | 'read'): void | Promise<void>;
}): ProducerDependencies['exclusive'] {
  options = { ...options };
  if (!options.supervisedProvenance && (!options.producerKey || !options.signCheckpoint))
    fail('PRODUCER_SIGNER_REQUIRED');
  if (options.supervisedProvenance && (!options.supervisedProvenance.approvalReference.trim() ||
      !/^[a-f0-9]{64}$/.test(options.supervisedProvenance.approvalDigest) ||
      !options.supervisedProvenance.ownerActor.trim())) fail('SUPERVISED_PROVENANCE_INVALID');
  const setup = structuredClone(options.setup);
  const scope = digest({ databaseId: setup.databaseId, company: setup.company, job: setup.job });
  const lockPath = join(options.directory, scope + '.lock');
  const journalPath = join(options.directory, scope + '.journal');
  return async (key, work) => {
    if (key !== preparedArticleKey(setup.company, setup.job)) fail('SESSION_KEY_INVALID');
    await privateDirectory(options.directory);
    try { await lstat(lockPath + '.recovery'); fail('OWNERSHIP_RECOVERY_IN_PROGRESS'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const owner = JSON.stringify({ scope, key, token: randomUUID(), pid: process.pid,
      processIdentity: await processIdentity(process.pid) });
    try { await createPrivate(lockPath, owner, options.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('OWNERSHIP_HELD_EXPLICIT_RECOVERY_REQUIRED'); throw error; }
    const assertOwner = async () => {
      await options.assertAuthorization?.();
      await privateDirectory(options.directory);
      if (await readPrivate(lockPath) !== owner) fail('OWNERSHIP_LOST');
    };
    const read = async () => {
      await assertOwner();
      const payload = await readProducerRecord(journalPath, scope, setup, options.producerKey, options.supervisedProvenance);
      if (!payload) return null;
      await options.validateCheckpoint(payload.checkpoint, payload.proof, 'read');
      return structuredClone(payload.checkpoint);
    };
    // Deliberately no finally-unlock: uncertain outcomes require explicit stopped-writer reconciliation.
    const result = await work({ assertOwner, read, async record(checkpoint) {
      await assertOwner();
      if (checkpoint.key !== key || checkpoint.setupDigest !== digest(setup)) fail('JOURNAL_BINDING_INVALID');
      await options.validateCheckpoint(checkpoint, options.checkpointProof?.(), 'record');
      const existing = await read();
      if (existing) {
        if (!isDeepStrictEqual(existing, checkpoint)) fail('IMMUTABLE_CHECKPOINT_CONFLICT');
        return;
      }
      const proof = options.checkpointProof?.();
      const payload: ProducerRecord = { kind: 'article-watcher-producer-v1', scope, checkpoint: structuredClone(checkpoint),
        databaseId: setup.databaseId, sourceSha: setup.sourceSha, rowDigest: checkpointRowDigest(checkpoint),
        ...(proof ? { proof } : {}), ...(options.supervisedProvenance ? { provenance: options.supervisedProvenance } : {}) };
      const bytes = options.supervisedProvenance ? JSON.stringify(payload) : await (async () => {
        const producerKey = options.producerKey;
        const signCheckpoint = options.signCheckpoint;
        if (!producerKey || !signCheckpoint) throw new Error('PRODUCER_SIGNER_REQUIRED');
        const signed = await signCheckpoint(payload);
        if (!isDeepStrictEqual(checked(signed, producerKey), payload)) fail('JOURNAL_SIGNER_CONFLICT');
        return JSON.stringify(signed);
      })();
      await assertOwner();
      await createPrivate(journalPath, bytes, options.directory);
      if (!isDeepStrictEqual(await read(), checkpoint)) fail('JOURNAL_READBACK_CONFLICT');
    } });
    await assertOwner();
    await unlink(lockPath);
    await syncDirectory(options.directory);
    return result;
  };
}

/** Exact setup and trusted public keys come from operator-owned authority, never environment defaults. */
export function composeTrustedReady(options: {
  setup: ReadySetup; pair: readonly [ReadySetup, ReadySetup]; db: D1Database; databaseId: string; directory: string;
  authority: Parameters<typeof createReadyAuthority>[0];
  transport: TrustedReadyGraphTransport; producerKey: KeyObject;
  signCheckpoint(payload: unknown): Promise<SignedReceipt>;
}) {
  options = { ...options };
  const setup = structuredClone(options.setup);
  if (!isDeepStrictEqual(options.authority.setup, setup) || options.databaseId !== setup.databaseId)
    fail('COMPOSITION_BINDING_INVALID');
  const pair = structuredClone(options.pair);
  if (pair.some(value => value.admissionMode !== undefined && value.admissionMode !== 'legacy-v1'))
    fail('ROUTED_PROVIDER_WRITES_DISABLED');
  if (pair.length !== 2 || pair[0].company !== 'company-1' || pair[1].company !== 'company-2' ||
      !pair.some(value => isDeepStrictEqual(value, setup))) fail('PAIR_BINDING_INVALID');
  const ids = pair.flatMap(value => [value.raw.id, value.raw.parent, value.ready.id, value.ready.parent,
    value.destination.archiveParent, ...value.originals.map(file => file.id)]);
  if (new Set(ids).size !== ids.length) fail('CROSS_COMPANY_ALIAS');
  if (options.authority.pairDigest !== digest(pair)) fail('PAIR_AUTHORITY_REQUIRED');
  const trustKeys = [options.authority.authorityKey, options.authority.editorKey, options.producerKey]
    .map(key => key.export({ type: 'spki', format: 'pem' }).toString());
  if (new Set(trustKeys).size !== 3) fail('INDEPENDENT_TRUST_KEYS_REQUIRED');
  const authority = createReadyAuthority(options.authority);
  const storage = createTrustedReadyGraphStorage(setup, options.transport);
  // The independent signer must persist/return the exact signed envelope. The local journal stores it outside D1.
  const exclusive = createFileProducerSession({ directory: options.directory, setup, producerKey: options.producerKey,
    assertAuthorization: () => authority.verifySetup(setup),
    checkpointProof: authority.reviewReceipt,
    async validateCheckpoint(checkpoint, proof, purpose) {
      const verifyDecision = purpose === 'read' ? authority.validateHistoricalDecision : authority.validateDecision;
      if (!proof || !isDeepStrictEqual(verifyDecision(proof), checkpoint.decision)) fail('EDITOR_JOURNAL_CONFLICT');
    },
    signCheckpoint: options.signCheckpoint,
  });
  const deps: ProducerDependencies = { db: options.db, databaseId: options.databaseId, storage, exclusive,
    verifySetup: authority.verifySetup,
    async review(candidate) {
      const decision = await authority.review(candidate);
      return decision;
    },
  };
  return () => prepareTrustedReady(setup, deps);
}

/** Explicit supervised recovery only. Receipt and reconciliation are independent operator authority. */
export async function recoverFileProducerOwnership(options: {
  directory: string; setup: ReadySetup; receipt: SignedReceipt; authorityKey: KeyObject; now: number;
  reconcile(lockDigest: string): Promise<boolean>;
}) {
  const scope = digest({ databaseId: options.setup.databaseId, company: options.setup.company, job: options.setup.job });
  const path = join(options.directory, scope + '.lock');
  await privateDirectory(options.directory);
  const bytes = await readPrivate(path);
  const lock = JSON.parse(bytes) as { scope: string; pid: number; processIdentity: string };
  const lockDigest = createHash('sha256').update(bytes).digest('hex');
  const approval = checked<{ kind: string; setupDigest: string; lockDigest: string; operator: string;
    stoppedWriter: boolean; issuedAt: number; expiresAt: number }>(options.receipt, options.authorityKey);
  current(approval, options.now);
  if (approval.kind !== 'ready-ownership-recovery-v1' || approval.setupDigest !== digest(options.setup) ||
      approval.lockDigest !== lockDigest || !options.setup.operator || approval.operator !== options.setup.operator || approval.stoppedWriter !== true ||
      lock.scope !== scope || !Number.isSafeInteger(lock.pid) || lock.pid <= 0) fail('RECOVERY_BINDING_INVALID');
  try {
    if (await processIdentity(lock.pid) === lock.processIdentity) fail('PREVIOUS_WRITER_STILL_RUNNING');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (!await options.reconcile(lockDigest)) fail('RECOVERY_OUTCOME_UNVERIFIED');
  // The recovery mutex also fails closed if its process is interrupted.
  const mutex = path + '.recovery';
  await createPrivate(mutex, lockDigest, options.directory);
  if (await readPrivate(path) !== bytes) fail('OWNERSHIP_CHANGED_DURING_RECOVERY');
  await unlink(path);
  await syncDirectory(options.directory);
  await unlink(mutex);
  await syncDirectory(options.directory);
}
