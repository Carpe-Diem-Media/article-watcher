import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const sha = value => createHash('sha256').update(value).digest('hex');
export const WINDOW_MS = 20 * 60 * 1000;
const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 256;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export function requireRecovery(condition, code) {
  if (!condition) throw new Error(code);
}
const assert = requireRecovery;

export async function noStop(directory) {
  for (const name of ['STOP', 'WITHDRAWN']) {
    const marker = await lstat(join(directory, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    assert(!marker, 'RECOVERY_STOPPED');
  }
}
export async function privateBytes(path) {
  const parent = dirname(path);
  assert(isAbsolute(path) && await realpath(parent) === parent, 'RECOVERY_PRIVATE_PATH');
  const directory = await lstat(parent);
  assert(directory.isDirectory() && directory.uid === process.getuid() && (directory.mode & 0o7777) === 0o700,
    'RECOVERY_PRIVATE_DIRECTORY');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    assert(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() &&
      (stat.mode & 0o7777) === 0o600 && stat.size > 0 && stat.size <= 262144, 'RECOVERY_PRIVATE_FILE');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    assert(bytesRead === stat.size, 'RECOVERY_PRIVATE_FILE');
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

const digestFields = [
  'privateSourceDigest', 'originalApprovalDigest', 'claimDigest', 'lockDigest', 'writerIdentityDigest',
  'snapshotDigest', 'peerSnapshotDigest', 'manifestDigest', 'journalDigest', 'peerJournalDigest',
  'policyDigest', 'routeDigest', 'initialPassDigest', 'finalPassDigest', 'destinationsDigest',
  'providerEvidenceDigest',
];
const subjectFields = [...digestFields, 'sourceSha', 'sourceTree', 'databaseId', 'key', 'peerKey',
  'priorAttemptId', 'writerPid', 'postId', 'attachmentId', 'observed', 'effects'];
const factFields = ['postId', 'attachmentId', 'status', 'categoryIds', 'contentVerified', 'mediaVerified',
  'notificationCount', 'notificationId', 'promotion', 'archived'];
export function classifyPromotion(probe) {
  if (probe?.present === true && probe.verified === true) return 'VERIFIED_PRESENT';
  if (probe?.present === false && probe.verified === false) return 'VERIFIED_ABSENT';
  if (probe?.present === true && probe.verified === false) return 'CONFLICTING';
  return 'UNKNOWN';
}
export function validateSubject(subject) {
  assert(exact(subject, subjectFields) && digestFields.every(key => hex(subject[key])) &&
    /^[0-9a-f]{40}$/.test(subject.sourceSha) && /^[0-9a-f]{40}$/.test(subject.sourceTree) &&
    ['databaseId', 'key', 'peerKey', 'priorAttemptId'].every(key => text(subject[key])) &&
    subject.key !== subject.peerKey && ['writerPid', 'postId', 'attachmentId'].every(key =>
      Number.isSafeInteger(subject[key]) && subject[key] > 0), 'RECOVERY_GRANT_SUBJECT');
  const f = subject.observed;
  assert(exact(f, factFields) && f.postId === subject.postId && f.attachmentId === subject.attachmentId &&
    f.status === 'draft' && f.contentVerified === true && f.mediaVerified === true &&
    Array.isArray(f.categoryIds) && f.categoryIds.length === 1 &&
    Number.isSafeInteger(f.categoryIds[0]) && f.categoryIds[0] > 1 && f.archived === false &&
    ['VERIFIED_PRESENT', 'VERIFIED_ABSENT'].includes(f.promotion) &&
    (f.notificationId === null && f.notificationCount === 0 ||
      text(f.notificationId) && f.notificationCount === 1 && f.promotion === 'VERIFIED_PRESENT'),
    'RECOVERY_GRANT_OBSERVATION');
  assert(isDeepStrictEqual(subject.effects, [
    ...(f.promotion === 'VERIFIED_ABSENT' ? ['promotion'] : []),
    ...(f.notificationId === null ? ['teams'] : []), 'archive',
  ]), 'RECOVERY_GRANT_EFFECTS');
}

/** The reviewed invocation pins ordinary owner evidence. This file reader does not authenticate Plane. */
export async function readRecoveryGrant(pin, expected, now) {
  assert(hex(pin.digest), 'RECOVERY_GRANT_DIGEST');
  const directory = dirname(pin.path);
  await noStop(directory);
  const bytes = await privateBytes(pin.path);
  assert(sha(bytes) === pin.digest, 'RECOVERY_GRANT_DIGEST');
  const serialized = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const grant = JSON.parse(serialized);
  assert(serialized === JSON.stringify(grant) || serialized === JSON.stringify(grant) + '\n',
    'RECOVERY_GRANT_ENCODING');
  assert(exact(grant, ['kind', 'owner', 'operator', 'subject', 'attemptId', 'startsAt', 'expiresAt', 'writerSettled', 'osOperator', 'startup', 'admission']) &&
    grant.kind === 'supervised-recovery-v1' && grant.writerSettled === true &&
    grant.operator === expected.operator && text(grant.operator) &&
    exact(grant.owner, ['actor', 'reference', 'approvedAt']) && grant.owner.actor === expected.ownerActor &&
    /^https:\/\/app\.plane\.so\/symphony-development\/browse\/VAW-39#comment-[a-f0-9-]{36}$/.test(grant.owner.reference) &&
    grant.owner.reference === expected.ownerReference &&
    exact(grant.osOperator, ['uid', 'username']) && Number.isSafeInteger(grant.osOperator.uid) &&
    grant.osOperator.uid > 0 && text(grant.osOperator.username) &&
    Number.isFinite(Date.parse(grant.owner.approvedAt)) && Date.parse(grant.owner.approvedAt) <= grant.startsAt &&
    /^[A-Za-z0-9_-]{1,128}$/.test(grant.attemptId) && grant.attemptId !== grant.subject?.priorAttemptId &&
    Number.isSafeInteger(grant.startsAt) && Number.isSafeInteger(grant.expiresAt) &&
    grant.expiresAt - grant.startsAt === WINDOW_MS, 'RECOVERY_GRANT_SCHEMA');
  assert(exact(grant.startup, ['envDigest', 'caPath', 'caDigest']) &&
    hex(grant.startup.envDigest) && hex(grant.startup.caDigest) &&
    typeof grant.startup.caPath === 'string' && isAbsolute(grant.startup.caPath), 'RECOVERY_GRANT_STARTUP');
  assert(exact(grant.admission, ['allocation', 'targets', 'recipient', 'tools']) &&
    exact(grant.admission.tools, ['nodeDigest', 'wranglerDigest']) &&
    hex(grant.admission.tools.nodeDigest) && hex(grant.admission.tools.wranglerDigest), 'RECOVERY_GRANT_ADMISSION');
  validateSubject(grant.subject);
  assert(Object.entries(expected.subject).every(([key, value]) => isDeepStrictEqual(grant.subject[key], value)),
    'RECOVERY_GRANT_SCOPE');
  await noStop(directory);
  const time = now();
  assert(Number.isSafeInteger(time) && grant.startsAt <= time && time < grant.expiresAt, 'RECOVERY_GRANT_WINDOW');
  return grant;
}
