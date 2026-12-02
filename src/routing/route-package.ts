import { matchesReviewedReadyPin } from '../reviewed-ready';
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from '../article-pipeline';
import { manifestApproval, matchesReleaseActor, type MachineReleaseProvenance, type ReviewDecision } from '../local-article-journey';
import type { ReadySetup } from '../trusted-ready';
import { canonicalJson, sha256 } from './canonical';
import { categoryRegistry } from './category-registry';
import { resolveFixedSponsor } from './fixed-sponsor';
import { bindingIdentity, isCurrentIntake, verifyIntake, type IntakeDependencies } from './intake';
import type { RoutingPolicies } from './lifecycle';
import { byteLength, isDigest, sameSite } from './policy';
import { previewRoute, type RouteDecision } from './preview';

export type PackageMode = 'legacy-v1' | 'route-aware-v2';
export interface PackageRoute {
  decision: RouteDecision;
  decisionId: string;
  decisionDigest: string;
  activeFence: string;
  intakeAuthorityDigest: string;
}

interface Checkpoint { intakeDigest: string; manifest: string; decision: ReviewDecision }
type PreparationPhase = 'approval' | 'stage' | 'pin' | 'release';
export type PinnedPhase = 'dispatch' | 'draft' | 'media' | 'promotion' | 'teams' | 'archive' | 'handoff' | 'terminal' | 'reconcile';
interface Disposition {
  reference: string;
  reason: string;
  stoppedWriterEvidence: string;
  settledEffectsEvidence: string;
  journalDigest: string | null;
}

export interface RoutePackageAuthority {
  machineReleaseProvenance?: MachineReleaseProvenance;
  /** Authenticate mode from separately authorized setup, before inspecting manifest data. */
  mode(setup: ReadySetup): Promise<PackageMode | null>;
  /** Verify the exact current grants, scope, approval and permitted phase. */
  authorize(request: {
    phase: PreparationPhase | PinnedPhase | 'intake' | 'recover-owner' | 'retire' | 'qualification';
    setup: ReadySetup;
    route: PackageRoute;
    checkpoint?: Checkpoint;
    ownerFence?: string;
    candidateApproval?: ReviewDecision;
    replacement?: ReadySetup;
    disposition?: Disposition;
  }): Promise<boolean>;
}

export interface RoutePreparation {
  route: PackageRoute;
  begin(intakeDigest: string, evidence: string): Promise<boolean>;
  verify(phase: PreparationPhase, checkpoint?: Checkpoint, candidateApproval?: ReviewDecision): Promise<void>;
  commit(checkpoint: Checkpoint): Promise<void>;
}

export async function selectPackageMode(setup: ReadySetup, routing?: RoutePackages): Promise<PackageMode> {
  if (routing) return routing.mode(setup);
  // Compatibility for existing exact, independently authenticated v1 setup bytes.
  if (setup.admissionMode !== undefined) throw new Error('Explicit package admission requires mode authority');
  return 'legacy-v1';
}

type JourneyRow = {
  state: string; intake_digest: string; manifest: string | null; manifest_digest: string | null; evidence: string;
};
type PinRow = {
  route: string; manifest_digest: string; intake_digest: string; active_fence: string;
  site_key: string; environment: string; policy_revision: string; policy_digest: string;
  source_revision: string; decision_digest: string;
};

function requireRoute(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const keyFor = (setup: ReadySetup) => preparedArticleKey(setup.company, setup.job);
const previewInput = (setup: ReadySetup) => ({ company: setup.company, job: setup.job, sourceRevision: setup.editorialRevision });
const readyEvidence = (checkpoint: Checkpoint, digest: string) =>
  JSON.stringify({ decision: checkpoint.decision, manifestDigest: digest });

export class RoutePackages {
  constructor(private readonly db: D1Database, private readonly policies: RoutingPolicies,
    private readonly intake: IntakeDependencies, private readonly authority: RoutePackageAuthority) {}

  async mode(setup: ReadySetup): Promise<PackageMode> {
    const mode = await this.authority.mode(structuredClone(setup));
    requireRoute((mode === 'route-aware-v2' && setup.admissionMode === mode) ||
      (mode === 'legacy-v1' && (setup.admissionMode === undefined || setup.admissionMode === mode)),
    'Missing or conflicting package admission authority');
    return mode;
  }

  private row(key: string) {
    return this.db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?').bind(key).first<JourneyRow>();
  }

  private pin(key: string) {
    return this.db.prepare(`SELECT route, manifest_digest, intake_digest, active_fence, site_key, environment,
      policy_revision, policy_digest, source_revision, decision_digest FROM routing_job_pins WHERE job_key = ?`)
      .bind(key).first<PinRow>();
  }

  private event(key: string, stage: string) {
    return this.db.prepare('SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = ? ORDER BY sequence LIMIT 1')
      .bind(key, stage).first<string>('evidence');
  }

  private async seed(key: string): Promise<PackageRoute> {
    const evidence = await this.event(key, 'received');
    const seed = evidence ? JSON.parse(evidence) : null;
    requireRoute(seed?.admissionMode === 'route-aware-v2' && seed.route, 'Missing originally admitted route');
    return seed.route;
  }

  private async authorize(request: Parameters<RoutePackageAuthority['authorize']>[0]) {
    requireRoute(await this.authority.authorize(structuredClone(request)) === true,
      'Package route authority denied at ' + request.phase);
  }

  private async verifyRoute(setup: ReadySetup, route: PackageRoute,
    phase: PreparationPhase | PinnedPhase | 'intake' | 'qualification', historical: boolean, checkpoint?: Checkpoint,
    recheck?: () => Promise<void>, candidateApproval?: ReviewDecision) {
    requireRoute(await this.mode(setup) === 'route-aware-v2', 'Route-aware admission is required');
    const { decision, decisionId, decisionDigest, activeFence } = route;
    const { policy: binding, site } = decision;
    const { destination } = setup;
    requireRoute(decision.company === setup.company && decision.job === setup.job &&
      decision.sourceRevision === setup.editorialRevision && decision.profile === 'sponsored' &&
      decision.admissionMode === 'route-aware-v2' && site.origin === destination.wpOrigin &&
      site.endpoint === destination.wpEndpoint && site.databaseFingerprint === destination.databaseFingerprint &&
      site.uploadsFingerprint === destination.uploadsFingerprint && decision.child.termId === destination.category &&
      isDigest(decisionDigest) && await sha256(canonicalJson(decision)) === decisionDigest &&
      await sha256(canonicalJson([setup.company, setup.job, decisionDigest])) === decisionId,
    'Route decision does not match the approved setup');

    await this.authorize({ setup, route, phase, checkpoint, candidateApproval });
    const verified = await verifyIntake(previewInput(setup), this.intake);
    requireRoute(verified.kind === 'verified', 'Exact route intake is no longer authorized');
    const { binding: approved } = verified;
    const { location } = approved;
    requireRoute(await sha256(bindingIdentity(approved)) === route.intakeAuthorityDigest,
      'Route intake authority differs from its admitted binding');
    requireRoute(location.tenant === destination.tenant && location.site === destination.site &&
      location.drive === destination.drive && isDeepStrictEqual(location.raw, setup.raw) &&
      isDeepStrictEqual(location.ready, setup.ready) && location.archive.id === destination.archiveParent &&
      sameSite(approved.destination, site) && approved.campaign?.id === decision.campaignId &&
      isDeepStrictEqual([...approved.originals].sort((a, b) => a.id.localeCompare(b.id)),
        setup.originals.map(({ id, parent, etag, sha256 }) => ({ id, parent, etag, sha256 }))
          .sort((a, b) => a.id.localeCompare(b.id))), 'Route and setup source authority differ');

    const readOnly = phase === 'terminal' || phase === 'reconcile';
    const policy = await this.policies.readRouteRevision(binding.revision, binding.digest, activeFence, historical, readOnly);
    const rule = resolveFixedSponsor(policy, decision.company, decision.campaignId);
    const registry = categoryRegistry(policy.categories);
    requireRoute(rule.kind === 'match' && rule.rule.key === decision.ruleKey && rule.rule.categoryKey === decision.child.key &&
      policy.policyKey === binding.key && sameSite(policy.site, site) &&
      isDeepStrictEqual(registry.get(decision.child.key), decision.child) &&
      isDeepStrictEqual(registry.get(decision.child.parentKey ?? ''), decision.parent),
    'Route is inconsistent with the immutable policy');

    if (!readOnly) {
      const taxonomy = await this.policies.checkTaxonomy(policy);
      requireRoute(taxonomy.kind === 'verified', 'Current route taxonomy is invalid');
    }
    requireRoute(await isCurrentIntake(approved, this.intake), 'Exact route intake changed during verification');
    await this.authorize({ setup, route, phase, checkpoint, candidateApproval });
    await recheck?.();
    if (!readOnly) {
      await this.policies.assertRouteAuthority(binding.revision, binding.digest, activeFence, historical);
      requireRoute(await this.policies.matchesRouteFence(binding.revision, binding.digest, activeFence, historical),
        'Route policy fence or eligibility changed');
    }
    return location;
  }

  /** Check current intake, policy and taxonomy without acquiring a writer or releasing READY. */
  async qualify(setup: ReadySetup, route: PackageRoute, namespace: { rootId: string; companyId: string }, checkpoint?: Checkpoint) {
    if (checkpoint) {
      const digest = await sha256(checkpoint.manifest);
      const row = await this.row(keyFor(setup));
      requireRoute(row?.state === 'ready' && row.manifest === checkpoint.manifest &&
        row.intake_digest === checkpoint.intakeDigest && row.evidence === readyEvidence(checkpoint, digest) &&
        isDeepStrictEqual(await this.readPinned(setup, digest), route), 'READY qualification pin mismatch');
    }
    const location = await this.verifyRoute(setup, route, 'qualification', !!checkpoint, checkpoint);
    requireRoute(location.companyLane.id === namespace.companyId &&
      location.companyLane.parent === namespace.rootId && location.archive.parent === namespace.companyId,
    'Route and setup company namespace differ');
  }

  async readPinned(setup: ReadySetup, digest: string): Promise<PackageRoute> {
    const key = keyFor(setup);
    const [row, pin] = await Promise.all([this.row(key), this.pin(key)]);
    requireRoute(row && pin && ['ready', 'awaiting_editor'].includes(row.state) && row.manifest &&
      row.manifest_digest === digest && await sha256(row.manifest) === digest &&
      pin.manifest_digest === digest && row.intake_digest === pin.intake_digest,
    'Missing or conflicting pinned READY checkpoint');
    const route: PackageRoute = JSON.parse(pin.route);
    const { site, policy, sourceRevision } = route.decision;
    requireRoute(pin.site_key === site.siteKey && pin.environment === site.environment &&
      pin.policy_revision === policy.revision && pin.policy_digest === policy.digest &&
      pin.source_revision === sourceRevision && pin.decision_digest === route.decisionDigest &&
      pin.active_fence === route.activeFence && isDeepStrictEqual(await this.seed(key), route) &&
      isDeepStrictEqual(JSON.parse(row.manifest).route, route), 'Pin does not match intake and manifest');
    return route;
  }

  async verifyPinned(setup: ReadySetup, route: PackageRoute, phase: PinnedPhase | 'release',
    checkpoint: Checkpoint, recheck?: () => Promise<void>) {
    const key = keyFor(setup);
    const row = await this.row(key);
    const digest = await sha256(checkpoint.manifest);
    requireRoute(row?.intake_digest === checkpoint.intakeDigest && row.manifest === checkpoint.manifest &&
      (row.state === 'awaiting_editor' && phase === 'terminal' || row.evidence === readyEvidence(checkpoint, digest)) &&
      isDeepStrictEqual(await this.readPinned(setup, digest), route), 'Exact approved pin or READY evidence changed');
    await this.verifyRoute(setup, route, phase, true, checkpoint, recheck);
  }

  private async exclusive<T>(setup: ReadySetup, route: PackageRoute, assertOwner: () => Promise<void>,
    work: (fence: string, current: () => Promise<void>) => Promise<T>): Promise<T> {
    const key = keyFor(setup);
    const owner = () => this.db.prepare('SELECT fence FROM routing_job_owners WHERE job_key = ?').bind(key).first<string>('fence');
    const fence = crypto.randomUUID();
    await assertOwner();
    const previous = await owner();
    if (previous) await this.authorize({ setup, route, phase: 'recover-owner', ownerFence: previous });
    await assertOwner();
    const claimed = previous ? await this.db.prepare('UPDATE routing_job_owners SET fence = ? WHERE job_key = ? AND fence = ?')
      .bind(fence, key, previous).run() :
      await this.db.prepare('INSERT INTO routing_job_owners (job_key, fence) VALUES (?, ?) ON CONFLICT DO NOTHING')
        .bind(key, fence).run();
    requireRoute(claimed.meta.changes === 1, 'Routing ownership was acquired by another session');
    try {
      return await work(fence, async () => {
        await assertOwner();
        requireRoute(await owner() === fence, 'Route ownership fence changed');
      });
    } finally {
      await this.db.prepare('DELETE FROM routing_job_owners WHERE job_key = ? AND fence = ?').bind(key, fence).run();
    }
  }

  async withPreparation<T>(setup: ReadySetup, assertOwner: () => Promise<void>,
    work: (session: RoutePreparation) => Promise<T>): Promise<T> {
    requireRoute(await this.mode(setup) === 'route-aware-v2', 'Route-aware preparation requires authenticated mode');
    const key = keyFor(setup);
    const existing = await this.row(key);
    requireRoute(!existing || !['retired', 'rejected'].includes(existing.state), 'Preparation is terminal');
    const route = existing ? await this.seed(key) : await this.resolve(setup);
    return this.exclusive(setup, route, assertOwner, async (fence, current) => {
      let approved: ReviewDecision | undefined;
      return work({
        route: structuredClone(route),
        begin: (digest, evidence) => this.begin(setup, route, fence, current, digest, evidence),
        verify: async (phase, checkpoint, decision) => {
          if (phase === 'release') {
            requireRoute(checkpoint, 'Release requires the exact producer checkpoint');
            return this.verifyPinned(setup, route, phase, checkpoint, current);
          }
          if (phase === 'stage') requireRoute(approved?.action === 'approve', 'Staging requires current candidate approval');
          await this.verifyRoute(setup, route, phase, false, checkpoint, current, decision ?? approved);
          if (phase === 'approval' && decision) {
            if (decision.action === 'approve') await this.recordApproval(setup, route, fence, decision);
            approved = structuredClone(decision);
          }
        },
        commit: checkpoint => this.commit(setup, route, fence, current, checkpoint),
      });
    });
  }

  private async resolve(setup: ReadySetup): Promise<PackageRoute> {
    const preview = await previewRoute(previewInput(setup), this.policies, this.intake);
    requireRoute(preview.kind === 'resolved', 'Route intake held: ' + (preview.kind === 'hold' ? preview.code : 'unknown'));
    const { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest } = preview;
    return { decision, decisionId, decisionDigest, activeFence, intakeAuthorityDigest };
  }

  private async begin(setup: ReadySetup, route: PackageRoute, fence: string, current: () => Promise<void>,
    digest: string, evidence: string) {
    const key = keyFor(setup);
    const row = await this.row(key);
    requireRoute(byteLength(evidence) <= 256_000, 'Route intake evidence exceeds its bound');
    const { admissionMode, route: submitted, ...snapshot } = JSON.parse(evidence);
    requireRoute(admissionMode === 'route-aware-v2' && isDeepStrictEqual(submitted, route) &&
      await sha256(JSON.stringify(snapshot)) === digest && isDigest(snapshot.contractDigest),
    'Invalid route intake evidence');
    if (row) {
      requireRoute(row.intake_digest === digest && isDeepStrictEqual(await this.seed(key), route) &&
        !['rejected', 'retired'].includes(row.state), 'Existing intake cannot be rebound');
      if (row.state !== 'ready') await this.verifyRoute(setup, route, 'intake', false, undefined, current);
      return false;
    }
    const replacement = await this.db.prepare('SELECT setup_digest FROM routing_job_replacements WHERE replacement_key = ?')
      .bind(key).first<string>('setup_digest');
    if (replacement) requireRoute(replacement === await sha256(canonicalJson(setup)), 'Replacement setup differs from approved disposition');
    await this.verifyRoute(setup, route, 'intake', false, undefined, current);
    const { decision: { site, policy }, activeFence } = route;
    const result = await this.db.prepare(`INSERT INTO local_article_journeys (job_key, intake_digest, state, evidence)
      SELECT ?, ?, 'received', ? WHERE EXISTS (SELECT 1 FROM routing_job_owners WHERE job_key = ? AND fence = ?)
      AND EXISTS (SELECT 1 FROM routing_active_policy
        WHERE site_key = ? AND environment = ? AND revision = ? AND digest = ? AND fence = ?) RETURNING job_key`)
      .bind(key, digest, evidence, key, fence, site.siteKey, site.environment, policy.revision, policy.digest, activeFence).first<string>('job_key');
    requireRoute(result === key, 'Route intake guard failed');
    return true;
  }

  private async recordApproval(setup: ReadySetup, route: PackageRoute, fence: string, decision: ReviewDecision) {
    const key = keyFor(setup);
    const { decision: { site, policy }, activeFence } = route;
    const evidence = JSON.stringify(decision);
    const validActor = matchesReleaseActor(decision, setup.editor, this.authority.machineReleaseProvenance) &&
      (!this.authority.machineReleaseProvenance || isDigest(this.authority.machineReleaseProvenance.approvalDigest));
    requireRoute(validActor && decision.reason.trim() &&
      decision.binding.routeDecisionDigest === route.decisionDigest && byteLength(evidence) <= 8192,
    'Candidate approval does not match the route');
    const result = await this.db.prepare(`INSERT INTO local_article_events (job_key, stage, evidence)
      SELECT ?, 'route:approved', ?
      WHERE EXISTS (SELECT 1 FROM local_article_journeys WHERE job_key = ? AND state = 'awaiting_review')
        AND EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = 'awaiting_review'
          AND json_extract(evidence, '$.binding') = ?)
        AND NOT EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = 'route:approved')
        AND EXISTS (SELECT 1 FROM routing_job_owners WHERE job_key = ? AND fence = ?)
        AND EXISTS (SELECT 1 FROM routing_active_policy
          WHERE site_key = ? AND environment = ? AND revision = ? AND digest = ? AND fence = ?)`)
      .bind(key, evidence, key, key, JSON.stringify(decision.binding), key, key, fence,
        site.siteKey, site.environment, policy.revision, policy.digest, activeFence).run();
    requireRoute(result.meta.changes === 1, 'Route approval guard failed');
  }

  private async commit(setup: ReadySetup, route: PackageRoute, fence: string, current: () => Promise<void>, checkpoint: Checkpoint) {
    const key = keyFor(setup);
    requireRoute(byteLength(checkpoint.manifest) <= 256_000 && byteLength(JSON.stringify(checkpoint.decision)) <= 8192,
      'Route checkpoint exceeds its bounds');
    const manifestDigest = await sha256(checkpoint.manifest);
    const ready = async () => {
      const row = await this.row(key);
      return row?.state === 'ready' && row.intake_digest === checkpoint.intakeDigest &&
        row.manifest === checkpoint.manifest && row.evidence === readyEvidence(checkpoint, manifestDigest) &&
        isDeepStrictEqual(await this.readPinned(setup, manifestDigest), route);
    };
    if (await ready()) {
      await this.verifyPinned(setup, route, 'release', checkpoint, current);
      return;
    }
    const previous = await this.row(key);
    const candidate = await this.event(key, 'awaiting_review');
    const received = await this.event(key, 'received');
    const intake = received ? JSON.parse(received) : null;
    const approved = JSON.parse(checkpoint.manifest);
    const recordedApproval = await this.event(key, 'route:approved');
    requireRoute(previous && ['awaiting_review', 'needs_attention'].includes(previous.state) &&
      !previous.manifest && !previous.manifest_digest && previous.intake_digest === checkpoint.intakeDigest &&
      isDeepStrictEqual(await this.seed(key), route) && candidate &&
      isDeepStrictEqual(JSON.parse(candidate).binding, checkpoint.decision.binding) && checkpoint.decision.action === 'approve' &&
      recordedApproval === JSON.stringify(checkpoint.decision) &&
      JSON.stringify(approved) === checkpoint.manifest && approved.version === 2 && isDeepStrictEqual(approved.route, route) &&
      approved.company === setup.company && approved.job === setup.job && approved.revision === setup.editorialRevision &&
      approved.contractDigest === intake?.contractDigest && approved.routeDecisionDigest === route.decisionDigest &&
      isDeepStrictEqual(approved.approval, manifestApproval(checkpoint.decision)) &&
      matchesReviewedReadyPin(setup, checkpoint.decision.reviewedEditorial) &&
      approved.article?.sha256 === checkpoint.decision.binding.candidateHash &&
      approved.report?.sha256 === checkpoint.decision.binding.reportHash &&
      checkpoint.decision.binding.admissionMode === 'route-aware-v2' &&
      checkpoint.decision.binding.routeDecisionDigest === route.decisionDigest,
    'First pin no longer matches the approved intake and candidate');
    await this.verifyRoute(setup, route, 'pin', false, checkpoint, current);

    const { decision: { site, policy, sourceRevision }, activeFence, decisionDigest } = route;
    try {
      // A zero-row update makes the next insert violate its NOT NULL constraint,
      // so D1 rolls back both the READY state event and the route insert.
      await this.db.batch([
        this.db.prepare(`UPDATE local_article_journeys SET state = 'ready', manifest = ?, manifest_digest = ?, evidence = ?
          WHERE job_key = ? AND state = ? AND evidence = ? AND intake_digest = ?
            AND manifest IS NULL AND manifest_digest IS NULL
            AND EXISTS (SELECT 1 FROM routing_job_owners WHERE job_key = ? AND fence = ?)
            AND EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = 'route:approved' AND evidence = ?)
            AND EXISTS (SELECT 1 FROM routing_active_policy
              WHERE site_key = ? AND environment = ? AND revision = ? AND digest = ? AND fence = ?)`)
          .bind(checkpoint.manifest, manifestDigest, readyEvidence(checkpoint, manifestDigest), key, previous.state,
            previous.evidence, checkpoint.intakeDigest, key, fence, key, recordedApproval, site.siteKey, site.environment, policy.revision,
            policy.digest, activeFence),
        this.db.prepare(`INSERT INTO routing_job_pins
          (job_key, site_key, environment, policy_revision, policy_digest, active_fence, source_revision, intake_digest,
           decision_digest, manifest_digest, owner_fence, route)
          VALUES (CASE WHEN changes() = 1 THEN ? END, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(key, site.siteKey, site.environment, policy.revision, policy.digest, activeFence,
            sourceRevision, checkpoint.intakeDigest, decisionDigest, manifestDigest, fence, JSON.stringify(route)),
      ]);
    } catch (error) {
      if (!await ready()) throw error;
      await this.verifyPinned(setup, route, 'release', checkpoint, current);
    }
  }

  /** Authorize one replacement while retaining the original journal, artifacts and lifecycle evidence. */
  async retire(setup: ReadySetup, replacement: ReadySetup, disposition: Disposition, assertOwner: () => Promise<void>) {
    setup = structuredClone(setup);
    replacement = structuredClone(replacement);
    disposition = structuredClone(disposition);
    const key = keyFor(setup), replacementKey = keyFor(replacement);
    requireRoute(key !== replacementKey && setup.company === replacement.company && setup.databaseId === replacement.databaseId &&
      setup.ready.id !== replacement.ready.id && setup.destination.archiveParent !== replacement.destination.archiveParent &&
      [disposition.reference, disposition.reason, disposition.stoppedWriterEvidence, disposition.settledEffectsEvidence]
        .every(value => typeof value === 'string' && value.trim() && byteLength(value) <= 1024) &&
      (disposition.journalDigest === null || isDigest(disposition.journalDigest)) &&
      await this.mode(setup) === 'route-aware-v2' && await this.mode(replacement) === 'route-aware-v2',
    'Invalid route retirement and replacement scope');
    const route = await this.seed(key);
    const approved = await verifyIntake(previewInput(replacement), this.intake);
    requireRoute(approved.kind === 'verified', 'Replacement requires fresh source authority');
    await this.exclusive(setup, route, assertOwner, async (fence, current) => {
      const before = await this.row(key);
      requireRoute(before && ['received', 'awaiting_review', 'needs_attention'].includes(before.state),
        'Only a held unpinned intake can be retired');
      const { policy } = route.decision;
      requireRoute(before.state === 'needs_attention' ||
        !await this.policies.matchesRouteFence(policy.revision, policy.digest, route.activeFence, false),
      'Retirement requires a held pre-pin intake');
      const evidence = JSON.stringify({ disposition, previousState: before.state, intakeDigest: before.intake_digest });
      await this.authorize({ setup, route, phase: 'retire', replacement, disposition, ownerFence: fence });
      requireRoute(await isCurrentIntake(approved.binding, this.intake), 'Replacement source authority changed');
      await current();
      await this.db.batch([
        this.db.prepare(`UPDATE local_article_journeys SET state = 'retired', evidence = ?
          WHERE job_key = ? AND state = ? AND intake_digest = ? AND evidence = ?
            AND manifest IS NULL AND manifest_digest IS NULL
            AND EXISTS (SELECT 1 FROM routing_job_owners WHERE job_key = ? AND fence = ?)
            AND NOT EXISTS (SELECT 1 FROM routing_job_pins WHERE job_key = ?)
            AND NOT EXISTS (SELECT 1 FROM article_jobs WHERE file_id = ?)
            AND NOT EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:claimed')
            AND NOT EXISTS (SELECT 1 FROM local_article_journeys WHERE job_key = ?)`)
          .bind(evidence, key, before.state, before.intake_digest, before.evidence, key, fence, key, key, key, replacementKey),
        this.db.prepare(`INSERT INTO routing_job_replacements (retired_key, replacement_key, setup_digest, evidence)
          VALUES (CASE WHEN changes() = 1 THEN ? END, ?, ?, ?)`)
          .bind(key, replacementKey, await sha256(canonicalJson(replacement)), evidence),
      ]);
    });
  }
}
