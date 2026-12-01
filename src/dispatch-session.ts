import { createHash, randomUUID, verify, type KeyObject } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat, readFile, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { preparedArticleKey } from './article-pipeline';
import type { SignedReceipt } from './trusted-ready-provider';

const fail = (code: string): never => { throw new Error(code); };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function checked<T>(receipt: SignedReceipt, key: KeyObject): T {
  if (!receipt || typeof receipt.payload !== 'string' || receipt.payload.length > 1024 * 1024 ||
      typeof receipt.signature !== 'string' || key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from(receipt.payload), key, Buffer.from(receipt.signature, 'base64'))) fail('RECEIPT_SIGNATURE_INVALID');
  return JSON.parse(receipt.payload) as T;
}

async function privateDirectory(directory: string) {
  if (!isAbsolute(directory) || await realpath(directory) !== directory) fail('PRIVATE_DIRECTORY_REQUIRED');
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid?.())
    fail('PRIVATE_DIRECTORY_REQUIRED');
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

async function processIdentity(pid: number) {
  const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  return boot + ':' + stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

function scopeFor(databaseId: string, key: string) {
  if (typeof databaseId !== 'string' || !databaseId.trim() || typeof key !== 'string') fail('SESSION_KEY_INVALID');
  const match = /^package:([a-z0-9][a-z0-9_-]{0,79}):([a-z0-9][a-z0-9_-]{0,79})$/.exec(key);
  if (match === null) throw new Error('SESSION_KEY_INVALID');
  if (preparedArticleKey(match[1], match[2]) !== key) fail('SESSION_KEY_INVALID');
  return digest({ namespace: 'article-watcher-dispatch-v1', databaseId, company: match[1], job: match[2] });
}

export async function withDispatchOwnership<T>(options: {
  directory: string; databaseId: string; keys: readonly string[]; assertAuthority(): Promise<void>;
}, work: (session: { assertOwner(): Promise<void>; assertLockOwner(): Promise<void> }) => Promise<T>): Promise<T> {
  options = { ...options, keys: [...options.keys] };
  const scopes = [...new Set(options.keys.map(key => scopeFor(options.databaseId, key)))].sort();
  if (!scopes.length || scopes.length !== options.keys.length) fail('SESSION_KEY_INVALID');
  await privateDirectory(options.directory);
  const locks: { path: string; bytes: string }[] = [];
  try {
    for (const scope of scopes) {
      const path = join(options.directory, 'dispatch-' + scope + '.lock');
      try { await lstat(path + '.recovery'); fail('OWNERSHIP_RECOVERY_IN_PROGRESS'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const bytes = JSON.stringify({ kind: 'article-watcher-dispatch-owner-v1', scope,
        token: randomUUID(), pid: process.pid, processIdentity: await processIdentity(process.pid) });
      await createPrivate(path, bytes, options.directory);
      locks.push({ path, bytes });
    }
  } catch (error) {
    for (const lock of locks) {
      try { if (await readPrivate(lock.path) === lock.bytes) await unlink(lock.path); } catch { /* preserve uncertain lock */ }
    }
    if (locks.length) await syncDirectory(options.directory);
    throw error;
  }

  const assertLockOwner = async () => {
    await privateDirectory(options.directory);
    for (const lock of locks) {
      let current: string;
      try { current = await readPrivate(lock.path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('OWNERSHIP_LOST');
        throw error;
      }
      if (current !== lock.bytes) fail('OWNERSHIP_LOST');
    }
  };
  const assertOwner = async () => {
    await assertLockOwner();
    await options.assertAuthority();
    await assertLockOwner();
  };
  const result = await work({ assertOwner, assertLockOwner });
  await assertOwner();
  // The lock stays present through this release. Cooperating writers cannot acquire
  // it in the check/unlink interval; the directory is private to its trusted owner.
  for (const lock of locks) await unlink(lock.path);
  await syncDirectory(options.directory);
  return result;
}

export async function recoverDispatchOwnership(options: {
  directory: string; databaseId: string; key: string; receipt: SignedReceipt; authorityKey: KeyObject; now: number | (() => number);
  reconcile(lockDigest: string): Promise<boolean>;
}) {
  return releaseStoppedDispatchOwner({ ...options, async authorize(lockDigest) {
    const approval = checked<{ kind: string; databaseId: string; key: string; lockDigest: string; operator: string;
      stoppedWriter: boolean; issuedAt: number; expiresAt: number }>(options.receipt, options.authorityKey);
    const now = typeof options.now === 'function' ? options.now() : options.now;
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(approval.issuedAt) ||
        !Number.isSafeInteger(approval.expiresAt) || approval.issuedAt > now ||
        approval.expiresAt <= now || approval.expiresAt <= approval.issuedAt) fail('AUTHORITY_STALE');
    if (approval.kind !== 'dispatch-ownership-recovery-v1' || approval.databaseId !== options.databaseId ||
        approval.key !== options.key || approval.lockDigest !== lockDigest || !approval.operator ||
        approval.stoppedWriter !== true) fail('RECOVERY_BINDING_INVALID');
  } });
}

/** Read-only lock admission. Recovery and acquisition recheck ownership before making changes. */
export async function checkDispatchAdmission(options: {
  directory: string; databaseId: string; key: string; stoppedLockDigest?: string;
}) {
  const scope = scopeFor(options.databaseId, options.key);
  const path = join(options.directory, 'dispatch-' + scope + '.lock');
  await privateDirectory(options.directory);
  try { await lstat(path + '.recovery'); fail('OWNERSHIP_RECOVERY_IN_PROGRESS'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (options.stoppedLockDigest) {
    await readStoppedLock(path, scope, async digest => {
      if (digest !== options.stoppedLockDigest) fail('CONTINUATION_LOCK_MISMATCH');
    });
  } else {
    try { await lstat(path); fail('CONTINUATION_LOCK_MISMATCH'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

/** Release only the exact stopped writer under the calling route's recovery policy. */
export async function releaseStoppedDispatchOwner(options: {
  directory: string; databaseId: string; key: string; authorize(lockDigest: string): Promise<void>;
  reconcile(lockDigest: string): Promise<boolean>;
  preserveLock?: true;
}) {
  const scope = scopeFor(options.databaseId, options.key);
  const path = join(options.directory, 'dispatch-' + scope + '.lock');
  await privateDirectory(options.directory);
  const { bytes, lock, lockDigest } = await readStoppedLock(path, scope, options.authorize);
  const mutex = path + '.recovery';
  await createPrivate(mutex, lockDigest, options.directory);
  if (await readPrivate(path) !== bytes) fail('OWNERSHIP_CHANGED_DURING_RECOVERY');
  if (!await options.reconcile(lockDigest)) fail('RECOVERY_OUTCOME_UNVERIFIED');
  if (await readPrivate(path) !== bytes) fail('OWNERSHIP_CHANGED_DURING_RECOVERY');
  // Keep the exclusive lock in place until the final receipt check and unlink.
  // The private, owner-only directory prevents another dispatcher from replacing it.
  try {
    if (await processIdentity(lock.pid) === lock.processIdentity) fail('PREVIOUS_WRITER_STILL_RUNNING');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await options.authorize(lockDigest);
  if (options.preserveLock) await createPrivate(path + '.recovered-' + lockDigest, bytes, options.directory);
  await options.authorize(lockDigest);
  await unlink(path);
  await syncDirectory(options.directory);
  await unlink(mutex);
  await syncDirectory(options.directory);
}


async function readStoppedLock(path: string, scope: string, authorize: (digest: string) => Promise<void>) {
  const bytes = await readPrivate(path);
  const lock = JSON.parse(bytes) as { kind: string; scope: string; pid: number; processIdentity: string };
  const lockDigest = createHash('sha256').update(bytes).digest('hex');
  await authorize(lockDigest);
  if (lock.kind !== 'article-watcher-dispatch-owner-v1' || lock.scope !== scope ||
      !Number.isSafeInteger(lock.pid) || lock.pid <= 0 || typeof lock.processIdentity !== 'string') fail('RECOVERY_BINDING_INVALID');
  try {
    if (await processIdentity(lock.pid) === lock.processIdentity) fail('PREVIOUS_WRITER_STILL_RUNNING');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return { bytes, lock, lockDigest };
}
