/** Local, two-job automatic staging entry point. No Worker route loads it. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { createDispatchGraph } from './dispatch-graph';
import { bindDispatchProviders, checkpointRowDigest, isTerminalReplay, type DispatchCompositionOptions } from './dispatch-provider';
import { releaseStoppedDispatchOwner, withDispatchOwnership } from './dispatch-session';
import { sharePoint, teamsChannel } from './external-e2e-adapters';
import { PILOT_WORDPRESS_ENDPOINT } from './operator-execution';
import { parsePromotionCtaLines } from './promo-cta';
import { dispatchReadyPair, dispatchRecoverySnapshotDigest, readDispatchRecoverySnapshot, type Attempt,
  type BoundProviders, type DispatchRecoverySnapshot, type Effect, type Entry } from './ready-dispatch';
import { prepareTrustedReady, type ProducerCheckpoint, type ProducerDependencies, type ReadySetup } from './trusted-ready';
import { createTrustedReadyGraphStorage, type TrustedReadyGraphTransport } from './trusted-ready-graph';

export const AUTOMATIC_PILOT_POLICY = 'automatic-staging-pilot-v1';
export const AUTOMATIC_PILOT_ACTOR = 'article-watcher-staging-auto';
const companies = ['company-1', 'company-2'] as const;
const effects: Effect[] = ['draft', 'media', 'promotion', 'teams', 'archive'];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const jobKey = (setup: ReadySetup) => preparedArticleKey(setup.company, setup.job);

function requirePilot(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function assertAutomaticPilotPair(setups: ReadySetup[], databaseId: string) {
  requirePilot(databaseId && setups.length === companies.length, 'Automatic pilot requires the exact two-company pair');
  const first = setups[0];
  const ids = new Set();
  for (const [i, setup] of setups.entries()) {
    const d = setup.destination;
    requirePilot(setup.company === companies[i] && setup.job === 'e2e-20261123-' + setup.company &&
      setup.operator === 'JC Schoeman' && setup.editor === AUTOMATIC_PILOT_ACTOR &&
      setup.decision === AUTOMATIC_PILOT_POLICY && setup.databaseId === databaseId &&
      /^[a-f0-9]{40}$/.test(setup.sourceSha) && setup.sourceSha === first.sourceSha &&
      Number.isSafeInteger(setup.evaluatedAt) && setup.plannedPublishAt === undefined &&
      d.wpEndpoint === PILOT_WORDPRESS_ENDPOINT && d.wpOrigin === new URL(PILOT_WORDPRESS_ENDPOINT).origin &&
      d.category === 715 + i && d.site === sharePoint.site && d.drive === sharePoint.drive &&
      d.tenant && d.tenant === first.destination.tenant && d.team === teamsChannel.teamId &&
      d.channel === teamsChannel.channelId && d.mode === 'workflows-webhook' &&
      /^[a-f0-9]{64}$/.test(d.databaseFingerprint) && /^[a-f0-9]{64}$/.test(d.uploadsFingerprint) &&
      d.databaseFingerprint === first.destination.databaseFingerprint &&
      d.uploadsFingerprint === first.destination.uploadsFingerprint && setup.originals.length === 2,
    'Automatic staging setup escaped the two-job scope');
    for (const id of [setup.raw.id, setup.raw.parent, setup.ready.id, setup.ready.parent,
      d.archiveParent, ...setup.originals.map(file => file.id)]) {
      requirePilot(typeof id === 'string' && id.length > 0 && !ids.has(id), 'Automatic pilot has shared Graph identities');
      ids.add(id);
    }
  }
}

export function automaticPilotDecision(setup: ReadySetup,
  candidate: Omit<Parameters<ProducerDependencies['review']>[0], 'featured'>) {
  const { binding, article, report } = candidate;
  requirePilot(setup.decision === AUTOMATIC_PILOT_POLICY && setup.editor === AUTOMATIC_PILOT_ACTOR &&
    binding.companyId === setup.company && binding.jobId === setup.job &&
    binding.revision === setup.editorialRevision && binding.attempt === 1 &&
    binding.candidateHash === hash(article) && binding.reportHash === hash(report),
  'Deterministic preparation candidate changed');
  return { actor: AUTOMATIC_PILOT_ACTOR, action: 'approve' as const, binding,
    reason: 'Automatic staging preparation under ' + AUTOMATIC_PILOT_POLICY };
}

function verifyCheckpoint(setup: ReadySetup, checkpoint: ProducerCheckpoint) {
  const manifest = JSON.parse(checkpoint.manifest);
  requirePilot(checkpoint.key === jobKey(setup) && checkpoint.setupDigest === digest(setup) &&
    checkpoint.decision.actor === AUTOMATIC_PILOT_ACTOR && checkpoint.decision.action === 'approve' &&
    checkpoint.decision.binding.companyId === setup.company && checkpoint.decision.binding.jobId === setup.job &&
    checkpoint.decision.binding.revision === setup.editorialRevision &&
    manifest.company === setup.company && manifest.job === setup.job &&
    manifest.approval.actor === AUTOMATIC_PILOT_ACTOR &&
    isDeepStrictEqual(manifest.approval.binding, checkpoint.decision.binding),
  'Local automatic producer checkpoint differs from the setup');
  return checkpoint;
}

function checkpointStore(directory: string, setup: ReadySetup, assertOwner: () => Promise<void>) {
  const path = join(directory, 'automatic-producer-' + hash(jobKey(setup)) + '.json');
  const read = async () => {
    let file;
    try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    try {
      const stat = await file.stat();
      requirePilot(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 &&
        (stat.mode & 0o777) === 0o600 && stat.size <= 1024 * 1024, 'Invalid private producer checkpoint');
      return verifyCheckpoint(setup, JSON.parse(await file.readFile('utf8')));
    } finally { await file.close(); }
  };
  return {
    assertOwner, read,
    async record(checkpoint: ProducerCheckpoint) {
      await assertOwner();
      verifyCheckpoint(setup, checkpoint);
      const file = await open(path, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(checkpoint));
        await file.sync();
      } finally { await file.close(); }
      const dir = await open(directory, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
      requirePilot(isDeepStrictEqual(await read(), checkpoint), 'Producer checkpoint read-back changed');
    },
  };
}

interface AutomaticPilotOptions extends Pick<DispatchCompositionOptions, 'graph' | 'wordpressTeams' | 'workflowSha256'> {
  setups: ReadySetup[];
  databaseId: string;
  directory: string;
  db: D1Database;
  teamsCredentialReference: string;
  assertScannerExcluded(): Promise<void>;
  preparationGraph(setup: ReadySetup): TrustedReadyGraphTransport;
}

function finalizeEntry(entry: Entry, checkpoint: ProducerCheckpoint | null) {
  requirePilot(checkpoint, 'Local automatic producer checkpoint is missing');
  const promotion = parsePromotionCtaLines(entry.setup.inputs.cta?.lines ?? []);
  requirePilot(promotion.kind === 'structured', 'The approved source has no structured CTA');
  const { heading, body, url, buttonLabel, image, closingText } = promotion.value;
  Object.assign(entry, { manifestDigest: hash(checkpoint.manifest), rowDigest: checkpointRowDigest(checkpoint),
    ctaDigest: digest([heading, body, url, buttonLabel, image, closingText]) });
}

async function confirmSentNotification(entry: Entry, snapshot: DispatchRecoverySnapshot, provider: BoundProviders) {
  const job = snapshot.job;
  const unknown = job?.status === 'notification_unknown' && job.notification_status === 'unknown' && !snapshot.processed;
  const pendingArchive = job?.status === 'archive_pending' && job.notification_status === 'sent' &&
    snapshot.processed?.etag === entry.manifestDigest && snapshot.processed.status === 'draft_created' &&
    snapshot.processed.wp_post_id === job.wp_post_id;
  requirePilot(snapshot.claim && job && (unknown || pendingArchive) &&
    job.promo_status === 'written' && job.media_status === 'attached' && job.source_move_status === 'pending' &&
    job.source_etag === entry.manifestDigest && job.wp_post_id && job.wp_attachment_id &&
    snapshot.journey?.state === 'ready' && snapshot.journey.manifest_digest === entry.manifestDigest &&
    provider.inspect, 'Notification recovery lacks the exact held draft checkpoint');
  const inspection = await provider.inspect();
  const { draft, notification } = inspection;
  requirePilot(draft?.postId === job.wp_post_id && draft.attachmentId === job.wp_attachment_id &&
    draft.mediaVerified && draft.promotionVerified && notification.count === 1 && notification.messageId &&
    notification.postId === job.wp_post_id, 'The uncertain Teams send has no unique confirmed card');
  if (pendingArchive) {
    const recorded = notificationIdentities(snapshot);
    requirePilot(recorded.length === 1 && recorded[0] === notification.messageId,
      'Archive recovery has a conflicting durable Teams receipt');
  }
  const folder = await provider.folder(entry.setup.ready.id);
  requirePilot(folder.id === entry.setup.ready.id && folder.parent === entry.setup.ready.parent &&
    folder.name === entry.setup.job, 'Recoverable folder must still be in READY');
  return { observedPostId: job.wp_post_id, observedAttachmentId: job.wp_attachment_id,
    promotionVerified: true as const, notificationMessageId: notification.messageId,
    remainingEffects: ['archive'] as Effect[] };
}

function notificationIdentities(snapshot: DispatchRecoverySnapshot) {
  return [...new Set(snapshot.events.flatMap(event => {
    if (event.stage === 'dispatch:notification_verified') return [JSON.parse(event.evidence).messageId];
    if (event.stage === 'dispatch:recovered') return [JSON.parse(event.evidence).plan.notificationMessageId];
    return [];
  }).filter(Boolean))];
}

export async function runAutomaticStagingPilot(options: AutomaticPilotOptions) {
  const setups = structuredClone(options.setups);
  assertAutomaticPilotPair(setups, options.databaseId);
  requirePilot(options.teamsCredentialReference, 'Missing existing workflow reference');
  const keys = setups.map(jobKey);
  const byKey = new Map(setups.map(setup => [jobKey(setup), setup]));
  const policyDigest = digest(setups);
  const assertScope = async () => {
    assertAutomaticPilotPair(options.setups, options.databaseId);
    requirePilot(digest(options.setups) === policyDigest, 'Automatic pilot destinations changed');
  };
  const started = Date.now();
  const entries = setups.map(setup => {
    const entry: Entry = { setup, teamsCredentialReference: options.teamsCredentialReference,
      manifestDigest: '', rowDigest: '', ctaDigest: '' };
    createDispatchGraph(entry, options.graph(entry), async () => { throw new Error('Precheck is read-only'); });
    return entry;
  });
  const snapshots = await Promise.all(keys.map(key => readDispatchRecoverySnapshot(options.db, key)));
  const recovering = snapshots.some(value => value.job?.status === 'notification_unknown' ||
    value.job?.status === 'archive_pending');
  if (recovering) {
    for (const entry of entries) {
      finalizeEntry(entry, await checkpointStore(options.directory, entry.setup, assertScope).read());
    }
    const prepared = JSON.stringify(entries);
    const observations = await Promise.all(entries.map(async (entry, i) => {
      const snapshot = snapshots[i];
      requirePilot(snapshot.claim && JSON.parse(snapshot.claim).approval === prepared, 'Recovery pair binding changed');
      const provider = await bindDispatchProviders(entry, options, async () => { throw new Error('Recovery read-back is read-only'); });
      return { provider, confirmed: await confirmSentNotification(entry, snapshot, provider) };
    }));
    for (const [i, entry] of entries.entries()) {
      await releaseStoppedDispatchOwner({ directory: options.directory, databaseId: options.databaseId,
        key: keys[i], authorize: assertScope, async reconcile() {
          const snapshot = await readDispatchRecoverySnapshot(options.db, keys[i]);
          return dispatchRecoverySnapshotDigest(snapshot) === dispatchRecoverySnapshotDigest(snapshots[i]) &&
            isDeepStrictEqual(await confirmSentNotification(entry, snapshot, observations[i].provider), observations[i].confirmed);
        } });
    }
  }
  const result = await withDispatchOwnership({ directory: options.directory, databaseId: options.databaseId,
    keys, assertAuthority: assertScope }, async ownership => {
    const store = (setup: ReadySetup) => checkpointStore(options.directory, setup, ownership.assertOwner);
    const terminal = await Promise.all(keys.map(key => isTerminalReplay(options.db, key)));
    const replay = terminal.every(Boolean);

    for (const [i, entry] of entries.entries()) {
      if (terminal[i] || recovering) continue;
      const { setup } = entry;
      const storage = createTrustedReadyGraphStorage(setup, options.preparationGraph(setup));
      await prepareTrustedReady(setup, {
        db: options.db, databaseId: options.databaseId, storage: {
          ...storage,
          createReadyFile(binding, name, bytes, assertOwner) {
            return storage.createReadyFile(binding, name, bytes, async () => {
              await assertOwner();
              await options.assertScannerExcluded();
              await assertOwner();
            });
          },
        },
        async verifySetup(value) {
          await assertScope();
          requirePilot(isDeepStrictEqual(value, setup), 'Automatic preparation setup changed');
        },
        async review(candidate) { return automaticPilotDecision(setup, candidate); },
        async exclusive(key, work) {
          requirePilot(key === jobKey(setup), 'Automatic producer key changed');
          await ownership.assertOwner();
          return work(store(setup));
        },
      });
    }

    for (const entry of entries) {
      finalizeEntry(entry, await store(entry.setup).read());
    }
    const prepared = JSON.stringify(entries);
    const attempt: Attempt = { id: randomUUID(), operator: setups[0].operator, keys,
      sourceSha: setups[0].sourceSha, approvalDigest: hash(prepared), effects,
      validFrom: started, expiresAt: started + 30 * 60_000 };
    const effectAttempts: Effect[] = [];
    const dispatched = await dispatchReadyPair(prepared, attempt, {
      db: options.db, databaseId: options.databaseId, sourceSha: attempt.sourceSha, now: Date.now,
      async verifyAuthority(bytes, current, key, effect) {
        requirePilot(bytes === prepared && isDeepStrictEqual(current, attempt) && (!key || byKey.has(key)),
          'Automatic dispatch scope changed');
        if (effect) requirePilot(!replay, 'Terminal replay is read-only');
        await ownership.assertOwner();
        if (effect) {
          await options.assertScannerExcluded();
          await ownership.assertOwner();
        }
      },
      async producer(key) {
        const setup = byKey.get(key);
        requirePilot(setup, 'Automatic producer key is outside the pair');
        return store(setup).read();
      },
      async bind(entry, guard) {
        const expected = entries.find(item => jobKey(item.setup) === jobKey(entry.setup));
        requirePilot(isDeepStrictEqual(expected, entry), 'Automatic dispatch entry changed');
        const providers = await bindDispatchProviders(entry, options, async effect => {
          await guard(effect);
          effectAttempts.push(effect);
        });
        return providers;
      },
      ...(recovering ? {
        async recover({ entry, snapshot, provider }) {
          return { recoveryAttemptId: attempt.id, ...await confirmSentNotification(entry, snapshot, provider) };
        },
        assertRecoveryOwner: ownership.assertOwner,
      } : {}),
    }).catch(async error => {
      // Both provider preflights finish before the engine can create a dispatch claim.
      // With no nonterminal claims, a definitive read failure may release the existing lock.
      const snapshots = await Promise.all(keys.map(key => readDispatchRecoverySnapshot(options.db, key)));
      if (snapshots.some((s, i) => s.claim && !terminal[i])) throw error;
      return { beforeMutation: error };
    });
    if ('beforeMutation' in dispatched) return dispatched;
    const jobs = [];
    for (const [index, outcome] of dispatched.entries()) {
      if (outcome.status === 'rejected') throw outcome.reason;
      requirePilot(outcome.value.outcome === 'archived', 'Dispatch held; inspect its durable checkpoints before retry');
      const job = outcome.value.job;
      const snapshot = await readDispatchRecoverySnapshot(options.db, keys[index]);
      const notification = notificationIdentities(snapshot);
      requirePilot(notification.length === 1 && job.wp_post_id && job.wp_attachment_id,
        'Terminal provider identities are incomplete');
      jobs.push({ key: keys[index], company: setups[index].company, postId: job.wp_post_id,
        attachmentId: job.wp_attachment_id, category: setups[index].destination.category,
        messageId: notification[0], archivedFolderId: setups[index].ready.id,
        manifestDigest: entries[index].manifestDigest });
    }
    return { status: 'verified' as const, replay, recoveredNotification: recovering, jobs, effectAttempts };
  });
  if ('beforeMutation' in result) throw result.beforeMutation;
  return result;
}
