/** Single-job supervised dispatch for an already verified routed READY package. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { checkDispatchAdmission, releaseStoppedDispatchOwner, withDispatchOwnership } from './dispatch-session';
import { createDispatchGraph, type DispatchGraphTransport } from './dispatch-graph';
import { createDispatchWordPressTeams, type DispatchTransport } from './dispatch-wordpress-teams';
import { dispatchReadyPair, dispatchRecoverySnapshotDigest, readDispatchRecoverySnapshot,  type Attempt, type Effect, type Entry } from './ready-dispatch';
import type { StandingArchiveRecovery } from './standing-approval';
import type { MachineReleaseProvenance } from './local-article-journey';
import { HeldDispatchResults } from './dispatch-provider';
import { RoutePackages, type RoutePackageAuthority, type PackageRoute } from './routing/route-package';
import type { RoutingPolicies } from './routing/lifecycle';
import type { IntakeDependencies } from './routing/intake';
import type { ProducerCheckpoint, ReadySetup } from './trusted-ready';
import type { Manifest } from './local-article-journey';
import type { RoutedGraphNamespace, RoutedReadyInventory } from './staging-preflight';
import { verifyRoutedGraph } from './staging-preflight';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const effects: Effect[] = ['draft', 'media', 'promotion', 'teams', 'archive'];

export interface SupervisedHandoffJob {
  setup: ReadySetup;
  route: PackageRoute;
  namespace: RoutedGraphNamespace;
}

export interface SupervisedHandoffEvidence {
  checkpoint: ProducerCheckpoint;
  manifestDigest: string;
  contractDigest: string;
  rowDigest: string;
  ctaDigest: string;
  inventory: RoutedReadyInventory;
}

export interface SupervisedEffectSubject {
  key: string;
  effect: Effect;
  attempt: Attempt;
  entry: Entry;
  checkpoint: ProducerCheckpoint;
}

export interface SupervisedHandoffInput {
  job: SupervisedHandoffJob;
  evidence: SupervisedHandoffEvidence;
  provenance: MachineReleaseProvenance;
  db: D1Database;
  databaseId: string;
  sourceSha: string;
  directory: string;
  policies: RoutingPolicies;
  intake: IntakeDependencies;
  authorizeRoute(request: Parameters<RoutePackageAuthority['authorize']>[0]): Promise<boolean>;
  graph(job: SupervisedHandoffJob): Parameters<typeof verifyRoutedGraph>[3];
  dispatchGraph(job: SupervisedHandoffJob): DispatchGraphTransport;
  dispatchWordPressTeams(job: SupervisedHandoffJob): DispatchTransport;
  journal(key: string): Promise<ProducerCheckpoint | null>;
  /** Recheck caller-owned current approval, stop, isolation, scanner, and permission grants. */
  assertCurrent(effect?: Effect): Promise<void>;
  verifyEffect(subject: SupervisedEffectSubject): Promise<void>;
  teamsCredentialReference: string;
  webhookSha256: string;
  attempt: { id: string; operator: string; validFrom: number; expiresAt: number };
  now(): number;
  archiveRecovery?: StandingArchiveRecovery;
  continuation?: { preparationSourceSha: string; stoppedLockDigest?: string; admissionOnly?: boolean; terminalOnly?: boolean };
}

/**
 * Runs the existing dispatch engine under one durable job lock. Caller supplies
 * trusted current-authority checks and evidence already matched to this exact job.
 */
export async function executeSupervisedHandoff(input: SupervisedHandoffInput) {
  const job = structuredClone(input.job);
  const evidence = structuredClone(input.evidence);
  const { setup, route, namespace } = job;
  const key = `package:${setup.company}:${setup.job}`;
  if (setup.admissionMode !== 'route-aware-v2' || setup.databaseId !== input.databaseId ||
      !/^[a-f0-9]{40}$/.test(input.sourceSha) || setup.sourceSha !== (input.continuation?.preparationSourceSha ?? input.sourceSha) ||
      evidence.checkpoint.key !== key || evidence.checkpoint.setupDigest !== hash(JSON.stringify(setup)) ||
      hash(evidence.checkpoint.manifest) !== evidence.manifestDigest ||
      ![evidence.manifestDigest, evidence.contractDigest, evidence.rowDigest, evidence.ctaDigest]
        .every(value => /^[a-f0-9]{64}$/.test(value)) ||
      !input.teamsCredentialReference.trim() || !/^[a-f0-9]{64}$/.test(input.webhookSha256) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.attempt.id) || !input.attempt.operator.trim() ||
      !Number.isSafeInteger(input.attempt.validFrom) || !Number.isSafeInteger(input.attempt.expiresAt) ||
      input.attempt.expiresAt <= input.attempt.validFrom) throw new Error('SUPERVISED_HANDOFF_SCOPE_INVALID');

  const entry: Entry = { setup, manifestDigest: evidence.manifestDigest, rowDigest: evidence.rowDigest,
    ctaDigest: evidence.ctaDigest, teamsCredentialReference: input.teamsCredentialReference };
  const approval = JSON.stringify([entry]);
  const recovery = input.archiveRecovery;
  const allowedEffects: Effect[] = recovery ? ['archive'] : effects;
  const attempt: Attempt = { ...input.attempt, sourceSha: input.sourceSha, approvalDigest: hash(approval),
    keys: [key], effects: [...allowedEffects] };
  const now = input.now();
  if (!Number.isSafeInteger(now) || now < attempt.validFrom || now >= attempt.expiresAt)
    throw new Error('SUPERVISED_HANDOFF_ATTEMPT_INVALID');
  await input.assertCurrent();

  const manifest = JSON.parse(evidence.checkpoint.manifest) as Manifest;
  async function bind(guard: (effect: Effect) => Promise<void>, assertCurrent = () => input.assertCurrent()) {
    const site = route.decision.site;
    const graph = createDispatchGraph(entry, input.dispatchGraph(structuredClone(job)), guard,
      { transferOrigins: namespace.downloadOrigins, articleName: manifest.article.name,
        imageName: 'sourceId' in manifest.featured ? manifest.featured.name : undefined });
    const files = await graph.files(setup.ready.id);
    async function artifact(expected: { name: string; sha256: string }) {
      const matches = files.filter(file => file.kind === 'file' && file.name === expected.name);
      if (matches.length !== 1) throw new Error('SUPERVISED_HANDOFF_ARTIFACT_INVALID');
      const bytes = await graph.read(matches[0].id, matches[0].size);
      if (hash(bytes) !== expected.sha256) throw new Error('SUPERVISED_HANDOFF_ARTIFACT_CHANGED');
      return bytes;
    }
    const canonical = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(await artifact(manifest.article));
    const featured = 'sourceId' in manifest.featured ? { ...manifest.featured,
      bytes: await artifact(manifest.featured) } : undefined;
    return { ...graph, ...createDispatchWordPressTeams(entry, { canonical, image: featured,
      webhookSha256: input.webhookSha256 }, input.dispatchWordPressTeams(structuredClone(job)), guard, site, guard,
      { now: input.now, expiresAt: attempt.expiresAt, assertCurrent }) };
  }

  const readSnapshot = () => readDispatchRecoverySnapshot(input.db, key);
  const readOwner = () => input.db.prepare('SELECT fence FROM routing_job_owners WHERE job_key = ?').bind(key).first();
  const sourceIds = [key, ...setup.originals.map(file => file.id)];
  const placeholders = sourceIds.map(() => '?').join(', ');
  const scannerClaim = () => input.db.prepare(`SELECT file_id FROM article_claims WHERE file_id IN (${placeholders}) LIMIT 1`)
    .bind(...sourceIds).first();
  const scannerEffect = () => input.db.prepare(`SELECT file_id FROM processed_files WHERE file_id IN (${placeholders}) LIMIT 1`)
    .bind(...sourceIds).first();
  async function unstartedSnapshot() {
    const snapshot = await readSnapshot();
    if (snapshot.journey?.state !== 'ready' || snapshot.journey.manifest !== evidence.checkpoint.manifest ||
        hash(JSON.stringify(snapshot.journey)) !== evidence.rowDigest || snapshot.claim || snapshot.job ||
        snapshot.processed || snapshot.events.some(event => event.stage.startsWith('dispatch:')) ||
        await readOwner() || await scannerClaim() || await scannerEffect()) return null;
    return snapshot;
  }

  async function reconcileUnstarted() {
    await input.assertCurrent();
    const snapshot = await unstartedSnapshot();
    if (!snapshot) return false;
    if (!isDeepStrictEqual(await input.journal(key), evidence.checkpoint)) return false;
    await verifyRoutedGraph(setup, namespace, evidence.inventory, input.graph(job), 'full');
    const provider = await bind(async () => { throw new Error('CONTINUATION_READ_ONLY'); });
    const folder = await provider.folder(setup.ready.id);
    const archive = await provider.folders(setup.destination.archiveParent);
    if (folder.parent !== setup.ready.parent || archive.some(item =>
      item.id === setup.ready.id || item.name.toLowerCase() === setup.job.toLowerCase())) return false;
    if (!await provider.inspectUnstarted()) return false;
    const routes = new RoutePackages(input.db, input.policies, input.intake, {
      machineReleaseProvenance: input.provenance,
      async mode(candidate) { return isDeepStrictEqual(candidate, setup) ? 'route-aware-v2' : null; },
      authorize: input.authorizeRoute,
    });
    await routes.verifyPinned(setup, route, 'dispatch', evidence.checkpoint, () => input.assertCurrent());
    await input.assertCurrent();
    return isDeepStrictEqual(await unstartedSnapshot(), snapshot);
  }

  if (recovery && (!input.continuation || recovery.key !== key || recovery.readyId !== setup.ready.id ||
      !route.decision.parent || recovery.child !== route.decision.child.termId || recovery.parent !== route.decision.parent.termId))
    throw new Error('ARCHIVE_RECOVERY_SCOPE_INVALID');

  const stoppedLockDigest = input.continuation?.stoppedLockDigest;
  const terminalOnly = input.continuation?.terminalOnly === true;
  if (!recovery && input.continuation?.admissionOnly && !terminalOnly) {
    if (!await unstartedSnapshot()) throw new Error('CONTINUATION_EFFECTS_NOT_ABSENT');
    await checkDispatchAdmission({ directory: input.directory, databaseId: input.databaseId, key, stoppedLockDigest });
    if (!await reconcileUnstarted()) throw new Error(stoppedLockDigest
      ? 'RECOVERY_OUTCOME_UNVERIFIED' : 'CONTINUATION_EFFECTS_NOT_ABSENT');
    return [];
  }
  if (stoppedLockDigest) {
    if (!await unstartedSnapshot()) throw new Error('CONTINUATION_EFFECTS_NOT_ABSENT');
    await releaseStoppedDispatchOwner({ directory: input.directory, databaseId: input.databaseId, key,
      preserveLock: true,
      async authorize(digest) {
        await input.assertCurrent();
        if (digest !== stoppedLockDigest) throw new Error('CONTINUATION_LOCK_MISMATCH');
      },
      reconcile: reconcileUnstarted,
    });
  }

  async function execute(session: { assertOwner(): Promise<void>; assertLockOwner(): Promise<void> }, recoveryAdmissionOnly = false) {
    if (recovery) {
      const snapshot = await readSnapshot();
      if (!snapshot.claim || hash(snapshot.claim) !== recovery.claimDigest ||
          snapshot.job?.wp_post_id !== recovery.postId || snapshot.job.wp_attachment_id !== recovery.attachmentId ||
          (terminalOnly ? snapshot.job.status !== 'archived' :
            snapshot.job.status !== 'notification_unknown' || snapshot.job.notification_status !== 'unknown' ||
            snapshot.job.source_move_status !== 'pending' || snapshot.job.lease_until !== null || snapshot.processed !== null ||
            snapshot.journey?.state !== 'ready' || await readOwner()))
        throw new Error('ARCHIVE_RECOVERY_CLAIM_MISMATCH');
      if (terminalOnly) {
        const events = snapshot.events.filter(event => event.stage === 'dispatch:recovered');
        const recorded = events.length === 1 ? JSON.parse(events[0].evidence) : null;
        if (recorded?.recoveryAttemptId !== attempt.id || recorded.plan?.notificationMessageId !== recovery.messageId)
          throw new Error('ARCHIVE_RECOVERY_CLAIM_MISMATCH');
      }
    } else if (input.continuation) {
      const snapshot = await readDispatchRecoverySnapshot(input.db, key);
      if (terminalOnly) {
        const previous = snapshot.claim ? JSON.parse(snapshot.claim) : null;
        if (snapshot.journey?.state !== 'awaiting_editor' || previous?.approval !== approval || !isDeepStrictEqual(previous.attempt, attempt))
          throw new Error('CONTINUATION_EFFECTS_NOT_ABSENT');
      } else if (!await reconcileUnstarted()) {
        throw new Error('CONTINUATION_EFFECTS_NOT_ABSENT');
      }
    }
    const routing = new RoutePackages(input.db, input.policies, input.intake, {
      machineReleaseProvenance: structuredClone(input.provenance),
      async mode(candidate) {
        await input.assertCurrent();
        return isDeepStrictEqual(candidate, setup) ? 'route-aware-v2' : null;
      },
      async authorize(request) {
        if (!isDeepStrictEqual(request.setup, setup) || !isDeepStrictEqual(request.route, route) ||
            request.checkpoint && !isDeepStrictEqual(request.checkpoint, evidence.checkpoint)) return false;
        await session.assertOwner();
        await input.assertCurrent(request.phase === 'dispatch' || request.phase === 'handoff' ||
          request.phase === 'terminal' ? undefined : effects.includes(request.phase as Effect)
            ? request.phase as Effect : undefined);
        return input.authorizeRoute(request);
      },
    });
    const results = await dispatchReadyPair(approval, attempt, {
      db: input.db, databaseId: input.databaseId, sourceSha: input.sourceSha, now: input.now,
      routing, routedHandoff: true, ...(terminalOnly && { terminalOnly: true }),
      ...(recoveryAdmissionOnly && { recoveryAdmissionOnly: true }), supervisedRelease: structuredClone(input.provenance), assertRouteOwner: session.assertOwner,
      async verifyAuthority(bytes, supplied, selected, effect) {
        if (bytes !== approval || !isDeepStrictEqual(supplied, attempt) || selected && selected !== key ||
            effect && !allowedEffects.includes(effect)) throw new Error('SUPERVISED_HANDOFF_AUTHORITY_SCOPE_INVALID');
        await session.assertOwner();
        await input.assertCurrent(effect);
        const completed = await input.db.prepare('SELECT status FROM article_jobs WHERE file_id = ?')
          .bind(key).first<{ status: string }>();
        if (completed?.status !== 'archived') {
          const graphTransport = input.graph(structuredClone(job));
          await verifyRoutedGraph(setup, namespace, evidence.inventory, graphTransport, 'metadata');
        }
        if (effect) await input.verifyEffect({ key, effect, attempt: structuredClone(attempt), entry: structuredClone(entry),
          checkpoint: structuredClone(evidence.checkpoint) });
        await session.assertLockOwner();
      },
      ...(recovery && !terminalOnly && {
        assertRecoveryOwner: session.assertOwner,
        async recover({ claim, snapshot }) {
          if (hash(claim) !== recovery.claimDigest || snapshot.job?.status !== 'notification_unknown' ||
              snapshot.job.notification_status !== 'unknown' || snapshot.job.media_status !== 'attached' ||
              snapshot.job.promo_status !== 'written' || snapshot.job.source_move_status !== 'pending' ||
              snapshot.processed || snapshot.events.some(event => event.stage === 'dispatch:notification_verified'))
            throw new Error('ARCHIVE_RECOVERY_CLAIM_MISMATCH');
          return { recoveryAttemptId: attempt.id, observedPostId: recovery.postId,
            observedAttachmentId: recovery.attachmentId, notificationMessageId: recovery.messageId,
            promotionVerified: true, remainingEffects: ['archive'] };
        },
      }),
      producer: input.journal,
      async bind(bound, guard, site) {
        if (!site || !isDeepStrictEqual(bound, entry) ||
            site.siteKey !== route.decision.site.siteKey || site.environment !== route.decision.site.environment)
          throw new Error('SUPERVISED_HANDOFF_PROVIDER_SCOPE_INVALID');
        return bind(guard, session.assertOwner);
      },
    });
    if (results.some(item => item.status === 'rejected' || item.value.outcome === 'held'))
      throw new HeldDispatchResults(results);
    return results;
  }

  const readOnlySession = { assertOwner: () => input.assertCurrent(), assertLockOwner: () => input.assertCurrent() };
  if (recovery && !terminalOnly) {
    await checkDispatchAdmission({ directory: input.directory, databaseId: input.databaseId, key,
      stoppedLockDigest: recovery.lockDigest });
    const before = dispatchRecoverySnapshotDigest(await readSnapshot());
    await execute(readOnlySession, true);
    if (before !== dispatchRecoverySnapshotDigest(await readSnapshot())) throw new Error('ARCHIVE_RECOVERY_CLAIM_MISMATCH');
    if (input.continuation?.admissionOnly) return [];
    await releaseStoppedDispatchOwner({ directory: input.directory, databaseId: input.databaseId, key,
      preserveLock: true,
      async authorize(digest) {
        await input.assertCurrent();
        if (digest !== recovery.lockDigest) throw new Error('CONTINUATION_LOCK_MISMATCH');
      },
      async reconcile() {
        if (before !== dispatchRecoverySnapshotDigest(await readSnapshot())) return false;
        await execute(readOnlySession, true);
        return before === dispatchRecoverySnapshotDigest(await readSnapshot());
      },
    });
  }
  const run = terminalOnly
    ? execute(readOnlySession)
    : withDispatchOwnership({ directory: input.directory, databaseId: input.databaseId, keys: [key],
      assertAuthority: () => input.assertCurrent() }, execute);
  return run.catch(error => {
    if (error instanceof HeldDispatchResults) return error.results;
    throw error;
  });
}
