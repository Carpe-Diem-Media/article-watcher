import { ArticleJobsCorrection } from './article-jobs-metadata';
import { readStandingApproval, readStandingPreparation, type StandingApproval, standingWithdrawn, type StandingActivationAuthority, type StandingApprovalPin } from './standing-approval';
/** Explicit, draft-only composition for a reviewed private operator binding. */
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { AdvertorialContentError, buildArticleHtml, parseAdvertorial } from './article-content';
import { PreparationContentError, ReadyPackageContentError } from './local-article-journey';
import { ImageValidationError, isSupportedArticleFile } from './pipeline-utils';
import { hasProducerOwner, readSupervisedProducerRecord } from './trusted-ready-provider';
import { RawSourceValidationError } from './trusted-ready-graph';
import { parsePromotionCtaLines, SourcePromotionError } from './promo-cta';
import { bindDiscoveryCompanies, discoverRoutedJobs, matchesDiscoveredSource, StandingGrantDenied, type RoutedDiscoverySource, type DiscoveredJob } from './routed-job-discovery';
import { createRoutedPassStore } from './routed-pass-store';
import type { createRoutedWordPressReader } from './routed-wordpress-read';
import { policyIdentity, sha256 } from './routing/canonical';
import { bindingIdentity, type IntakeBinding, type IntakeDependencies, type SourceObservation } from './routing/intake';
import { RoutingPolicies, type PolicyGrant } from './routing/lifecycle';
import { parsePolicy, sameSite } from './routing/policy';
import { resolveFixedSponsor } from './routing/fixed-sponsor';
import { previewRoute } from './routing/preview';
import { RoutePackages, type PackageRoute, type RoutePackageAuthority } from './routing/route-package';
import { PolicyStore } from './routing/store';
import { readStagingReadyRow, StagingPreflightError, verifyRoutedGraph, verifyRoutedReadyPackage } from './staging-preflight';
import { maxSupervisedJobs, ownerDigest, readSupervisedApproval, supervisedBatchMode, type SupervisedApproval, type SupervisedApprovalPin } from './supervised-approval';
import { executeSupervisedHandoff, type SupervisedHandoffInput, type SupervisedHandoffJob,
  type SupervisedHandoffEvidence } from './supervised-handoff';
import { createSupervisedPreparation } from './supervised-preparation';
import type { TrustedReadyGraphTransport } from './trusted-ready-graph';
import { currentStandingGrant, deriveStandingIntake, type StandingCompany } from './standing-intake';
import type { ReadySetup } from './trusted-ready';

type ObservationPhase = 'policy' | 'initial' | 'preparation' | 'preparation-mutation' | 'ready' | 'handoff' | 'draft' |
  'media' | 'promotion' | 'teams' | 'archive';
type PolicyDependencies = ConstructorParameters<typeof RoutingPolicies>[2];
type PolicyAction = 'draft' | 'validate' | 'approve' | 'activate';

export interface SupervisedOperatorBinding {
  approval: SupervisedApprovalPin;
  db: D1Database;
  passDirectory: string;
  producerDirectory: string;
  dispatchDirectory: string;
  readPolicySource(commit: string, path: string): Promise<string>;
  readSource: IntakeDependencies['readSource'];
  readTaxonomy: PolicyDependencies['readTaxonomy'];
  authorizeTaxonomyRead: PolicyDependencies["authorizeTaxonomyRead"];
  graph: SupervisedHandoffInput['graph'];
  discoveryGraph?: RoutedDiscoverySource;
  preparationGraph(job: SupervisedHandoffJob): TrustedReadyGraphTransport;
  dispatchGraph: SupervisedHandoffInput['dispatchGraph'];
  dispatchWordPressTeams: SupervisedHandoffInput['dispatchWordPressTeams'];
  wordpress(job: SupervisedHandoffJob): Pick<ReturnType<typeof createRoutedWordPressReader>, 'inspectDraft'>;
  /** Query current isolation, scanner exclusion and scoped connection permissions. Throw on missing facts. */
  verifyStaging(phase: ObservationPhase, setups: readonly ReadySetup[]): Promise<void>;
  now(): number;
}

function requireScope(value: unknown): asserts value {
  if (!value) throw new Error('SUPERVISED_OPERATOR_SCOPE_INVALID');
}

const jobKey = ({ company, job }: ReadySetup) => preparedArticleKey(company, job);
type QualificationPhase = 'initialPass' | 'finalPass';
type Qualification<T> = { key: string; state: 'qualified'; evidence: T; qualifiedAt: string } |
  { key: string; state: 'held'; reason: string };
type HistoricalQualification = { key: string; state: 'historical'; qualifiedAt: string };

type PendingQualification = { key: string; state: 'pending'; reason: string };

class JobQualificationError extends Error {}
class HandoffGrantDenied extends Error {
  constructor() { super('HANDOFF_GRANT_DENIED'); }
}
class StagePrerequisiteError extends Error {}

const contentError = (error: unknown) => error instanceof AdvertorialContentError ? 'ARTICLE_CONTENT_INVALID' :
  error instanceof ImageValidationError ? 'IMAGE_CONTENT_INVALID' :
  error instanceof SourcePromotionError ? 'CTA_CONTENT_INVALID' :
  error instanceof ReadyPackageContentError ? 'READY_CONTENT_INVALID' :
  error instanceof PreparationContentError ? 'PREPARATION_CONTENT_INVALID' : undefined;
const jobRouteHolds = new Set(['unknown_company', 'unauthorized_intake', 'missing_matching_rule',
  'ambiguous_rules', 'invalid_campaign_evidence']);
const jobPreflightHolds = new Set(['GRAPH_FOLDER_MISSING_OR_COLLISION', 'GRAPH_FOLDER_REVISION_CHANGED',
  'GRAPH_READY_FOLDER_STALE', 'GRAPH_INVENTORY_MISMATCH', 'GRAPH_INVENTORY_CHANGED',
  'GRAPH_FILE_IDENTITY_STALE', 'GRAPH_FILE_DIGEST_MISMATCH', 'GRAPH_CONTENT_SIZE_MISMATCH',
  'READY_FILE_MISSING', 'READY_INVENTORY_MISMATCH', 'READY_CTA_INVALID', 'READY_CTA_MISMATCH',
  'READY_MEDIA_MISMATCH', 'READY_PROVENANCE_MISMATCH', 'READY_EDITORIAL_APPROVAL_MISMATCH']);

function jobContentHold(error: unknown) {
  return contentError(error) ?? (error instanceof RawSourceValidationError ? 'RAW_SOURCE_INVALID' :
    error instanceof ArticleJobsCorrection || error instanceof StandingGrantDenied || error instanceof JobQualificationError || error instanceof StagingPreflightError &&
      error.status === undefined && jobPreflightHolds.has(error.code) ? error.message : undefined);
}

export function validateSupervisedDiscoveryBinding(record: SupervisedApproval, source: RoutedDiscoverySource | undefined) {
  requireScope(record.mode === supervisedBatchMode);
  const [first] = record.jobs;
  return bindDiscoveryCompanies(first.setup.destination.tenant, first.namespace.rootId,
    record.jobs.map(({ setup, namespace }) => ({
      company: setup.company, companyId: namespace.companyId, rawParentId: setup.raw.parent,
    })), source);
}

type AdmittedJob = SupervisedApproval['jobs'][number];
type Attempt = Omit<SupervisedHandoffInput['attempt'], 'operator'>;
type StandingNamespace = Parameters<typeof currentStandingGrant>[1];

export interface OfflineStandingOperatorBinding extends Omit<SupervisedOperatorBinding, 'approval'> {
  authority: Omit<SupervisedApproval, 'mode' | 'jobs'>;
  discoveryGraph: Omit<RoutedDiscoverySource, 'companies'> & {
    companies: readonly (StandingCompany & { readyParentId: string; archiveParentId: string })[];
  };
  target: Pick<ReadySetup['destination'], 'tenant' | 'site' | 'drive'>;
  rootId: string;
  readCandidate(candidate: DiscoveredJob, namespace: StandingNamespace, assertCurrent: () => Promise<void>): Promise<{
    observed: SourceObservation;
    setup: Omit<ReadySetup, 'company' | 'job' | 'raw' | 'ready' | 'originals' | 'editorialRevision'>;
    namespace: AdmittedJob['namespace'];
    campaign?: IntakeBinding['campaign'];
    metadata?: { digest: string; assertCurrent(): Promise<void> };
  }>;
  handoffGrant(setup: ReadySetup, attempt?: Attempt): Promise<Attempt | null>;
}

function guardDiscovery(source: RoutedDiscoverySource, assertCurrent: () => Promise<void>): RoutedDiscoverySource {
  return { ...source, async request(input, init) {
    await assertCurrent();
    return source.request(input, init);
  } };
}

export async function runOfflineStandingOperator(binding: OfflineStandingOperatorBinding) {
  const authority = structuredClone(binding.authority);
  requireScope(authority.policy.site.environment === 'isolated-test' && authority.owner.kind === 'direct' &&
    /^[a-f0-9]{40}$/.test(authority.sourceSha) && authority.databaseId && authority.operator);
  return runStandingOperator(binding, authority, async () => {});
}

export type StandingStagingBinding = Omit<OfflineStandingOperatorBinding,
  'authority' | 'handoffGrant' | 'target' | 'rootId' | 'discoveryGraph'> & {
    discoveryGraph: Omit<RoutedDiscoverySource, 'companies'>;
  };

type Continuation = NonNullable<StandingApproval['continuation']> & { historical: StandingApproval };

type StandingPhase = 'authority' | 'preflight' | 'discovery' | 'policy' | 'admission' |
  'initial-qualification' | 'preparation' | 'ready-qualification' | 'handoff';

export async function runStandingStagingOperator(pin: StandingApprovalPin, provider: StandingStagingBinding,
  reserveJobs: (keys: string[]) => Promise<void>, reportPhase?: (phase: StandingPhase) => void, admissionOnly = false) {
  reportPhase?.('authority');
  const authority = await readStandingApproval(pin);
  const currentApproval = async () => { await readStandingApproval(pin); };
  let continuation: Continuation | undefined;
  if (authority.continuation) {
    const historical = await readStandingPreparation({ ...authority.continuation.preparation, databaseId: authority.databaseId });
    for (const key of ['policy', 'evidence', 'target', 'teams', 'team', 'channel', 'rootId'] as const)
      requireScope(isDeepStrictEqual(historical[key], authority[key]));
    requireScope(isDeepStrictEqual(historical.activationAuthority ?? {
      approvalDigest: authority.continuation.preparation.digest, sourceSha: historical.sourceSha,
      reference: historical.owner.reference, operator: historical.operator,
    }, authority.activationAuthority));
    continuation = { ...authority.continuation, historical };
  }
  requireScope(!admissionOnly || continuation);
  const binding: OfflineStandingOperatorBinding = {
    ...provider, authority, target: authority.target, rootId: authority.rootId,
    discoveryGraph: { ...provider.discoveryGraph, companies: authority.companies },
    async handoffGrant(setup) {
      await currentApproval();
      const company = authority.companies.find(item => item.company === setup.company);
      const grant = company?.handoff;
      const now = Date.now();
      if (!grant || now < grant.validFrom || now >= grant.validUntil ||
          await standingWithdrawn(pin, 'HANDOFF-' + ownerDigest(setup.company))) return null;
      return { id: ownerDigest(JSON.stringify([pin.digest, grant.reference, setup])),
        validFrom: grant.validFrom, expiresAt: grant.validUntil };
    },
  };
  return runStandingOperator(binding, authority, currentApproval, { pin, reserveJobs, activationAuthority: authority.activationAuthority, continuation, reportPhase, admissionOnly });
}

async function runStandingOperator(binding: OfflineStandingOperatorBinding, authority: OfflineStandingOperatorBinding['authority'],
  currentApproval: () => Promise<void>,
  staging?: { pin: StandingApprovalPin; reserveJobs: (keys: string[]) => Promise<void>; activationAuthority?: StandingActivationAuthority; continuation?: Continuation; reportPhase?: (phase: StandingPhase) => void; admissionOnly?: boolean }) {
  const reportPhase = staging?.reportPhase;
  reportPhase?.('preflight');
  const continuation = staging?.continuation;
  const historical = continuation?.historical;
  const issuer = staging ? authority.owner.actor : undefined;
  const now = staging ? Date.now : binding.now;
  const approval = { mode: supervisedBatchMode, path: '', sourceSha: authority.sourceSha,
    databaseId: authority.databaseId, digest: staging?.pin.digest ?? ownerDigest(JSON.stringify(authority)) };
  const runtime = { ...binding, approval, now };
  const jobs: AdmittedJob[] = [];
  const configured = structuredClone(binding.discoveryGraph.companies);
  const companies = bindDiscoveryCompanies(binding.target.tenant, binding.rootId, configured, {
    ...binding.discoveryGraph, companies: undefined,
  });
  const currentConfig = (company: string, scope: StandingNamespace) => {
    const matches = binding.discoveryGraph.companies.filter(item => item.company === company);
    requireScope(matches.length <= 1);
    const item = matches[0];
    return item?.readyParentId === scope.readyParentId && item.archiveParentId === scope.archiveParentId
      ? item : undefined;
  };
  const namespaceFor = (company: typeof configured[number]) => ({
    ...binding.target, rootId: binding.rootId, companyId: company.companyId, rawParentId: company.rawParentId,
    readyParentId: company.readyParentId, archiveParentId: company.archiveParentId,
  });
  const current = new Map<string, { digest: string; namespace: StandingNamespace; rawETag: string; assertMetadataCurrent?: () => Promise<void> }>();
  const intakeCurrent = async (company: string) => {
    await currentApproval();
    return !staging || !await standingWithdrawn(staging.pin, 'INTAKE-' + ownerDigest(company));
  };
  const standing = {
    async authorized(setup: ReadySetup, stage: 'qualification' | 'preparation') {
      if (!await intakeCurrent(setup.company)) return false;
      const pin = current.get(jobKey(setup));
      const grant = pin && await currentStandingGrant(currentConfig(setup.company, pin.namespace), pin.namespace, now(), stage, issuer);
      return !!grant && grant.digest === pin?.digest;
    },
    activationAuthority: staging?.activationAuthority,
    continuation,
    handoffGrant: binding.handoffGrant,
    hasMetadata: (setup: ReadySetup) => !!current.get(jobKey(setup))?.assertMetadataCurrent,
    assertMetadataCurrent: (setup: ReadySetup) => current.get(jobKey(setup))?.assertMetadataCurrent?.(),
    rawETag: (setup: ReadySetup) => current.get(jobKey(setup))?.rawETag,
  };
  const operator = await composeOperator(runtime, { ...authority, mode: supervisedBatchMode, jobs }, currentApproval, standing);
  await currentApproval();
  await binding.verifyStaging('initial', []);
  reportPhase?.('discovery');
  const permitted = [];
  for (const company of companies) {
    const scope = namespaceFor(configured.find(item => item.company === company.company)!);
    if (await intakeCurrent(company.company) && await currentStandingGrant(currentConfig(company.company, scope), scope, now(), 'admission', issuer)) permitted.push(company);
  }
  await currentApproval();
  async function assertIntake(company: string) {
    const config = configured.find(item => item.company === company)!;
    const scope = namespaceFor(config);
    if (!await intakeCurrent(company) ||
        !await currentStandingGrant(currentConfig(company, scope), scope, now(), 'admission', issuer))
      throw new StandingGrantDenied();
  }
  const discovered = await discoverRoutedJobs(binding.target, binding.rootId, permitted,
    guardDiscovery(binding.discoveryGraph, currentApproval), staging ? assertIntake : undefined);
  const scan = continuation?.archiveRecovery ? {
    ...discovered, unboundCompanies: [],
    candidates: discovered.candidates.filter(job => continuation.keys.includes(job.key)),
    held: discovered.held.filter(job => job.key && continuation.keys.includes(job.key)),
  } : discovered;
  await currentApproval();
  if (staging) {
    if (scan.candidates.length > 3 || companies.some(company =>
      scan.candidates.filter(candidate => candidate.company === company.company).length > 2))
      throw new Error('STANDING_TRIAL_JOB_LIMIT_EXCEEDED');
    await currentApproval();
    const keys = scan.candidates.map(candidate => candidate.key);
    if (continuation) requireScope(isDeepStrictEqual([...keys].sort(), [...continuation.keys].sort()));
    await staging.reserveJobs(keys);
  }
  const outcomes: { key: string | null; state: string; reason?: string; company?: string }[] = [];
  for (const item of scan.unboundCompanies) {
    const registered = configured.some(config => config.company === item.name);
    outcomes.push({ key: null, company: item.name, state: registered ? 'pending' : 'held',
      reason: registered ? 'STANDING_GRANT_DENIED' : 'DISCOVERY_UNKNOWN_COMPANY' });
  }
  reportPhase?.('policy');
  if (!(await new PolicyStore(binding.db, authority.policy.site).active())) {
    requireScope(!staging?.activationAuthority);
    await operator.installPolicy();
  }
  const active = await operator.activePolicy();
  reportPhase?.('admission');
  for (const item of scan.held) {
    outcomes.push(item.key ? await operator.holdDiscoveredKey(item.key, item.reason)
      : { key: null, company: item.company, state: 'held', reason: item.reason });
  }
  for (const candidate of scan.candidates.slice(0, maxSupervisedJobs)) {
    const held = await operator.discoveredHold(candidate.key);
    if (held?.state === 'held') {
      outcomes.push(held);
      continue;
    }
    const company = configured.find(item => item.company === candidate.company)!;
    const scope = namespaceFor(company);
    const grant = await currentStandingGrant(currentConfig(company.company, scope), scope, now(), 'admission', issuer);
    if (!grant || !await intakeCurrent(company.company)) {
      outcomes.push({ key: candidate.key, state: 'pending', reason: 'STANDING_GRANT_DENIED' });
      continue;
    }
    let read;
    try {
      const assertCurrent = staging ? () => assertIntake(candidate.company) : currentApproval;
      await assertCurrent();
      read = await binding.readCandidate(candidate, scope, assertCurrent);
      await assertCurrent();
    } catch (error) {
      if (error instanceof StandingGrantDenied) {
        outcomes.push({ key: candidate.key, state: 'pending', reason: error.message });
        continue;
      }
      const reason = jobContentHold(error);
      if (!reason) throw error;
      outcomes.push(await operator.holdDiscoveredKey(candidate.key, reason));
      continue;
    }
    const { observed, setup: template, namespace, campaign } = read;
    const config = currentConfig(company.company, scope);
    const checked = await currentStandingGrant(config, scope, now(), 'qualification', issuer);
    if (checked?.digest !== grant.digest) {
      outcomes.push({ key: candidate.key, state: 'pending', reason: 'STANDING_GRANT_DENIED' });
      continue;
    }
    const currentDerived = await deriveStandingIntake(config, scope, now(), candidate,
      observed, active.version.digest, authority.policy.site, campaign, issuer);
    const priorCompany = historical?.companies.find(item => item.company === candidate.company);
    const derived = historical ? await deriveStandingIntake(priorCompany, scope,
      priorCompany?.standingGrant?.payload.validFrom ?? 0, candidate, observed, active.version.digest,
      authority.policy.site, campaign, historical.owner.actor) : currentDerived;
    const destination = template.destination;
    if (!currentDerived || !derived || !isDeepStrictEqual(currentDerived.featured, derived.featured) || staging &&
        !isDeepStrictEqual(namespace.downloadOrigins, ('downloadOrigins' in company ? company.downloadOrigins : undefined)) || destination.team !== grant.payload.destinations.team ||
        destination.channel !== grant.payload.destinations.channel ||
        destination.wpOrigin !== authority.policy.site.origin || destination.wpEndpoint !== authority.policy.site.endpoint ||
        destination.databaseFingerprint !== authority.policy.site.databaseFingerprint ||
        destination.uploadsFingerprint !== authority.policy.site.uploadsFingerprint ||
        destination.tenant !== scope.tenant || destination.site !== scope.site || destination.drive !== scope.drive ||
        destination.archiveParent !== scope.archiveParentId ||
        namespace.rootId !== scope.rootId || namespace.companyId !== scope.companyId ||
        namespace.lanes['00-raw-unedited'] !== scope.rawParentId ||
        namespace.lanes['01-ready-for-wp'] !== scope.readyParentId ||
        namespace.lanes['02-drafts-created'] !== scope.archiveParentId) {
      outcomes.push(await operator.holdDiscoveredKey(candidate.key, 'STANDING_INTAKE_DENIED'));
      continue;
    }
    const { binding: source, featured } = derived;
    if (read.metadata)
      source.authorityRevision = await sha256(JSON.stringify([source.authorityRevision, read.metadata.digest]));
    const originals = source.originals.map(file => {
      const discovered = candidate.originals.find(item => item.id === file.id)!;
      return { ...file, name: discovered.name, size: discovered.size };
    }).sort((a, b) => Number(b.id === observed.submission.article.id) - Number(a.id === observed.submission.article.id));
    source.originals = originals.map(({ id, parent, etag, sha256 }) => ({ id, parent, etag, sha256 }));
    const match = resolveFixedSponsor(active.policy, source.company, source.campaign?.id);
    const category = match.kind === 'hold' ? undefined : active.policy.categories.find(item => item.key === match.rule.categoryKey);
    if (!category) {
      outcomes.push(await operator.holdDiscoveredKey(candidate.key, match.kind === 'hold' ? match.code : 'missing_matching_rule'));
      continue;
    }
    const setup: ReadySetup = {
      ...template, admissionMode: 'route-aware-v2', operator: authority.operator, databaseId: authority.databaseId,
      sourceSha: authority.sourceSha, company: source.company, job: source.job, raw: source.location.raw,
      ready: source.location.ready, originals, editorialRevision: source.sourceRevision,
      featured,
      ...(observed.submission.plannedPublishAt === undefined ? {} : { plannedPublishAt: observed.submission.plannedPublishAt }),
      destination: { ...destination, category: category.termId },
    };
    if (historical) {
      setup.sourceSha = historical.sourceSha;
      setup.operator = historical.operator;
      if (template.editor === authority.operator) setup.editor = historical.operator;
      if (template.decision === authority.owner.reference) setup.decision = historical.owner.reference;
      if (template.evaluatedAt === (authority as StandingApproval).validFrom) setup.evaluatedAt = historical.validFrom;
      if (setup.inputs.cta?.authority === authority.owner.reference)
        setup.inputs = { ...setup.inputs, cta: { ...setup.inputs.cta, authority: historical.owner.reference } };
    }
    const latest = await currentStandingGrant(currentConfig(company.company, scope), scope, now(), 'qualification', issuer);
    if (latest?.digest !== grant.digest) {
      outcomes.push({ key: candidate.key, state: 'pending', reason: 'STANDING_GRANT_DENIED' });
      continue;
    }
    current.set(candidate.key, { digest: grant.digest, namespace: scope, rawETag: candidate.folder.etag, assertMetadataCurrent: read.metadata?.assertCurrent });
    jobs.push({ setup, namespace, intake: source });
  }
  if (continuation) {
    requireScope(jobs.length === continuation.keys.length && !outcomes.some(item => item.key !== null));
    reportPhase?.('ready-qualification');
    const selected = [];
    for (const { setup } of jobs) {
      const attempt = await binding.handoffGrant(setup);
      requireScope(attempt);
      const [verification] = await operator.handoff(setup.company, setup.job, attempt, true);
      if (verification?.status === 'rejected') throw verification.reason;
      requireScope(!verification || verification.value.outcome === 'archived');
      selected.push({ setup, attempt });
    }
    if (staging?.admissionOnly) return selected.map(({ setup }) => ({ key: jobKey(setup), state: 'verified' }));
    reportPhase?.('handoff');
    for (const { setup, attempt } of selected) {
      const [result] = await operator.handoff(setup.company, setup.job, attempt);
      if (result.status === 'rejected') throw result.reason;
      outcomes.push({ key: jobKey(setup), state: result.value.outcome === 'archived' ? 'awaiting_editor' : 'held',
        reason: result.value.outcome });
    }
    return outcomes;
  }
  reportPhase?.('initial-qualification');
  const initial = await operator.qualifyInitial();
  reportPhase?.('preparation');
  const initialHolds = new Set<string>();
  for (const [index, job] of jobs.entries()) {
    const { setup } = job;
    const result = initial[index];
    const key = jobKey(setup);
    if (result.state !== 'qualified' || !await standing.authorized(setup, 'preparation')) {
      initialHolds.add(key);
      outcomes.push(result.state !== 'qualified' ? result : { key, state: 'pending', reason: 'STANDING_GRANT_DENIED' });
      continue;
    }
    try {
      const row = await readStagingReadyRow(binding.db, key);
      if (!row || row.state === 'received' || row.state === 'awaiting_review')
        await operator.prepare(setup.company, setup.job);
    } catch (error) {
      const reason = jobContentHold(error);
      if (!reason) throw error;
      initialHolds.add(key);
      outcomes.push({ key, state: 'held', reason });
    }
  }
  reportPhase?.('ready-qualification');
  const ready = await operator.qualifyReady();
  reportPhase?.('handoff');
  for (const [index, { setup }] of jobs.entries()) {
    if (initialHolds.has(jobKey(setup))) continue;
    const result = ready[index];
    if (result.state !== 'qualified' && result.state !== 'historical') {
      outcomes.push(result);
      continue;
    }
    const attempt = await binding.handoffGrant(setup);
    if (!attempt) {
      outcomes.push({ key: result.key, state: 'pending', reason: 'HANDOFF_GRANT_DENIED' });
      continue;
    }
    try {
      const [handoff] = await operator.handoff(setup.company, setup.job, attempt);
      if (handoff.status === 'rejected') throw handoff.reason;
      outcomes.push({ key: result.key, state: handoff.value.outcome === 'archived' ? 'awaiting_editor' : 'held',
        reason: handoff.value.outcome });
    } catch (error) {
      // The WordPress adapter preserves pre-mutation guard denials as the cause of a review error.
      const denial = error instanceof Error && error.cause instanceof HandoffGrantDenied ? error.cause : error;
      if (!(denial instanceof StandingGrantDenied || denial instanceof HandoffGrantDenied)) throw error;
      outcomes.push({ key: result.key, state: 'held', reason: denial.message });
    }
  }
  return outcomes;
}

export async function createSupervisedOperator(binding: SupervisedOperatorBinding) {
  const approval = { ...binding.approval };
  const operator = await composeOperator({ ...binding, approval }, await readSupervisedApproval(approval),
    async () => { await readSupervisedApproval(approval); });
  const { activePolicy: _activePolicy, holdDiscoveredKey: _hold, discoveredHold: _readHold, ...supervised } = operator;
  return supervised;
}

async function composeOperator(binding: SupervisedOperatorBinding, record: SupervisedApproval,
  currentApproval: () => Promise<void>, standing?: {
    authorized(setup: ReadySetup, stage: 'qualification' | 'preparation'): Promise<boolean>;
    activationAuthority?: StandingActivationAuthority;
    continuation?: Continuation;
    handoffGrant: OfflineStandingOperatorBinding['handoffGrant'];
    rawETag(setup: ReadySetup): string | undefined;
    hasMetadata?(setup: ReadySetup): boolean;
    assertMetadataCurrent?(setup: ReadySetup): Promise<void> | undefined;
  }) {
  const { approval, db } = binding;
  const { jobs, policy, owner, teams, operator } = record;
  const batch = approval.mode === supervisedBatchMode;
  const historical = standing?.continuation?.historical;
  const preparationDigest = standing?.continuation?.preparation.digest ?? approval.digest;
  const preparationOwner = historical?.owner ?? owner;
  const provenance = { kind: 'owner-authorized-machine-release' as const,
    ownerActor: preparationOwner.actor, approvalReference: preparationOwner.reference, approvalDigest: preparationDigest };
  const { site, commit, path, sourceDigest, revision, digest } = policy;
  const review = { commit, path, sourceDigest };
  const scope = { siteKey: site.siteKey, environment: site.environment };
  const store = new PolicyStore(db, scope);
  const passes = createRoutedPassStore(binding.passDirectory);
  const slot = ownerDigest(JSON.stringify([approval.mode, approval.digest, approval.sourceSha, approval.databaseId]));

  const actions: PolicyAction[] = ['draft', 'validate', 'approve', 'activate'];
  const grant = (action: PolicyAction): PolicyGrant => ({ action, actor: operator, reference: owner.reference,
    operationId: ownerDigest(JSON.stringify([slot, action])), scope, revision, digest });
  const bound = (request: Parameters<PolicyDependencies['authorize']>[0]) =>
    actions.includes(request.grant.action as PolicyAction) &&
    isDeepStrictEqual(request.grant, grant(request.grant.action as PolicyAction)) &&
    isDeepStrictEqual(request.review, review) &&
    (request.grant.action === 'activate' ? request.expected === null : request.expected === undefined);

  async function observe(phase: ObservationPhase, setup?: ReadySetup) {
    const stage = phase.startsWith('preparation') ? 'preparation' : 'qualification';
    const assertCurrent = async () => {
      await currentApproval();
      if (standing && setup && !await standing.authorized(setup, stage)) throw new StandingGrantDenied();
    };
    await assertCurrent();
    // Standing batches verify the shared connection here and check each scope at its job boundary.
    const scopes = setup ? [setup] : standing ? [] : jobs.map(job => job.setup);
    await binding.verifyStaging(phase, structuredClone(scopes));
    await assertCurrent();
  }
  const policies = new RoutingPolicies(store, site, {
    readTaxonomy: { async read(request) {
      await currentApproval();
      return binding.readTaxonomy.read(request);
    } },
    propagateDependencyErrors: batch,
    async authorizeTaxonomyRead(read) {
      await currentApproval();
      return sameSite(read.site, site) && await binding.authorizeTaxonomyRead(read);
    },
    async authorize(request) {
      await currentApproval();
      return bound(request);
    },
    async authorizeActivation({ activation, approval: policyApproval }) {
      await currentApproval();
      if (activation.grant.action !== 'activate' || policyApproval.grant.action !== 'approve') return false;
      const prior = standing?.activationAuthority;
      if (!prior) return bound(activation) && bound(policyApproval);
      const priorSlot = ownerDigest(JSON.stringify([approval.mode, prior.approvalDigest, prior.sourceSha, approval.databaseId]));
      const matchesPrior = (request: typeof activation, action: 'activate' | 'approve') =>
        isDeepStrictEqual(request.grant, { ...grant(action), actor: prior.operator, reference: prior.reference,
          operationId: ownerDigest(JSON.stringify([priorSlot, action])) }) &&
        isDeepStrictEqual(request.review, review) &&
        (action === 'activate' ? request.expected === null : request.expected === undefined);
      // The prior authority only authenticates the durable activation already in force.
      return matchesPrior(activation, 'activate') && matchesPrior(policyApproval, 'approve') &&
        (await store.active())?.fence === activation.grant.operationId;
    },
  });
  async function assertActive() {
    const active = await policies.readActive();
    requireScope(active && active.version.revision === revision && active.version.digest === digest &&
      active.version.commit === commit && active.version.path === path && active.version.sourceDigest === sourceDigest);
    return active;
  }
  const intake: IntakeDependencies = {
    propagateDependencyErrors: batch,
    async lookup(company, job) {
      await currentApproval();
      const selected = jobs.find(({ setup }) => setup.company === company && setup.job === job);
      if (selected && standing && !await standing.authorized(selected.setup, 'qualification'))
        return { kind: 'unauthorized_intake' };
      if (selected) return { kind: 'approved', binding: structuredClone(selected.intake) };
      if (!batch) return { kind: 'unauthorized_intake' };
      const active = await policies.readActive();
      const registered = active?.policy.fixedSponsorRules.some(rule => rule.company === company);
      return { kind: registered ? 'unauthorized_intake' : 'unknown_company' };
    },
    async readSource(value) {
      await currentApproval();
      const job = jobs.find(job => isDeepStrictEqual(job.intake, value));
      requireScope(job);
      if (standing && !await standing.authorized(job.setup, 'qualification')) throw new StandingGrantDenied();
      const source = await binding.readSource(value);
      await currentApproval();
      if (standing && !await standing.authorized(job.setup, 'qualification')) throw new StandingGrantDenied();
      return standing ? { ...source, submission: { ...source.submission, featured: job.setup.featured,
        ...(standing.hasMetadata?.(job.setup) && { plannedPublishAt: job.setup.plannedPublishAt }),
      } } : source;
    },
  };

  async function approvedJob(company: string, job: string) {
    const selectedForStanding = standing && jobs.find(candidate => candidate.setup.company === company && candidate.setup.job === job);
    if (selectedForStanding && !await standing.authorized(selectedForStanding.setup, 'qualification')) throw new StandingGrantDenied();
    const result = await intake.lookup(company, job);
    if (result.kind !== 'approved') throw new Error(result.kind === 'unknown_company'
      ? 'SUPERVISED_UNKNOWN_COMPANY' : 'SUPERVISED_UNAUTHORIZED_INTAKE');
    const selected = jobs.find(candidate => isDeepStrictEqual(candidate.intake, result.binding));
    requireScope(selected);
    return selected;
  }

  function authorization(job: SupervisedHandoffJob): RoutePackageAuthority {
    return {
      machineReleaseProvenance: provenance,
      async mode(setup) {
        await currentApproval();
        return isDeepStrictEqual(setup, job.setup) ? 'route-aware-v2' : null;
      },
      async authorize(request) {
        await assertActive();
        return request.phase !== 'reconcile' && isDeepStrictEqual(request.setup, job.setup) &&
          isDeepStrictEqual(request.route, job.route);
      },
    };
  }
  const packages = (job: SupervisedHandoffJob) => new RoutePackages(db, policies, intake, authorization(job));

  const qualificationSlot = historical
    ? ownerDigest(JSON.stringify([approval.mode, preparationDigest, historical.sourceSha, approval.databaseId])) : slot;
  const jobSlot = (key: string) => ownerDigest(JSON.stringify([qualificationSlot, key]));
  async function readEvidence<T>(phase: QualificationPhase | 'discoveryHold', evidenceSlot: string): Promise<T | undefined> {
    await currentApproval();
    const value = await passes.readStaged(evidenceSlot, phase) as { bytes?: string; digest?: string } | undefined;
    if (!value) return;
    requireScope(typeof value.bytes === 'string' && ownerDigest(value.bytes) === value.digest);
    return JSON.parse(value.bytes) as T;
  }
  async function load<T>(phase: QualificationPhase, key: string) {
    if (phase === 'initialPass' && batch) {
      const hold = await readEvidence<Extract<Qualification<T>, { state: 'held' }>>('discoveryHold', jobSlot(key));
      if (hold) {
        requireScope(hold.key === key && hold.state === 'held');
        return hold;
      }
    }
    const outcome = await readEvidence<Qualification<T>>(phase, jobSlot(key));
    if (!outcome) return;
    requireScope(outcome.key === key && (outcome.state === 'qualified' || outcome.state === 'held'));
    return outcome;
  }
  async function qualify<T>(phase: QualificationPhase, setup: ReadySetup, work: () => Promise<T>, historicalOnReplay = phase === 'finalPass') {
    const observationPhase = phase === 'initialPass' ? 'initial' : 'ready';
    const key = jobKey(setup);
    async function observeQualification() {
      try {
        await observe(observationPhase, setup);
        return true;
      } catch (error) {
        if (error instanceof StandingGrantDenied) return false;
        throw error;
      }
    }
    if (!await observeQualification()) return { key, state: 'pending' as const, reason: 'STANDING_GRANT_DENIED' };
    await assertActive();
    if (standing && !await standing.authorized(setup, 'qualification'))
      return { key, state: 'pending' as const, reason: 'STANDING_GRANT_DENIED' };
    const prior = await load<T>(phase, key);
    if (standing && prior?.state === 'qualified' && phase === 'initialPass') {
      const admitted = jobs.find(job => jobKey(job.setup) === key)!;
      const route = prior.evidence as PackageRoute;
      if (route.intakeAuthorityDigest !== await sha256(bindingIdentity(admitted.intake)))
        return holdDiscoveredKey(key, 'STANDING_ADMISSION_CHANGED');
    }
    if (prior) return historicalOnReplay && prior.state === 'qualified'
      ? { key, state: 'historical' as const, qualifiedAt: prior.qualifiedAt } : prior;
    let outcome: Qualification<T> | PendingQualification;
    try {
      outcome = { key, state: 'qualified', evidence: await work(), qualifiedAt: new Date(binding.now()).toISOString() };
    } catch (error) {
      if (error instanceof StagePrerequisiteError) {
        outcome = { key, state: 'pending', reason: error.message };
      } else {
        const reason = jobContentHold(error);
        if (!reason) throw error;
        outcome = { key, state: 'held', reason };
      }
    }
    if (!await observeQualification()) return { key, state: 'pending' as const, reason: 'STANDING_GRANT_DENIED' };
    await assertActive();
    if (outcome.state === 'pending') return outcome;
    if (standing && !await standing.authorized(setup, 'qualification'))
      return { key, state: 'pending' as const, reason: 'STANDING_GRANT_DENIED' };
    await saveEvidence(jobSlot(key), phase, outcome);
    return outcome;
  }
  async function saveEvidence(evidenceSlot: string, phase: QualificationPhase | 'discoveryHold', outcome: unknown) {
    const bytes = JSON.stringify(outcome);
    const envelope = { bytes, digest: ownerDigest(bytes) };
    requireScope(await passes.create(evidenceSlot, phase, envelope) ||
      isDeepStrictEqual(await passes.readStaged(evidenceSlot, phase), envelope));
  }
  async function holdDiscoveredJob(setup: ReadySetup, reason: string) {
    const outcome = await qualify('initialPass', setup, async () => { throw new JobQualificationError(reason); });
    if (outcome.state === 'held') return outcome;
    // Preserve an immutable earlier PASS while blocking further use of that approval.
    requireScope(outcome.state === 'qualified');
    await observe('initial', setup);
    await assertActive();
    const key = jobKey(setup);
    return holdDiscoveredKey(key, reason);
  }
  async function holdDiscoveredKey(key: string, reason: string) {
    if (historical) throw new Error('CONTINUATION_SOURCE_CHANGED');
    const prior = await load('initialPass', key);
    if (prior?.state === 'held') return prior;
    const hold = { key, state: 'held' as const, reason };
    await saveEvidence(jobSlot(key), 'discoveryHold', hold);
    return hold;
  }
  async function routeFor(setup: ReadySetup): Promise<SupervisedHandoffJob | undefined> {
    const job = jobs.find(candidate => isDeepStrictEqual(candidate.setup, setup));
    requireScope(job);
    if (!batch) {
      const routes = await readEvidence<PackageRoute[]>('initialPass', slot);
      requireScope(Array.isArray(routes) && routes.length === jobs.length);
      return { setup, namespace: job.namespace, route: routes[jobs.indexOf(job)] };
    }
    const outcome = await load<PackageRoute>('initialPass', jobKey(setup));
    if (outcome?.state !== 'qualified') return;
    const route = outcome.evidence;
    if (standing && route.intakeAuthorityDigest !== await sha256(bindingIdentity(job.intake))) {
      if (historical) throw new Error('CONTINUATION_SOURCE_CHANGED');
      return;
    }
    requireScope(route.decision.company === setup.company && route.decision.job === setup.job &&
      route.decision.sourceRevision === setup.editorialRevision && route.decision.policy.digest === digest &&
      route.decision.child.termId === setup.destination.category);
    return { setup, namespace: job.namespace, route };
  }
  function preparation(job: SupervisedHandoffJob) {
    return createSupervisedPreparation({ job, db, policies, intake, producerDirectory: binding.producerDirectory,
      graph: binding.graph(structuredClone(job)), transport: binding.preparationGraph(structuredClone(job)),
      approvalReference: owner.reference, approvalDigest: approval.digest, ownerActor: owner.actor,
      expectedRawETag: standing?.rawETag(job.setup),
      verifyMutationStaging: () => observe('preparation-mutation', job.setup),
      async assertCurrent() {
        await currentApproval();
        await assertActive();
        if (standing && !await standing.authorized(job.setup, 'preparation')) throw new StandingGrantDenied();
        await standing?.assertMetadataCurrent?.(job.setup);
        requireScope(isDeepStrictEqual(job, await routeFor(job.setup)));
      },
    });
  }

  async function readCheckpoint(job: SupervisedHandoffJob) {
    if (!historical) return preparation(job).read();
    await currentApproval();
    requireScope(!await hasProducerOwner(binding.producerDirectory, job.setup));
    const record = await readSupervisedProducerRecord(binding.producerDirectory, job.setup, provenance);
    await currentApproval();
    return record?.checkpoint ?? null;
  }

  async function checkReady(job: SupervisedHandoffJob, accepted?: SupervisedHandoffEvidence, recoveryPostId?: number) {
    const { setup, namespace, route } = job;
    const key = jobKey(setup);
    if (batch && await hasProducerOwner(binding.producerDirectory, setup))
      throw new StagePrerequisiteError('PRODUCER_NOT_RELEASED');
    const row = await readStagingReadyRow(db, key);
    if (batch && (row?.state !== 'ready' || await hasProducerOwner(binding.producerDirectory, setup)))
      throw new StagePrerequisiteError('JOB_NOT_READY');
    await standing?.assertMetadataCurrent?.(setup);
    const checkpoint = await readCheckpoint(job);
    requireScope(checkpoint && row?.state === 'ready');
    const manifest = JSON.parse(checkpoint.manifest);
    const manifestDigest = ownerDigest(checkpoint.manifest);
    const rowDigest = ownerDigest(JSON.stringify(row));
    const parsedCta = setup.inputs.cta && parseAdvertorialCta(setup.inputs.cta.lines);
    if (batch && !parsedCta) throw new JobQualificationError('SETUP_CTA_INVALID');
    requireScope(parsedCta);
    const prepared = new Map<string, string>([
      [manifest.article.name, manifest.article.sha256], [manifest.report.name, manifest.report.sha256],
      ['manifest.json', manifestDigest], ['READY', ownerDigest(manifestDigest)],
    ]);
    if (manifest.featured.name) prepared.set(manifest.featured.name, manifest.featured.sha256);
    const snapshot = await verifyRoutedGraph(setup, namespace, accepted?.inventory ?? null, binding.graph(job),
      'full', accepted ? undefined : prepared, standing?.rawETag(setup));
    const inventory = accepted?.inventory ?? snapshot.inventory;
    requireScope(inventory);
    const evidence = { checkpoint, manifestDigest, rowDigest, ctaDigest: parsedCta,
      contractDigest: manifest.contractDigest, inventory };
    requireScope(!accepted || isDeepStrictEqual(accepted, evidence));
    const { article } = await verifyRoutedReadyPackage(setup, evidence, row, checkpoint, route, snapshot, provenance);
    const parsed = parseAdvertorial(article.text);
    const observed = await binding.wordpress(job).inspectDraft({
      site, packageKey: key, manifestDigest, categoryIds: [route.decision.child.termId], title: parsed.headline,
      excerpt: parsed.summary, content: buildArticleHtml(parsed), focusKeyword: setup.reviewedEditorial?.seo.focusKeyword ?? parsed.seoKeywords[0] ?? parsed.headline,
      ...(setup.reviewedEditorial && { seoTitle: setup.reviewedEditorial.seo.title }),
      description: setup.reviewedEditorial?.seo.description ?? parsed.summary,
    });
    requireScope(sameSite(observed.site, site) && observed.complete);
    if (recoveryPostId !== undefined) {
      requireScope(observed.matches.length === 1 && observed.matches[0].postId === recoveryPostId);
    } else {
      if (batch && observed.matches.length) throw new JobQualificationError('WORDPRESS_JOB_COLLISION');
      requireScope(observed.matches.length === 0);
    }
    await packages(job).qualify(setup, route, namespace, checkpoint);
    requireScope(isDeepStrictEqual(await readStagingReadyRow(db, key), row) &&
      isDeepStrictEqual(await readCheckpoint(job), checkpoint));
    return evidence;
  }

  async function initialRoute({ setup, intake: source, namespace }: SupervisedApproval['jobs'][number]) {
    await standing?.assertMetadataCurrent?.(setup);
    requireScope(await readStagingReadyRow(db, jobKey(setup)) === null);
    const preview = await previewRoute({ company: source.company, job: source.job, sourceRevision: source.sourceRevision },
      policies, intake);
    if (batch && preview.kind === 'hold' && jobRouteHolds.has(preview.code))
      throw new JobQualificationError(preview.code.toUpperCase());
    requireScope(preview.kind === 'resolved' && preview.decision.policy.digest === digest);
    if (batch && preview.decision.child.termId !== setup.destination.category)
      throw new JobQualificationError('JOB_CATEGORY_MISMATCH');
    if (batch) {
      const cta = setup.inputs.cta && parsePromotionCtaLines(setup.inputs.cta.lines);
      if (cta?.kind !== 'structured') throw new JobQualificationError('SETUP_CTA_INVALID');
      if (cta.value.image === 'featured' && !('sourceId' in setup.featured))
        throw new JobQualificationError('CTA_FEATURED_MEDIA_REQUIRED');
    }
    requireScope(preview.decision.child.termId === setup.destination.category);
    const { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest } = preview;
    const route = { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest };
    await verifyRoutedGraph(setup, namespace, null, binding.graph({ setup, namespace, route }),
      'full', undefined, standing?.rawETag(setup));
    await packages({ setup, namespace, route }).qualify(setup, route, namespace);
    return route;
  }

  return {
    activePolicy: assertActive,
    holdDiscoveredKey,
    discoveredHold: (key: string) => load('initialPass', key),
    async discoverAndQualify() {
      requireScope(batch);
      const source = binding.discoveryGraph;
      const companies = validateSupervisedDiscoveryBinding(record, source);
      requireScope(source);
      await observe('initial');
      await assertActive();
      const guardedSource = guardDiscovery(source, currentApproval);
      const scan = await discoverRoutedJobs(jobs[0].setup.destination, jobs[0].namespace.rootId, companies, guardedSource);
      await observe('initial');
      const active = await assertActive();
      const registered = new Set(active.policy.fixedSponsorRules.map(rule => rule.company));
      const approved = new Map(jobs.map(job => [jobKey(job.setup), job]));
      const outcomes = [];
      for (const item of scan.held) {
        const job = item.key ? approved.get(item.key) : undefined;
        outcomes.push(job ? { ...item, ...await holdDiscoveredJob(job.setup, item.reason) } :
          { ...item, state: 'held' as const });
      }
      const evaluated = [];
      for (const candidate of scan.candidates) {
        const job = approved.get(candidate.key);
        if (!job) {
          evaluated.push(!registered.has(candidate.company)
            ? { ...candidate, state: 'held' as const, reason: 'DISCOVERY_COMPANY_NOT_IN_ACTIVE_POLICY' }
            : { ...candidate, state: 'awaiting_approval' as const });
          continue;
        }
        if (!matchesDiscoveredSource(candidate, job.setup)) {
          evaluated.push({ ...candidate, ...await holdDiscoveredJob(job.setup, 'DISCOVERY_APPROVED_SOURCE_MISMATCH') });
          continue;
        }
        const { featured } = job.setup;
        const article = candidate.originals.find(file => file.id === job.setup.originals[0]?.id);
        if (!featured || !article || !isSupportedArticleFile(article.name) ||
            ('sourceId' in featured ? !candidate.originals.some(file => file.id !== article.id && file.id === featured.sourceId) :
              typeof featured.waiver !== 'string' || !featured.waiver.trim())) {
          evaluated.push({ ...candidate, ...await holdDiscoveredJob(job.setup, 'DISCOVERY_APPROVED_MEDIA_INVALID') });
          continue;
        }
        const matched = { ...candidate, approvedSourceRevision: job.intake.sourceRevision,
          approvedArticleId: job.setup.originals[0]?.id, approvedFeatured: job.setup.featured };
        const outcome = await qualify('initialPass', job.setup, () => initialRoute(job), true);
        if (outcome.state === 'qualified') {
          evaluated.push({ ...matched, state: 'qualified' as const, qualifiedAt: outcome.qualifiedAt,
            category: outcome.evidence.decision.child.termId, parent: outcome.evidence.decision.child.parentId });
        } else if (outcome.state === 'historical') {
          evaluated.push({ ...matched, state: 'approved_match' as const, historicalQualificationAt: outcome.qualifiedAt });
        } else {
          evaluated.push({ ...matched, state: outcome.state, reason: outcome.reason });
        }
      }
      await observe('initial');
      await assertActive();
      const matchedKeys = new Set([...outcomes, ...evaluated].map(item => item.key));
      const missing = [];
      for (const { setup } of jobs) {
        if (!matchedKeys.has(jobKey(setup))) missing.push({ company: setup.company, job: setup.job,
          ...await holdDiscoveredJob(setup, 'DISCOVERY_APPROVED_JOB_NOT_FOUND'), observed: false as const });
      }
      return { unboundCompanies: scan.unboundCompanies.map(company => ({
        ...company, state: 'held' as const, reason: registered.has(company.name.toLowerCase())
          ? 'DISCOVERY_COMPANY_NAMESPACE_UNBOUND' : 'DISCOVERY_UNKNOWN_COMPANY',
      })), jobs: [...evaluated, ...outcomes, ...missing] };
    },
    async installPolicy() {
      await observe('policy');
      const yaml = await binding.readPolicySource(commit, path);
      const parsed = parsePolicy(yaml, site);
      requireScope(ownerDigest(yaml) === sourceDigest && parsed.revision === revision &&
        (await policyIdentity(parsed)).digest === digest);
      if (!batch) requireScope(parsed.fixedSponsorRules.length === jobs.length &&
        jobs.every(({ setup }) => parsed.fixedSponsorRules.some(rule => rule.company === setup.company &&
          parsed.categories.some(category => category.key === rule.categoryKey && category.termId === setup.destination.category))));
      await policies.createDraft(yaml, { commit, path }, grant('draft'));
      await policies.validate(grant('validate'));
      await policies.approve(grant('approve'));
      await policies.activate(grant('activate'), null);
      await assertActive();
    },
    async qualifyInitial() {
      await observe('initial');
      await assertActive();
      if (!batch) {
        const routes: PackageRoute[] = [];
        for (const job of jobs) routes.push(await initialRoute(job));
        await saveEvidence(slot, 'initialPass', routes);
        return [];
      }
      const outcomes = [];
      for (const job of jobs) outcomes.push(await qualify('initialPass', job.setup, () => initialRoute(job)));
      return outcomes;
    },
    async prepare(company: string, jobId: string) {
      const approved = await approvedJob(company, jobId);
      const job = await routeFor(approved.setup);
      requireScope(job);
      await observe('preparation', job.setup);
      const prior = batch ? await load<SupervisedHandoffEvidence>('finalPass', jobKey(job.setup)) : undefined;
      if (prior?.state === 'held') throw new JobQualificationError(prior.reason);
      try {
        return await preparation(job).prepare();
      } catch (error) {
        const reason = standing ? jobContentHold(error) : batch && contentError(error);
        if (!reason) throw error;
        await qualify('finalPass', job.setup, async () => { throw new JobQualificationError(reason); });
        throw error;
      }
    },
    async qualifyReady() {
      await observe('ready');
      await assertActive();
      if (!batch) {
        const evidence: SupervisedHandoffEvidence[] = [];
        for (const { setup } of jobs) {
          const job = await routeFor(setup);
          requireScope(job);
          await observe('ready', setup);
          evidence.push(await checkReady(job));
        }
        await saveEvidence(slot, 'finalPass', evidence);
        return [];
      }
      const outcomes: (Qualification<SupervisedHandoffEvidence> | HistoricalQualification | PendingQualification)[] = [];
      for (const { setup } of jobs) {
        const initial = await load<PackageRoute>('initialPass', jobKey(setup));
        if (initial?.state === 'held') {
          outcomes.push(initial);
          continue;
        }
        const job = await routeFor(setup);
        outcomes.push(await qualify('finalPass', setup, async () => {
          if (!job) throw new StagePrerequisiteError('INITIAL_QUALIFICATION_REQUIRED');
          return checkReady(job);
        }));
      }
      return outcomes;
    },
    async handoff(company: string, jobId: string, attempt: Omit<SupervisedHandoffInput['attempt'], 'operator'>, admissionOnly = false) {
      const approved = await approvedJob(company, jobId);
      const job = await routeFor(approved.setup);
      requireScope(job);
      const key = jobKey(job.setup);
      if (!batch) {
        const evidence = await readEvidence<SupervisedHandoffEvidence[]>('finalPass', slot);
        requireScope(Array.isArray(evidence) && evidence.length === 2);
        const index = jobs.indexOf(approved);
        const peer = await routeFor(jobs[1 - index].setup);
        requireScope(peer);
        const peerRow = await readStagingReadyRow(db, jobKey(peer.setup));
        requireScope(peerRow?.state === 'ready' || peerRow?.state === 'awaiting_editor');
        if (peerRow.state === 'ready') {
          requireScope(index === 0);
          await observe('ready', peer.setup);
          await checkReady(peer, evidence[1 - index]);
        } else {
          const verified = await dispatch(peer, evidence[1 - index], attempt, true);
          requireScope(verified.length === 1 && verified[0].status === 'fulfilled' && verified[0].value.outcome === 'archived');
        }
        return handoff(job, evidence[index], attempt);
      }
      const accepted = await load<SupervisedHandoffEvidence>('finalPass', key);
      requireScope(accepted?.state === 'qualified' && accepted.evidence.checkpoint.key === key);
      return handoff(job, accepted.evidence, attempt, admissionOnly);
    },
  };

  async function handoff(job: SupervisedHandoffJob, evidence: SupervisedHandoffEvidence,
    attempt: Omit<SupervisedHandoffInput['attempt'], 'operator'>, admissionOnly = false) {
    const selected = await readStagingReadyRow(db, jobKey(job.setup));
    requireScope(selected?.state === 'ready' || selected?.state === 'awaiting_editor');
    const recovery = standing?.continuation?.archiveRecovery?.find(item => item.key === jobKey(job.setup));
    if (selected.state === 'ready') {
      await observe('ready', job.setup);
      await checkReady(job, evidence, recovery?.postId);
    }
    await observe('handoff', job.setup);
    return dispatch(job, evidence, attempt, selected.state === 'awaiting_editor', admissionOnly);
  }

  function dispatch(job: SupervisedHandoffJob, evidence: SupervisedHandoffEvidence,
    attempt: Omit<SupervisedHandoffInput['attempt'], 'operator'>, readOnly: boolean, admissionOnly = false) {
    const key = jobKey(job.setup);
    return executeSupervisedHandoff({ job, evidence, provenance, db, databaseId: approval.databaseId, sourceSha: approval.sourceSha,
      directory: binding.dispatchDirectory, policies, intake, authorizeRoute: authorization(job).authorize,
      graph: binding.graph, dispatchGraph: binding.dispatchGraph, dispatchWordPressTeams: binding.dispatchWordPressTeams,
      journal: async requested => requested === key ? readCheckpoint(job) : null,
      continuation: historical ? { preparationSourceSha: historical.sourceSha, admissionOnly, terminalOnly: readOnly,
        stoppedLockDigest: !readOnly && standing?.continuation?.stoppedWriter?.key === key
          ? standing.continuation.stoppedWriter.digest : undefined } : undefined,
      archiveRecovery: standing?.continuation?.archiveRecovery?.find(job => job.key === key),
      teamsCredentialReference: teams.credentialReference, webhookSha256: teams.webhookSha256,
      attempt: { ...attempt, operator }, now: binding.now,
      async assertCurrent(effect) {
        requireScope(!(readOnly && effect));
        if (standing) {
          if (!isDeepStrictEqual(await standing.handoffGrant(job.setup, attempt), attempt)) throw new HandoffGrantDenied();
          if (!await standing.authorized(job.setup, 'qualification')) throw new StandingGrantDenied();
        }
        if (effect) await observe(effect, job.setup);
        else await currentApproval();
        await assertActive();
        if (batch) requireScope((await load('initialPass', key))?.state === 'qualified');
      },
      async verifyEffect(subject) {
        requireScope(subject.key === key && subject.attempt.id === attempt.id &&
          isDeepStrictEqual(subject.entry.setup, job.setup) && subject.entry.manifestDigest === evidence.manifestDigest);
        await currentApproval();
        if (standing) {
          if (!isDeepStrictEqual(await standing.handoffGrant(job.setup, attempt), attempt)) throw new HandoffGrantDenied();
          if (!await standing.authorized(job.setup, 'qualification')) throw new StandingGrantDenied();
        }
      },
    });
  }
}

function parseAdvertorialCta(lines: string[]) {
  const parsed = parsePromotionCtaLines(lines);
  if (parsed.kind !== 'structured') return null;
  const { heading, body, url, buttonLabel, image, closingText } = parsed.value;
  return ownerDigest(JSON.stringify([heading, body, url, buttonLabel, image, closingText]));
}
