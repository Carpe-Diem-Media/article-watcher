import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const sha = value => createHash('sha256').update(value).digest('hex');
const duration = 20 * 60 * 1000;
// Previous media-only execution took five minutes. Reserve fifteen minutes
// for repeated source reads, the three remaining effects and terminal checks.
const releaseReserve = 15 * 60 * 1000;
const elapsedOrUnset = (value, now) => value === null ||
  typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) <= now;
function requireMatch(condition, code) {
  if (!condition) throw new Error(code);
}

/**
 * Offline review composition around the certified dispatcher. The trusted caller
 * supplies its original routed dependencies and authenticates a separate, pinned
 * owner grant. No CLI or operational grant is included.
 */
export async function continueHeldDispatch(core, dependencies, options) {
  const { directory, key, peerKey, decision: supplied, assertDecision, observe } = options;
  const decision = structuredClone(supplied);
  const { db, databaseId, sourceSha, now } = dependencies;
  const { readDispatchRecoverySnapshot: snapshot, dispatchRecoverySnapshotDigest: digest,
    releaseStoppedDispatchOwner, withDispatchOwnership, dispatchReadyPair } = core;
  const current = async () => {
    const time = now();
    requireMatch(decision.databaseId === databaseId && decision.sourceSha === sourceSha &&
      decision.key === key && decision.peerKey === peerKey && key !== peerKey &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(decision.attemptId) &&
      Number.isSafeInteger(decision.startsAt) && Number.isSafeInteger(decision.expiresAt) &&
      decision.expiresAt - decision.startsAt === duration && time >= decision.startsAt &&
      time < decision.expiresAt, 'CONTINUATION_SCOPE_OR_EXPIRY');
    await assertDecision(structuredClone(decision));
    requireMatch(now() < decision.expiresAt, 'CONTINUATION_EXPIRED');
  };
  const authorizeOwner = async lockDigest => {
    await current();
    requireMatch(decision.expiresAt - now() >= releaseReserve, 'CONTINUATION_RELEASE_BUDGET');
    await checkPeer();
    requireMatch(lockDigest === decision.lockDigest, 'CONTINUATION_LOCK_CHANGED');
  };
  const checkPeer = async () => {
    const peer = await snapshot(db, peerKey);
    requireMatch(digest(peer) === decision.peerSnapshotDigest && peer.journey?.state === 'ready' &&
      !peer.claim && !peer.job && !peer.processed, 'CONTINUATION_CHECKPOINT_CHANGED');
  };
  const before = async () => {
    await current();
    await checkPeer();
    const held = await snapshot(db, key);
    requireMatch(digest(held) === decision.snapshotDigest &&
      held.claim && held.journey?.state === 'ready' && held.job?.status === 'media_complete' &&
      held.job.wp_post_id === decision.postId && held.job.wp_attachment_id === decision.attachmentId &&
      held.job.media_status === 'attached' && held.job.attempts === 1 && !held.processed &&
      elapsedOrUnset(held.job.lease_until, now()) && elapsedOrUnset(held.job.retry_after, now()) &&
      (held.job.promo_status === 'pending' ||
        held.job.promo_status === 'written' && decision.observed.promotion === 'VERIFIED_PRESENT') &&
      (held.job.notification_status === 'pending' ||
        held.job.notification_status === 'sent' && decision.observed.notificationId) &&
      held.job.source_move_status === 'pending' && held.journey.manifest_digest === decision.manifestDigest, 'CONTINUATION_CHECKPOINT_CHANGED');
    const claims = held.events.filter(event => event.stage === 'dispatch:claimed');
    requireMatch(claims.length === 1 && claims[0].evidence === held.claim, 'CONTINUATION_CLAIM_HISTORY');
    for (const event of held.events) {
      requireMatch(event.stage !== 'dispatch:recovered' && !event.stage.startsWith('dispatch:reconciled_hold'),
        'CONTINUATION_RECOVERY_HISTORY');
      if (event.stage === 'dispatch:notification_verified') {
        const identity = JSON.parse(event.evidence);
        requireMatch(decision.observed.notificationId && identity.messageId === decision.observed.notificationId &&
          identity.postId === decision.postId, 'CONTINUATION_NOTIFICATION_HISTORY');
      }
      if (/^import:notification_|^import:archive/.test(event.stage)) {
        const evidence = JSON.parse(event.evidence);
        requireMatch(decision.observed.notificationId && evidence.postId === decision.postId &&
          evidence.notification === 'sent', 'CONTINUATION_NOTIFICATION_HISTORY');
      }
    }
    const recorded = JSON.parse(held.claim);
    requireMatch(recorded.attempt.id === decision.priorAttemptId &&
      sha(held.claim) === decision.claimDigest &&
      recorded.attempt.operator === options.operator && recorded.approval === dependencies.originalApproval &&
      recorded.attempt.approvalDigest === sha(recorded.approval) && recorded.attempt.expiresAt <= now() &&
      recorded.attempt.sourceSha === sourceSha && isDeepStrictEqual(recorded.attempt.keys, [key]),
    'CONTINUATION_PRIOR_ATTEMPT_CHANGED');
    const [entry, ...extra] = JSON.parse(recorded.approval);
    requireMatch(entry?.manifestDigest === decision.manifestDigest && !extra.length &&
      entry.setup.databaseId === databaseId && entry.setup.sourceSha === sourceSha &&
      `package:${entry.setup.company}:${entry.setup.job}` === key, 'CONTINUATION_ENTRY_CHANGED');
    return { recorded, entry };
  };
  const readEffects = async (entry, beforeRelease) => {
    const facts = await observe({ beforeRelease });
    requireMatch(isDeepStrictEqual(facts, decision.observed) &&
      facts.postId === decision.postId && facts.attachmentId === decision.attachmentId &&
      facts.status === 'draft' && facts.contentVerified === true && facts.mediaVerified === true &&
      isDeepStrictEqual(facts.categoryIds, [entry.setup.destination.category]) &&
      facts.notificationCount === (facts.notificationId === null ? 0 : 1) &&
      ['VERIFIED_ABSENT', 'VERIFIED_PRESENT'].includes(facts.promotion) &&
      facts.archived === false &&
      (facts.notificationId === null ||
        typeof facts.notificationId === 'string' && facts.notificationId.length > 0 && facts.promotion === 'VERIFIED_PRESENT'),
    'CONTINUATION_PROVIDER_STATE_CHANGED');
    return facts;
  };
  const { recorded, entry } = await before();
  const facts = await readEffects(entry, true);
  const remainingEffects = [
    ...(facts.promotion === 'VERIFIED_ABSENT' ? ['promotion'] : []),
    ...(facts.notificationId === null ? ['teams'] : []),
    'archive',
  ];
  requireMatch(isDeepStrictEqual(remainingEffects, decision.effects), 'CONTINUATION_EFFECTS_CHANGED');
  await releaseStoppedDispatchOwner({ directory, databaseId, key, authorize: authorizeOwner,
    async reconcile() {
      await before();
      await readEffects(entry, true);
      await before();
      return true;
    },
  });
  await current();
  return withDispatchOwnership({ directory, databaseId, keys: [key], assertAuthority: current }, async owner => {
    await before();
    await readEffects(entry, false);
    const attempt = { id: decision.attemptId, operator: recorded.attempt.operator,
      sourceSha, approvalDigest: recorded.attempt.approvalDigest, keys: [key],
      validFrom: decision.startsAt, expiresAt: decision.expiresAt, effects: remainingEffects };
    const verifyOwner = async selected => {
      requireMatch(selected === key, 'CONTINUATION_JOB_CHANGED');
      await owner.assertOwner();
      await checkPeer();
    };
    const results = await dispatchReadyPair(recorded.approval, attempt, {
      ...dependencies,
      assertRouteOwner: verifyOwner,
      assertRecoveryOwner: verifyOwner,
      async verifyAuthority(bytes, suppliedAttempt, selected, effect) {
        requireMatch(bytes === recorded.approval && isDeepStrictEqual(suppliedAttempt, attempt) &&
          (!selected || selected === key) && (!effect || remainingEffects.includes(effect)), 'CONTINUATION_ATTEMPT_CHANGED');
        await verifyOwner(key);
        // Preserve the trusted caller's existing staging, route, provenance and provider guards.
        await dependencies.verifyAuthority(bytes, suppliedAttempt, selected, effect);
        await verifyOwner(key);
      },
      async recover(context) {
        await verifyOwner(context.key);
        requireMatch(isDeepStrictEqual(context.entry, entry) && context.snapshotDigest === decision.snapshotDigest,
          'CONTINUATION_RECOVERY_SNAPSHOT_CHANGED');
        await before();
        await readEffects(entry, false);
        return { recoveryAttemptId: attempt.id, observedPostId: decision.postId,
          observedAttachmentId: decision.attachmentId, remainingEffects,
          ...(facts.promotion === 'VERIFIED_PRESENT' ? { promotionVerified: true } : {}),
          ...(facts.notificationId ? { notificationMessageId: facts.notificationId } : {}) };
      },
    });
    requireMatch(results.length === 1 && results[0].status === 'fulfilled' && results[0].value.outcome === 'archived',
      'CONTINUATION_HELD');
    return results;
  });
}
