/** Owner-authorized deterministic preparation for one routed package. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { prepareTrustedReady, type ProducerCheckpoint, type ProducerDependencies, type ReadySetup } from './trusted-ready';
import { createFileProducerSession, readSupervisedProducerRecord } from './trusted-ready-provider';
import { createRoutedTrustedReadyGraphStorage, type TrustedReadyGraphTransport } from './trusted-ready-graph';
import { RoutePackages, type PackageRoute, type RoutePackageAuthority } from './routing/route-package';
import type { RoutingPolicies } from './routing/lifecycle';
import type { IntakeDependencies } from './routing/intake';
import type { RoutedGraphNamespace } from './staging-preflight';
import { verifyRoutedGraph } from './staging-preflight';
import type { Binding } from './editorial-transform';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hashText = (value: string) => createHash('sha256').update(value).digest('hex');

export interface SupervisedPreparationJob {
  setup: ReadySetup;
  route: PackageRoute;
  namespace: RoutedGraphNamespace;
}

/** Runs Option B release under a current owner decision. No editor approval is represented. */
export function createSupervisedPreparation(options: {
  job: SupervisedPreparationJob;
  db: D1Database;
  producerDirectory: string;
  policies: RoutingPolicies;
  intake: IntakeDependencies;
  graph: Parameters<typeof verifyRoutedGraph>[3];
  transport: TrustedReadyGraphTransport;
  assertCurrent(): Promise<void>;
  verifyMutationStaging(): Promise<void>;
  expectedRawETag?: string;
  approvalReference: string;
  approvalDigest: string;
  ownerActor: string;
}) {
  options = { ...options, job: structuredClone(options.job) };
  const { setup, route, namespace } = options.job;
  const provenance = { kind: 'owner-authorized-machine-release' as const,
    approvalReference: options.approvalReference, approvalDigest: options.approvalDigest,
    ownerActor: options.ownerActor };
  if (setup.admissionMode !== 'route-aware-v2' || !options.approvalReference.trim() ||
      !/^[a-f0-9]{64}$/.test(options.approvalDigest) || !options.ownerActor.trim() ||
      JSON.stringify([...options.transport.transferOrigins].sort()) !==
        JSON.stringify([...namespace.downloadOrigins].sort())) throw new Error('SUPERVISED_PREPARATION_BINDING_INVALID');

  const authority: RoutePackageAuthority = {
    machineReleaseProvenance: { kind: provenance.kind, approvalReference: provenance.approvalReference,
      approvalDigest: provenance.approvalDigest, ownerActor: provenance.ownerActor },
    async mode(bound) {
      if (!isDeepStrictEqual(bound, setup)) return null;
      await options.assertCurrent();
      return 'route-aware-v2';
    },
    async authorize(request) {
      if (!isDeepStrictEqual(request.setup, setup) || !isDeepStrictEqual(request.route, route) ||
          !['intake', 'approval', 'stage', 'pin', 'release', 'dispatch', 'terminal', 'terminal'].includes(request.phase)) return false;
      await options.assertCurrent();
      if (request.candidateApproval && !isDeepStrictEqual(request.candidateApproval.provenance, {
        kind: provenance.kind, approvalReference: provenance.approvalReference, approvalDigest: provenance.approvalDigest,
        ownerActor: provenance.ownerActor,
      })) return false;
      return true;
    },
  };
  const routing = new RoutePackages(options.db, options.policies, options.intake, authority);
  const storage = createRoutedTrustedReadyGraphStorage(setup, options.transport, async (bound, phase) => {
    if (!isDeepStrictEqual(bound, setup)) throw new Error('SUPERVISED_PREPARATION_BINDING_INVALID');
    if (phase === 'mutation') await options.verifyMutationStaging();
    await options.assertCurrent();
  }, () => verifyRoutedGraph(setup, namespace, null, options.graph, 'hierarchy', undefined, options.expectedRawETag));
  const exclusive = createFileProducerSession({
    directory: options.producerDirectory,
    setup,
    supervisedProvenance: provenance,
    assertAuthorization: options.assertCurrent,
    async validateCheckpoint(checkpoint, _proof, purpose) {
      await options.assertCurrent();
      if (checkpoint.setupDigest !== hash(setup) || checkpoint.decision.actor !== options.ownerActor ||
          checkpoint.decision.provenance?.kind !== provenance.kind ||
          checkpoint.decision.provenance.approvalReference !== provenance.approvalReference ||
          checkpoint.decision.provenance.approvalDigest !== provenance.approvalDigest ||
          (purpose === 'record' && checkpoint.decision.action !== 'approve'))
        throw new Error('SUPERVISED_PRODUCER_BINDING_INVALID');
    },
  });
  const dependencies: ProducerDependencies = {
    db: options.db,
    databaseId: setup.databaseId,
    storage,
    exclusive,
    routing,
    machineReleaseProvenance: { kind: provenance.kind, approvalReference: provenance.approvalReference,
      approvalDigest: provenance.approvalDigest, ownerActor: provenance.ownerActor },
    async verifySetup(value) {
      if (!isDeepStrictEqual(value, setup)) throw new Error('SUPERVISED_PREPARATION_BINDING_INVALID');
      await options.assertCurrent();
    },
    async review(candidate: { binding: Binding; article: string; report: string; featured: ReadySetup['featured'] }) {
      await options.assertCurrent();
      return {
        binding: structuredClone(candidate.binding),
        actor: options.ownerActor,
        action: 'approve' as const,
        reason: `Owner-authorized deterministic release under ${options.approvalReference}`,
        provenance: { kind: provenance.kind, approvalReference: provenance.approvalReference,
          approvalDigest: provenance.approvalDigest, ownerActor: provenance.ownerActor },
      };
    },
  };

  let running = false;
  return {
    async prepare() {
      if (running) throw new Error('SUPERVISED_PREPARATION_BUSY');
      running = true;
      try {
        await options.assertCurrent();
        const prepared = await prepareTrustedReady(setup, dependencies);
        await options.assertCurrent();
        return prepared;
      } finally { running = false; }
    },
    async read(): Promise<ProducerCheckpoint | null> {
      await options.assertCurrent();
      const record = await readSupervisedProducerRecord(options.producerDirectory, setup, provenance);
      if (!record) return null;
      await options.assertCurrent();
      const row = await options.db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?')
        .bind(record.checkpoint.key).first<{ job_key: string; intake_digest: string; state: string;
          manifest: string; manifest_digest: string; evidence: string }>();
      const manifestDigest = hashText(record.checkpoint.manifest);
      const terminal = row?.state === 'awaiting_editor';
      if (!row || row.job_key !== record.checkpoint.key || !['ready', 'awaiting_editor'].includes(row.state) ||
          row.intake_digest !== record.checkpoint.intakeDigest || row.manifest !== record.checkpoint.manifest ||
          row.manifest_digest !== manifestDigest || (!terminal && row.evidence !== JSON.stringify({
            decision: record.checkpoint.decision, manifestDigest }))) throw new Error('SUPERVISED_READY_RECORD_MISMATCH');
      await routing.verifyPinned(setup, route, terminal ? 'terminal' : 'dispatch', record.checkpoint);
      await options.assertCurrent();
      return structuredClone(record.checkpoint);
    },
  };
}
