import { matchesReviewedReadyPin } from './reviewed-ready';
/** Node-only routed staging verification and supervised editorial handoff. */
import { HeldDispatchResults } from './dispatch-provider';
import { createDispatchGraph, type DispatchGraphTransport } from './dispatch-graph';
import { createDispatchWordPressTeams, type DispatchTransport } from './dispatch-wordpress-teams';
import { dispatchReadyPair, readDispatchRecoverySnapshot, dispatchRecoverySnapshotDigest,
  type Attempt, type Effect, type Entry } from './ready-dispatch';
import { withDispatchOwnership } from './dispatch-session';
import { manifestApproval, type Manifest } from './local-article-journey';
import { createHash, type KeyObject } from 'node:crypto';
import { createRoutedPassStore } from './routed-pass-store';
import { isDeepStrictEqual } from 'node:util';
import { RoutePackages } from './routing/route-package';
import type { RoutingPolicies } from './routing/lifecycle';
import type { IntakeDependencies } from './routing/intake';
import { isDigest, sameSite } from './routing/policy';
import { preparedArticleKey } from './article-pipeline';
import { buildArticleHtml, parseAdvertorial } from './article-content';
import type { createRoutedWordPressReader } from './routed-wordpress-read';
import {
  requireRouted, routedStagingReceiptDigest as digest, type RoutedAdmission, type RoutedStagingAuthority, type RoutedAuthorityRef,
} from './routed-staging-authority';
import type { SignedReceipt } from './trusted-ready-provider';
import type { ProducerCheckpoint } from './trusted-ready';
import { verifyRoutedGraph, verifyRoutedReadyPackage, readStagingReadyRow,
  type RoutedReadyInventory } from './staging-preflight';

const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export interface RoutedQualificationJob extends RoutedAdmission {
  observation: {
    provider: string;
    permissions: string;
    isolation: string;
    scannerExclusion: string;
  };
  observationReceipt: SignedReceipt;
  /** Required by A2.1. A1 diagnostics continue to use their original receipt kind. */
  observedAt?: number;
}

interface ReadyEvidence {
  inventory: RoutedReadyInventory;
  manifestDigest: string;
  contractDigest: string;
  rowDigest: string;
  ctaDigest: string;
  checkpoint: ProducerCheckpoint;
  editor: SignedReceipt;
  producer: SignedReceipt;
  /** Producer-attested start of offline preparation for a durable final PASS. */
  preparationStartedAt?: number;
}

export interface RoutedQualification {
  jobs: readonly [RoutedQualificationJob, RoutedQualificationJob];
  approval: SignedReceipt;
}

export interface RoutedReadyPreflight {
  qualification: RoutedQualification;
  packages: readonly [ReadyEvidence, ReadyEvidence];
  approval: SignedReceipt;
}

type ApprovedPassInput = {
  phase: 'initialPass'; input: RoutedQualification;
} | {
  phase: 'finalPass'; input: RoutedReadyPreflight; initialDigest: string; initialAcceptedAt: number;
};

type AcceptedInitial = { digest: string; acceptedAt: number; input: RoutedQualification; refs: RoutedAuthorityRef[] };
type CompletedVerificationResult = {
  approvalDigest: string;
  verifiedEvidence: string[];
  resultDigest: string;
};
type PendingVerificationRecord = CompletedVerificationResult & {
  phase: ApprovedPassInput['phase'];
  evidence: string;
  completedAt: number;
  receipt: SignedReceipt;
};

export interface RoutedSingletonRenewal {
  scope: string;
  job: RoutedQualificationJob;
  peer: { state: 'ready' } | { state: 'archived'; terminalReadbackDigest: string };
  peerReceipt: SignedReceipt;
}

/** Both phases share one immutable pair scope irrespective of caller ordering. */
export function routedPassScope(jobs: RoutedQualification['jobs']) {
  return digest(jobs.map(({ setup, route, namespace }) => digest({ setup, route, namespace })).sort());
}

function validatePair(jobs: RoutedQualification['jobs']) {
  requireRouted(jobs.length === 2 && jobs[0].setup.company !== jobs[1].setup.company &&
    jobs[0].setup.destination.category !== jobs[1].setup.destination.category, 'ROUTED_DISTINCT_JOBS_REQUIRED');
  const ids = new Set<string>();
  const roots = new Map<string, string>();
  const infrastructure = new Set<string>();
  for (const { setup, namespace } of jobs) {
    const { tenant, drive, archiveParent, site, team, channel, mode } = setup.destination;
    requireRouted([tenant, drive, site, team, channel, setup.operator, setup.editor, setup.decision].every(
      value => typeof value === 'string' && value.trim()) && mode === 'workflows-webhook', 'ROUTED_DESTINATION_INVALID');
    const scope = JSON.stringify([tenant, drive]);
    const prior = roots.get(scope);
    const lanes = ['00-raw-unedited', '01-ready-for-wp', '02-drafts-created'] as const;
    requireRouted(Object.keys(namespace.lanes).length === lanes.length && Array.isArray(namespace.downloadOrigins) &&
      namespace.downloadOrigins.every(origin => typeof origin === 'string' && origin.startsWith('https://') &&
        new URL(origin).origin === origin) && new Set(namespace.downloadOrigins).size === namespace.downloadOrigins.length,
    'ROUTED_NAMESPACE_INVALID');
    requireRouted(namespace.layout === 'company-first-v1' && typeof namespace.rootId === 'string' &&
      namespace.rootId.trim() && (!prior || prior === namespace.rootId) &&
      namespace.lanes[lanes[0]] === setup.raw.parent && namespace.lanes[lanes[1]] === setup.ready.parent &&
      namespace.lanes[lanes[2]] === archiveParent, 'ROUTED_NAMESPACE_INVALID');
    roots.set(scope, namespace.rootId);
    infrastructure.add(JSON.stringify([tenant, drive, namespace.rootId]));
    for (const id of [namespace.companyId, setup.raw.id, setup.raw.parent, setup.ready.id, setup.ready.parent, archiveParent,
      ...setup.originals.map(file => file.id)]) {
      const scope = JSON.stringify([tenant, drive, id]);
      requireRouted(typeof id === 'string' && id.trim() && !ids.has(scope), 'ROUTED_GRAPH_IDENTITY_COLLISION');
      ids.add(scope);
    }
    const names = new Set<string>();
    for (const file of setup.originals) {
      requireRouted(file.name && !/[\\/\x00-\x1f]/.test(file.name) && !names.has(file.name.toLowerCase()) &&
        Number.isSafeInteger(file.size) && file.size > 0 && file.size <= 4 * 1024 * 1024, 'ROUTED_RAW_MAPPING_INVALID');
      names.add(file.name.toLowerCase());
    }
  }
  requireRouted([...ids].every(id => !infrastructure.has(id)), 'ROUTED_GRAPH_IDENTITY_COLLISION');
}

interface RoutedPreflightHost {
  authority: RoutedStagingAuthority;
  db: D1Database;
  policies(job: RoutedAdmission): RoutingPolicies;
  intake(job: RoutedAdmission): IntakeDependencies;
  /** Trusted host supplies only injected transports. Preflight owns the scoped requests. */
  graph(job: RoutedAdmission): Parameters<typeof verifyRoutedGraph>[3];
  /** Exact authenticated draft discovery through the read-only WordPress binding. */
  wordpress(job: RoutedAdmission): Pick<ReturnType<typeof createRoutedWordPressReader>, 'inspectDraft'>;
  /** Independent journal read. The signed checkpoint must match its exact contents. */
  journal(key: string): Promise<ProducerCheckpoint | null>;
  /** Private, independently reviewed offline host configuration. Never read from proof input. */
  durablePass?: {
    directory: string;
    sign(payload: string): Promise<string>;
    acceptanceKey: KeyObject;
    /** Final withdrawal read over the complete set, in one authoritative snapshot. */
    areCurrent(receipts: readonly RoutedAuthorityRef[]): Promise<boolean>;
  };
}

export function createRoutedStagingPreflight(host: RoutedPreflightHost) {
  return createRoutedVerification(host).diagnostics;
}

export function createRoutedEditorialHandoff(host: RoutedPreflightHost & {
  /** The existing private dispatch lock directory for this D1 allocation. */
  directory: string;
  dispatchGraph(job: RoutedAdmission): DispatchGraphTransport;
  dispatchWordPressTeams(job: RoutedAdmission): DispatchTransport;
}) {
  return createRoutedVerification(host).handoff(host);
}

function createRoutedVerification(host: RoutedPreflightHost) {
  const { authority, db, policies, intake, graph, wordpress, journal } = host;
  const durable = host.durablePass && { ...host.durablePass };
  const signAcceptance = durable && authority.bindAcceptanceSigner(durable.acceptanceKey);
  const store = durable && createRoutedPassStore(durable.directory);

  type Timing = { explicit: true; at?: number; initial?: AcceptedInitial };
  type Admitted = Awaited<ReturnType<RoutedStagingAuthority['admit']>>;

  async function observe(job: RoutedQualificationJob, admitted: Admitted, timing?: Timing) {
    const references = Object.values(job.observation);
    requireRouted(isDeepStrictEqual(Object.keys(job.observation).sort(), ['isolation', 'permissions', 'provider', 'scannerExclusion']) &&
      references.every(value => typeof value === 'string' && value.trim()), 'ROUTED_OBSERVATION_INCOMPLETE');
    const binding = { ...admitted.binding, namespace: job.namespace, observation: job.observation };
    const observedAt = job.observedAt;
    if (timing) requireRouted(typeof observedAt === 'number' && Number.isSafeInteger(observedAt) && observedAt > 0,
      'ROUTED_OBSERVATION_TIME_REQUIRED');
    const evidence = await authority.authenticate(timing ? 'providerObservation' : 'observation', job.observationReceipt,
      timing ? { ...binding, observedAt } : binding, timing?.at);
    const providerTime = timing ? observedAt! : evidence.issuedAt;
    requireRouted(providerTime <= evidence.issuedAt && (timing?.at ?? authority.now()) - providerTime <= 60_000,
      'ROUTED_OBSERVATION_STALE');
    return { ...evidence, providerTime };
  }

  function routing(job: RoutedAdmission) {
    return new RoutePackages(db, policies(structuredClone(job)), intake(structuredClone(job)), authority.routeAuthority(job));
  }

  async function common(input: RoutedQualification, timing?: Timing) {
    validatePair(input.jobs);
    const jobs = await Promise.all(input.jobs.map(async job => {
      const admitted = await authority.admit(job, timing?.at);
      const evidence = await observe(job, admitted, timing);
      return { job, admitted, evidence, subject: { ...admitted.binding, observationDigest: evidence.digest } };
    }));
    const approval = await authority.authenticate('qualification', input.approval, jobs.map(job => job.subject), timing?.at);
    if (timing) requireRouted(jobs.every(({ evidence }) => evidence.issuedAt <= approval.issuedAt &&
      (timing.at ?? authority.now()) - evidence.providerTime <= 60_000), 'ROUTED_QUALIFICATION_CHRONOLOGY_INVALID');
    return { jobs, approval };
  }

  function graphEvidence(snapshot: Awaited<ReturnType<typeof verifyRoutedGraph>>) {
    const bytes = (files: Map<string, Uint8Array>) => [...files].map(([name, value]) => [name, hash(value)]);
    return { originals: bytes(snapshot.originals), prepared: bytes(snapshot.prepared) };
  }

  function jobBinding(job: RoutedAdmission) {
    return { setup: digest(job.setup), route: digest(job.route), namespace: digest(job.namespace) };
  }

  function fulfilledEvidence(reads: PromiseSettledResult<string>[]) {
    return reads.flatMap(read => read.status === 'fulfilled' ? [read.value] : []);
  }

  function verifierResult(phase: ApprovedPassInput['phase'], verifiedEvidence: string[]) {
    return digest({ phase, result: 'PASS', verifiedEvidence });
  }

  function ref(purpose: RoutedAuthorityRef['purpose'], receipt: SignedReceipt): RoutedAuthorityRef {
    return { purpose, digest: hash(receipt.payload) };
  }

  function jobRefs(job: RoutedQualificationJob) {
    const receipts = job.receipts;
    return [ref('setup', receipts.setup), ref('policyApproval', receipts.policyApproval),
      ref('policyActivation', receipts.policyActivation), ref('providerObservation', job.observationReceipt),
      ...(receipts.campaign ? [ref('campaign', receipts.campaign)] : [])];
  }

  function inputRefs(input: ApprovedPassInput) {
    const qualification = input.phase === 'initialPass' ? input.input : input.input.qualification;
    const refs = [...qualification.jobs.flatMap(jobRefs), ref('qualification', qualification.approval)];
    if (input.phase === 'finalPass') refs.push(ref('ready', input.input.approval),
      ...input.input.packages.flatMap(item => [ref('preparedEditor', item.editor), ref('preparedProducer', item.producer)]));
    return refs;
  }

  async function finalWithdrawalCheck(refs: RoutedAuthorityRef[]) {
    requireRouted(durable && await durable.areCurrent(structuredClone(refs)) === true, 'ROUTED_AUTHORITY_WITHDRAWN');
  }

  async function inspect(input: RoutedQualification, timing?: Timing) {
    const { jobs, approval } = await common(input, timing);
    const reads = await Promise.allSettled(jobs.map(async ({ job }) => {
      await routing(job).qualify(job.setup, job.route, job.namespace);
      const graphFacts = await verifyRoutedGraph(job.setup, job.namespace, null, graph(structuredClone(job)));
      return digest({ binding: jobBinding(job), graph: graphEvidence(graphFacts), routeVerified: true });
    }));
    requireRouted(reads.every(read => read.status === 'fulfilled'), 'ROUTED_NAMESPACE_QUALIFICATION_BLOCKED');
    requireRouted((await common(input, timing)).approval.digest === approval.digest, 'ROUTED_QUALIFICATION_CHANGED');
    return { approvalDigest: approval.digest, verifiedEvidence: fulfilledEvidence(reads) };
  }

  async function readySubject(evidence: ReadyEvidence, admitted: Admitted, timing?: Timing) {
    const { setup, route, key, binding } = admitted;
    const { checkpoint, manifestDigest, contractDigest, rowDigest, ctaDigest } = evidence;
    requireRouted([manifestDigest, contractDigest, rowDigest, ctaDigest, checkpoint.intakeDigest].every(isDigest) &&
      checkpoint.key === key && checkpoint.setupDigest === hash(JSON.stringify(setup)) &&
      hash(checkpoint.manifest) === manifestDigest, 'ROUTED_PRODUCER_BINDING_INVALID');
    const manifest = JSON.parse(checkpoint.manifest);
    const { decision } = checkpoint;
    requireRouted(manifest.version === 2 && manifest.contractDigest === contractDigest &&
      manifest.company === setup.company && manifest.job === setup.job &&
      isDeepStrictEqual(manifest.route, route) && manifest.routeDecisionDigest === route.decisionDigest &&
      decision.action === 'approve' && decision.actor === setup.editor && decision.reason.trim() &&
      decision.binding.companyId === setup.company && decision.binding.jobId === setup.job &&
      decision.binding.revision === setup.editorialRevision && decision.binding.routeDecisionDigest === route.decisionDigest &&
      decision.binding.admissionMode === 'route-aware-v2' &&
      decision.binding.candidateHash === manifest.article.sha256 && decision.binding.reportHash === manifest.report.sha256 &&
      isDeepStrictEqual(manifest.approval, manifestApproval(decision)) &&
        matchesReviewedReadyPin(setup, decision.reviewedEditorial),
    'ROUTED_EDITOR_BINDING_INVALID');
    const subject = { ...binding, manifestDigest, contractDigest, rowDigest, ctaDigest };
    const preparationStartedAt = evidence.preparationStartedAt;
    const preparation = timing?.initial && { initialPassDigest: timing.initial.digest, preparationStartedAt };
    if (timing) requireRouted(timing.initial && typeof preparationStartedAt === 'number' &&
      Number.isSafeInteger(preparationStartedAt) && preparationStartedAt >= timing.initial.acceptedAt,
    'ROUTED_PREPARATION_CHRONOLOGY_INVALID');
    const producer = await authority.authenticate(timing ? 'preparedProducer' : 'producer', evidence.producer, {
      ...subject, ...preparation, checkpointDigest: digest(checkpoint), editorDigest: hash(evidence.editor.payload),
    }, timing?.at);
    const editor = await authority.authenticate(timing ? 'preparedEditor' : 'editor', evidence.editor, {
      ...binding, ...preparation, human: true, decision,
    }, producer.issuedAt);
    if (preparation) requireRouted(preparationStartedAt! <= editor.issuedAt, 'ROUTED_PREPARATION_CHRONOLOGY_INVALID');
    return { subject, producer };
  }

  async function authenticateReady(input: RoutedReadyPreflight, timing?: Timing) {
    requireRouted(Array.isArray(input.packages) && input.packages.length === 2, 'ROUTED_READY_PAIR_REQUIRED');
    const { jobs, approval } = await common(input.qualification, timing);
    const packages = await Promise.all(jobs.map(({ admitted }, index) => readySubject(input.packages[index], admitted, timing)));
    if (timing) {
      const readyCompletedAt = Math.max(...packages.map(({ producer }) => producer.issuedAt));
      requireRouted(jobs.every(({ evidence }) => evidence.providerTime > readyCompletedAt),
        'ROUTED_READY_OBSERVATION_BEFORE_COMPLETION');
    }
    const subjects = packages.map(item => item.subject);
    const inventories = input.packages.map(({ inventory, checkpoint }, index) => {
      const { setup } = jobs[index].admitted;
      const { artifacts, folder, rawFolder } = inventory;
      const manifest = JSON.parse(checkpoint.manifest);
      const names = ['manifest.json', 'READY', manifest.article.name, manifest.report.name,
        ...('sourceId' in manifest.featured ? [manifest.featured.name] : [])].sort();
      requireRouted(folder.id === setup.ready.id && folder.parent === setup.ready.parent && folder.name === setup.job &&
        typeof folder.etag === 'string' && folder.etag.trim() &&
        rawFolder.id === setup.raw.id && rawFolder.parent === setup.raw.parent && rawFolder.name === setup.job &&
        typeof rawFolder.etag === 'string' && rawFolder.etag.trim() && Array.isArray(artifacts) &&
        artifacts.length === names.length && new Set(names.map(name => name.toLowerCase())).size === names.length &&
        isDeepStrictEqual(artifacts.map(file => file.name).sort(), names) &&
        artifacts.every(file => file.parent === folder.id && typeof file.id === 'string' && file.id.trim() &&
          typeof file.name === 'string' && file.name && !/[\\/\x00-\x1f]/.test(file.name) &&
          typeof file.etag === 'string' && file.etag.trim() && Number.isSafeInteger(file.size) &&
          file.size > 0 && file.size <= 4 * 1024 * 1024 && isDigest(file.sha256)), 'ROUTED_READY_INVENTORY_INVALID');
      return inventory;
    });
    const subject = { qualificationDigest: approval.digest, packages: subjects, inventories };
    const ready = await authority.authenticate('ready', input.approval, subject, timing?.at);
    if (timing) requireRouted(approval.issuedAt <= ready.issuedAt &&
      packages.every(item => item.producer.issuedAt <= ready.issuedAt), 'ROUTED_READY_CHRONOLOGY_INVALID');
    // Include prepared identities in the independent common attestation. On singleton recheck
    // the other folder may have moved. Its recorded inventory is authenticated by the receipt.
    const ids = jobs.flatMap(({ job, admitted }, i) => {
      const { setup } = admitted;
      const { tenant, drive, archiveParent } = setup.destination;
      return [job.namespace.companyId, setup.raw.id, setup.raw.parent, setup.ready.id, setup.ready.parent, archiveParent,
        ...setup.originals.map(({ id }) => id), ...inventories[i].artifacts.map(file => file.id)].map(id => JSON.stringify([tenant, drive, id]));
    });
    const infrastructure = new Set(jobs.map(({ job }) =>
      JSON.stringify([job.setup.destination.tenant, job.setup.destination.drive, job.namespace.rootId])));
    requireRouted(new Set(ids).size === ids.length && ids.every(id => !infrastructure.has(id)), 'ROUTED_READY_IDENTITY_COLLISION');
    return { jobs, ready };
  }

  async function checkReadyJob(job: RoutedAdmission, admitted: Admitted, evidence: ReadyEvidence, existingPostId?: number) {
    const { setup, key, route } = admitted;
    const row = await readStagingReadyRow(db, key);
    const checkpoint = await journal(key);
    requireRouted(row?.state === 'ready' && checkpoint && isDeepStrictEqual(checkpoint, evidence.checkpoint),
      'ROUTED_READY_CHECKPOINT_REQUIRED');
    const snapshot = await verifyRoutedGraph(setup, job.namespace, evidence.inventory, graph(structuredClone(job)));
    const { article } = await verifyRoutedReadyPackage(setup, evidence, row, checkpoint, route, snapshot);
    const parsed = parseAdvertorial(article.text);
    const observed = await wordpress(structuredClone(job)).inspectDraft({
      site: route.decision.site, packageKey: key, manifestDigest: evidence.manifestDigest,
      categoryIds: [route.decision.child.termId], title: parsed.headline, excerpt: parsed.summary,
      content: buildArticleHtml(parsed), focusKeyword: setup.reviewedEditorial?.seo.focusKeyword ?? parsed.seoKeywords[0] ?? parsed.headline,
      ...(setup.reviewedEditorial && { seoTitle: setup.reviewedEditorial.seo.title }), description: setup.reviewedEditorial?.seo.description ?? parsed.summary,
    });
    requireRouted(sameSite(observed.site, route.decision.site) && observed.complete &&
      (existingPostId === undefined ? observed.matches.length === 0 :
        observed.matches.length === 1 && observed.matches[0].postId === existingPostId &&
        observed.matches[0].status === 'draft' && observed.matches[0].categoryVerified &&
        observed.matches[0].contentVerified),
      'ROUTED_EXISTING_OR_UNCERTAIN_DRAFT');
    await routing(job).qualify(setup, route, job.namespace, checkpoint);
    requireRouted(isDeepStrictEqual(await readStagingReadyRow(db, key), row) &&
      isDeepStrictEqual(await journal(key), checkpoint), 'ROUTED_READY_CHECKPOINT_CHANGED');
    return digest({ key, route: route.decisionDigest, graph: graphEvidence(snapshot),
      draftObservation: digest(observed), readyRow: digest(row), checkpoint: digest(checkpoint), routeVerified: true });
  }

  async function final(input: RoutedReadyPreflight, selectedKey?: string, timing?: Timing) {
    const { jobs, ready } = await authenticateReady(input, timing);
    const selected = jobs.flatMap(({ job, admitted }, index) =>
      selectedKey === undefined || admitted.key === selectedKey ? [{ job, admitted, evidence: input.packages[index] }] : []);
    requireRouted(selected.length > 0, 'ROUTED_SELECTED_JOB_UNKNOWN');
    const reads = await Promise.allSettled(selected.map(({ job, admitted, evidence }) => checkReadyJob(job, admitted, evidence)));
    requireRouted(reads.every(read => read.status === 'fulfilled'), 'ROUTED_READY_JOB_BLOCKED');
    await authenticateReady(input, timing);
    return { approvalDigest: ready.digest, verifiedEvidence: fulfilledEvidence(reads) };
  }

  async function verifyPass(record: PendingVerificationRecord, scope: string, initial?: Awaited<ReturnType<typeof readInitial>>) {
    const { receipt, completedAt, approvalDigest, verifiedEvidence, resultDigest, phase, evidence } = record;
    requireRouted(isDeepStrictEqual(Object.keys(record).sort(), ['approvalDigest', 'completedAt', 'evidence', 'phase', 'receipt', 'resultDigest', 'verifiedEvidence']) &&
      typeof evidence === 'string', 'ROUTED_PASS_FILE_INVALID');
    const issuedAt = JSON.parse(receipt.payload).issuedAt;
    requireRouted(Number.isSafeInteger(completedAt) && completedAt > 0 && completedAt <= issuedAt &&
      issuedAt - completedAt <= 60_000 && isDigest(approvalDigest) &&
      Array.isArray(verifiedEvidence) && verifiedEvidence.length === 2 && verifiedEvidence.every(isDigest) &&
      resultDigest === verifierResult(phase, verifiedEvidence), 'ROUTED_PASS_CHRONOLOGY_INVALID');
    const authenticated = await authority.authenticate(phase, receipt,
      { scope, result: 'PASS', completedAt, approvalDigest, resultDigest, inputDigest: hash(evidence) }, issuedAt);
    requireRouted(authenticated.expiresAt === issuedAt + 60_000, 'ROUTED_PASS_CHRONOLOGY_INVALID');
    const payload: ApprovedPassInput = JSON.parse(evidence);
    requireRouted(JSON.stringify(payload) === evidence && payload.phase === phase, 'ROUTED_PASS_FILE_INVALID');
    const timing = { explicit: true, at: completedAt, initial } as const;
    if (payload.phase === 'initialPass') {
      requireRouted(scope === routedPassScope(payload.input.jobs), 'ROUTED_PASS_SCOPE_INVALID');
      requireRouted((await common(payload.input, timing)).approval.digest === approvalDigest, 'ROUTED_PASS_RESULT_INVALID');
    } else {
      requireRouted(initial && payload.initialDigest === initial.digest && payload.initialAcceptedAt === initial.acceptedAt, 'ROUTED_INITIAL_PASS_REQUIRED');
      assertRenewedPair(payload.input, initial);
      requireRouted((await authenticateReady(payload.input, timing)).ready.digest === approvalDigest, 'ROUTED_PASS_RESULT_INVALID');
    }
    return { digest: authenticated.digest, issuedAt, payload };
  }

  type StoredPass = NonNullable<Awaited<ReturnType<ReturnType<typeof createRoutedPassStore>['read']>>>;

  async function verifyAccepted(stored: StoredPass, phase: ApprovedPassInput['phase'], scope: string, initial?: AcceptedInitial) {
    const record = stored.value as PendingVerificationRecord;
    requireRouted(record?.phase === phase, 'ROUTED_PASS_CONFLICT');
    const verified = await verifyPass(record, scope, initial);
    const receipt = stored.acceptance as SignedReceipt;
    const { issuedAt: acceptedAt, expiresAt, subject } = JSON.parse(receipt.payload);
    requireRouted(verified.issuedAt <= acceptedAt && acceptedAt < verified.issuedAt + 60_000 &&
      expiresAt === acceptedAt + 60_000 && isDigest(subject.localDigest), 'ROUTED_PASS_CHRONOLOGY_INVALID');
    const acceptance = await authority.authenticate('passAcceptance', receipt,
      acceptanceSubject(scope, record, subject.localDigest, initial), acceptedAt);
    assertFresh(verified.payload.input, acceptedAt);
    return { ...verified, digest: acceptance.digest, acceptedAt,
      refs: [...(initial?.refs ?? []), ...inputRefs(verified.payload), ref(phase, record.receipt), ref('passAcceptance', receipt)] };
  }

  async function readInitial(scope: string): Promise<AcceptedInitial> {
    const stored = await store?.read(scope, 'initialPass');
    requireRouted(stored, 'ROUTED_INITIAL_PASS_REQUIRED');
    const accepted = await verifyAccepted(stored, 'initialPass', scope);
    requireRouted(accepted.payload.phase === 'initialPass', 'ROUTED_INITIAL_PASS_REQUIRED');
    return { digest: accepted.digest, acceptedAt: accepted.acceptedAt, input: accepted.payload.input, refs: accepted.refs };
  }

  async function verifyPreparationAdmission(scope: string, input: RoutedAdmission) {
    const job = structuredClone(input);
    const accepted = await readInitial(scope);
    const selected = accepted.input.jobs.find(prior =>
      prior.setup.company === job.setup.company && prior.setup.job === job.setup.job);
    requireRouted(selected && isDeepStrictEqual(selected.setup, job.setup) &&
      isDeepStrictEqual(selected.route, job.route) && isDeepStrictEqual(selected.namespace, job.namespace),
    'ROUTED_SELECTED_SUBJECT_CHANGED');
    await authority.admit(job);
    await finalWithdrawalCheck(accepted.refs);
    return { digest: accepted.digest, acceptedAt: accepted.acceptedAt };
  }

  function assertRenewedPair(input: RoutedReadyPreflight, initial: Awaited<ReturnType<typeof readInitial>>) {
    requireRouted(input.qualification.jobs.length === 2 &&
      input.qualification.jobs.every((job, i) => {
        const original = initial.input.jobs[i];
        return isDeepStrictEqual(job.setup, original.setup) && isDeepStrictEqual(job.route, original.route) &&
          isDeepStrictEqual(job.namespace, original.namespace) && job.observedAt! >= initial.acceptedAt &&
          job.observationReceipt.payload !== original.observationReceipt.payload;
      }), 'ROUTED_RENEWED_PAIR_REQUIRED');
  }

  async function assertCurrent(input: RoutedQualification | RoutedReadyPreflight, timing: Timing) {
    const ready = 'packages' in input ? input : undefined;
    const qualification = 'qualification' in input ? input.qualification : input;
    if (ready) await authenticateReady(ready, timing);
    else await common(qualification, timing);
  }

  function assertFresh(input: RoutedQualification | RoutedReadyPreflight, now = authority.now()) {
    const ready = 'packages' in input ? input : undefined;
    const qualification = 'qualification' in input ? input.qualification : input;
    // Asynchronous withdrawal checks can cross expiry even after an earlier receipt was verified.
    const receipts = qualification.jobs.flatMap(job => [...Object.values(job.receipts), job.observationReceipt]);
    receipts.push(qualification.approval);
    if (ready) receipts.push(ready.approval, ...ready.packages.map(item => item.producer));
    requireRouted(qualification.jobs.every(job => now >= job.observedAt! && now - job.observedAt! <= 60_000) &&
      receipts.every(receipt => {
        const { issuedAt, expiresAt } = JSON.parse(receipt.payload);
        return issuedAt <= now && now < expiresAt;
      }), 'ROUTED_AUTHORITY_STALE');
  }

  type LocalJob = { job: RoutedAdmission; evidence?: ReadyEvidence };
  function localReadyJobs({ qualification, packages }: RoutedReadyPreflight): LocalJob[] {
    return qualification.jobs.map((job, i) => ({ job, evidence: packages[i] }));
  }
  type PeerRow = NonNullable<Awaited<ReturnType<typeof readStagingReadyRow>>>;

  async function inspectLocal(jobs: readonly LocalJob[]) {
    await Promise.all(jobs.map(async ({ job, evidence }) => {
      const { policy } = job.route.decision;
      const adapter = policies(structuredClone(job));
      await adapter.assertRouteAuthority(policy.revision, policy.digest, job.route.activeFence, !!evidence);
      requireRouted(await adapter.matchesRouteFence(policy.revision, policy.digest, job.route.activeFence, !!evidence),
        'ROUTED_LOCAL_ELIGIBILITY_CHANGED');
      const key = preparedArticleKey(job.setup.company, job.setup.job);
      const checkpoint = await journal(key);
      if (evidence) {
        requireRouted(isDeepStrictEqual(checkpoint, evidence.checkpoint) &&
          isDeepStrictEqual(await routing(job).readPinned(job.setup, evidence.manifestDigest), job.route),
        'ROUTED_READY_CHECKPOINT_CHANGED');
      } else {
        requireRouted(checkpoint === null, 'ROUTED_PREPARATION_ALREADY_STARTED');
      }
    }));
  }

  async function localSnapshot(jobs: readonly LocalJob[], peer?: PeerRow) {
    // Read the local policy, pointer, pin and rows together after the asynchronous authority/journal work.
    // This is one D1 snapshot. It does not lock the filesystem, provider observations or the authority store.
    const statements = jobs.map(({ job }) => {
      const { site, policy } = job.route.decision;
      return db.prepare(`SELECT p.state AS policy_state, a.revision AS active_revision,
          a.digest AS active_digest, a.fence AS active_fence, pin.route AS pinned_route,
          pin.manifest_digest AS pinned_manifest, j.job_key, j.intake_digest, j.state, j.manifest,
          j.manifest_digest, j.evidence
        FROM routing_policy_versions AS p
        LEFT JOIN routing_active_policy AS a USING (site_key, environment)
        LEFT JOIN local_article_journeys AS j ON j.job_key = ?
        LEFT JOIN routing_job_pins AS pin ON pin.job_key = j.job_key
        WHERE p.site_key = ? AND p.environment = ? AND p.revision = ? AND p.digest = ?`)
        .bind(preparedArticleKey(job.setup.company, job.setup.job), site.siteKey, site.environment, policy.revision, policy.digest);
    });
    if (peer) statements.push(db.prepare(`SELECT job_key, intake_digest, state, manifest, manifest_digest, evidence
      FROM local_article_journeys WHERE job_key = ?`).bind(peer.job_key));
    const snapshot = await db.batch<PeerRow & {
      policy_state: string; active_revision: string; active_digest: string; active_fence: string;
      pinned_route: string | null; pinned_manifest: string | null;
    }>(statements);
    jobs.forEach(({ job, evidence }, i) => {
      const row = snapshot[i]?.results[0];
      const { policy } = job.route.decision;
      requireRouted(row && (row.policy_state === 'active' && row.active_revision === policy.revision &&
        row.active_digest === policy.digest && row.active_fence === job.route.activeFence ||
        evidence && row.policy_state === 'superseded'), 'ROUTED_LOCAL_ELIGIBILITY_CHANGED');
      const { job_key, intake_digest, state, manifest, manifest_digest, evidence: rowEvidence } = row;
      if (evidence) {
        requireRouted(row.pinned_manifest === evidence.manifestDigest && row.pinned_route &&
          isDeepStrictEqual(JSON.parse(row.pinned_route), job.route) &&
          hash(JSON.stringify({ job_key, intake_digest, state, manifest, manifest_digest, evidence: rowEvidence })) === evidence.rowDigest,
        'ROUTED_READY_CHECKPOINT_CHANGED');
      } else {
        requireRouted(row.pinned_route === null && job_key === null, 'ROUTED_PREPARATION_ALREADY_STARTED');
      }
    });
    if (peer) requireRouted(isDeepStrictEqual(snapshot[jobs.length]?.results[0], peer), 'ROUTED_PEER_DISPOSITION_CHANGED');
    return digest(snapshot.map(item => item.results));
  }

  function acceptanceSubject(scope: string, record: PendingVerificationRecord, localDigest: string, initial?: AcceptedInitial) {
    return { scope, precedingAcceptance: initial?.digest ?? null, phase: record.phase, decision: 'ACCEPT', pendingRecordDigest: digest(record),
      resultDigest: record.resultDigest, localDigest };
  }

  function passResult(kind: 'newAcceptance' | 'historicalReuse', acceptedIdentity: string, record: PendingVerificationRecord, acceptedAt: number) {
    return { kind, acceptedIdentity, acceptedAt, evidenceDigest: acceptedIdentity,
      approvalDigest: record.approvalDigest, inputDigest: hash(record.evidence), resultDigest: record.resultDigest,
      verifiedEvidenceDigest: digest(record.verifiedEvidence), pendingRecordDigest: digest(record) };
  }

  async function recordPass(input: ApprovedPassInput, scope: string, initial?: Awaited<ReturnType<typeof readInitial>>) {
    requireRouted(store && durable && signAcceptance, 'ROUTED_PASS_STORE_REQUIRED');
    const evidence = JSON.stringify(input);
    async function accept(existing: StoredPass | undefined) {
      const record = existing?.value as PendingVerificationRecord | undefined;
      requireRouted(existing && record?.phase === input.phase && record.evidence === evidence, 'ROUTED_PASS_CONFLICT');
      const currentInitial = initial && await readInitial(scope);
      const accepted = await verifyAccepted(existing, input.phase, scope, currentInitial);
      await finalWithdrawalCheck(accepted.refs);
      return passResult('historicalReuse', accepted.digest, record, accepted.acceptedAt);
    }
    const existing = await store.read(scope, input.phase);
    if (existing !== undefined) return accept(existing);
    const timing = { explicit: true, initial } as const;
    if (input.phase === 'finalPass') {
      requireRouted(initial && initial.digest === input.initialDigest && initial.acceptedAt === input.initialAcceptedAt,
        'ROUTED_INITIAL_PASS_REQUIRED');
      assertRenewedPair(input.input, initial);
    }
    const { approvalDigest, verifiedEvidence } = input.phase === 'initialPass'
      ? await inspect(input.input, timing) : await final(input.input, undefined, timing);
    await assertCurrent(input.input, timing);
    assertFresh(input.input);
    const resultDigest = verifierResult(input.phase, verifiedEvidence);
    const completedAt = authority.now();
    // A1's setup and checkpoint digests use their original JSON bytes. Keep those bytes intact
    // inside the canonical, signed envelope instead of reserializing nested evidence.
    const issuedAt = authority.now();
    const payload = authority.receiptPayload(input.phase,
      { scope, result: 'PASS', completedAt, approvalDigest, resultDigest, inputDigest: hash(evidence) }, issuedAt, issuedAt + 60_000);
    const receipt = { payload, signature: await durable.sign(payload) };
    const record: PendingVerificationRecord = { phase: input.phase, evidence, completedAt, approvalDigest, verifiedEvidence, resultDigest, receipt };
    await verifyPass(record, scope, initial);
    await assertCurrent(input.input, timing);
    assertFresh(input.input);

    if (!await store.create(scope, input.phase, record)) return accept(await store.read(scope, input.phase));
    requireRouted(isDeepStrictEqual(await store.readStaged(scope, input.phase), record), 'ROUTED_PASS_CONFLICT');
    await verifyPass(record, scope, initial);
    await assertCurrent(input.input, timing);
    if (initial) requireRouted(isDeepStrictEqual(await readInitial(scope), initial), 'ROUTED_INITIAL_PASS_REQUIRED');
    const local = input.phase === 'initialPass' ? input.input.jobs.map(job => ({ job })) : localReadyJobs(input.input);
    await inspectLocal(local);
    await finalWithdrawalCheck([...(initial?.refs ?? []), ...inputRefs(input), ref(input.phase, record.receipt)]);
    const localDigest = await localSnapshot(local);
    const acceptedAt = authority.now();
    assertFresh(input.input, acceptedAt);
    requireRouted(Number.isSafeInteger(acceptedAt) && issuedAt <= acceptedAt && acceptedAt < issuedAt + 60_000, 'ROUTED_AUTHORITY_STALE');
    const acceptance = signAcceptance(acceptanceSubject(scope, record, localDigest, initial), acceptedAt);
    store.seal(scope, input.phase, acceptance);
    return passResult('newAcceptance', hash(acceptance.payload), record, acceptedAt);

  }

  async function renew(input: RoutedSingletonRenewal, existingPostId?: number) {
    const { scope, job, peer, peerReceipt } = input;
    const initial = await readInitial(scope);
    const stored = await store?.read(scope, 'finalPass');
    requireRouted(stored, 'ROUTED_FINAL_PASS_REQUIRED');
    const accepted = await verifyAccepted(stored, 'finalPass', scope, initial);
    requireRouted(accepted.payload.phase === 'finalPass', 'ROUTED_FINAL_PASS_REQUIRED');
    const approved = accepted.payload.input;
    const admitted = await authority.admit(job);
    const index = approved.qualification.jobs.findIndex(prior =>
      prior.setup.company === job.setup.company && prior.setup.job === job.setup.job);
    requireRouted(index !== -1, 'ROUTED_SELECTED_JOB_UNKNOWN');
    const previous = approved.qualification.jobs[index];
    requireRouted(isDeepStrictEqual(job.setup, previous.setup) && isDeepStrictEqual(job.route, previous.route) &&
      isDeepStrictEqual(job.namespace, previous.namespace), 'ROUTED_SELECTED_SUBJECT_CHANGED');
    const peerJob = approved.qualification.jobs[1 - index];
    const peerPackage = approved.packages[1 - index];
    const peerKey = preparedArticleKey(peerJob.setup.company, peerJob.setup.job);
    const peerRow = await readStagingReadyRow(db, peerKey);
    requireRouted(peerRow && peerRow.manifest_digest === peerPackage.manifestDigest &&
      peerRow.manifest === peerPackage.checkpoint.manifest && peerRow.intake_digest === peerPackage.checkpoint.intakeDigest &&
      ((peer.state === 'ready' && peerRow.state === 'ready' && Object.keys(peer).length === 1) ||
        (peer.state === 'archived' && peerRow.state === 'awaiting_editor' && Object.keys(peer).length === 2 &&
          isDigest(peer.terminalReadbackDigest))), 'ROUTED_PEER_DISPOSITION_INVALID');
    if (peer.state === 'archived') {
      const terminal = JSON.parse(peerRow.evidence);
      requireRouted(terminal.routeDecisionDigest === peerJob.route.decisionDigest &&
        isDeepStrictEqual(terminal.categoryIds, [peerJob.route.decision.child.termId]) &&
        Number.isSafeInteger(terminal.postId) && terminal.postId > 0, 'ROUTED_PEER_DISPOSITION_INVALID');
    } else {
      requireRouted(hash(JSON.stringify({ job_key: peerRow.job_key, intake_digest: peerRow.intake_digest, state: peerRow.state,
        manifest: peerRow.manifest, manifest_digest: peerRow.manifest_digest, evidence: peerRow.evidence })) === peerPackage.rowDigest, 'ROUTED_PEER_DISPOSITION_INVALID');
    }
    const peerSubject = { scope, finalPassDigest: accepted.digest, key: peerKey, manifestDigest: peerRow.manifest_digest,
      folderId: peerJob.setup.ready.id, parent: peer.state === 'archived' ? peerJob.setup.destination.archiveParent : peerJob.setup.ready.parent,
      rowDigest: digest(peerRow), disposition: peer };

    async function current() {
      const disposition = await authority.authenticate('peerDisposition', peerReceipt, peerSubject);
      requireRouted(disposition.issuedAt >= accepted.acceptedAt, 'ROUTED_PEER_DISPOSITION_INVALID');
      await authority.admit(job);
      const observation = await observe(job, admitted, { explicit: true });
      const now = authority.now();
      requireRouted(observation.providerTime >= accepted.acceptedAt &&
        job.observationReceipt.payload !== previous.observationReceipt.payload &&
        now < disposition.expiresAt && now < observation.expiresAt &&
        Object.values(job.receipts).every(receipt => now < JSON.parse(receipt.payload).expiresAt),
      'ROUTED_RENEWAL_STALE');
      return { observation, disposition };

    }

    await current();
    const evidence = approved.packages[index];
    const verifiedEvidence = await checkReadyJob(job, admitted, evidence, existingPostId);
    requireRouted(isDeepStrictEqual(await readStagingReadyRow(db, peerKey), peerRow), 'ROUTED_PEER_DISPOSITION_CHANGED');
    const { observation, disposition } = await current();
    const currentInitial = await readInitial(scope);
    const finalRecord = await store?.read(scope, 'finalPass');
    requireRouted(finalRecord && isDeepStrictEqual(finalRecord, stored), 'ROUTED_FINAL_PASS_CHANGED');
    const currentFinal = await verifyAccepted(finalRecord, 'finalPass', scope, currentInitial);
    requireRouted(currentFinal.digest === accepted.digest, 'ROUTED_FINAL_PASS_CHANGED');
    const local = [{ job, evidence: approved.packages[index] }];
    await inspectLocal(local);
    await finalWithdrawalCheck([...currentFinal.refs, ...jobRefs(job), ref('peerDisposition', peerReceipt)]);
    const localDigest = await localSnapshot(local, peerRow);
    const now = authority.now();
    requireRouted(Number.isSafeInteger(now) && now >= observation.providerTime && now >= observation.issuedAt && now >= disposition.issuedAt &&
      now - observation.providerTime <= 60_000 && now < observation.expiresAt && now < disposition.expiresAt &&
      Object.values(job.receipts).every(receipt => now < JSON.parse(receipt.payload).expiresAt), 'ROUTED_RENEWAL_STALE');
    return { evidence, providerTime: observation.providerTime, refs: [...currentFinal.refs, ...jobRefs(job), ref('peerDisposition', peerReceipt)], result: { kind: 'freshRenewal' as const, checkedAt: now, finalAcceptedIdentity: accepted.digest,
      evidenceDigest: digest({ scope, finalAcceptedIdentity: accepted.digest, key: admitted.key, observationDigest: observation.digest,
        dispositionDigest: disposition.digest, verifiedEvidence, localDigest, checkedAt: now }) } };
  }

  async function result<T extends { evidenceDigest: string }>(run: () => Promise<T>) {
    try { return { ...await run(), status: 'PASS' as const, writes: 'WRITES_DISABLED' as const }; }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = /^ROUTED_[A-Z_]+$/.test(message) ? message : 'ROUTED_EVIDENCE_UNAVAILABLE';
      return { status: 'BLOCKED' as const, writes: 'WRITES_DISABLED' as const, code };
    }
  }

  function handoff(transports: Parameters<typeof createRoutedEditorialHandoff>[0]) {
    return async (request: {
      renewal: RoutedSingletonRenewal;
      attempt: Attempt;
      execution: SignedReceipt;
      teamsCredentialReference: string;
      webhookSha256: string;
      continuation?: { receipt: SignedReceipt; snapshotDigest: string; postId: number; attachmentId: number | null };
    }, effectReceipt: (subject: { executionDigest: string; effect: Effect }) => Promise<SignedReceipt>) => {
      const { renewal, attempt, execution, teamsCredentialReference, webhookSha256, continuation } = structuredClone(request);
      const { job, scope } = renewal;
      const { setup, key, route } = await authority.admit(job);
      const remaining: Effect[] = ['promotion', 'teams', 'archive'];
      const required: Effect[] = continuation ? remaining : ['draft', 'media', ...remaining];
      requireRouted(isDeepStrictEqual(attempt.keys, [key]) && isDeepStrictEqual([...attempt.effects].sort(), [...required].sort()) &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(attempt.id) && attempt.operator &&
        attempt.sourceSha === authority.sourceSha, 'ROUTED_EXECUTION_SCOPE_INVALID');
      const renewed = await renew(renewal, continuation?.postId);
      const { evidence, result: renewalResult } = renewed;
      const entry: Entry = { setup, manifestDigest: evidence.manifestDigest,
        rowDigest: evidence.rowDigest, ctaDigest: evidence.ctaDigest, teamsCredentialReference };
      const approval = JSON.stringify([entry]);
      requireRouted(attempt.approvalDigest === hash(approval), 'ROUTED_EXECUTION_SCOPE_INVALID');
      const executionSubject = { scope, finalAcceptedIdentity: renewalResult.finalAcceptedIdentity,
        observationDigest: hash(job.observationReceipt.payload), peerDigest: hash(renewal.peerReceipt.payload),
        route: route.decisionDigest, namespace: digest(job.namespace), attempt, webhookSha256,
        continuation: continuation ? hash(continuation.receipt.payload) : null };
      const assertFreshExecution = (expiresAt: number) => {
        const now = authority.now();
        requireRouted(Number.isSafeInteger(now) && Number.isSafeInteger(attempt.validFrom) && Number.isSafeInteger(attempt.expiresAt) &&
          now >= renewalResult.checkedAt && now >= attempt.validFrom && now < attempt.expiresAt &&
          now < expiresAt && now - renewed.providerTime <= 60_000 &&
          [job.observationReceipt, renewal.peerReceipt, ...Object.values(job.receipts)]
            .every(receipt => now < JSON.parse(receipt.payload).expiresAt), 'ROUTED_EXECUTION_STALE');
      };
      const assertExecution = async () => {
        await finalWithdrawalCheck(renewed.refs);
        const checked = await authority.authenticate('handoffExecution', execution, executionSubject);
        assertFreshExecution(checked.expiresAt);
        return checked;
      };
      await assertExecution();
      return withDispatchOwnership({ directory: transports.directory, databaseId: authority.databaseId,
        keys: [key], assertAuthority: assertExecutionThenVoid }, async session => {
        await session.assertOwner();
        const manifest = JSON.parse(evidence.checkpoint.manifest) as Manifest;
        const assertContinuation = async () => {
          if (!continuation) throw new Error('ROUTED_CONTINUATION_REQUIRED');
          await authority.authenticate('handoffContinuation', continuation.receipt, {
            scope, key, manifestDigest: entry.manifestDigest, attemptId: attempt.id,
            checkpointDigest: continuation.snapshotDigest, postId: continuation.postId,
            attachmentId: continuation.attachmentId, remainingEffects: remaining, previousOwnerStopped: true,
            wordpressOperationsSettled: true,
          });
          await session.assertOwner();
        };
        const routeAuthority = authority.routeAuthority(job);
        const dispatchRouting = new RoutePackages(db, policies(structuredClone(job)), intake(structuredClone(job)), {
          mode: routeAuthority.mode,
          async authorize({ setup: candidate, route: candidateRoute, phase, checkpoint }) {
            if (!isDeepStrictEqual(candidate, setup) || !isDeepStrictEqual(candidateRoute, route) ||
                !isDeepStrictEqual(checkpoint, evidence.checkpoint)) return false;
            await session.assertOwner();
            if (phase === 'dispatch' || phase === 'handoff' || phase === 'terminal') return true;
            if (phase === 'reconcile') return continuation !== undefined;
            return required.includes(phase as Effect);
          },
        });
        if (continuation) await assertContinuation();
        const results = await dispatchReadyPair(approval, attempt, {
          db, databaseId: authority.databaseId, sourceSha: authority.sourceSha, now: authority.now,
          routing: dispatchRouting, routedHandoff: true,
          assertRouteOwner: session.assertOwner,
          async verifyAuthority(bytes, supplied, selected, effect) {
            requireRouted(bytes === approval && isDeepStrictEqual(attempt, supplied) &&
              (!selected || selected === key), 'ROUTED_EXECUTION_SCOPE_INVALID');
            if (continuation) await assertContinuation();
            const checked = await assertExecution();
            if (effect) {
              requireRouted(selected === key && required.includes(effect), 'ROUTED_EFFECT_SCOPE_INVALID');
              const subject = { executionDigest: checked.digest, effect };
              const receipt = await effectReceipt(subject);
              await verifyRoutedGraph(setup, job.namespace, evidence.inventory, graph(structuredClone(job)), 'metadata');
              const effectGrant = await authority.authenticate('handoffEffect', receipt, subject);
              const executionGrant = await assertExecution();
              await session.assertLockOwner();
              assertFreshExecution(Math.min(executionGrant.expiresAt, effectGrant.expiresAt));
            } else await session.assertLockOwner();
          },
          producer: journal,
          async bind(bound, guard, site) {
            requireRouted(site && sameSite(site, route.decision.site) && isDeepStrictEqual(bound, entry),
              'ROUTED_EXECUTION_SCOPE_INVALID');
            const graph = createDispatchGraph(entry, transports.dispatchGraph(structuredClone(job)), guard,
              { transferOrigins: job.namespace.downloadOrigins, articleName: manifest.article.name,
                imageName: 'name' in manifest.featured ? manifest.featured.name : undefined });
            const files = await graph.files(setup.ready.id);
            async function artifact(expected: { name: string; sha256: string }) {
              const matches = files.filter(file => file.kind === 'file' && file.name === expected.name);
              requireRouted(matches.length === 1, 'ROUTED_ARTIFACT_MISSING');
              const bytes = await graph.read(matches[0].id, matches[0].size);
              requireRouted(hash(bytes) === expected.sha256, 'ROUTED_ARTIFACT_CHANGED');
              return bytes;
            }
            const canonical = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await artifact(manifest.article));
            const featured = manifest.featured;
            const image = 'name' in featured ? { ...featured, bytes: await artifact(featured) } : undefined;
            const executionGrant = await assertExecution();
            const confirmationExpiry = Math.min(attempt.expiresAt, executionGrant.expiresAt, renewed.providerTime + 60_000,
              ...[job.observationReceipt, renewal.peerReceipt, ...Object.values(job.receipts)]
                .map(receipt => Number(JSON.parse(receipt.payload).expiresAt)));
            return { ...graph, ...createDispatchWordPressTeams(entry, { canonical, image, webhookSha256 },
              transports.dispatchWordPressTeams(structuredClone(job)), guard, site, guard, {
                now: authority.now, expiresAt: confirmationExpiry,
                async assertCurrent() {
                  await session.assertOwner();
                  await assertExecution();
                },
              }) };
          },
          ...(continuation && {
            async recover({ snapshot, snapshotDigest, provider }) {
              await assertContinuation();
              const previous = JSON.parse(snapshot.claim ?? 'null')?.attempt as Attempt | undefined;
              const current = snapshot.job;
              requireRouted(snapshotDigest === continuation.snapshotDigest && previous &&
                previous.id !== attempt.id && Array.isArray(previous.effects) &&
                isDeepStrictEqual([...previous.effects].sort(), ['draft', 'media']) && current &&
                current.wp_post_id === continuation.postId && current.wp_attachment_id === continuation.attachmentId &&
                current.media_status === (continuation.attachmentId ? 'attached' : 'missing') &&
                current.promo_status === 'pending' && current.notification_status === 'pending',
              'ROUTED_CONTINUATION_CHECKPOINT_INVALID');
              const observed = await provider.inspect?.();
              requireRouted(observed?.draft?.postId === continuation.postId &&
                observed.draft.attachmentId === continuation.attachmentId && observed.draft.mediaVerified &&
                !observed.draft.promotionVerified && observed.notification.count === 0 &&
                dispatchRecoverySnapshotDigest(await readDispatchRecoverySnapshot(db, key)) === snapshotDigest,
              'ROUTED_CONTINUATION_READBACK_INVALID');
              return { recoveryAttemptId: attempt.id, observedPostId: continuation.postId,
                ...(continuation.attachmentId !== null && { observedAttachmentId: continuation.attachmentId }),
                remainingEffects: remaining };
            },
            assertRecoveryOwner: assertContinuation,
          }),
        });
        if (results.some(item => item.status === 'rejected' || item.value.outcome === 'held'))
          throw new HeldDispatchResults(results);
        return results;
      }).catch(error => {
        if (error instanceof HeldDispatchResults) return error.results;
        throw error;
      });

      async function assertExecutionThenVoid() { await assertExecution(); }
    };
  }

  const diagnostics = {
    verifyPreparationAdmission,
    qualify(input: RoutedQualification) { return result(async () => ({ evidenceDigest: (await inspect(structuredClone(input))).approvalDigest })); },
    preflight(input: RoutedReadyPreflight) { return result(async () => ({ evidenceDigest: (await final(structuredClone(input))).approvalDigest })); },
    recheckSingleton(input: RoutedReadyPreflight, key: string) { return result(async () => ({ evidenceDigest: (await final(structuredClone(input), key)).approvalDigest })); },
    /** Historical verification authenticates independent acceptance. It has no executable grant. */
    verifyHistorical(receipt: SignedReceipt, subject: {
      key: string; qualificationDigest: string; readyDigest: string; terminalReadbackDigest: string;
    }) {
      return result(async () => ({ evidenceDigest: (await authority.authenticate('historical', structuredClone(receipt), structuredClone(subject))).digest }));
    },
    recordQualification(input: RoutedQualification) {
      return result(async () => {
        const checked = structuredClone(input);
        return recordPass({ phase: 'initialPass', input: checked }, routedPassScope(checked.jobs));
      });
    },
    recordReady(input: RoutedReadyPreflight) {
      return result(async () => {
        const checked = structuredClone(input);
        const scope = routedPassScope(checked.qualification.jobs);
        const initial = await readInitial(scope);
        return recordPass({ phase: 'finalPass', input: checked, initialDigest: initial.digest, initialAcceptedAt: initial.acceptedAt }, scope, initial);
      });
    },
    renewSingleton(input: RoutedSingletonRenewal) {
      return result(async () => (await renew(structuredClone(input))).result);
    },
    execute(): never { throw new Error('ROUTED_PROVIDER_WRITES_DISABLED'); },
  };
  return { diagnostics, handoff };
}
