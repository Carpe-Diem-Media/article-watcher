/** Direct offline composition for one explicitly admitted routed preparation. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { prepareTrustedReady, type ProducerCheckpoint, type ReadySetup } from './trusted-ready';
import { createFileProducerSession, type ProducerRecord, type SignedReceipt } from './trusted-ready-provider';
import { createRoutedTrustedReadyGraphStorage, type TrustedReadyGraphTransport } from './trusted-ready-graph';
import { RoutePackages, type RoutePackageAuthority } from './routing/route-package';
import { routedStagingReceiptDigest, type RoutedAdmission } from './routed-staging-authority';
import { verifyRoutedGraph } from './staging-preflight';
import { createRoutedStagingPreflight } from './routed-staging-preflight';
import type { ReviewDecision } from './local-article-journey';
import { reviewedOriginalRoles } from './reviewed-ready';
import type { createFolderEditorialPreparation } from './folder-editorial';
import { parsePromotionCtaLines } from './promo-cta';

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export interface RoutedPreparationOperatorOptions {
  admission: RoutedAdmission;
  host: Parameters<typeof createRoutedStagingPreflight>[0];
  directory: string;
  transport: TrustedReadyGraphTransport;
  scope: string;
  /** Owner signature over the routed binding, pair scope and accepted initial PASS digest. */
  preparationGrant: SignedReceipt;
  requestDecision(candidate: { binding: import('./editorial-transform').Binding; article: string;
    report: string; featured: ReadySetup['featured'] }): Promise<ReviewDecision>;
  loadReviewedEditorial?: import('./trusted-ready').ProducerDependencies['loadReviewedEditorial'];
  /** Authenticated editorial store for a reviewed preparation stage. */
  folderEditorial?: Pick<ReturnType<typeof createFolderEditorialPreparation>, 'discover' | 'loadApproved'>;
  signEditor(subject: unknown): Promise<SignedReceipt>;
  signProducer(subject: unknown): Promise<SignedReceipt>;
  signJournal(record: ProducerRecord): Promise<SignedReceipt>;
  producerKey: import('node:crypto').KeyObject;
}

/** Creates one explicit preparation stage. Later qualification and handoff stages remain caller-owned. */
export function createRoutedPreparationStage(options: RoutedPreparationOperatorOptions) {
  options = { ...options };
  const admission = structuredClone(options.admission);
  const setup = admission.setup;
  const grant = structuredClone(options.preparationGrant);
  const host = { ...options.host };
  const { authority, db } = host;
  if (setup.admissionMode !== 'route-aware-v2' || setup.databaseId !== authority.databaseId ||
      !/^[a-f0-9]{64}$/.test(options.scope)) throw new Error('ROUTED_PREPARATION_BINDING_INVALID');
  if (JSON.stringify([...options.transport.transferOrigins].sort()) !==
      JSON.stringify([...admission.namespace.downloadOrigins].sort())) throw new Error('ROUTED_TRANSFER_ORIGIN_BINDING_INVALID');

  const preflight = createRoutedStagingPreflight(host);
  let acceptedPass: { digest: string; acceptedAt: number } | undefined;
  const assertCurrent = async () => {
    const currentPass = await preflight.verifyPreparationAdmission(options.scope, admission);
    if (acceptedPass && !isDeepStrictEqual(acceptedPass, currentPass)) throw new Error('ROUTED_INITIAL_PASS_CHANGED');
    const admitted = await authority.admit(admission);
    const prepared = await authority.authenticate('preparationExecution', grant, {
      ...admitted.binding, scope: options.scope, initialPassDigest: currentPass.digest,
    });
    if (prepared.issuedAt < currentPass.acceptedAt) throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
    acceptedPass = currentPass;
    return admitted;
  };

  let editorReceipt: SignedReceipt | undefined;
  let editorIssuedAt: number | undefined;
  let preparationStartedAt: number | undefined;
  let preparedDecision: ReviewDecision | undefined;
  const setupDigest = sha256(JSON.stringify(setup));
  const routingAuthority: RoutePackageAuthority = {
    async mode(bound) {
      if (!isDeepStrictEqual(bound, setup)) return null;
      await assertCurrent();
      return 'route-aware-v2';
    },
    async authorize(request) {
      if (!isDeepStrictEqual(request.setup, setup) || !isDeepStrictEqual(request.route, admission.route) ||
          !['intake', 'approval', 'stage', 'pin', 'release'].includes(request.phase)) return false;
      await assertCurrent();
      if (request.candidateApproval && !isDeepStrictEqual(request.candidateApproval, preparedDecision)) return false;
      return true;
    },
  };
  const routing = new RoutePackages(db, host.policies(structuredClone(admission)), host.intake(structuredClone(admission)), routingAuthority);
  const storage = createRoutedTrustedReadyGraphStorage(setup, options.transport, async bound => {
    if (!isDeepStrictEqual(bound, setup)) throw new Error('ROUTED_PREPARATION_BINDING_INVALID');
    await assertCurrent();
  }, () => verifyRoutedGraph(setup, admission.namespace, null, {
    tenant: setup.destination.tenant,
    request: (url, init) => options.transport.graph(String(url), init),
    download: () => Promise.reject(new Error('Hierarchy verification cannot download content')),
  }, 'hierarchy'));
  const exclusive = createFileProducerSession({
    directory: options.directory,
    setup,
    producerKey: options.producerKey,
    async assertAuthorization() { await assertCurrent(); },
    checkpointProof: () => editorReceipt && structuredClone(editorReceipt),
    signCheckpoint: options.signJournal,
    async validateCheckpoint(checkpoint: ProducerCheckpoint, proof: SignedReceipt | undefined) {
      const admitted = await assertCurrent();
      if (!proof || checkpoint.setupDigest !== setupDigest)
        throw new Error('ROUTED_EDITOR_BINDING_INVALID');
      const acceptedAt = acceptedPass!.acceptedAt;
      const payload = JSON.parse(proof.payload) as { subject?: { initialPassDigest?: string; preparationStartedAt?: number } };
      const startedAt = payload.subject?.preparationStartedAt;
      if (payload.subject?.initialPassDigest !== acceptedPass!.digest || !Number.isSafeInteger(startedAt) ||
          startedAt! < acceptedAt) throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
      preparationStartedAt = startedAt;
      editorReceipt = structuredClone(proof);
      preparedDecision = structuredClone(checkpoint.decision);
      const evidence = await authority.authenticate('preparedEditor', proof, {
        ...admitted.binding, initialPassDigest: acceptedPass!.digest, preparationStartedAt: startedAt,
        human: true, decision: checkpoint.decision,
      });
      if (evidence.issuedAt < startedAt!) throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
      editorIssuedAt = evidence.issuedAt;
    },
  });
  async function attestDecision(decision: ReviewDecision) {
    const admitted = await assertCurrent();
    const currentPass = acceptedPass!;
    preparationStartedAt ??= authority.now();
    if (!Number.isSafeInteger(preparationStartedAt) || preparationStartedAt < currentPass.acceptedAt)
      throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
    if ((decision.action !== 'approve' && decision.action !== 'reject') || decision.actor !== setup.editor || !decision.reason.trim() ||
        decision.binding.admissionMode !== 'route-aware-v2' || decision.binding.routeDecisionDigest !== admission.route.decisionDigest ||
        decision.binding.companyId !== setup.company || decision.binding.jobId !== setup.job ||
        decision.binding.revision !== setup.editorialRevision) throw new Error('ROUTED_EDITOR_BINDING_INVALID');
    preparedDecision = decision;
    const subject = { ...admitted.binding, initialPassDigest: currentPass.digest,
      preparationStartedAt, human: true, decision };
    editorReceipt = await options.signEditor(subject);
    const evidence = await authority.authenticate('preparedEditor', editorReceipt, subject);
    if (evidence.issuedAt < preparationStartedAt) throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
    editorIssuedAt = evidence.issuedAt;
    await assertCurrent();
  }

  async function loadFromFolder(value: ReadySetup) {
    if (!isDeepStrictEqual(value, setup) || !setup.reviewedEditorial) throw new Error('ROUTED_EDITOR_BINDING_INVALID');
    await assertCurrent();
    const roles = reviewedOriginalRoles(setup);
    const scan = await options.folderEditorial!.discover();
    const candidates = scan.candidates.filter(job => job.company === setup.company && job.job === setup.job);
    const candidate = candidates[0];
    if (candidates.length !== 1 || candidate.folder.id !== setup.raw.id ||
        !roles || roles.article.id !== setup.reviewedEditorial.articleSourceId)
      throw new Error('ROUTED_EDITORIAL_SOURCE_INVALID');
    const approved = await options.folderEditorial!.loadApproved(candidate, setup.reviewedEditorial.binding, setup.editor);
    await assertCurrent();
    return approved;
  }
  if (options.folderEditorial && options.loadReviewedEditorial) throw new Error('ROUTED_EDITORIAL_LOADER_AMBIGUOUS');

  const dependencies: import('./trusted-ready').ProducerDependencies = {
    db, databaseId: authority.databaseId, storage, exclusive, routing,
    async verifySetup(value) {
      if (!isDeepStrictEqual(value, setup)) throw new Error('ROUTED_PREPARATION_BINDING_INVALID');
      const admitted = await assertCurrent();
      if (!isDeepStrictEqual(admitted.setup, setup)) throw new Error('ROUTED_PREPARATION_BINDING_INVALID');
    },
    loadReviewedEditorial: options.folderEditorial ? loadFromFolder : options.loadReviewedEditorial,
    async verifyReviewedRelease(decision) {
      if (isDeepStrictEqual(decision, preparedDecision) && editorReceipt) return;
      await attestDecision(decision);
    },
    async review(candidate) {
      await assertCurrent();
      preparationStartedAt ??= authority.now();
      if (preparationStartedAt < acceptedPass!.acceptedAt)
        throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
      const decision = structuredClone(await options.requestDecision(structuredClone(candidate)));
      await attestDecision(decision);
      return decision;
    },
  };

  let running = false;
  return async () => {
    if (running) throw new Error('ROUTED_PREPARATION_STAGE_BUSY');
    running = true;
    try {
      const admitted = await assertCurrent();
      preparationStartedAt = authority.now();
      if (!Number.isSafeInteger(preparationStartedAt) || preparationStartedAt < acceptedPass!.acceptedAt)
        throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
      const prepared = await prepareTrustedReady(setup, dependencies);
      const preparationCompletedAt = authority.now();
      await assertCurrent();
      const checkpoint: ProducerCheckpoint = {
        key: prepared.key, setupDigest: prepared.setupDigest, intakeDigest: prepared.intakeDigest,
        manifest: prepared.manifest, decision: prepared.decision,
      };
      const manifest = JSON.parse(checkpoint.manifest) as Record<string, unknown>;
      const parsedCta = setup.inputs.cta && parsePromotionCtaLines(setup.inputs.cta.lines);
      if (!editorReceipt || !editorIssuedAt || !preparedDecision || !Number.isSafeInteger(preparationCompletedAt) ||
          !parsedCta || parsedCta.kind !== 'structured' || typeof manifest.contractDigest !== 'string' ||
          !/^[a-f0-9]{64}$/.test(manifest.contractDigest)) throw new Error('ROUTED_PREPARED_EVIDENCE_INCOMPLETE');
      if (editorIssuedAt < preparationStartedAt!) throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
      const subject = {
        ...admitted.binding,
        manifestDigest: prepared.manifestDigest,
        contractDigest: manifest.contractDigest,
        rowDigest: prepared.rowDigest,
        ctaDigest: sha256(JSON.stringify([parsedCta.value.heading, parsedCta.value.body, parsedCta.value.url,
          parsedCta.value.buttonLabel, parsedCta.value.image, parsedCta.value.closingText])),
        initialPassDigest: acceptedPass!.digest,
        preparationStartedAt,
        checkpointDigest: routedStagingReceiptDigest(checkpoint),
        editorDigest: sha256(editorReceipt.payload),
      };
      const producerReceipt = await options.signProducer(subject);
      const producerEvidence = await authority.authenticate('preparedProducer', producerReceipt, subject);
      if (producerEvidence.issuedAt < preparationCompletedAt) throw new Error('ROUTED_PREPARATION_CHRONOLOGY_INVALID');
      await authority.authenticate('preparedEditor', editorReceipt, {
        ...admitted.binding, initialPassDigest: acceptedPass!.digest, preparationStartedAt,
        human: true, decision: preparedDecision,
      }, producerEvidence.issuedAt);
      await assertCurrent();
      return {
        ...prepared,
        evidence: {
          checkpoint, editor: structuredClone(editorReceipt), producer: producerReceipt,
          manifestDigest: prepared.manifestDigest, contractDigest: manifest.contractDigest,
          rowDigest: prepared.rowDigest, ctaDigest: subject.ctaDigest,
          preparationStartedAt, producerIssuedAt: producerEvidence.issuedAt,
        },
      };
    } finally {
      running = false;
    }
  };
}
