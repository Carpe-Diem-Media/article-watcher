/** Explicit, draft-only composition for a reviewed private operator binding. */
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { buildArticleHtml, parseAdvertorial } from './article-content';
import { parsePromotionCtaLines } from './promo-cta';
import { createRoutedPassStore } from './routed-pass-store';
import type { createRoutedWordPressReader } from './routed-wordpress-read';
import { policyIdentity } from './routing/canonical';
import type { IntakeDependencies } from './routing/intake';
import { RoutingPolicies, type PolicyGrant } from './routing/lifecycle';
import { parsePolicy, sameSite } from './routing/policy';
import { previewRoute } from './routing/preview';
import { RoutePackages, type PackageRoute, type RoutePackageAuthority } from './routing/route-package';
import { PolicyStore } from './routing/store';
import { readStagingReadyRow, verifyRoutedGraph, verifyRoutedReadyPackage } from './staging-preflight';
import { ownerDigest, readSupervisedApproval, type SupervisedApprovalPin } from './supervised-approval';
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
type Qualification<T> = { key: string; state: 'qualified'; evidence: T } | { key: string; state: 'held'; reason: string };

export async function createSupervisedOperator(binding: SupervisedOperatorBinding) {
  binding = { ...binding, approval: { ...binding.approval } };
  const { approval, db } = binding;
  const record = await readSupervisedApproval(approval);
  const { jobs, policy, owner, teams, operator } = record;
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
  }
  const intake: IntakeDependencies = {
    async lookup(company, job) {
      await currentApproval();
      const selected = jobs.find(({ setup }) => setup.company === company && setup.job === job);
      if (selected) return { kind: 'approved', binding: structuredClone(selected.intake) };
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
  async function load<T>(phase: QualificationPhase, key: string): Promise<Qualification<T> | undefined> {
    await currentApproval();
    const value = await passes.readStaged(jobSlot(key), phase) as { bytes?: string; digest?: string } | undefined;
    if (!value) return;
    requireScope(typeof value.bytes === 'string' && ownerDigest(value.bytes) === value.digest);
    const outcome = JSON.parse(value.bytes) as Qualification<T>;
    requireScope(outcome.key === key && (outcome.state === 'qualified' || outcome.state === 'held'));
    return outcome;
  }
  async function qualify<T>(phase: QualificationPhase, setup: ReadySetup, work: () => Promise<T>) {
    const observationPhase = phase === 'initialPass' ? 'initial' : 'ready';
    const key = jobKey(setup);
    await observe(observationPhase, setup);
    await assertActive();
    const prior = await load<T>(phase, key);
    if (prior) return prior;
    let outcome: Qualification<T>;
    try {
      outcome = { key, state: 'qualified', evidence: await work() };
    } catch (error) {
      // Shared credentials and isolation must still be current before recording a job hold.
      if (error instanceof Error && ('status' in error && [401, 403, 429].includes(Number(error.status)) ||
          /(?:AUTHORITY|APPROVAL_DENIED|CREDENTIAL|PROVIDER_SCOPE|SCANNER|STAGING_ISOLATION)/.test(error.message))) throw error;
      const message = error instanceof Error ? error.message : '';
      outcome = { key, state: 'held', reason: /^[A-Z][A-Z_]+$/.test(message) ? message : 'JOB_QUALIFICATION_FAILED' };
    }
    await observe(observationPhase, setup);
    await assertActive();
    const bytes = JSON.stringify(outcome);
    const envelope = { bytes, digest: ownerDigest(bytes) };
    requireScope(await passes.create(jobSlot(key), phase, envelope) ||
      isDeepStrictEqual(await passes.readStaged(jobSlot(key), phase), envelope));
    return outcome;
  }
  async function routeFor(setup: ReadySetup): Promise<SupervisedHandoffJob | undefined> {
    const job = jobs.find(candidate => isDeepStrictEqual(candidate.setup, setup));
    requireScope(job);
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
    const checkpoint = await preparation(job).read();
    const row = await readStagingReadyRow(db, key);
    requireScope(checkpoint && row?.state === 'ready');
    const manifest = JSON.parse(checkpoint.manifest);
    const manifestDigest = ownerDigest(checkpoint.manifest);
    const rowDigest = ownerDigest(JSON.stringify(row));
    const parsedCta = setup.inputs.cta && parseAdvertorialCta(setup.inputs.cta.lines);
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
    requireScope(sameSite(observed.site, site) && observed.complete && observed.matches.length === 0);
    await packages(job).qualify(setup, route, namespace, checkpoint);
    requireScope(isDeepStrictEqual(await readStagingReadyRow(db, key), row) &&
      isDeepStrictEqual(await preparation(job).read(), checkpoint));
    return evidence;
  }

  return {
    async installPolicy() {
      await observe('policy');
      const yaml = await binding.readPolicySource(commit, path);
      const parsed = parsePolicy(yaml, site);
      requireScope(ownerDigest(yaml) === sourceDigest && parsed.revision === revision &&
        (await policyIdentity(parsed)).digest === digest);
      await policies.createDraft(yaml, { commit, path }, grant('draft'));
      await policies.validate(grant('validate'));
      await policies.approve(grant('approve'));
      await policies.activate(grant('activate'), null);
      await assertActive();
    },
    async qualifyInitial() {
      await observe('initial');
      await assertActive();
      const outcomes: Qualification<PackageRoute>[] = [];
      for (const { setup, intake: source, namespace } of jobs) {
        outcomes.push(await qualify('initialPass', setup, async () => {
          requireScope(await readStagingReadyRow(db, jobKey(setup)) === null);
          const preview = await previewRoute({ company: source.company, job: source.job, sourceRevision: source.sourceRevision },
            policies, intake);
          if (preview.kind === 'hold') throw new Error(preview.code.toUpperCase());
          if (preview.decision.child.termId !== setup.destination.category) throw new Error('JOB_CATEGORY_MISMATCH');
          requireScope(preview.decision.policy.digest === digest);
          const { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest } = preview;
          const route = { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest };
          await verifyRoutedGraph(setup, namespace, null, binding.graph({ setup, namespace, route }));
          await packages({ setup, namespace, route }).qualify(setup, route, namespace);
          return route;
        }));
      }
      return outcomes;
    },
    async prepare(company: string, jobId: string) {
      const approved = await approvedJob(company, jobId);
      const job = await routeFor(approved.setup);
      requireScope(job);
      await observe('preparation', job.setup);
      return preparation(job).prepare();
    },
    async qualifyReady() {
      await observe('ready');
      await assertActive();
      const outcomes: Qualification<SupervisedHandoffEvidence>[] = [];
      for (const { setup } of jobs) {
        const job = await routeFor(setup);
        outcomes.push(await qualify('finalPass', setup, async () => {
          if (!job) throw new Error('INITIAL_QUALIFICATION_REQUIRED');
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
      const accepted = await load<SupervisedHandoffEvidence>('finalPass', key);
      requireScope(accepted?.state === 'qualified');
      const evidence = accepted.evidence;
      requireScope(evidence.checkpoint.key === key);
      const selected = await readStagingReadyRow(db, key);
      requireScope(selected?.state === 'ready' || selected?.state === 'awaiting_editor');
      await observe('handoff', job.setup);
      await assertActive();
      if (selected.state === 'ready') await checkReady(job, evidence);
      return executeSupervisedHandoff({ job, evidence, provenance, db, databaseId: approval.databaseId, sourceSha: approval.sourceSha,
        directory: binding.dispatchDirectory, policies, intake, authorizeRoute: authorization(job).authorize,
        graph: binding.graph, dispatchGraph: binding.dispatchGraph, dispatchWordPressTeams: binding.dispatchWordPressTeams,
        journal: async requested => requested === key ? preparation(job).read() : null,
        teamsCredentialReference: teams.credentialReference, webhookSha256: teams.webhookSha256,
        attempt: { ...attempt, operator }, now: binding.now,
        async assertCurrent(effect) {
          requireScope(!(selected.state === 'awaiting_editor' && effect));
          if (effect) await observe(effect, job.setup);
          else await currentApproval();
          await assertActive();
        },
        async verifyEffect(subject) {
          requireScope(subject.key === key && subject.attempt.id === attempt.id &&
            isDeepStrictEqual(subject.entry.setup, job.setup) && subject.entry.manifestDigest === evidence.manifestDigest);
          await currentApproval();
        },
      });
    },
  };
}

function parseAdvertorialCta(lines: string[]) {
  const parsed = parsePromotionCtaLines(lines);
  if (parsed.kind !== 'structured') return null;
  const { heading, body, url, buttonLabel, image, closingText } = parsed.value;
  return ownerDigest(JSON.stringify([heading, body, url, buttonLabel, image, closingText]));
}
