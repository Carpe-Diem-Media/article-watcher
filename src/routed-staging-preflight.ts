/** Node-only supervised verification. No preparation or dispatch entry point is installed. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RoutePackages } from './routing/route-package';
import type { RoutingPolicies } from './routing/lifecycle';
import type { IntakeDependencies } from './routing/intake';
import { isDigest, sameSite } from './routing/policy';
import { buildArticleHtml, parseAdvertorial } from './article-content';
import type { createRoutedWordPressReader } from './routed-wordpress-read';
import {
  requireRouted, routedStagingReceiptDigest as digest, type RoutedAdmission, type RoutedStagingAuthority,
} from './routed-staging-authority';
import type { SignedReceipt } from './trusted-ready-provider';
import type { ProducerCheckpoint } from './trusted-ready';
import { verifyRoutedGraph, verifyRoutedReadyPackage, readStagingReadyRow,
  type RoutedGraphNamespace, type RoutedReadyInventory } from './staging-preflight';

const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export interface RoutedQualificationJob extends RoutedAdmission {
  namespace: RoutedGraphNamespace;
  observation: {
    provider: string;
    permissions: string;
    isolation: string;
    scannerExclusion: string;
  };
  observationReceipt: SignedReceipt;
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

function validatePair(jobs: RoutedQualification['jobs']) {
  requireRouted(jobs.length === 2 && jobs[0].setup.company !== jobs[1].setup.company &&
    jobs[0].setup.destination.category !== jobs[1].setup.destination.category, 'ROUTED_DISTINCT_JOBS_REQUIRED');
  const ids = new Set<string>();
  const namespaces = new Map<string, RoutedGraphNamespace>();
  const infrastructure = new Set<string>();
  for (const { setup, namespace } of jobs) {
    const { tenant, drive, archiveParent, site, team, channel, mode } = setup.destination;
    requireRouted([tenant, drive, site, team, channel, setup.operator, setup.editor, setup.decision].every(
      value => typeof value === 'string' && value.trim()) && mode === 'workflows-webhook', 'ROUTED_DESTINATION_INVALID');
    const scope = JSON.stringify([tenant, drive]);
    const prior = namespaces.get(scope);
    const lanes = ['00-raw-unedited', '01-ready-for-wp', '02-drafts-created'] as const;
    requireRouted(Object.keys(namespace.lanes).length === lanes.length && Array.isArray(namespace.downloadOrigins) &&
      namespace.downloadOrigins.every(origin => typeof origin === 'string' && origin.startsWith('https://') &&
        new URL(origin).origin === origin) && new Set(namespace.downloadOrigins).size === namespace.downloadOrigins.length,
    'ROUTED_NAMESPACE_INVALID');
    const approvedIds = [namespace.rootId, ...lanes.map(lane => namespace.lanes[lane])];
    requireRouted(approvedIds.every(id => typeof id === 'string' && id.trim()) &&
      new Set(approvedIds).size === approvedIds.length &&
      (!prior || prior.rootId === namespace.rootId && isDeepStrictEqual(prior.lanes, namespace.lanes)),
    'ROUTED_NAMESPACE_INVALID');
    namespaces.set(scope, namespace);
    for (const id of approvedIds) infrastructure.add(JSON.stringify([tenant, drive, id]));
    for (const id of [setup.raw.id, setup.raw.parent, setup.ready.id, setup.ready.parent, archiveParent,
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
}) {
  const { authority, db, policies, intake, graph, wordpress, journal } = host;

  function routing(job: RoutedAdmission) {
    return new RoutePackages(db, policies(structuredClone(job)), intake(structuredClone(job)), authority.routeAuthority(job));
  }

  async function common(input: RoutedQualification) {
    validatePair(input.jobs);
    const jobs = await Promise.all(input.jobs.map(async job => {
      const admitted = await authority.admit(job);
      const references = Object.values(job.observation);
      requireRouted(isDeepStrictEqual(Object.keys(job.observation).sort(), ['isolation', 'permissions', 'provider', 'scannerExclusion']) &&
        references.every(value => typeof value === 'string' && value.trim()), 'ROUTED_OBSERVATION_INCOMPLETE');
      const evidence = await authority.authenticate('observation', job.observationReceipt, {
        ...admitted.binding, namespace: job.namespace, observation: job.observation,
      });
      requireRouted(authority.now() - evidence.issuedAt <= 60_000, 'ROUTED_OBSERVATION_STALE');
      return { job, admitted, subject: { ...admitted.binding, observationDigest: evidence.digest } };
    }));
    const approval = await authority.authenticate('qualification', input.approval, jobs.map(job => job.subject));
    return { jobs, approval };
  }

  async function inspect(input: RoutedQualification) {
    const { jobs, approval } = await common(input);
    const reads = await Promise.allSettled(jobs.map(async ({ job }) => {
      await routing(job).qualify(job.setup, job.route);
      await verifyRoutedGraph(job.setup, job.namespace, null, graph(structuredClone(job)));
    }));
    requireRouted(reads.every(read => read.status === 'fulfilled'), 'ROUTED_NAMESPACE_QUALIFICATION_BLOCKED');
    requireRouted((await common(input)).approval.digest === approval.digest, 'ROUTED_QUALIFICATION_CHANGED');
    return approval.digest;
  }

  async function readySubject(evidence: ReadyEvidence, admitted: Awaited<ReturnType<RoutedStagingAuthority['admit']>>) {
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
    });
    await authority.authenticate('editor', evidence.editor, { ...binding, human: true, decision }, producer.issuedAt);
    return subject;
  }

  async function final(input: RoutedReadyPreflight, selectedKey?: string) {
    requireRouted(Array.isArray(input.packages) && input.packages.length === 2, 'ROUTED_READY_PAIR_REQUIRED');
    const { jobs, approval } = await common(input.qualification);
    const subjects = await Promise.all(jobs.map(({ admitted }, index) => readySubject(input.packages[index], admitted)));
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
    const ready = await authority.authenticate('ready', input.approval, subject);
    // Include prepared identities in the independent common attestation. On singleton recheck
    // the other folder may have moved. Its recorded inventory is authenticated by the receipt.
    const ids = jobs.flatMap(({ admitted }, i) => {
      const { setup } = admitted;
      const { tenant, drive, archiveParent } = setup.destination;
      return [setup.raw.id, setup.raw.parent, setup.ready.id, setup.ready.parent, archiveParent,
        ...setup.originals.map(({ id }) => id), ...inventories[i].artifacts.map(file => file.id)].map(id => JSON.stringify([tenant, drive, id]));
    });
    const infrastructure = new Set(jobs.flatMap(({ job }) => [job.namespace.rootId, ...Object.values(job.namespace.lanes)]
      .map(id => JSON.stringify([job.setup.destination.tenant, job.setup.destination.drive, id]))));
    requireRouted(new Set(ids).size === ids.length && ids.every(id => !infrastructure.has(id)), 'ROUTED_READY_IDENTITY_COLLISION');
    const selected = jobs.filter(({ admitted }) => selectedKey === undefined || admitted.key === selectedKey);
    requireRouted(selected.length > 0, 'ROUTED_SINGLETON_NOT_QUALIFIED');
    const reads = await Promise.allSettled(selected.map(async ({ job, admitted }) => {
      const index = jobs.findIndex(({ admitted: entry }) => entry.key === admitted.key);
      const evidence = input.packages[index];
      const { setup, key, route } = admitted;
      const row = await readStagingReadyRow(db, key);
      const checkpoint = await journal(key);
      requireRouted(row?.state === 'ready' && checkpoint && isDeepStrictEqual(checkpoint, evidence.checkpoint),
        'ROUTED_READY_CHECKPOINT_REQUIRED');
      const snapshot = await verifyRoutedGraph(setup, job.namespace, inventories[index], graph(structuredClone(job)));
      const { article } = await verifyRoutedReadyPackage(setup, evidence, row, checkpoint, route, snapshot);
      const parsed = parseAdvertorial(article.text);
      const observed = await wordpress(structuredClone(job)).inspectDraft({
        site: route.decision.site, packageKey: key, manifestDigest: evidence.manifestDigest,
        categoryIds: [route.decision.child.termId], title: parsed.headline, excerpt: parsed.summary,
        content: buildArticleHtml(parsed), focusKeyword: parsed.seoKeywords[0] ?? parsed.headline, description: parsed.summary,
      });
      requireRouted(sameSite(observed.site, route.decision.site) && observed.complete && observed.matches.length === 0,
        'ROUTED_EXISTING_OR_UNCERTAIN_DRAFT');
      await routing(job).qualify(setup, route, checkpoint);
      requireRouted(isDeepStrictEqual(await readStagingReadyRow(db, key), row) &&
        isDeepStrictEqual(await journal(key), checkpoint), 'ROUTED_READY_CHECKPOINT_CHANGED');
    }));
    requireRouted(reads.every(read => read.status === 'fulfilled'), 'ROUTED_READY_JOB_BLOCKED');
    await common(input.qualification);
    await authority.authenticate('ready', input.approval, subject);
    return ready.digest;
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
    execute(): never { throw new Error('ROUTED_PROVIDER_WRITES_DISABLED'); },
  };
}
