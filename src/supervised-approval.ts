/** Owner authorization read from the trusted operator's reviewed private boundary. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { type IntakeBinding } from './routing/intake';
import { type RoutingSite, isDigest } from './routing/policy';
import type { RoutedGraphNamespace } from './staging-preflight';
import { isApprovedGraphTransferOrigin } from './trusted-ready-graph';
import type { ReadySetup } from './trusted-ready';

export const maxSupervisedJobs = 12;
export const supervisedMode = 'supervised-v0.4.0' as const;
export const supervisedBatchMode = 'supervised-v0.5.0' as const;
type SupervisedMode = typeof supervisedMode | typeof supervisedBatchMode;
export const ownerDigest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export interface SupervisedApproval {
  mode: SupervisedMode;
  sourceSha: string;
  bindingDigest: string;
  databaseId: string;
  operator: string;
  owner: { kind: 'plane' | 'direct'; actor: string; reference: string; approvedAt: string };
  policy: { commit: string; path: string; sourceDigest: string; digest: string; revision: string; site: RoutingSite };
  jobs: { setup: ReadySetup; namespace: RoutedGraphNamespace; intake: IntakeBinding }[];
  teams: { credentialReference: string; webhookSha256: string };
}

export interface SupervisedApprovalPin {
  mode: SupervisedMode;
  path: string;
  digest: string;
  sourceSha: string;
  databaseId: string;
}

const denied = () => new Error('SUPERVISED_OWNER_APPROVAL_DENIED');
const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;

const namespaceLanes = ['00-raw-unedited', '01-ready-for-wp', '02-drafts-created'] as const;
const maxDownloadOrigins = 16;
const maxDownloadOriginLength = 'https://'.length + 253;

export function validBatchNamespace(namespace: RoutedGraphNamespace): boolean {
  return !!namespace && Object.keys(namespace).length === 5 &&
    namespace.layout === 'company-first-v1' && typeof namespace.rootId === 'string' &&
    /^[A-Za-z0-9!_-]{1,256}$/.test(namespace.rootId) && nonempty(namespace.companyId) &&
    !!namespace.lanes && !Array.isArray(namespace.lanes) && Object.keys(namespace.lanes).length === namespaceLanes.length &&
    namespaceLanes.every(lane => Object.hasOwn(namespace.lanes, lane) && nonempty(namespace.lanes[lane])) &&
    Array.isArray(namespace.downloadOrigins) && namespace.downloadOrigins.length > 0 &&
    namespace.downloadOrigins.length <= maxDownloadOrigins &&
    new Set(namespace.downloadOrigins).size === namespace.downloadOrigins.length &&
    namespace.downloadOrigins.every(origin => typeof origin === 'string' && origin.length <= maxDownloadOriginLength &&
      isApprovedGraphTransferOrigin(origin));
}

export async function readSupervisedApproval(pin: SupervisedApprovalPin): Promise<SupervisedApproval> {
  try {
    if (pin.mode !== supervisedMode && pin.mode !== supervisedBatchMode ||
        !/^[a-f0-9]{40}$/.test(pin.sourceSha) || !nonempty(pin.databaseId)) throw denied();
    const record = await readProtectedOperatorRecord(pin) as SupervisedApproval;
    const { owner, operator, policy, jobs, teams } = record;
    if (record.mode !== pin.mode || record.sourceSha !== pin.sourceSha || record.databaseId !== pin.databaseId ||
        !isDigest(record.bindingDigest) || !nonempty(operator) || !nonempty(owner.actor) || !nonempty(owner.reference) ||
        !Number.isFinite(Date.parse(owner.approvedAt)) || !['plane', 'direct'].includes(owner.kind) ||
        !/^[a-f0-9]{40}$/.test(policy.commit) || !isDigest(policy.sourceDigest) || !isDigest(policy.digest) ||
        !['staging', 'isolated-test'].includes(policy.site.environment) ||
        !nonempty(teams.credentialReference) || !isDigest(teams.webhookSha256) ||
        !Array.isArray(jobs) || jobs.length === 0 || jobs.length > maxSupervisedJobs ||
        new Set(jobs.map(({ setup }) => JSON.stringify([setup.company, setup.job]))).size !== jobs.length) throw denied();
    const batch = pin.mode === supervisedBatchMode;
    if (!batch && (jobs.length !== 2 || new Set(jobs.map(({ setup }) => setup.job)).size !== 2 ||
        new Set(jobs.map(({ setup }) => setup.company)).size !== 2)) throw denied();
    const companies = new Map<string, { namespace: RoutedGraphNamespace; category: number }>();
    const categories = new Set<number>();
    const ids: string[] = [];
    for (const { setup, namespace } of jobs) {
      if (batch) {
        preparedArticleKey(setup.company, setup.job);
        if (!validBatchNamespace(namespace)) throw denied();
      }
      if (!nonempty(setup.company) || !nonempty(setup.job) || batch &&
          (!Number.isSafeInteger(setup.destination.category) || setup.destination.category <= 1)) throw denied();
      const registered = companies.get(setup.company);
      if (registered) {
        if (!isDeepStrictEqual(registered.namespace, namespace) ||
            registered.category !== setup.destination.category) throw denied();
      } else {
        if (categories.has(setup.destination.category)) throw denied();
        categories.add(setup.destination.category);
        companies.set(setup.company, { namespace, category: setup.destination.category });
        ids.push(namespace.companyId, ...Object.values(namespace.lanes));
      }
      ids.push(setup.raw.id, setup.ready.id, ...setup.originals.map(file => file.id));
    }
    if (ids.some(id => !nonempty(id)) || new Set(ids).size !== ids.length ||
        jobs.some(({ namespace }) => ids.includes(namespace.rootId))) throw denied();
    const batchDestination = jobs[0].setup.destination;
    for (const { setup, namespace, intake } of jobs) {
      const { destination } = setup;
      const location = intake.location;
      if (setup.admissionMode !== 'route-aware-v2' || setup.databaseId !== pin.databaseId ||
          setup.sourceSha !== pin.sourceSha || setup.operator !== operator ||
          intake.company !== setup.company || intake.job !== setup.job || !isDeepStrictEqual(intake.destination, policy.site) ||
          setup.editorialRevision !== intake.sourceRevision ||
          !isDeepStrictEqual(setup.originals.map(({ id, parent, etag, sha256 }) => ({ id, parent, etag, sha256 })), intake.originals) ||
          namespace.rootId !== jobs[0].namespace.rootId ||
          (['tenant', 'site', 'drive', 'team', 'channel', 'mode'] as const)
            .some(key => !nonempty(destination[key]) || destination[key] !== batchDestination[key]) ||
          setup.raw.parent !== namespace.lanes['00-raw-unedited'] ||
          setup.ready.parent !== namespace.lanes['01-ready-for-wp'] ||
          destination.archiveParent !== namespace.lanes['02-drafts-created'] ||
          location.tenant !== destination.tenant || location.site !== destination.site || location.drive !== destination.drive ||
          location.companyLane.id !== namespace.companyId || location.companyLane.parent !== namespace.rootId ||
          !isDeepStrictEqual(location.raw, setup.raw) || !isDeepStrictEqual(location.ready, setup.ready) ||
          location.archive.id !== destination.archiveParent || location.archive.parent !== namespace.companyId ||
          destination.wpOrigin !== policy.site.origin || destination.wpEndpoint !== policy.site.endpoint ||
          destination.databaseFingerprint !== policy.site.databaseFingerprint ||
          destination.uploadsFingerprint !== policy.site.uploadsFingerprint) throw denied();
    }
    return record;
  } catch { throw denied(); }
}

export async function readProtectedOperatorRecord(pin: { path: string; digest: string }): Promise<unknown> {
  const directory = dirname(pin.path);
  if (!isAbsolute(pin.path) || !isDigest(pin.digest) ||
      await realpath(directory) !== directory) throw denied();
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700) throw denied();
  const stopped = async () => lstat(join(directory, 'STOP')).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  if (await stopped()) throw denied();
  const handle = await open(pin.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let record: unknown;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
        (info.mode & 0o777) !== 0o600 || info.size > 256_000) throw denied();
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size || ownerDigest(buffer.subarray(0, bytesRead)) !== pin.digest) throw denied();
    record = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
  if (await stopped()) throw denied();
  return record;
}
