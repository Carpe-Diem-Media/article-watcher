import { lstat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { preparedArticleKey } from './article-pipeline';
import { isDigest } from './routing/policy';
import { currentStandingGrant, type StandingCompany } from './standing-intake';
import { readProtectedOperatorRecord, validBatchNamespace, type SupervisedApproval } from './supervised-approval';
import type { WorkersAiReasoningEffort } from './workers-ai-editorial';
import { isSupportedArticleFile } from './pipeline-utils';
import { isClientInstructions } from './editorial-source-revision';

export const standingMode = 'standing-staging-v1';
export const machineDraftTestMode = 'standing-machine-draft-test-v1';

export type StandingCompanyConfig = StandingCompany & {
  readyParentId: string;
  archiveParentId: string;
  downloadOrigins: string[];
  handoff?: { reference: string; validFrom: number; validUntil: number };
};

export const machineArrivalTestMode = 'standing-machine-arrival-test-v1';
export const machineTestJob = /^vaw-58-test-[a-z0-9-]{1,60}$/;

type MachineWatch = { intervalMs: number; maxWaitMs: number; filenames: string[] };

type TestSource = {
  mode: typeof machineDraftTestMode;
  job: string;
  sourceDigest: string;
  watch?: MachineWatch;
} | {
  mode: typeof machineArrivalTestMode;
  watch: MachineWatch;
  originalHashes: Record<string, string>;
};

export const standingEvidenceDirectories = ['passDirectory', 'producerDirectory', 'dispatchDirectory'] as const;

export interface StandingActivationAuthority {
  approvalDigest: string;
  sourceSha: string;
  reference: string;
  operator: string;
}

export interface StandingArchiveRecovery {
  key: string;
  claimDigest: string;
  lockDigest: string;
  postId: number;
  attachmentId: number;
  messageId: string;
  readyId: string;
  child: number;
  parent: number;
}

export interface StandingApproval extends Omit<SupervisedApproval, 'mode' | 'jobs'> {
  mode: typeof standingMode;
  validFrom: number;
  validUntil: number;
  target: { tenant: string; site: string; drive: string };
  rootId: string;
  team: string;
  channel: string;
  activationAuthority?: StandingActivationAuthority;
  machineDraftTest?: TestSource & {
    company: string;
    machineActor: string;
    policyDigest: string;
    account: string;
    model: '@cf/openai/gpt-oss-120b';
    reasoningEffort?: WorkersAiReasoningEffort;
    budgetDirectory: string;
    utcDay: string;
    dailyNeurons: number;
    reserveForOtherUsage: number;
  };
  continuation?: { preparation: Omit<StandingApprovalPin, 'databaseId'>; keys: string[]; stoppedWriter?: { key: string; digest: string }; archiveRecovery?: StandingArchiveRecovery[] };
  evidence: Record<typeof standingEvidenceDirectories[number], string>;
  companies: [StandingCompanyConfig, StandingCompanyConfig];
}

export interface StandingApprovalPin {
  path: string;
  digest: string;
  sourceSha: string;
  databaseId: string;
}

const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const sha = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const windowWithin = (start: number, end: number, record: StandingApproval) =>
  Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
  record.validFrom <= start && start < end && end <= record.validUntil;

export async function standingWithdrawn(pin: StandingApprovalPin, marker: string) {
  return lstat(join(dirname(pin.path), marker)).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
}

export async function readStandingApproval(pin: StandingApprovalPin): Promise<StandingApproval> {
  return readStandingRecord(pin, false);
}

export async function readStandingPreparation(pin: StandingApprovalPin): Promise<StandingApproval> {
  return readStandingRecord(pin, true);
}

async function readStandingRecord(pin: StandingApprovalPin, historical: boolean): Promise<StandingApproval> {
  try {
    const record = await readProtectedOperatorRecord(pin) as StandingApproval;
    const { owner, policy, target, companies, rootId, team, channel, teams } = record;
    const now = Date.now();
    const activation = record.activationAuthority;
    const continuation = record.continuation;
    const machine = record.machineDraftTest;
    if (machine !== undefined) {
      const day = Date.parse(machine.utcDay + 'T00:00:00Z');
      if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== machine.utcDay ||
          record.validFrom < day || record.validUntil > day + 86_400_000 ||
          record.validUntil - record.validFrom > 3_600_000) throw Error();
      if (machine.mode === machineArrivalTestMode) {
        const hashes = machine.originalHashes;
        if ('job' in machine || 'sourceDigest' in machine || !Array.isArray(machine.watch?.filenames) ||
            machine.watch.filenames.length !== 2 || !hashes || Array.isArray(hashes) ||
            Object.keys(hashes).length !== 2 || machine.watch.filenames.some(name =>
              !Object.hasOwn(hashes, name) || !isDigest(hashes[name]))) throw Error();
      } else if (machine.mode !== machineDraftTestMode || 'originalHashes' in machine ||
          typeof machine.job !== 'string' || !machineTestJob.test(machine.job) || !isDigest(machine.sourceDigest)) throw Error();
      const chosen = companies.find(company => company.company === machine.company);
      if (historical || continuation || !chosen?.enabled || !chosen.handoff || !present(machine.machineActor) ||
          machine.machineActor === owner.actor || !isDigest(machine.policyDigest) ||
          !/^[a-f0-9]{32}$/.test(machine.account) || machine.model !== '@cf/openai/gpt-oss-120b' ||
          (Object.hasOwn(machine, 'reasoningEffort') && machine.reasoningEffort !== 'medium' && machine.reasoningEffort !== 'low') ||
          !isAbsolute(machine.budgetDirectory) || !/^\d{4}-\d{2}-\d{2}$/.test(machine.utcDay) ||
          ![machine.dailyNeurons, machine.reserveForOtherUsage].every(value =>
            Number.isSafeInteger(value) && value >= 0 && value <= 10_000) ||
          (machine.watch !== undefined && (!machine.watch ||
            !Number.isSafeInteger(machine.watch.intervalMs) || machine.watch.intervalMs < 1_000 || machine.watch.intervalMs > 30_000 ||
            !Number.isSafeInteger(machine.watch.maxWaitMs) || machine.watch.maxWaitMs <= machine.watch.intervalMs ||
            machine.watch.maxWaitMs > 300_000 || !Array.isArray(machine.watch.filenames) ||
            machine.watch.filenames.length < 2 || machine.watch.filenames.length > 3 ||
            machine.watch.filenames.some(name => typeof name !== 'string' || !name || /[\\/\x00-\x1f]/.test(name)) ||
            new Set(machine.watch.filenames.map(name => name.toLowerCase())).size !== machine.watch.filenames.length ||
            machine.watch.filenames.filter(name => !isClientInstructions(name) && isSupportedArticleFile(name)).length !== 1 ||
            machine.watch.filenames.filter(name => /\.(jpe?g|png|webp)$/i.test(name)).length !== 1 ||
            machine.watch.filenames.some(name => !isClientInstructions(name) && !isSupportedArticleFile(name) &&
              !/\.(jpe?g|png|webp)$/i.test(name))))) throw Error();
    }
    if (continuation && (historical || !activation || !isAbsolute(continuation.preparation.path) ||
        dirname(continuation.preparation.path) !== dirname(pin.path) || continuation.preparation.digest === pin.digest ||
        !isDigest(continuation.preparation.digest) || !sha(continuation.preparation.sourceSha) ||
        !Array.isArray(continuation.keys) || continuation.keys.length < 1 || continuation.keys.length > 3 ||
        new Set(continuation.keys).size !== continuation.keys.length ||
        continuation.keys.some(key => !/^package:[a-z0-9][a-z0-9_-]{0,79}:[a-z0-9][a-z0-9_-]{0,79}$/.test(key)) ||
        continuation.stoppedWriter && (!continuation.keys.includes(continuation.stoppedWriter.key) ||
          !isDigest(continuation.stoppedWriter.digest)))) throw Error();
    const recovery = continuation?.archiveRecovery;
    if (recovery !== undefined && (!continuation || continuation.stoppedWriter || !Array.isArray(recovery) ||
        recovery.length !== 2 || continuation.keys.length !== 2 || new Set(recovery.map(job => job.key)).size !== 2 ||
        recovery.some(job => !continuation.keys.includes(job.key) ||
          !isDigest(job.claimDigest) || !isDigest(job.lockDigest) || !present(job.readyId) ||
          !/^[0-9]{1,40}$/.test(job.messageId) ||
          ![job.postId, job.attachmentId, job.child, job.parent].every(id => Number.isSafeInteger(id) && id > 0))))
      throw Error();
    if (record.mode !== standingMode || record.sourceSha !== pin.sourceSha || !sha(record.sourceSha) ||
        record.databaseId !== pin.databaseId || !isDigest(record.bindingDigest) ||
        !['direct', 'plane'].includes(owner.kind) ||
        owner.actor === 'article-watcher-offline-fixture' ||
        ![owner.actor, owner.reference, record.operator, record.databaseId, policy.revision, policy.path,
          policy.site.siteKey, policy.site.origin, policy.site.endpoint, team, channel, teams.credentialReference,
          target.tenant, target.site, target.drive].every(present) ||
        !Number.isFinite(Date.parse(owner.approvedAt)) || Date.parse(owner.approvedAt) > now ||
        policy.site.environment !== 'staging' || !sha(policy.commit) ||
        ![policy.sourceDigest, policy.digest, teams.webhookSha256, policy.site.databaseFingerprint,
          policy.site.uploadsFingerprint].every(isDigest) ||
        !windowWithin(record.validFrom, record.validUntil, record) ||
        (!historical && (now < record.validFrom || now >= record.validUntil)) ||
        (activation !== undefined && (!isDigest(activation?.approvalDigest) || !sha(activation?.sourceSha) ||
          !present(activation?.reference) || !present(activation?.operator))) ||
        !standingEvidenceDirectories.every(key => present(record.evidence?.[key]) && isAbsolute(record.evidence[key])) ||
        await standingWithdrawn(pin, 'WITHDRAWN') || !Array.isArray(companies) || companies.length !== 2 ||
        new Set(companies.map(company => company.company)).size !== 2) throw Error();
    const ids = [rootId];
    for (const company of companies) {
      preparedArticleKey(company.company, 'trial');
      const { companyId, rawParentId, readyParentId, archiveParentId, downloadOrigins, standingGrant, handoff } = company;
      const namespace = { ...target, rootId, companyId, rawParentId, readyParentId, archiveParentId };
      if (!validBatchNamespace({ layout: 'company-first-v1', rootId, companyId, downloadOrigins,
        lanes: { '00-raw-unedited': rawParentId, '01-ready-for-wp': readyParentId, '02-drafts-created': archiveParentId } }) ||
        !standingGrant || !windowWithin(standingGrant.payload.validFrom, standingGrant.payload.validUntil, record) ||
        !await currentStandingGrant(company, namespace, standingGrant.payload.validFrom, 'admission', owner.actor) ||
        standingGrant.payload.destinations.wordpress !== policy.site.origin ||
        standingGrant.payload.destinations.team !== team || standingGrant.payload.destinations.channel !== channel ||
        handoff && (!present(handoff.reference) || handoff.reference === standingGrant.payload.reference ||
          !windowWithin(handoff.validFrom, handoff.validUntil, record))) throw Error();
      ids.push(companyId, rawParentId, readyParentId, archiveParentId);
    }
    if (new Set(ids).size !== ids.length) throw Error();
    return record;
  } catch {
    throw new Error('STANDING_OWNER_APPROVAL_DENIED');
  }
}
