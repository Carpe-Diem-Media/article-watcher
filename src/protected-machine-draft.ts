import { currentStandingGrant } from './standing-intake';
import { createOfflineMachineDraft } from './offline-machine-draft';
import { openMachineArrival } from './machine-arrival';
import { machineSourceDigest } from './folder-editorial';
import { machineArrivalTestMode, machineDraftTestMode, readStandingApproval, standingWithdrawn, type StandingApprovalPin } from './standing-approval';
import { ownerDigest } from './supervised-approval';
import { canonicalJson, sha256 } from './routing/canonical';
import { sameSite } from './routing/policy';
import { createWorkersAiBudget } from './workers-ai-budget';
import { createWorkersAiEditorial } from './workers-ai-editorial';
import { withDispatchOwnership } from './dispatch-session';
import type { PreparationStorage, ReadySetup } from './trusted-ready';
import { readMachineDraftCheckpoint } from './trusted-ready-provider';
import { preparedArticleKey } from './article-pipeline';
import type { Attempt } from './ready-dispatch';
import { discoverRoutedJobs } from './routed-job-discovery';

type MachineOptions = Parameters<typeof createOfflineMachineDraft>[0];

export interface ProtectedMachineDraftBinding extends Pick<MachineOptions,
  'readPolicy' | 'readCandidate' | 'policies' | 'authorizeDispatch'> {
  authenticatedMachineActor: string;
  editorial: Omit<MachineOptions['editorial'], 'model' | 'directory'>;
  producer: Omit<MachineOptions['producer'], 'exclusive'>;
  dispatch: Omit<MachineOptions['dispatch'], 'assertRouteOwner' | 'now' | 'producer'>;
  verifyStaging(phase: 'initial' | 'dispatch', setups: readonly ReadySetup[]): Promise<void>;
  workersAi: {
    token: string;
    transport: typeof fetch;
    readAccountUsage: Parameters<typeof createWorkersAiBudget>[0]['readAccountUsage'];
  };
}

/** Called only after the standing launcher verifies the private binding bytes and takes its invocation lock. */
export async function runProtectedMachineDraft(pin: StandingApprovalPin, binding: ProtectedMachineDraftBinding) {
  const record = await readStandingApproval(pin);
  const selected = record.machineDraftTest;
  if (!selected || binding.authenticatedMachineActor !== selected.machineActor ||
      binding.producer.databaseId !== record.databaseId || binding.dispatch.databaseId !== record.databaseId ||
      binding.dispatch.db !== binding.producer.db || binding.dispatch.sourceSha !== record.sourceSha)
    throw new Error('MACHINE_DRAFT_TEST_SCOPE_DENIED');
  const company = record.companies.find(item => item.company === selected.company)!;
  const namespace = { ...record.target, rootId: record.rootId, companyId: company.companyId,
    rawParentId: company.rawParentId, readyParentId: company.readyParentId, archiveParentId: company.archiveParentId };
  const assertRead = async () => {
    await readStandingApproval(pin);
    if (await standingWithdrawn(pin, 'INTAKE-' + ownerDigest(company.company)))
      throw new Error('MACHINE_DRAFT_TEST_INTAKE_WITHDRAWN');
  };
  const assertPrepare = async () => {
    await assertRead();
    const policy = await binding.readPolicy();
    const current = await readStandingApproval(pin);
    const currentCompany = current.companies.find(item => item.company === selected.company);
    const grant = await currentStandingGrant(currentCompany, namespace, Date.now(), 'preparation', current.owner.actor);
    const matches = policy && await sha256(canonicalJson(policy)) === selected.policyDigest;
    await assertRead();
    const now = Date.now();
    if (!matches || !grant || policy.parentGrantDigest !== grant.digest || !policy.effects.includes('prepare') ||
        now < grant.payload.validFrom || now >= grant.payload.validUntil ||
        now < policy.validFrom || now >= policy.validUntil || new Date(now).toISOString().slice(0, 10) !== selected.utcDay)
      throw new Error('MACHINE_DRAFT_TEST_PREPARE_DENIED');
  };
  const assertHandoff = async (attempt?: Attempt) => {
    await assertRead();
    const handoff = company.handoff!;
    const withdrawn = await standingWithdrawn(pin, 'HANDOFF-' + ownerDigest(company.company));
    const now = Date.now();
    if (withdrawn || now < handoff.validFrom || now >= handoff.validUntil ||
        attempt && (attempt.validFrom < handoff.validFrom || attempt.expiresAt > handoff.validUntil ||
          attempt.operator !== record.operator)) throw new Error('MACHINE_DRAFT_TEST_HANDOFF_DENIED');
  };
  await assertRead();
  await binding.verifyStaging('initial', []);
  await assertRead();
  const arrival = selected.mode === machineArrivalTestMode
    ? await openMachineArrival(record.evidence.passDirectory, pin.digest, selected.originalHashes, assertPrepare)
    : undefined;
  let source = selected.mode === machineDraftTestMode ? selected : arrival?.saved;
  const selectJob = selected.mode === machineDraftTestMode ? selected.job : arrival!.select;
  let watchedRevision = arrival?.saved?.inventoryRevision;
  if (selected.watch && !arrival?.saved) {
    const watch = selected.watch;
    const expected = new Set(watch.filenames);
    const deadline = performance.now() + watch.maxWaitMs;
    const timeout = AbortSignal.timeout(watch.maxWaitMs);
    const checkDeadline = () => {
      if (timeout.aborted || performance.now() >= deadline) throw new Error('MACHINE_DRAFT_TEST_WATCH_TIMEOUT');
    };
    const graph = { ...binding.editorial.discover.graph, async request(input: string | URL | Request, init?: RequestInit) {
      await assertPrepare();
      checkDeadline();
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return binding.editorial.discover.graph.request(input, { ...init, signal });
    } };
    while (true) {
      checkDeadline();
      const scan = await discoverRoutedJobs(record.target, record.rootId, [company], graph,
        assertRead, 'editorial-proposal', selectJob, watch.filenames).catch(error => {
          checkDeadline();
          throw error;
        });
      const held = scan.held[0];
      let names: string[] = [];
      const candidate = scan.candidates.find(item => item.company === company.company);
      if (source && (candidate && candidate.job !== source.job || held && held.job !== source.job))
        throw new Error('DISCOVERY_JOB_FOLDER_INVALID');
      if (held) {
        if (held.reason !== 'DISCOVERY_RAW_INVENTORY_PARTIAL' || held.folderIds.length !== 1)
          throw new Error(held.reason);
      } else if (candidate) {
        names = candidate.originals.map(file => file.name);
        if (names.some(name => !expected.has(name))) throw new Error('DISCOVERY_RAW_INVENTORY_INVALID');
      }
      await assertRead();
      checkDeadline();
      const complete = candidate && names.length === expected.size && names.every(name => expected.has(name));
      if (complete && watchedRevision === candidate.inventoryRevision) {
        if (arrival) {
          source = await arrival.bind(candidate, checkDeadline);
        }
        break;
      }
      watchedRevision = complete ? candidate.inventoryRevision : undefined;
      await new Promise(resolve => setTimeout(resolve, Math.min(watch.intervalMs, deadline - performance.now())));
    }
    await assertRead();
  }
  if (!source) throw new Error('MACHINE_ARRIVAL_UNSETTLED');
  const { job, sourceDigest } = source;
  const reserve = createWorkersAiBudget({ directory: selected.budgetDirectory, dailyNeurons: selected.dailyNeurons,
    reserveForOtherUsage: selected.reserveForOtherUsage,
    async readAccountUsage(account) {
      await assertRead();
      if (account !== selected.account || new Date(Date.now()).toISOString().slice(0, 10) !== selected.utcDay)
        throw new Error('MACHINE_DRAFT_TEST_BUDGET_DATE_DENIED');
      return binding.workersAi.readAccountUsage(account);
    },
  });
  const model = createWorkersAiEditorial({ account: selected.account, model: selected.model,
    ...(selected.reasoningEffort !== undefined && { reasoningEffort: selected.reasoningEffort }),
    token: binding.workersAi.token, evidenceDirectory: record.evidence.passDirectory, reserve, transport: binding.workersAi.transport,
    beforeSubmit: assertPrepare,
  });
  const scopedRead = <Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) =>
    async (...args: Args) => { await assertRead(); return read(...args); };
  const underlying = binding.producer.storage;
  const storage: PreparationStorage = {
    folder: scopedRead(underlying.folder.bind(underlying)),
    originals: scopedRead(underlying.originals.bind(underlying)),
    readOriginal: scopedRead(underlying.readOriginal.bind(underlying)),
    readyNames: scopedRead(underlying.readyNames.bind(underlying)),
    readReady: scopedRead(underlying.readReady.bind(underlying)),
    async createReadyFile(setup, name, bytes, assertOwner) {
      await assertRead();
      await underlying.createReadyFile(setup, name, bytes, async () => { await assertRead(); await assertOwner(); });
    },
  };
  let owner: (() => Promise<void>) | undefined;
  const app = await createOfflineMachineDraft({
    namespace, issuer: record.owner.actor, machineActor: selected.machineActor, now: Date.now,
    expectedRouting: record.policy, setupDirectory: record.evidence.passDirectory, producerDirectory: record.evidence.producerDirectory, policies: binding.policies,
    editorial: { ...binding.editorial, selectedJob: selectJob, expectedSourceDigest: sourceDigest, model, deadlineMs: model.deadlineMs, directory: record.evidence.passDirectory,
      discover: { target: record.target, rootId: record.rootId, companies: [company],
        graph: { ...binding.editorial.discover.graph, async request(input, init) {
          await (arrival ? assertPrepare() : assertRead());
          return binding.editorial.discover.graph.request(input, init);
        } } },
      downloadOrigins: company.downloadOrigins, async download(input, init) {
        await assertRead();
        return binding.editorial.download(input, init);
      } },
    async readCompany() {
      await assertRead();
      return company;
    },
    async readPolicy() {
      await assertRead();
      const policy = await binding.readPolicy();
      if (!policy || await sha256(canonicalJson(policy)) !== selected.policyDigest ||
          policy.validFrom < record.validFrom || policy.validUntil > record.validUntil) return null;
      return policy;
    },
    async readCandidate(candidate, scope, check) {
      await assertRead();
      if (candidate.company !== selected.company || candidate.job !== job)
        throw new Error('MACHINE_DRAFT_TEST_JOB_DENIED');
      if (selected.watch && candidate.inventoryRevision !== watchedRevision)
        throw new Error('MACHINE_DRAFT_TEST_INVENTORY_CHANGED');
      if (arrival && (await arrival.selection(candidate)).sourceDigest !== sourceDigest)
        throw new Error('MACHINE_DRAFT_TEST_INVENTORY_CHANGED');
      const read = await binding.readCandidate(candidate, scope, async () => {
        await check();
        await (arrival ? assertPrepare() : assertRead());
      });
      if (arrival) {
        const { article, media, instructions } = read.observed.submission;
        const files = [article, ...media].map(file => ({ id: file.id, name: file.name, sha256: ownerDigest(file.bytes) }));
        if (instructions || await machineSourceDigest(candidate.folder.id, files) !== sourceDigest)
          throw new Error('synthetic_source_mismatch');
        await assertPrepare();
      }
      const site = record.policy.site;
      const destination = read.setup.destination;
      if (!sameSite(site, { ...site, origin: destination.wpOrigin, endpoint: destination.wpEndpoint,
        databaseFingerprint: destination.databaseFingerprint, uploadsFingerprint: destination.uploadsFingerprint }) ||
        read.setup.databaseId !== record.databaseId || read.setup.sourceSha !== record.sourceSha ||
        read.setup.operator !== record.operator) throw new Error('MACHINE_DRAFT_TEST_DESTINATION_DENIED');
      await assertRead();
      return { ...read, setup: { ...read.setup, decision: record.owner.reference } };
    },
    producer: { ...binding.producer, storage, async exclusive() { throw new Error('Protected producer must use its private journal'); } },
    teamsCredentialReference: record.teams.credentialReference,
    async authorizeDispatch(entry, approval) {
      await binding.verifyStaging('dispatch', [entry.setup]);
      await assertHandoff();
      const attempt = await binding.authorizeDispatch(entry, approval);
      await assertHandoff(attempt);
      if (attempt.id !== ownerDigest(JSON.stringify([pin.digest, company.handoff!.reference, entry.setup])))
        throw new Error('MACHINE_DRAFT_TEST_HANDOFF_DENIED');
      return attempt;
    },
    withDispatchOwner(key, work) {
      return withDispatchOwnership({ directory: record.evidence.dispatchDirectory, databaseId: record.databaseId,
        keys: [key], assertAuthority: assertHandoff }, async session => {
        owner = session.assertOwner;
        try { return await work(); } finally { owner = undefined; }
      });
    },
    dispatch: { ...binding.dispatch, now: Date.now,
      async producer(key) {
        if (key !== preparedArticleKey(selected.company, job)) return null;
        await assertRead();
        return readMachineDraftCheckpoint(record.evidence.producerDirectory, {
          company: selected.company, job, sourceSha: record.sourceSha, databaseId: record.databaseId,
        });
      },
      async assertRouteOwner() {
        if (!owner) throw new Error('MACHINE_DRAFT_TEST_OWNER_MISSING');
        await owner();
      },
      async verifyAuthority(approval, attempt, key, effect) {
        await binding.dispatch.verifyAuthority(approval, attempt, key, effect);
        await assertHandoff(attempt);
      },
      async bind(entry, guard, site) {
        await assertRead();
        const provider = await binding.dispatch.bind(entry, async effect => {
          await assertHandoff();
          await guard(effect);
        }, site);
        return { ...provider,
          folder: scopedRead(provider.folder.bind(provider)), folders: scopedRead(provider.folders.bind(provider)),
          files: scopedRead(provider.files.bind(provider)), read: scopedRead(provider.read.bind(provider)),
          wordpress: { findDraft: scopedRead(provider.wordpress.findDraft.bind(provider.wordpress)),
            verifyDraft: scopedRead(provider.wordpress.verifyDraft.bind(provider.wordpress)) },
          verifyNotification: scopedRead(provider.verifyNotification.bind(provider)),
          ...(provider.inspect && { inspect: scopedRead(provider.inspect.bind(provider)) }),
          ...(provider.inspectRoute && { inspectRoute: scopedRead(provider.inspectRoute.bind(provider)) }),
          ...(provider.inspectRouteMedia && { inspectRouteMedia: scopedRead(provider.inspectRouteMedia.bind(provider)) }),
          ...(provider.confirmEditorialCategories && {
            confirmEditorialCategories: scopedRead(provider.confirmEditorialCategories.bind(provider)),
          }),
        };
      },
    },
  }, job);
  return app.run();
}
