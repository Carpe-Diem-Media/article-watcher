import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { privateBytes, requireRecovery as check, sha } from './recovery-grant.mjs';

const refs = ['scannerExclusion', 'stagingIsolation', 'teamsBinding', 'sharePointGrant', 'authorization'];
export const dbObject = 'd1/miniflare-D1DatabaseObject/72a1933207364f3aa7e313641673a6c2f57558a16dd8da7e5ea525540a6f5807.sqlite';
const stable = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const tuple = st => ({ device: String(st.dev), inode: String(st.ino) });
async function pinnedJson(pin, code) {
  check(pin && isAbsolute(pin.path ?? '') && stable(pin.digest), code);
  const bytes = await privateBytes(pin.path).catch(error => {
    if (error.code === 'ENOENT') throw new Error(code);
    throw error;
  });
  check(sha(bytes) === pin.digest, code);
  return JSON.parse(bytes.toString('utf8'));
}

export async function verifyPhysicalAllocation(pin, manifestPath, databaseId, reviewed) {
  check(pin?.manifest?.path === manifestPath, 'RECOVERY_ALLOCATION_MANIFEST');
  check(pin.manifest.digest === reviewed.manifestDigest, 'RECOVERY_ALLOCATION_MANIFEST');
  const allocation = await pinnedJson(pin.manifest, 'RECOVERY_ALLOCATION_MANIFEST');
  const keys = ['databaseDirectory', 'passDirectory', 'producerDirectory', 'dispatchDirectory'];
  check(allocation.databaseId === databaseId && Object.keys(allocation).length === keys.length + 1 &&
    pin.directories && Object.keys(pin.directories).length === keys.length, 'RECOVERY_ALLOCATION_SCOPE');
  for (const key of keys) {
    const path = allocation[key];
    check(isAbsolute(path ?? '') && path === pin.directories[key]?.path, 'RECOVERY_ALLOCATION_DIRECTORY');
    const st = await lstat(path, { bigint: true });
    check(path === join(reviewed.root, reviewed.directories[key].name) &&
      isDeepStrictEqual(tuple(st), reviewed.directories[key].identity), 'RECOVERY_ALLOCATION_DIRECTORY');
    check(await realpath(path) === path && st.isDirectory() && st.uid === BigInt(process.getuid()) &&
      (st.mode & 0o7777n) === 0o700n && st.nlink >= 2n &&
      isDeepStrictEqual({ path, ...tuple(st) }, pin.directories[key]), 'RECOVERY_ALLOCATION_DIRECTORY');
  }
  check(new Set(keys.map(key => allocation[key])).size === keys.length, 'RECOVERY_ALLOCATION_DIRECTORY');
  const path = join(allocation.databaseDirectory, dbObject);
  for (const subdir of ['d1', 'd1/miniflare-D1DatabaseObject']) {
    const directory = join(allocation.databaseDirectory, subdir);
    const st = await lstat(directory, { bigint: true });
    // The enclosing 0700 D1 directory is the access boundary for Miniflare's
    // inherited directory modes. These descendants must still be real and owned.
    check(await realpath(directory) === directory && st.isDirectory() &&
      st.uid === BigInt(process.getuid()) && (st.mode & 0o7002n) === 0n && st.nlink >= 2n,
    'RECOVERY_ALLOCATION_DIRECTORY');
  }
  const st = await lstat(path, { bigint: true });
  check(await realpath(path) === path && st.isFile() && st.uid === BigInt(process.getuid()) && st.nlink === 1n &&
    [0o600n, 0o644n].includes(st.mode & 0o7777n) &&
    isDeepStrictEqual(tuple(st), reviewed.database) && isDeepStrictEqual({ path, ...tuple(st) }, pin.database), 'RECOVERY_ALLOCATION_DATABASE');
  const metadata = join(dirname(path), 'metadata.sqlite');
  for (const sidecar of [metadata, ...[path, metadata].flatMap(base =>
    ['-wal', '-shm', '-journal'].map(suffix => base + suffix))]) {
    const info = await lstat(sidecar).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    check(!info || info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
      !(info.mode & 0o7022) && await realpath(sidecar) === sidecar, 'RECOVERY_ALLOCATION_DATABASE');
  }
  return allocation;
}

/** The human attestation binds reviewed evidence. It is not a provider API response. */
export async function verifyRecipient(pin, record, grant, now) {
  const evidence = await pinnedJson(pin, 'RECOVERY_RECIPIENT_EVIDENCE');
  const d = record.jobs[0].setup.destination;
  const at = Date.parse(evidence.verifiedAt);
  const approvedAt = Date.parse(grant.owner.approvedAt);
  check(evidence.kind === 'workflow-recipient-observation-v1' && evidence.verifiedBy === grant.operator &&
    evidence.tenant === d.tenant && evidence.team === d.team && evidence.channel === d.channel &&
    evidence.workflowReference === record.teams.credentialReference &&
    evidence.webhookSha256 === record.teams.webhookSha256 && typeof pin.workflowId === 'string' &&
    /^[a-zA-Z0-9_-]{8,160}$/.test(pin.workflowId) && evidence.workflowId === pin.workflowId &&
    at <= approvedAt && approvedAt <= now && now - at <= 20 * 60 * 1000 &&
    evidence.observedAction === 'post-to-approved-team-channel',
  'RECOVERY_RECIPIENT_EVIDENCE');
}

export async function verifyOriginalTargets(pin, allocation, record, grant, configPath) {
  check(pin?.original?.path === resolve(dirname(allocation.databaseDirectory), 'targets.json'),
    'RECOVERY_ORIGINAL_TARGETS_REQUIRED');
  const original = await pinnedJson(pin.original, 'RECOVERY_ORIGINAL_TARGETS_REQUIRED');
  check(pin.config?.path === configPath && configPath !== pin.original.path, 'RECOVERY_CONFIG_TARGETS_REQUIRED');
  const configured = await pinnedJson(pin.config, 'RECOVERY_CONFIG_TARGETS_REQUIRED');
  const setup = record.jobs[0].setup;
  const d = setup.destination;
  for (const targets of [original, configured]) {
    check(targets.site === d.site && targets.drive === d.drive && targets.root === record.jobs[0].namespace.rootId &&
      targets.verification?.database === d.databaseFingerprint && targets.verification?.uploads === d.uploadsFingerprint &&
      targets.teams?.teamId === d.team && targets.teams?.channelId === d.channel &&
      targets.teams?.webhookSha256 === record.teams.webhookSha256 && targets.entra?.tenantId === d.tenant &&
      targets.staging?.origin === d.wpOrigin && targets.staging?.endpoint === d.wpEndpoint,
    'RECOVERY_TARGET_BINDING');
  }
  check(original.jobId === setup.job && original.staging?.category === d.category && pin.references && Object.keys(pin.references).length === refs.length,
    'RECOVERY_TARGET_REFERENCES');
  for (const name of refs) {
    const reference = original.verification[name];
    const evidence = await pinnedJson(pin.references[name], 'RECOVERY_TARGET_REFERENCES');
    check(typeof reference === 'string' && reference.trim() && evidence.reference === reference &&
      evidence.kind === name && evidence.result === 'PASS' && evidence.jobKey === grant.subject.key && evidence.databaseId === record.databaseId &&
      evidence.destinationsDigest === grant.subject.destinationsDigest && evidence.verifiedBy === grant.operator &&
      Number.isFinite(Date.parse(evidence.verifiedAt)) && Date.parse(evidence.verifiedAt) <= Date.parse(grant.owner.approvedAt),
    'RECOVERY_TARGET_REFERENCES');
  }
}

export function recipientGuard(checkRecipient, send) {
  return async (...args) => { await checkRecipient(); return send(...args); };
}
