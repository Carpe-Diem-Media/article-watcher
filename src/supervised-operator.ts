/** Explicit, draft-only composition for a reviewed private operator binding. */
import { isDeepStrictEqual } from 'node:util';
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

const jobKey = ({ company, job }: ReadySetup) => `package:${company}:${job}`;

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
      return selected ? { kind: 'approved', binding: structuredClone(selected.intake) } : { kind: 'unauthorized_intake' };
    },
    async readSource(value) {
      await currentApproval();
      requireScope(jobs.some(job => isDeepStrictEqual(job.intake, value)));
      return binding.readSource(value);
    },
  };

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

  async function save(phase: 'initialPass' | 'finalPass', value: unknown) {
    const bytes = JSON.stringify(value);
    await currentApproval();
    const envelope = { bytes, digest: ownerDigest(bytes) };
    const created = await passes.create(slot, phase, envelope);
    requireScope(created || isDeepStrictEqual(await passes.readStaged(slot, phase), envelope));
  }
  async function load<T>(phase: 'initialPass' | 'finalPass'): Promise<T> {
    await currentApproval();
    const value = await passes.readStaged(slot, phase) as { bytes?: string; digest?: string } | undefined;
    requireScope(typeof value?.bytes === 'string' && ownerDigest(value.bytes) === value.digest);
    return JSON.parse(value.bytes);
  }
  async function routes() {
    const result = await load<PackageRoute[]>('initialPass');
    requireScope(Array.isArray(result) && result.length === jobs.length);
    return jobs.map(({ setup, namespace }, index) => ({ setup, namespace, route: result[index] }));
  }
  function preparation(job: SupervisedHandoffJob) {
    return createSupervisedPreparation({ job, db, policies, intake, producerDirectory: binding.producerDirectory,
      graph: binding.graph(structuredClone(job)), transport: binding.preparationGraph(structuredClone(job)),
      approvalReference: owner.reference, approvalDigest: approval.digest, ownerActor: owner.actor,
      verifyMutationStaging: () => observe('preparation-mutation', job.setup),
      async assertCurrent() {
        await currentApproval();
        await assertActive();
        requireScope((await routes()).some(approved => isDeepStrictEqual(job, approved)));
      },
    });
  }

  async function checkReady(job: SupervisedHandoffJob, accepted?: SupervisedHandoffEvidence) {
    const { setup, namespace, route } = job;
    const key = jobKey(setup);
    await observe('ready', setup);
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
        (await policyIdentity(parsed)).digest === digest && parsed.fixedSponsorRules.length === jobs.length &&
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
      const resolved: PackageRoute[] = [];
      for (const job of jobs) {
        const { setup, intake: source, namespace } = job;
        requireScope(await readStagingReadyRow(db, jobKey(setup)) === null);
        const preview = await previewRoute({ company: source.company, job: source.job, sourceRevision: source.sourceRevision },
          policies, intake);
        requireScope(preview.kind === 'resolved' && preview.decision.child.termId === setup.destination.category &&
          preview.decision.policy.digest === digest);
        const { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest } = preview;
        const route = { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest };
        await verifyRoutedGraph(setup, namespace, null, binding.graph({ setup, namespace, route }));
        await packages({ setup, namespace, route }).qualify(setup, route, namespace);
        resolved.push(route);
      }
      await save('initialPass', resolved);
    },
    async prepare(company: string, jobId: string) {
      const job = (await routes()).find(({ setup }) => setup.company === company && setup.job === jobId);
      requireScope(job);
      await observe('preparation', job.setup);
      return preparation(job).prepare();
    },
    async qualifyReady() {
      const evidence: SupervisedHandoffEvidence[] = [];
      for (const job of await routes()) evidence.push(await checkReady(job));
      await save('finalPass', evidence);
    },
    async handoff(company: string, jobId: string, attempt: Omit<SupervisedHandoffInput['attempt'], 'operator'>) {
      const pair = await routes();
      const index = pair.findIndex(({ setup }) => setup.company === company && setup.job === jobId);
      requireScope(index >= 0);
      const accepted = await load<SupervisedHandoffEvidence[]>('finalPass');
      requireScope(Array.isArray(accepted) && accepted.length === pair.length);
      const execute = (selected: number, readOnly = false) => {
        const job = pair[selected];
        const key = jobKey(job.setup);
        const evidence = accepted[selected];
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
          },
          async verifyEffect(subject) {
            requireScope(subject.key === key && subject.attempt.id === attempt.id &&
              isDeepStrictEqual(subject.entry.setup, job.setup) && subject.entry.manifestDigest === evidence.manifestDigest);
            await currentApproval();
          },
        });
      };
      const peer = 1 - index;
      const peerRow = await readStagingReadyRow(db, jobKey(pair[peer].setup));
      requireScope(peerRow?.state === 'ready' || peerRow?.state === 'awaiting_editor');
      if (peerRow.state === 'ready') {
        requireScope(index === 0);
        await checkReady(pair[peer], accepted[peer]);
      } else {
        // Terminal replay runs read-back through the same guarded dispatch engine.
        const verified = await execute(peer, true);
        requireScope(verified.length === 1 && verified[0].status === 'fulfilled' && verified[0].value.outcome === 'archived');
      }
      const selected = await readStagingReadyRow(db, jobKey(pair[index].setup));
      requireScope(selected?.state === 'ready' || selected?.state === 'awaiting_editor');
      if (selected.state === 'ready') await checkReady(pair[index], accepted[index]);
      await observe('handoff', pair[index].setup);
      return execute(index, selected.state === 'awaiting_editor');
    },
  };
}

function parseAdvertorialCta(lines: string[]) {
  const parsed = parsePromotionCtaLines(lines);
  if (parsed.kind !== 'structured') return null;
  const { heading, body, url, buttonLabel, image, closingText } = parsed.value;
  return ownerDigest(JSON.stringify([heading, body, url, buttonLabel, image, closingText]));
}
