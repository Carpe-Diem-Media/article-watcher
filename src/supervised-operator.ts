/** Explicit, draft-only composition for a reviewed private operator binding. */
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { AdvertorialContentError, buildArticleHtml, parseAdvertorial } from './article-content';
import { PreparationContentError, ReadyPackageContentError } from './local-article-journey';
import { ImageValidationError, isSupportedArticleFile } from './pipeline-utils';
import { hasProducerOwner } from './trusted-ready-provider';
import { RawSourceValidationError } from './trusted-ready-graph';
import { parsePromotionCtaLines, SourcePromotionError } from './promo-cta';
import { bindDiscoveryCompanies, discoverRoutedJobs, matchesDiscoveredSource, type RoutedDiscoverySource } from './routed-job-discovery';
import { createRoutedPassStore } from './routed-pass-store';
import type { createRoutedWordPressReader } from './routed-wordpress-read';
import { policyIdentity } from './routing/canonical';
import type { IntakeDependencies } from './routing/intake';
import { RoutingPolicies, type PolicyGrant } from './routing/lifecycle';
import { parsePolicy, sameSite } from './routing/policy';
import { previewRoute } from './routing/preview';
import { RoutePackages, type PackageRoute, type RoutePackageAuthority } from './routing/route-package';
import { PolicyStore } from './routing/store';
import { readStagingReadyRow, StagingPreflightError, verifyRoutedGraph, verifyRoutedReadyPackage } from './staging-preflight';
import { ownerDigest, readSupervisedApproval, supervisedBatchMode, type SupervisedApproval, type SupervisedApprovalPin } from './supervised-approval';
import { executeSupervisedHandoff, type SupervisedHandoffInput, type SupervisedHandoffJob,
  type SupervisedHandoffEvidence } from './supervised-handoff';
import { createSupervisedPreparation } from './supervised-preparation';
import type { TrustedReadyGraphTransport } from './trusted-ready-graph';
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

export function validateSupervisedDiscoveryBinding(record: SupervisedApproval, source: RoutedDiscoverySource | undefined) {
  requireScope(record.mode === supervisedBatchMode);
  const [first] = record.jobs;
  return bindDiscoveryCompanies(first.setup.destination.tenant, first.namespace.rootId,
    record.jobs.map(({ setup, namespace }) => ({
      company: setup.company, companyId: namespace.companyId, rawParentId: setup.raw.parent,
    })), source);
}

export async function createSupervisedOperator(binding: SupervisedOperatorBinding) {
  binding = { ...binding, approval: { ...binding.approval } };
  const { approval, db } = binding;
  const record = await readSupervisedApproval(approval);
  const { jobs, policy, owner, teams, operator } = record;
  const batch = approval.mode === supervisedBatchMode;
  const provenance = { kind: 'owner-authorized-machine-release' as const,
    ownerActor: owner.actor, approvalReference: owner.reference, approvalDigest: approval.digest };
  const { site, commit, path, sourceDigest, revision, digest } = policy;
  const review = { commit, path, sourceDigest };
  const scope = { siteKey: site.siteKey, environment: site.environment };
  const store = new PolicyStore(db, scope);
  const passes = createRoutedPassStore(binding.passDirectory);
  const slot = ownerDigest(JSON.stringify([approval.mode, approval.digest, approval.sourceSha, approval.databaseId]));
  const approvedSetups = jobs.map(job => job.setup);
  const actions: PolicyAction[] = ['draft', 'validate', 'approve', 'activate'];
  const grant = (action: PolicyAction): PolicyGrant => ({ action, actor: operator, reference: owner.reference,
    operationId: ownerDigest(JSON.stringify([slot, action])), scope, revision, digest });
  const bound = (request: Parameters<PolicyDependencies['authorize']>[0]) =>
    actions.includes(request.grant.action as PolicyAction) &&
    isDeepStrictEqual(request.grant, grant(request.grant.action as PolicyAction)) &&
    isDeepStrictEqual(request.review, review) &&
    (request.grant.action === 'activate' ? request.expected === null : request.expected === undefined);
  const currentApproval = async () => { await readSupervisedApproval(approval); };
  async function observe(phase: ObservationPhase, setup?: ReadySetup) {
    await currentApproval();
    await binding.verifyStaging(phase, structuredClone(setup ? [setup] : approvedSetups));
    await currentApproval();
  }
  const policies = new RoutingPolicies(store, site, {
    readTaxonomy: binding.readTaxonomy,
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
      return activation.grant.action === 'activate' && policyApproval.grant.action === 'approve' &&
        bound(activation) && bound(policyApproval);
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
      if (selected) return { kind: 'approved', binding: structuredClone(selected.intake) };
      if (!batch) return { kind: 'unauthorized_intake' };
      const active = await policies.readActive();
      const registered = active?.policy.fixedSponsorRules.some(rule => rule.company === company);
      return { kind: registered ? 'unauthorized_intake' : 'unknown_company' };
    },
    async readSource(value) {
      await currentApproval();
      requireScope(jobs.some(job => isDeepStrictEqual(job.intake, value)));
      return binding.readSource(value);
    },
  };

  async function approvedJob(company: string, job: string) {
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

  const jobSlot = (key: string) => ownerDigest(JSON.stringify([slot, key]));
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
    await observe(observationPhase, setup);
    await assertActive();
    const prior = await load<T>(phase, key);
    if (prior) return historicalOnReplay && prior.state === 'qualified'
      ? { key, state: 'historical' as const, qualifiedAt: prior.qualifiedAt } : prior;
    let outcome: Qualification<T> | PendingQualification;
    try {
      outcome = { key, state: 'qualified', evidence: await work(), qualifiedAt: new Date(binding.now()).toISOString() };
    } catch (error) {
      if (error instanceof StagePrerequisiteError) {
        outcome = { key, state: 'pending', reason: error.message };
      } else {
        const reason = contentError(error) ?? (error instanceof RawSourceValidationError ? 'RAW_SOURCE_INVALID' :
          error instanceof JobQualificationError || error instanceof StagingPreflightError &&
            error.status === undefined && jobPreflightHolds.has(error.code) ? error.message : undefined);
        if (!reason) throw error;
        outcome = { key, state: 'held', reason };
      }
    }
    await observe(observationPhase, setup);
    await assertActive();
    if (outcome.state === 'pending') return outcome;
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
    const current = await load('initialPass', key);
    if (current?.state === 'held') return current;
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
    requireScope(route.decision.company === setup.company && route.decision.job === setup.job &&
      route.decision.sourceRevision === setup.editorialRevision && route.decision.policy.digest === digest &&
      route.decision.child.termId === setup.destination.category);
    return { setup, namespace: job.namespace, route };
  }
  function preparation(job: SupervisedHandoffJob) {
    return createSupervisedPreparation({ job, db, policies, intake, producerDirectory: binding.producerDirectory,
      graph: binding.graph(structuredClone(job)), transport: binding.preparationGraph(structuredClone(job)),
      approvalReference: owner.reference, approvalDigest: approval.digest, ownerActor: owner.actor,
      verifyMutationStaging: () => observe('preparation-mutation', job.setup),
      async assertCurrent() {
        await currentApproval();
        await assertActive();
        requireScope(isDeepStrictEqual(job, await routeFor(job.setup)));
      },
    });
  }

  async function checkReady(job: SupervisedHandoffJob, accepted?: SupervisedHandoffEvidence) {
    const { setup, namespace, route } = job;
    const key = jobKey(setup);
    if (batch && await hasProducerOwner(binding.producerDirectory, setup))
      throw new StagePrerequisiteError('PRODUCER_NOT_RELEASED');
    const row = await readStagingReadyRow(db, key);
    if (batch && (row?.state !== 'ready' || await hasProducerOwner(binding.producerDirectory, setup)))
      throw new StagePrerequisiteError('JOB_NOT_READY');
    const checkpoint = await preparation(job).read();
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
      'full', accepted ? undefined : prepared);
    const inventory = accepted?.inventory ?? snapshot.inventory;
    requireScope(inventory);
    const evidence = { checkpoint, manifestDigest, rowDigest, ctaDigest: parsedCta,
      contractDigest: manifest.contractDigest, inventory };
    requireScope(!accepted || isDeepStrictEqual(accepted, evidence));
    const { article } = await verifyRoutedReadyPackage(setup, evidence, row, checkpoint, route, snapshot, provenance);
    const parsed = parseAdvertorial(article.text);
    const observed = await binding.wordpress(job).inspectDraft({
      site, packageKey: key, manifestDigest, categoryIds: [route.decision.child.termId], title: parsed.headline,
      excerpt: parsed.summary, content: buildArticleHtml(parsed), focusKeyword: parsed.seoKeywords[0] ?? parsed.headline,
      description: parsed.summary,
    });
    requireScope(sameSite(observed.site, site) && observed.complete);
    if (batch && observed.matches.length) throw new JobQualificationError('WORDPRESS_JOB_COLLISION');
    requireScope(observed.matches.length === 0);
    await packages(job).qualify(setup, route, namespace, checkpoint);
    requireScope(isDeepStrictEqual(await readStagingReadyRow(db, key), row) &&
      isDeepStrictEqual(await preparation(job).read(), checkpoint));
    return evidence;
  }

  async function initialRoute({ setup, intake: source, namespace }: SupervisedApproval['jobs'][number]) {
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
    await verifyRoutedGraph(setup, namespace, null, binding.graph({ setup, namespace, route }));
    await packages({ setup, namespace, route }).qualify(setup, route, namespace);
    return route;
  }

  return {
    async discoverAndQualify() {
      requireScope(batch);
      const source = binding.discoveryGraph;
      const companies = validateSupervisedDiscoveryBinding(record, source);
      requireScope(source);
      await observe('initial');
      await assertActive();
      const guardedSource: RoutedDiscoverySource = {
        ...source,
        async request(input, init) {
          await currentApproval();
          return source.request(input, init);
        },
      };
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
        const reason = batch && contentError(error);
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
    async handoff(company: string, jobId: string, attempt: Omit<SupervisedHandoffInput['attempt'], 'operator'>) {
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
      return handoff(job, accepted.evidence, attempt);
    },
  };

  async function handoff(job: SupervisedHandoffJob, evidence: SupervisedHandoffEvidence,
    attempt: Omit<SupervisedHandoffInput['attempt'], 'operator'>) {
    const selected = await readStagingReadyRow(db, jobKey(job.setup));
    requireScope(selected?.state === 'ready' || selected?.state === 'awaiting_editor');
    if (selected.state === 'ready') {
      await observe('ready', job.setup);
      await checkReady(job, evidence);
    }
    await observe('handoff', job.setup);
    return dispatch(job, evidence, attempt, selected.state === 'awaiting_editor');
  }

  function dispatch(job: SupervisedHandoffJob, evidence: SupervisedHandoffEvidence,
    attempt: Omit<SupervisedHandoffInput['attempt'], 'operator'>, readOnly: boolean) {
    const key = jobKey(job.setup);
    return executeSupervisedHandoff({ job, evidence, provenance, db, databaseId: approval.databaseId, sourceSha: approval.sourceSha,
      directory: binding.dispatchDirectory, policies, intake, authorizeRoute: authorization(job).authorize,
      graph: binding.graph, dispatchGraph: binding.dispatchGraph, dispatchWordPressTeams: binding.dispatchWordPressTeams,
      journal: async requested => requested === key ? preparation(job).read() : null,
      teamsCredentialReference: teams.credentialReference, webhookSha256: teams.webhookSha256,
      attempt: { ...attempt, operator }, now: binding.now,
      async assertCurrent(effect) {
        requireScope(!(readOnly && effect));
        if (effect) await observe(effect, job.setup);
        else await currentApproval();
        await assertActive();
        if (batch) requireScope((await load('initialPass', key))?.state === 'qualified');
      },
      async verifyEffect(subject) {
        requireScope(subject.key === key && subject.attempt.id === attempt.id &&
          isDeepStrictEqual(subject.entry.setup, job.setup) && subject.entry.manifestDigest === evidence.manifestDigest);
        await currentApproval();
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
