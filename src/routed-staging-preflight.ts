/** Node-only supervised verification. No preparation or dispatch entry point is installed. */
import { createHash } from 'node:crypto';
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
  requireRouted, routedStagingReceiptDigest as digest, type RoutedAdmission, type RoutedStagingAuthority,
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

type PassInput = {
  phase: 'initialPass'; input: RoutedQualification;
} | {
  phase: 'finalPass'; input: RoutedReadyPreflight; initialDigest: string;
};

type PassEnvelope = {
  phase: PassInput['phase'];
  evidence: string;
  completedAt: number;
  resultDigest: string;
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

export function createRoutedStagingPreflight(host: {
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
  durablePass?: { directory: string; sign(payload: string): Promise<string> };
}) {
  const { authority, db, policies, intake, graph, wordpress, journal } = host;
  const durable = host.durablePass && { ...host.durablePass };
  const store = durable && createRoutedPassStore(durable.directory);

  type Timing = { explicit: true; at?: number };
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

  async function inspect(input: RoutedQualification, timing?: Timing) {
    const { jobs, approval } = await common(input, timing);
    const reads = await Promise.allSettled(jobs.map(async ({ job }) => {
      await routing(job).qualify(job.setup, job.route, job.namespace);
      await verifyRoutedGraph(job.setup, job.namespace, null, graph(structuredClone(job)));
    }));
    requireRouted(reads.every(read => read.status === 'fulfilled'), 'ROUTED_NAMESPACE_QUALIFICATION_BLOCKED');
    requireRouted((await common(input, timing)).approval.digest === approval.digest, 'ROUTED_QUALIFICATION_CHANGED');
    return approval.digest;
  }

  async function readySubject(evidence: ReadyEvidence, admitted: Admitted, at?: number) {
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
      isDeepStrictEqual(manifest.approval, { actor: decision.actor, binding: decision.binding }),
    'ROUTED_EDITOR_BINDING_INVALID');
    const subject = { ...binding, manifestDigest, contractDigest, rowDigest, ctaDigest };
    // The producer signs the completed checkpoint and exact editor receipt. The editor signed before production.
    const producer = await authority.authenticate('producer', evidence.producer, {
      ...subject, checkpointDigest: digest(checkpoint), editorDigest: hash(evidence.editor.payload),
    }, at);
    await authority.authenticate('editor', evidence.editor, { ...binding, human: true, decision }, producer.issuedAt);
    return { subject, producer };
  }

  async function authenticateReady(input: RoutedReadyPreflight, timing?: Timing) {
    requireRouted(Array.isArray(input.packages) && input.packages.length === 2, 'ROUTED_READY_PAIR_REQUIRED');
    const { jobs, approval } = await common(input.qualification, timing);
    const packages = await Promise.all(jobs.map(({ admitted }, index) => readySubject(input.packages[index], admitted, timing?.at)));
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

  async function checkReadyJob(job: RoutedAdmission, admitted: Admitted, evidence: ReadyEvidence) {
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
      content: buildArticleHtml(parsed), focusKeyword: parsed.seoKeywords[0] ?? parsed.headline, description: parsed.summary,
    });
    requireRouted(sameSite(observed.site, route.decision.site) && observed.complete && observed.matches.length === 0,
      'ROUTED_EXISTING_OR_UNCERTAIN_DRAFT');
    await routing(job).qualify(setup, route, job.namespace, checkpoint);
    requireRouted(isDeepStrictEqual(await readStagingReadyRow(db, key), row) &&
      isDeepStrictEqual(await journal(key), checkpoint), 'ROUTED_READY_CHECKPOINT_CHANGED');
  }

  async function final(input: RoutedReadyPreflight, selectedKey?: string, timing?: Timing) {
    const { jobs, ready } = await authenticateReady(input, timing);
    const selected = jobs.flatMap(({ job, admitted }, index) =>
      selectedKey === undefined || admitted.key === selectedKey ? [{ job, admitted, evidence: input.packages[index] }] : []);
    requireRouted(selected.length > 0, 'ROUTED_SELECTED_JOB_UNKNOWN');
    const reads = await Promise.allSettled(selected.map(({ job, admitted, evidence }) => checkReadyJob(job, admitted, evidence)));
    requireRouted(reads.every(read => read.status === 'fulfilled'), 'ROUTED_READY_JOB_BLOCKED');
    await authenticateReady(input, timing);
    return ready.digest;
  }

  async function verifyPass(record: PassEnvelope, scope: string, initial?: Awaited<ReturnType<typeof readInitial>>) {
    const { receipt, completedAt, resultDigest, phase, evidence } = record;
    requireRouted(isDeepStrictEqual(Object.keys(record).sort(), ['completedAt', 'evidence', 'phase', 'receipt', 'resultDigest']) &&
      typeof evidence === 'string', 'ROUTED_PASS_FILE_INVALID');
    const issuedAt = JSON.parse(receipt.payload).issuedAt;
    requireRouted(Number.isSafeInteger(completedAt) && completedAt > 0 && completedAt <= issuedAt &&
      issuedAt - completedAt <= 60_000 && isDigest(resultDigest), 'ROUTED_PASS_CHRONOLOGY_INVALID');
    const authenticated = await authority.authenticate(phase, receipt,
      { scope, result: 'PASS', completedAt, resultDigest, evidenceDigest: hash(evidence) }, issuedAt);
    requireRouted(authenticated.expiresAt === issuedAt + 60_000, 'ROUTED_PASS_CHRONOLOGY_INVALID');
    const payload: PassInput = JSON.parse(evidence);
    requireRouted(JSON.stringify(payload) === evidence && payload.phase === phase, 'ROUTED_PASS_FILE_INVALID');
    const timing = { explicit: true, at: completedAt } as const;
    if (payload.phase === 'initialPass') {
      requireRouted(scope === routedPassScope(payload.input.jobs), 'ROUTED_PASS_SCOPE_INVALID');
      requireRouted((await common(payload.input, timing)).approval.digest === resultDigest, 'ROUTED_PASS_RESULT_INVALID');
    } else {
      requireRouted(initial && payload.initialDigest === initial.digest, 'ROUTED_INITIAL_PASS_REQUIRED');
      assertRenewedPair(payload.input, initial);
      requireRouted((await authenticateReady(payload.input, timing)).ready.digest === resultDigest, 'ROUTED_PASS_RESULT_INVALID');
    }
    return { digest: authenticated.digest, completedAt, payload };
  }

  async function readInitial(scope: string): Promise<{ digest: string; completedAt: number; input: RoutedQualification }> {
    const record = await store?.read(scope, 'initialPass') as PassEnvelope | undefined;
    requireRouted(record?.phase === 'initialPass', 'ROUTED_INITIAL_PASS_REQUIRED');
    const accepted = await verifyPass(record, scope);
    requireRouted(accepted.payload.phase === 'initialPass', 'ROUTED_INITIAL_PASS_REQUIRED');
    return { digest: accepted.digest, completedAt: accepted.completedAt, input: accepted.payload.input };
  }

  function assertRenewedPair(input: RoutedReadyPreflight, initial: Awaited<ReturnType<typeof readInitial>>) {
    requireRouted(input.qualification.jobs.length === 2 &&
      input.qualification.jobs.every((job, i) => {
        const original = initial.input.jobs[i];
        return isDeepStrictEqual(job.setup, original.setup) && isDeepStrictEqual(job.route, original.route) &&
          isDeepStrictEqual(job.namespace, original.namespace) && job.observedAt! >= initial.completedAt &&
          job.observationReceipt.payload !== original.observationReceipt.payload;
      }), 'ROUTED_RENEWED_PAIR_REQUIRED');
  }

  async function assertCurrent(input: RoutedQualification | RoutedReadyPreflight) {
    const timing = { explicit: true } as const;
    const ready = 'packages' in input ? input : undefined;
    const qualification = 'qualification' in input ? input.qualification : input;
    if (ready) await authenticateReady(ready, timing);
    else await common(qualification, timing);
    // Asynchronous withdrawal checks can cross expiry even after an earlier receipt was verified.
    const now = authority.now();
    const receipts = qualification.jobs.flatMap(job => [...Object.values(job.receipts), job.observationReceipt]);
    receipts.push(qualification.approval);
    if (ready) receipts.push(ready.approval, ...ready.packages.map(item => item.producer));
    requireRouted(qualification.jobs.every(job => now - job.observedAt! <= 60_000) &&
      receipts.every(receipt => now < JSON.parse(receipt.payload).expiresAt), 'ROUTED_AUTHORITY_STALE');
  }

  async function recordPass(input: PassInput, scope: string, initial?: Awaited<ReturnType<typeof readInitial>>) {
    requireRouted(store && durable, 'ROUTED_PASS_STORE_REQUIRED');
    const evidence = JSON.stringify(input);
    async function accept(existing: unknown) {
      const record = existing as PassEnvelope | undefined;
      requireRouted(record?.phase === input.phase && record.evidence === evidence, 'ROUTED_PASS_CONFLICT');
      return (await verifyPass(record, scope, initial)).digest;
    }
    const existing = await store.read(scope, input.phase);
    if (existing !== undefined) return accept(existing);
    const timing = { explicit: true } as const;
    if (input.phase === 'finalPass') {
      requireRouted(initial && initial.digest === input.initialDigest, 'ROUTED_INITIAL_PASS_REQUIRED');
      assertRenewedPair(input.input, initial);
    }
    const resultDigest = input.phase === 'initialPass'
      ? await inspect(input.input, timing) : await final(input.input, undefined, timing);
    await assertCurrent(input.input);
    const completedAt = authority.now();
    // A1's setup and checkpoint digests use their original JSON bytes. Keep those bytes intact
    // inside the canonical, signed envelope instead of reserializing nested evidence.
    const issuedAt = authority.now();
    const payload = authority.receiptPayload(input.phase,
      { scope, result: 'PASS', completedAt, resultDigest, evidenceDigest: hash(evidence) }, issuedAt, issuedAt + 60_000);
    const receipt = { payload, signature: await durable.sign(payload) };
    const record: PassEnvelope = { phase: input.phase, evidence, completedAt, resultDigest, receipt };
    await verifyPass(record, scope, initial);
    if (initial) requireRouted((await readInitial(scope)).digest === initial.digest, 'ROUTED_INITIAL_PASS_REQUIRED');
    await assertCurrent(input.input);
    await store.create(scope, input.phase, record);
    return accept(await store.read(scope, input.phase));
  }

  async function renew(input: RoutedSingletonRenewal) {
    const { scope, job, peer, peerReceipt } = input;
    const initial = await readInitial(scope);
    const record = await store?.read(scope, 'finalPass') as PassEnvelope | undefined;
    requireRouted(record?.phase === 'finalPass', 'ROUTED_FINAL_PASS_REQUIRED');
    const accepted = await verifyPass(record, scope, initial);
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
      requireRouted(disposition.issuedAt >= accepted.completedAt, 'ROUTED_PEER_DISPOSITION_INVALID');
      await authority.admit(job);
      const observation = await observe(job, admitted, { explicit: true });
      const now = authority.now();
      requireRouted(observation.providerTime >= accepted.completedAt &&
        job.observationReceipt.payload !== previous.observationReceipt.payload &&
        now < disposition.expiresAt && now < observation.expiresAt &&
        Object.values(job.receipts).every(receipt => now < JSON.parse(receipt.payload).expiresAt),
      'ROUTED_RENEWAL_STALE');
      return digest({ scope, finalPassDigest: accepted.digest, key: admitted.key, observationDigest: observation.digest,
        dispositionDigest: disposition.digest });
    }

    await current();
    await checkReadyJob(job, admitted, approved.packages[index]);
    requireRouted(isDeepStrictEqual(await readStagingReadyRow(db, peerKey), peerRow), 'ROUTED_PEER_DISPOSITION_CHANGED');
    const currentInitial = await readInitial(scope);
    requireRouted((await verifyPass(record, scope, currentInitial)).digest === accepted.digest &&
      isDeepStrictEqual(await store?.read(scope, 'finalPass'), record), 'ROUTED_FINAL_PASS_CHANGED');
    return current();
  }

  async function result(run: () => Promise<string>) {
    try { return { status: 'PASS' as const, writes: 'WRITES_DISABLED' as const, evidenceDigest: await run() }; }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = /^ROUTED_[A-Z_]+$/.test(message) ? message : 'ROUTED_EVIDENCE_UNAVAILABLE';
      return { status: 'BLOCKED' as const, writes: 'WRITES_DISABLED' as const, code };
    }
  }

  return {
    qualify(input: RoutedQualification) { return result(() => inspect(structuredClone(input))); },
    preflight(input: RoutedReadyPreflight) { return result(() => final(structuredClone(input))); },
    recheckSingleton(input: RoutedReadyPreflight, key: string) { return result(() => final(structuredClone(input), key)); },
    /** Historical verification authenticates independent acceptance. It has no executable grant. */
    verifyHistorical(receipt: SignedReceipt, subject: {
      key: string; qualificationDigest: string; readyDigest: string; terminalReadbackDigest: string;
    }) {
      return result(async () => (await authority.authenticate('historical', structuredClone(receipt), structuredClone(subject))).digest);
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
        return recordPass({ phase: 'finalPass', input: checked, initialDigest: initial.digest }, scope, initial);
      });
    },
    renewSingleton(input: RoutedSingletonRenewal) {
      return result(() => renew(structuredClone(input)));
    },
    execute(): never { throw new Error('ROUTED_PROVIDER_WRITES_DISABLED'); },
  };
}
