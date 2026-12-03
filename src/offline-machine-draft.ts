/** Offline application composition. The caller supplies authenticated configuration and isolated transports. */
import { isDeepStrictEqual } from 'node:util';
import { bindMachineDraftCopy, createStandingMachineEditorial, type StandingMachineDraftPolicy } from './machine-draft-authority';
import { currentStandingGrant, deriveStandingIntake, type StandingCompany } from './standing-intake';
import { previewRoute } from './routing/preview';
import { RoutePackages, type RoutePackageAuthority } from './routing/route-package';
import { type IntakeDependencies } from './routing/intake';
import { type RoutingPolicies } from './routing/lifecycle';
import { prepareTrustedReady, type ProducerDependencies, type ReadySetup } from './trusted-ready';
import type { OfflineStandingOperatorBinding } from './supervised-operator';
import { dispatchReadyPair, type Attempt, type Dependencies, type Entry } from './ready-dispatch';
import { parseAdvertorial } from './article-content';
import { sameSite, type RoutingSite } from './routing/policy';
import { canonicalJson, sha256 } from './routing/canonical';
import { createRoutedPassStore } from './routed-pass-store';
import { checkpointRowDigest, createFileProducerSession, hasProducerOwner, readSupervisedProducerRecord } from './trusted-ready-provider';

type Namespace = Parameters<typeof currentStandingGrant>[1];
type Prepared = Awaited<ReturnType<typeof prepareTrustedReady>>;
type DraftPolicy = StandingMachineDraftPolicy & {
  parentGrantDigest: string;
  campaign?: Awaited<ReturnType<OfflineStandingOperatorBinding['readCandidate']>>['campaign'];
};

interface OfflineMachineDraftOptions {
  namespace: Namespace;
  issuer: string;
  machineActor: string;
  readCompany(): Promise<StandingCompany | undefined>;
  readPolicy(): Promise<DraftPolicy | null>;
  now(): number;
  editorial: Parameters<typeof createStandingMachineEditorial>[3];
  readCandidate: OfflineStandingOperatorBinding['readCandidate'];
  policies: RoutingPolicies;
  producer: Omit<ProducerDependencies, 'routing' | 'review' | 'verifySetup'>;
  teamsCredentialReference: string;
  setupDirectory?: string;
  producerDirectory?: string;
  expectedRouting?: { digest: string; revision: string; site: RoutingSite };
  dispatch: Omit<Dependencies, 'routing' | 'supervisedRelease' | 'assertMachineDraftCurrent'>;
  /** Independent existing dispatch authorization. No effect is authorized by proposal data. */
  authorizeDispatch(entry: Entry, approval: string): Promise<Attempt>;
  withDispatchOwner<T>(key: string, work: () => Promise<T>): Promise<T>;
}

export class MachineDraftEditorialHold extends Error {
  constructor(readonly state: 'held' | 'pending' | 'retryable' | 'deferred', readonly code: string) {
    super(code);
  }
}

export async function createOfflineMachineDraft(options: OfflineMachineDraftOptions, jobName: string) {
  const { namespace, issuer, now, policies } = options;
  const readParent = async () => {
    const config = await options.readCompany();
    const grant = await currentStandingGrant(config, namespace, now(), 'preparation', issuer);
    const policy = structuredClone(await options.readPolicy());
    const time = now();
    if (!grant || !policy || policy.parentGrantDigest !== grant.digest ||
        policy.company !== grant.payload.company || policy.reference !== grant.payload.reference ||
        policy.ownerActor !== grant.payload.issuer || policy.machineActor !== options.machineActor || policy.rawParentId !== namespace.rawParentId ||
        policy.rootId !== namespace.rootId || policy.companyId !== namespace.companyId ||
        policy.destination.archiveParent !== namespace.archiveParentId ||
        policy.destination.wpOrigin !== grant.payload.destinations.wordpress ||
        policy.destination.team !== grant.payload.destinations.team ||
        policy.destination.channel !== grant.payload.destinations.channel ||
        time < grant.payload.validFrom || time >= grant.payload.validUntil)
      return null;
    return { config, grant, policy };
  };
  const parent = await readParent();
  if (!parent) throw new Error('AI_DRAFT_PARENT_DENIED');
  const { policy } = parent;
  const readCurrent = async () => (await readParent())?.policy ?? null;
  const assertParent = async () => {
    if (!isDeepStrictEqual(await readCurrent(), policy) || now() < policy.validFrom || now() >= policy.validUntil ||
        !policy.effects.includes('prepare')) throw new Error('AI_DRAFT_PARENT_DENIED');
  };
  const editorial = createStandingMachineEditorial(policy, readCurrent, now, options.editorial);
  const scan = await editorial.discover();
  const job = scan.candidates.find(item => item.company === policy.company && item.job === jobName);
  if (!job) throw new Error('Machine draft folder was not admitted');
  await assertParent();
  const { observed, setup: observedTemplate, campaign, namespace: candidateNamespace } = await options.readCandidate(job, namespace, assertParent);
  await assertParent();
  if (!isDeepStrictEqual(campaign, policy.campaign)) throw new Error('Machine draft campaign authority changed');
  if (candidateNamespace.rootId !== namespace.rootId || candidateNamespace.companyId !== namespace.companyId ||
      candidateNamespace.lanes['00-raw-unedited'] !== namespace.rawParentId ||
      candidateNamespace.lanes['01-ready-for-wp'] !== namespace.readyParentId ||
      candidateNamespace.lanes['02-drafts-created'] !== namespace.archiveParentId)
    throw new Error('Machine draft candidate namespace changed');
  const active = await policies.readActive();
  if (!active || (options.expectedRouting && (active.version.digest !== options.expectedRouting.digest ||
      active.version.revision !== options.expectedRouting.revision || !sameSite(active.policy.site, options.expectedRouting.site))))
    throw new Error('Missing or changed active machine draft routing policy');
  const derived = await deriveStandingIntake(parent.config, namespace, now(), job, observed,
    active.version.digest, active.policy.site, campaign, issuer);
  if (!derived) throw new Error('Machine draft standing intake denied');
  const { binding: intakeBinding, featured } = derived;
  const intake: IntakeDependencies = {
    async lookup(company, jobId) {
      return company === job.company && jobId === job.job ? { kind: 'approved', binding: structuredClone(intakeBinding) }
        : { kind: 'unauthorized_intake' };
    },
    async readSource(binding) {
      const verifyScope = async () => {
        if (!isDeepStrictEqual(binding, intakeBinding)) throw new Error('Machine draft source scope changed');
      };
      const { observed: fresh } = await options.readCandidate(job, namespace, verifyScope);
      return { ...fresh, submission: { ...fresh.submission, featured } };
    },
  };
  const { company, job: jobId, sourceRevision } = intakeBinding;
  const preview = await previewRoute({ company, job: jobId, sourceRevision }, policies, intake);
  if (preview.kind === 'hold') throw new Error(preview.code);
  const { kind: _kind, categoryIds: _categories, ...route } = preview;
  if (route.decision.child.termId !== policy.destination.category ||
      !isDeepStrictEqual(observedTemplate.destination, policy.destination))
    throw new Error('Machine draft destination differs from standing authority');
  let template = observedTemplate;
  if (options.setupDirectory) {
    const store = createRoutedPassStore(options.setupDirectory);
    const scope = await sha256(canonicalJson(['machine-setup-v1', options.producer.databaseId, job.key]));
    const identity = await sha256(canonicalJson({ policy, inventory: job.inventoryRevision, intakeBinding, route,
      template: { ...observedTemplate, evaluatedAt: null } }));
    await assertParent();
    await store.create(scope, 'machineSetup', { identity, template: { ...observedTemplate, evaluatedAt: now() } });
    const saved = await store.readStaged(scope, 'machineSetup') as { identity: string; template: typeof template } | undefined;
    if (!saved || saved.identity !== identity || !Number.isSafeInteger(saved.template.evaluatedAt))
      throw new Error('Machine draft historical setup changed');
    template = saved.template;
  }
  const checkpoint = await options.dispatch.producer(job.key);
  const recorded = checkpoint?.decision.reviewedEditorial;
  if (checkpoint && recorded?.version !== 2) throw new Error('Existing checkpoint is not a machine draft');
  let binding;
  if (recorded?.version === 2) binding = recorded.machine.binding;
  else {
    const result = await editorial.prepare(job, { now: template.evaluatedAt });
    if (result.state !== 'review_required') throw new MachineDraftEditorialHold(result.state, result.code);
    binding = result.binding;
  }
  const proposal = await editorial.loadMachineDraft(job, binding, template.evaluatedAt);
  const { inputs, seo } = bindMachineDraftCopy(proposal, { reference: policy.reference, destination: policy.promotionDestination });
  const setup: ReadySetup = {
    ...template, admissionMode: 'route-aware-v2', company: job.company, job: job.job,
    raw: intakeBinding.location.raw, ready: intakeBinding.location.ready, editorialRevision: intakeBinding.sourceRevision,
    originals: job.originals.map(file => ({
      id: file.id, name: file.name, etag: file.etag, parent: file.parent, size: file.size,
      sha256: intakeBinding.originals.find(original => original.id === file.id)!.sha256,
    })), featured, inputs,
    reviewedEditorial: { binding: proposal.binding, articleSourceId: observed.submission.article.id, seo, machineDraft: true },
    destination: { ...template.destination, category: route.decision.child.termId },
  };
  if (observed.submission.plannedPublishAt === undefined) delete setup.plannedPublishAt;
  else setup.plannedPublishAt = observed.submission.plannedPublishAt;
  const release = await editorial.deriveRelease(setup, route, job, proposal.binding);
  if (checkpoint && !isDeepStrictEqual(checkpoint.decision.provenance, release.provenance))
    throw new Error('Persisted machine draft provenance differs from current authority');
  const routeAuthority: RoutePackageAuthority = {
    machineReleaseProvenance: release.provenance,
    async mode(candidate) { return isDeepStrictEqual(setup, candidate) ? 'route-aware-v2' : null; },
    async authorize(request) {
      const decision = request.candidateApproval ?? request.checkpoint?.decision;
      if (!isDeepStrictEqual(request.setup, setup) || !isDeepStrictEqual(request.route, route) ||
          decision && !isDeepStrictEqual(decision.provenance, release.provenance)) return false;
      if (['recover-owner', 'retire'].includes(request.phase)) return false;
      if (['approval', 'stage', 'pin', 'release', 'intake', 'qualification'].includes(request.phase))
        await release.assertCurrent();
      return true;
    },
  };
  const routing = new RoutePackages(options.producer.db, policies, intake, routeAuthority);
  const exclusive = options.producerDirectory ? createFileProducerSession({
    directory: options.producerDirectory, setup, supervisedProvenance: release.provenance,
    assertAuthorization: release.assertCurrent,
    async validateCheckpoint(saved) {
      if (!isDeepStrictEqual(saved.decision.provenance, release.provenance))
        throw new Error('Machine draft producer provenance changed');
    },
  }) : options.producer.exclusive;
  const prepare = () => prepareTrustedReady(setup, {
    ...options.producer, exclusive, routing, machineReleaseProvenance: release.provenance,
    async verifySetup(candidate) {
      if (!isDeepStrictEqual(candidate, setup)) throw new Error('Machine draft setup changed');
      await release.assertCurrent();
    },
    async review() { throw new Error('Machine draft cannot record human review'); },
    loadMachineEditorial: () => editorial.loadMachineDraft(job, proposal.binding, setup.evaluatedAt),
    assertMachineDraftCurrent: release.assertCurrent,
  });
  const dispatch = async (prepared: Pick<Prepared, 'manifestDigest' | 'rowDigest'>) => {
    if (options.producerDirectory &&
        (await hasProducerOwner(options.producerDirectory, setup) ||
          !await readSupervisedProducerRecord(options.producerDirectory, setup, release.provenance)))
      throw new Error('Machine draft producer has not released the package');
    const promotion = parseAdvertorial(proposal.candidate.article).promotion;
    if (promotion.kind !== 'structured') throw new Error('Machine draft requires structured promotion');
    const { heading, body, url, buttonLabel, image, closingText } = promotion.value;
    const entry = {
      setup, manifestDigest: prepared.manifestDigest, rowDigest: prepared.rowDigest,
      ctaDigest: await sha256(JSON.stringify([heading, body, url, buttonLabel, image, closingText])),
      teamsCredentialReference: options.teamsCredentialReference,
    };
    const approval = JSON.stringify([entry]);
    const attempt = await options.authorizeDispatch(structuredClone(entry), approval);
    return options.withDispatchOwner(job.key, () => dispatchReadyPair(approval, attempt, {
      ...options.dispatch, routing, routedHandoff: true, supervisedRelease: release.provenance,
      ...(options.producerDirectory && { producer: async (key: string) => key === job.key
        ? (await readSupervisedProducerRecord(options.producerDirectory!, setup, release.provenance))?.checkpoint ?? null : null }),
      assertMachineDraftCurrent: release.assertDispatchCurrent,
    }));
  };
  return { prepare, dispatch, async run() {
    const row = await options.producer.db.prepare('SELECT state FROM local_article_journeys WHERE job_key = ?')
      .bind(job.key).first<string>('state');
    if (row !== 'awaiting_editor') return dispatch(await prepare());
    if (!checkpoint) throw new Error('Machine draft terminal checkpoint missing');
    return dispatch({ manifestDigest: await sha256(checkpoint.manifest), rowDigest: checkpointRowDigest(checkpoint) });
  } };
}
