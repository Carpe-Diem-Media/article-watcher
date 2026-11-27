import { createHash, verify as verifySignature } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw new Error(code); };
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const roles = new Set(['owner', 'source', 'policyReviewer', 'policyOperator', 'observer', 'reviewer', 'editor', 'producer']);
const exactObject = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());

export function snapshotIncludes(view, refs) {
  return refs.every(({ digest }) => view.current[digest] === true && view.withdrawn[digest] !== true);
}

/** Read signed reviewer material from a separately reviewed private authority directory. */
export function authorityFiles(directory, canonicalJson) {
  async function read(name) {
    const dir = await lstat(directory);
    if (!isAbsolute(directory) || await realpath(directory) !== directory || !dir.isDirectory() ||
        (dir.mode & 0o777) !== 0o700) fail('AUTHORITY_DIRECTORY_INVALID');
    const file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid ||
          (stat.mode & 0o777) !== 0o600 || stat.size > 1_100_000) fail('AUTHORITY_FILE_INVALID');
      return JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
  }
  return {
    readSnapshot: () => read('withdrawal-snapshot.json'),
    readProof(purpose, claim) {
      return read('grant-' + hash(canonicalJson({purpose,claim})) + '.json');
    },
  };
}

export function matchesGrantScope(body, binding) {
  return body.sourceSha === binding.sourceSha && body.databaseId === binding.databaseId &&
    body.purpose === binding.purpose && body.signerRole === binding.role &&
    isDeepStrictEqual(body.subject, binding.claim);
}

/** Host-only authority adapter. All trust keys and snapshot bytes come from host custody. */
export function createAuthorityAdapter({ canonicalJson, sourceSha, databaseId, keys, readSnapshot, now }) {
  if (typeof canonicalJson !== 'function' || !/^[a-f0-9]{40}$/.test(sourceSha) ||
      typeof databaseId !== 'string' || !databaseId.trim() || typeof readSnapshot !== 'function' || typeof now !== 'function') {
    fail('AUTHORITY_HOST_BINDING_INVALID');
  }
  const trustedKeys = { ...keys };
  for (const [role, key] of Object.entries(trustedKeys)) {
    if (!roles.has(role) || !key || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') fail('AUTHORITY_TRUST_KEY_INVALID');
  }
  const reviewerKey = trustedKeys.reviewer;
  if (!reviewerKey) fail('AUTHORITY_SNAPSHOT_REVIEWER_MISSING');

  function decodeSignature(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value)) return null;
    const bytes = Buffer.from(value, 'base64');
    return bytes.toString('base64') === value ? bytes : null;
  }

  let lastView;
  const seenWithdrawals = new Set();
  async function snapshot() {
    const signed = await readSnapshot();
    if (!exactObject(signed, ['payload', 'signature']) || typeof signed.payload !== 'string' ||
        Buffer.byteLength(signed.payload) > 1_000_000) fail('AUTHORITY_SNAPSHOT_INVALID');
    const sig = decodeSignature(signed.signature);
    if (!sig || !verifySignature(null, Buffer.from(signed.payload), reviewerKey, sig)) fail('AUTHORITY_SNAPSHOT_SIGNATURE_INVALID');
    let body;
    try { body = JSON.parse(signed.payload); } catch { fail('AUTHORITY_SNAPSHOT_INVALID'); }
    const expected = canonicalJson(body);
    if (expected !== signed.payload || !exactObject(body, ['kind', 'sourceSha', 'databaseId', 'issuedAt', 'expiresAt', 'current', 'withdrawn']) ||
        body.kind !== 'article-watcher-authority-snapshot-v1' || body.sourceSha !== sourceSha || body.databaseId !== databaseId ||
        !Number.isSafeInteger(body.issuedAt) || !Number.isSafeInteger(body.expiresAt) || body.issuedAt > now() || now() >= body.expiresAt ||
        body.expiresAt <= body.issuedAt || !body.current || typeof body.current !== 'object' || Array.isArray(body.current) ||
        !body.withdrawn || typeof body.withdrawn !== 'object' || Array.isArray(body.withdrawn)) fail('AUTHORITY_SNAPSHOT_BINDING_INVALID');
    for (const [digest, status] of Object.entries(body.current)) {
      if (!isDigest(digest) || status !== true) fail('AUTHORITY_SNAPSHOT_ENTRIES_INVALID');
    }
    for (const [digest, status] of Object.entries(body.withdrawn)) {
      if (!isDigest(digest) || status !== true) fail('AUTHORITY_SNAPSHOT_ENTRIES_INVALID');
    }
    const identity = hash(signed.payload);
    if (lastView && (body.issuedAt < lastView.issuedAt ||
        (body.issuedAt === lastView.issuedAt && identity !== lastView.identity)) ||
        [...seenWithdrawals].some(digest => body.withdrawn[digest] !== true)) fail('AUTHORITY_SNAPSHOT_ROLLBACK');
    lastView = {issuedAt:body.issuedAt,identity};
    for (const digest of Object.keys(body.withdrawn)) seenWithdrawals.add(digest);
    return body;
  }

  async function areCurrent(refs) {
    if (!Array.isArray(refs) || refs.some(ref => !exactObject(ref, ['purpose', 'digest']) ||
      typeof ref.purpose !== 'string' || !ref.purpose || !isDigest(ref.digest))) return false;
    try {
      const view = await snapshot();
      return snapshotIncludes(view, refs);
    } catch { return false; }
  }

  async function isCurrent(purpose, digest) {
    return typeof purpose === 'string' && !!purpose && await areCurrent([{ purpose, digest }]);
  }

  function verifiedReference(purpose, subject, signerRole) {
    if (typeof purpose !== 'string' || !purpose || !roles.has(signerRole)) return false;
    const proof = subject?.proof;
    if (!exactObject(proof, ['payload', 'signature']) || typeof proof.payload !== 'string' || Buffer.byteLength(proof.payload) > 256_000) return false;
    const key = trustedKeys[signerRole];
    const sig = decodeSignature(proof.signature);
    if (!key || !sig || !verifySignature(null, Buffer.from(proof.payload), key, sig)) return false;
    try {
      const body = JSON.parse(proof.payload);
      if (canonicalJson(body) !== proof.payload || !exactObject(body,
        ['kind', 'sourceSha', 'databaseId', 'purpose', 'signerRole', 'issuedAt', 'expiresAt', 'subject']) ||
        body.kind !== 'article-watcher-authority-grant-v1' ||
        !matchesGrantScope(body,{sourceSha,databaseId,purpose,role:signerRole,claim:subject.claim}) ||
        !Number.isSafeInteger(body.issuedAt) || !Number.isSafeInteger(body.expiresAt) || body.issuedAt > now() || now() >= body.expiresAt) return false;
      return { purpose, digest: hash(proof.payload) };
    } catch { return false; }
  }

  async function verifyAll(claims, additionalRefs = []) {
    const refs = claims.map(({ purpose, claim, proof, role }) => verifiedReference(purpose, { claim, proof }, role));
    return refs.every(Boolean) && await areCurrent([...refs, ...additionalRefs]);
  }
  async function verify(purpose, { claim, proof }, role) {
    return verifyAll([{ purpose, claim, proof, role }]);
  }
  return { isCurrent, areCurrent, verify, verifyAll };
}
