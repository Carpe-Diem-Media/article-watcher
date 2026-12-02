import { matchesReviewedReadyPin } from './reviewed-ready';
/** Supervised, injected-provider entry point. No scanner or Worker route calls it. */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseAdvertorial } from './article-content';
import { preparedArticleKey, type ArticleJob, type PipelineDependencies } from './article-pipeline';
import { evaluatePublication } from './editorial-preparation';
import type { ClientConfig, Env } from './index';
import { LocalArticleJourney, manifestApproval, matchesReleaseActor, type MachineReleaseProvenance, type LocalWordPress, type Manifest } from './local-article-journey';
import { validateImage } from './pipeline-utils';
import type { ProducerCheckpoint, ReadySetup } from './trusted-ready';
import { selectPackageMode, type PinnedPhase, type RoutePackages } from './routing/route-package';
import { sameSite, type RoutingSite } from './routing/policy';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const unavailable = async (): Promise<never> => { throw new Error('Capability unavailable during dispatch'); };
const CLAIM = 'dispatch:claimed';
export type Entry = {
  setup: ReadySetup;
  manifestDigest: string;
  rowDigest: string;
  ctaDigest: string;
  teamsCredentialReference: string;
};
export type Effect = 'draft' | 'media' | 'promotion' | 'teams' | 'archive';
export type Attempt = {
  id: string;
  operator: string;
  sourceSha: string;
  approvalDigest: string;
  keys: string[];
  validFrom: number;
  expiresAt: number;
  effects: Effect[];
};
export type Folder = { id: string; parent: string; name: string; etag: string };
export type File = { id: string; parent: string; name: string; etag: string; size: number; kind: 'file' | 'folder' };
export type DispatchInspection = {
  draft: null | { postId: number; attachmentId: number | null; mediaVerified: boolean; promotionVerified: boolean };
  notification: { count: number; postId?: number; messageId?: string };
};
export type DispatchRecoverySnapshot = {
  claim: string | null;
  journey: Row | null;
  job: (ArticleJob & { created_at: string; updated_at: string }) | null;
  processed: { etag: string | null; status: string | null; wp_post_id: number | null; processed_at: string | null } | null;
  events: { sequence: number; stage: string; recorded_at: string; evidence: string }[];
};
export type DispatchRecoveryPlan = {
  recoveryAttemptId: string;
  observedPostId?: number;
  observedAttachmentId?: number;
  /** Separately authorize attaching this exact already uploaded asset. */
  attachExistingMediaId?: number;
  readOnly?: true;
  promotionVerified?: true;
  notificationMessageId?: string;
  archived?: true;
  remainingEffects: Effect[];
};
type MutationProviders = Pick<PipelineDependencies, 'createDraft' | 'attachImage' | 'writePromotion' | 'notify'>;

export type RouteDraftReadback = {
  site: RoutingSite;
  matches: readonly {
    postId: number;
    packageKey: string;
    manifestDigest: string;
    status: string;
    categoryIds: readonly number[];
    attachmentId: number | null;
    /** Independently verify the approved title, excerpt, body, and SEO fields. */
    contentVerified: boolean;
    mediaVerified: boolean;
    promotionVerified: boolean;
  }[];
};

export type RouteMediaBinding = { site: RoutingSite; packageKey: string; manifestDigest: string; postId: number | null;
  sourceId: string; sourceETag: string; sha256: string };
export type RouteMediaReadback = {
  binding: RouteMediaBinding;
  /** Complete settled upload inventory for this source, including assets without a post association. */
  complete: boolean;
  matches: readonly { id: number; sourceId: string; sourceETag: string; sha256: string;
    parentPostId: number | null; featured: boolean }[];
};
type RouteMediaEvidence = { binding: RouteMediaBinding } & (
  { kind: 'absent' | 'uncertain' } | { kind: 'attached' | 'unattached'; assetId: number });

export interface BoundProviders {
  folder(id: string): Promise<Folder>;
  /** Return the complete listing or throw. */
  folders(parent: string): Promise<readonly Folder[]>;
  files(folder: string): Promise<readonly File[]>;
  read(id: string, limit: number): Promise<Uint8Array>;
  wordpress: Pick<LocalWordPress, 'findDraft' | 'verifyDraft'>;
  writes: MutationProviders;
  /** Verify the exact card, edit link and uniqueness with complete bounded pagination. */
  verifyNotification(key: string, postId: number): Promise<string>;
  /** Independent bounded read-back used only by the explicit recovery path. */
  inspect?(): Promise<DispatchInspection>;
  /** Stop at the verified WordPress checkpoints under the supervised release. */
  supervisedWordPress?: true;
  /** Complete exact-key draft listing at the independently verified WordPress installation. */
  inspectRoute?(): Promise<RouteDraftReadback>;
  inspectRouteMedia?(binding: RouteMediaBinding): Promise<RouteMediaReadback>;
  /** Await the guard immediately before a create-only upload conditional on scoped absence. Return the created ID. */
  uploadRouteMedia?(binding: RouteMediaBinding, name: string, bytes: Uint8Array, guard: () => Promise<void>): Promise<number>;
  /** Await the guard immediately before attaching this exact asset to the bound post, without uploading or replacing media. */
  attachExistingMedia?(binding: RouteMediaBinding, assetId: number, guard: () => Promise<void>): Promise<void>;
  /** Authenticate an editor-owned change to this exact archived draft. */
  confirmEditorialCategories?(evidence: {
    postId: number; packageKey: string; manifestDigest: string; accepted: readonly number[]; current: readonly number[];
  }): Promise<boolean>;
  /** Conditional move of the same ID from the supplied parent and revision. */
  move(folder: Folder, archiveParent: string): Promise<void>;
}
export interface Dependencies {
  db: D1Database;
  databaseId: string;
  sourceSha: string;
  now(): number;
  /** Authenticate exact approval bytes, attempt, grants, current target fingerprints and scanner exclusion. */
  verifyAuthority(approval: string, attempt: Attempt, key?: string, effect?: Effect): Promise<void>;
  /** Read the independent immutable producer journal. */
  producer(key: string): Promise<ProducerCheckpoint | null>;
  /** Bind every capability to the verified entry. Binding itself is read-only. */
  bind(entry: Entry, guard: (effect: Effect) => Promise<void>, site?: RoutingSite): Promise<BoundProviders>;
  /** Authenticate one explicit recovery decision and return only its permitted outcomes. */
  recover?(context: { approval: string; attempt: Attempt; entry: Entry; key: string; claim: string;
    snapshot: DispatchRecoverySnapshot; snapshotDigest: string; manifest: Readonly<Record<string, unknown>>;
    provider: Omit<BoundProviders, 'uploadRouteMedia' | 'attachExistingMedia'> }): Promise<DispatchRecoveryPlan>;
  /** Recheck the active stopped-writer recovery owner immediately before D1 repair. */
  assertRecoveryOwner?(key: string): Promise<void>;
  routing?: RoutePackages;
  /** Internal to the authenticated routed handoff composition. */
  routedHandoff?: true;
  terminalOnly?: true;
  recoveryAdmissionOnly?: true;
  supervisedRelease?: MachineReleaseProvenance;
  assertMachineDraftCurrent?(setup: ReadySetup, route: NonNullable<Awaited<ReturnType<RoutePackages['readPinned']>>>,
    provenance: MachineReleaseProvenance, effect?: Effect): Promise<void>;
  /** Check the externally fenced dispatch owner of this approved v2 job. */
  assertRouteOwner?(key: string): Promise<void>;
}
type Row = { job_key: string; state: string; manifest: string; manifest_digest: string; intake_digest: string; evidence: string };

export function dispatchRecoverySnapshotDigest(snapshot: DispatchRecoverySnapshot) {
  return hash(JSON.stringify(snapshot));
}

export async function readDispatchRecoverySnapshot(db: D1Database, key: string): Promise<DispatchRecoverySnapshot> {
  const [claim, journey, job, processed, eventRows] = await Promise.all([
    db.prepare('SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = ?').bind(key, CLAIM).first<string>('evidence'),
    db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?').bind(key).first<Row>(),
    db.prepare('SELECT * FROM article_jobs WHERE file_id = ?').bind(key)
      .first<ArticleJob & { created_at: string; updated_at: string }>(),
    db.prepare('SELECT etag, status, wp_post_id, processed_at FROM processed_files WHERE file_id = ?').bind(key)
      .first<DispatchRecoverySnapshot['processed']>(),
    db.prepare('SELECT sequence, stage, recorded_at, evidence FROM local_article_events WHERE job_key = ? ORDER BY sequence LIMIT 201')
      .bind(key).all<DispatchRecoverySnapshot['events'][number]>(),
  ]);
  requireMatch(eventRows.results.length <= 200, 'Dispatch recovery event history exceeds its bound');
  return { claim: claim ?? null, journey: journey ?? null, job: job ?? null, processed: processed ?? null,
    events: eventRows.results.map(row => ({ sequence: row.sequence, stage: row.stage,
      recorded_at: row.recorded_at, evidence: row.evidence })) };
}

function requireMatch(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function dispatchReadyPair(approval: string, authorization: Attempt, deps: Dependencies) {
  const attempt = structuredClone(authorization);
  const entries: Entry[] = JSON.parse(approval);
  requireMatch(Array.isArray(entries) && (entries.length === 2 || entries.length === 1), 'Exactly two legacy or one routed dispatch entries required');
  const singleton = entries.length === 1;
  const routing = deps.routing;
  if (singleton) requireMatch(routing && deps.assertRouteOwner, 'Missing authenticated route-aware dispatch authority');
  const keys = entries.map(({ setup }) => preparedArticleKey(setup.company, setup.job));
  requireMatch(singleton || entries[0].setup.company !== entries[1].setup.company, 'Companies must be distinct');
  const effects: Effect[] = ['draft', 'media', 'promotion', 'teams', 'archive'];
  requireMatch(attempt.id && attempt.operator && attempt.sourceSha === deps.sourceSha &&
    /^[a-f0-9]{40}$/.test(attempt.sourceSha) && attempt.approvalDigest === hash(approval) &&
    isDeepStrictEqual([...attempt.keys].sort(), [...keys].sort()), 'Attempt does not bind the approved pair');

  const graphIds = new Set<string>();
  const wpCategories = new Set<string>();
  for (const { setup, teamsCredentialReference } of entries) {
    const { destination: d, raw, ready } = setup;
    const origin = new URL(d.wpOrigin);
    const endpoint = new URL(d.wpEndpoint);
    requireMatch(setup.databaseId === deps.databaseId && deps.databaseId && Number.isFinite(setup.evaluatedAt) &&
      origin.origin === d.wpOrigin && origin.protocol === 'https:' && endpoint.origin === origin.origin &&
      !endpoint.username && !endpoint.password && !endpoint.hash && !endpoint.search &&
      Number.isSafeInteger(d.category) && d.category > 1 && d.mode === 'workflows-webhook' &&
      [d.tenant, d.site, d.drive, d.team, d.channel, d.databaseFingerprint, d.uploadsFingerprint,
        teamsCredentialReference].every(Boolean), 'Incomplete or invalid destination binding');
    const category = JSON.stringify([d.wpOrigin, d.category]);
    requireMatch(!wpCategories.has(category), 'Shared WordPress category');
    wpCategories.add(category);
    for (const id of [raw.id, raw.parent, ready.id, ready.parent, d.archiveParent, ...setup.originals.map(file => file.id)]) {
      const scoped = JSON.stringify([d.tenant, d.drive, id]);
      requireMatch(id && !graphIds.has(scoped), 'Shared or invalid Graph identity');
      graphIds.add(scoped);
    }
  }
  const checkAttemptWindow = () => {
    const now = deps.now();
    requireMatch(Number.isFinite(attempt.validFrom) && Number.isFinite(attempt.expiresAt) &&
      attempt.validFrom <= now && now < attempt.expiresAt, 'Execution approval is invalid or expired');
  };
  const authorize = async (key?: string, effect?: Effect, readOnly = false) => {
    await deps.verifyAuthority(approval, structuredClone(attempt), key, effect);
    if (!readOnly && deps.supervisedRelease?.kind === 'owner-authorized-ai-draft-only') {
      requireMatch(singleton && !!deps.assertMachineDraftCurrent, 'Current machine draft authority required');
      const { setup, manifestDigest } = entries[0];
      const journal = await deps.producer(keys[0]);
      const persisted = journal?.decision.provenance;
      requireMatch(journal && hash(journal.manifest) === manifestDigest &&
        persisted && isDeepStrictEqual(persisted, deps.supervisedRelease), 'Machine draft provenance changed');
      const pinned = await routing!.readPinned(setup, manifestDigest);
      requireMatch(pinned, 'Missing machine draft route');
      await deps.assertMachineDraftCurrent!(structuredClone(setup), pinned, persisted, effect);
    }
    if (effect) requireMatch(attempt.effects.includes(effect), 'Operation is outside execution approval');
    if (!readOnly && (singleton || effect || !key)) checkAttemptWindow();
  };
  // At entry the authority checker also validates read-only terminal replay.
  await deps.verifyAuthority(approval, structuredClone(attempt));
  const modes = await Promise.all(entries.map(({ setup }) => selectPackageMode(setup, routing)));
  requireMatch(singleton ? modes[0] === 'route-aware-v2' : modes.every(mode => mode === 'legacy-v1'),
    'Authenticated admission does not match dispatch scope');
  if (singleton) requireMatch(Buffer.byteLength(approval) + Buffer.byteLength(JSON.stringify(attempt)) <= 256_000,
    'Routed dispatch approval exceeds its bound');
  const jobs = await Promise.all(entries.map(async (entry, index) => {
    const { setup, manifestDigest, rowDigest, ctaDigest } = entry;
    const key = keys[index];
    const readRow = () => deps.db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?').bind(key).first<Row>();
    const readJob = () => deps.db.prepare('SELECT * FROM article_jobs WHERE file_id = ?').bind(key).first<ArticleJob>();
    const readClaim = () => deps.db.prepare('SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = ?')
      .bind(key, CLAIM).first<string>('evidence');
    const route = modes[index] === 'route-aware-v2' ? await routing!.readPinned(setup, manifestDigest) : undefined;
    const eligiblePin = route && {
      sql: `EXISTS (SELECT 1 FROM routing_job_pins AS pin
        JOIN routing_policy_versions AS policy ON policy.site_key = pin.site_key AND policy.environment = pin.environment
          AND policy.revision = pin.policy_revision AND policy.digest = pin.policy_digest
        WHERE pin.job_key = ? AND pin.manifest_digest = ? AND pin.decision_digest = ? AND pin.route = ?
          AND pin.policy_revision = ? AND pin.policy_digest = ? AND pin.source_revision = ? AND pin.active_fence = ?
          AND pin.site_key = ? AND pin.environment = ?
          AND pin.intake_digest = (SELECT intake_digest FROM local_article_journeys WHERE job_key = pin.job_key)
          AND (policy.state = 'superseded' OR policy.state = 'active' AND EXISTS (
            SELECT 1 FROM routing_active_policy AS active WHERE active.site_key = pin.site_key AND active.environment = pin.environment
              AND active.revision = pin.policy_revision AND active.digest = pin.policy_digest AND active.fence = pin.active_fence)))`,
      values: [key, manifestDigest, route.decisionDigest, JSON.stringify(route), route.decision.policy.revision,
        route.decision.policy.digest, route.decision.sourceRevision, route.activeFence, route.decision.site.siteKey, route.decision.site.environment],
    };
    const assertOwner = async () => { if (route) await deps.assertRouteOwner!(key); };
    const assertOperationalOwner = async () => {
      await assertOwner();
      if (route && recoveryPlan) await deps.assertRecoveryOwner!(key);
    };
    let guard: (effect: Effect, verifyEvidence?: () => Promise<void>) => Promise<void> = unavailable;
    const provider = await deps.bind(structuredClone(entry), effect => guard(effect), route?.decision.site);
    const supervisedWordPress = provider.supervisedWordPress === true;
    requireMatch(!supervisedWordPress || route && singleton, 'Supervised WordPress requires a pinned singleton');
    requireMatch(!deps.routedHandoff || supervisedWordPress, 'Routed handoff requires the supervised WordPress adapter');
    const wordpressOnly = supervisedWordPress && !deps.routedHandoff;
    const d = setup.destination;
    const category = route?.decision.child.termId ?? d.category;
    const client: ClientConfig = {
      company_slug: setup.company, company_name: setup.company, wp_site_url: d.wpOrigin,
      novamira_mcp_url: d.wpEndpoint, default_category_id: category, wp_auth_header: '', style_notes: null,
    };
    if (route) requireMatch(provider.inspectRoute, 'Route-aware WordPress read-back is required');
    const observeDraft = async (expectedPost?: number, editorial = false) => {
      if (!route) return;
      const observation = await provider.inspectRoute!();
      requireMatch(sameSite(observation.site, route.decision.site), 'Wrong pinned WordPress installation');
      if (expectedPost === undefined) {
        requireMatch(observation.matches.length === 0, 'An existing or ambiguous draft requires separately approved reconciliation');
        return;
      }
      requireMatch(observation.matches.length === 1, 'Pinned draft is missing or ambiguous');
      const draft = observation.matches[0];
      requireMatch(draft.postId === expectedPost && draft.packageKey === key &&
        draft.manifestDigest === manifestDigest && draft.status === 'draft' && draft.contentVerified === true && Array.isArray(draft.categoryIds) &&
        draft.categoryIds.every(id => Number.isSafeInteger(id) && id > 0) &&
        new Set(draft.categoryIds).size === draft.categoryIds.length, 'Pinned draft identity changed');
      if (!editorial) requireMatch(isDeepStrictEqual(draft.categoryIds, [category]), 'Draft category differs from the pinned singleton');
      return draft;
    };
    const routeMediaBinding = (manifest: Manifest, postId: number | null) => {
      if (!route || !('sourceId' in manifest.featured)) return;
      const { sourceId, sourceETag, sha256 } = manifest.featured;
      return { site: route.decision.site, packageKey: key, manifestDigest, postId, sourceId, sourceETag, sha256 };
    };
    const observeRecoveryMedia = async (manifest: Manifest, draft: DispatchInspection['draft']): Promise<RouteMediaEvidence | undefined> => {
      const binding = routeMediaBinding(manifest, draft?.postId ?? null);
      if (!binding) return;
      const { sourceId, sourceETag, sha256 } = binding;
      const uncertain = { binding, kind: 'uncertain' as const };
      const inventory = await provider.inspectRouteMedia?.(structuredClone(binding)).catch(() => null);
      if (!inventory || inventory.complete !== true || !isDeepStrictEqual(inventory.binding, binding) ||
          !Array.isArray(inventory.matches) || inventory.matches.length > 1) return uncertain;
      const [asset] = inventory.matches;
      const unassigned = !draft || draft.attachmentId === null && draft.mediaVerified === false;
      if (inventory.matches.length === 0) return unassigned ? { binding, kind: 'absent' } : uncertain;
      if (!asset || !Number.isSafeInteger(asset.id) || asset.id <= 0 || asset.sourceId !== sourceId ||
          asset.sourceETag !== sourceETag || asset.sha256 !== sha256) return uncertain;
      if (draft && draft.attachmentId === asset.id && draft.mediaVerified === true &&
          asset.featured === true && asset.parentPostId === draft.postId)
        return { binding, kind: 'attached', assetId: asset.id };
      if (unassigned && asset.featured === false && (asset.parentPostId === null || asset.parentPostId === draft?.postId))
        return { binding, kind: 'unattached', assetId: asset.id };
      return uncertain;
    };
    const checkMediaContinuation = (plan: DispatchRecoveryPlan, media: RouteMediaEvidence | undefined) => {
      if (plan.attachExistingMediaId !== undefined) {
        requireMatch(plan.remainingEffects.includes('media') && media?.kind === 'unattached' &&
          media.binding.postId !== null && media.assetId === plan.attachExistingMediaId && provider.attachExistingMedia,
        'Recovery approval does not bind the exact unattached media asset');
      } else if (plan.observedAttachmentId !== undefined) {
        requireMatch(media?.kind === 'attached' && media.assetId === plan.observedAttachmentId,
          'Recovery media read-back changed');
      } else if (media) {
        requireMatch(plan.remainingEffects.includes('media') ? media.kind === 'absent' : media.kind === 'attached',
          'Definitive routed media recovery evidence required');
      }
    };
    const rawPath = '00-raw-unedited/' + setup.company + '/' + setup.job;
    const readyPath = '01-ready-for-wp/' + setup.company + '/' + setup.job;
    const archivePath = '02-drafts-created/' + setup.company + '/' + setup.job;
    const location = async () => {
      const folder = await provider.folder(setup.ready.id);
      const [ready, archive] = await Promise.all([provider.folders(setup.ready.parent), provider.folders(d.archiveParent)]);
      const matching = (folders: readonly Folder[]) => folders.filter(item =>
        item.id === setup.ready.id || item.name.toLowerCase() === setup.job.toLowerCase());
      requireMatch(folder.id === setup.ready.id && folder.name === setup.job && folder.etag, 'Prepared folder identity changed');
      const atReady = folder.parent === setup.ready.parent;
      requireMatch((atReady || folder.parent === d.archiveParent) &&
        isDeepStrictEqual(matching(atReady ? ready : archive), [folder]) &&
        !matching(atReady ? archive : ready).length, 'Prepared folder missing or collides with archive');
      return atReady ? 'ready' as const : 'archived' as const;
    };
    const readNotificationIdentity = async (postId: number) => {
      const result = await deps.db.prepare(`SELECT stage, evidence FROM local_article_events
        WHERE job_key = ? AND stage IN ('dispatch:notification_verified', 'dispatch:recovered')
        ORDER BY sequence LIMIT 201`).bind(key).all<{ stage: string; evidence: string }>();
      requireMatch(result.results.length <= 200, 'Teams identity history exceeds its bound');
      let messageId: string | undefined;
      for (const event of result.results) {
        const evidence = JSON.parse(event.evidence);
        const identity = event.stage === 'dispatch:recovered' ?
          { messageId: evidence.plan?.notificationMessageId, postId: evidence.plan?.observedPostId } : evidence;
        if (identity.messageId === undefined && event.stage === 'dispatch:recovered') continue;
        requireMatch(typeof identity.messageId === 'string' && identity.messageId && identity.postId === postId &&
          (messageId === undefined || messageId === identity.messageId), 'Conflicting durable Teams message identity');
        messageId = identity.messageId;
      }
      return messageId;
    };
    const verifyDurableNotification = async (postId: number) => {
      const expected = await readNotificationIdentity(postId);
      requireMatch(expected && await provider.verifyNotification(key, postId) === expected,
        'Teams message identity does not match durable evidence');
    };
    const guardedRead = async (folder: string, name: string) => {
      const raw = folder === rawPath;
      const id = raw ? setup.raw.id : setup.ready.id;
      if (!raw) requireMatch(await location() === (folder === readyPath ? 'ready' : 'archived'), 'Prepared folder moved');
      const before = (await provider.files(id)).filter(file => file.name === name);
      requireMatch(before.length === 1 && before[0].parent === id && before[0].kind === 'file' &&
        before[0].etag && before[0].id && Number.isSafeInteger(before[0].size) && before[0].size > 0 &&
        before[0].size <= 4 * 1024 * 1024, 'Invalid package file');
      const file = before[0];
      const bytes = (await provider.read(file.id, file.size)).slice();
      requireMatch(bytes.length === file.size && isDeepStrictEqual(before,
        (await provider.files(id)).filter(candidate => candidate.name === name)), 'File changed during read');
      if (raw) {
        const expected = setup.originals.find(original => original.name === name);
        requireMatch(expected && file.id === expected.id && file.etag === expected.etag &&
          hash(bytes) === expected.sha256, 'RAW identity or bytes changed');
      }
      return bytes;
    };

    const recordWordPressIntent = async (operation: 'draft' | 'upload' | 'attach', postId?: number, assetId?: number) => {
      if (!supervisedWordPress) return;
      const stage = 'dispatch:wordpress:' + operation;
      const evidence = JSON.stringify({ manifestDigest, attempt: attempt.id, postId, assetId });
      const result = await deps.db.prepare(`INSERT INTO local_article_events (job_key, stage, evidence)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = ?)`)
        .bind(key, stage, evidence, key, stage).run();
      requireMatch(result.meta.changes === 1, 'WordPress operation already admitted; manual review required');
    };

    const guarded = <Args extends unknown[], Result>(effect: Effect, write: (...args: Args) => Promise<Result>) =>
      async (...args: Args) => {
        await guard(effect);
        return write(...args);
      };
    const journey = new LocalArticleJourney({ watcher_state: deps.db, TEAMS_WEBHOOK_URL: 'injected' } as Env,
      client, setup.job, {
        put: unavailable, putInExistingFolder: unavailable, location, read: guardedRead,
      move: async () => {
          if (recoveryPlan?.archived) {
            requireMatch(await location() === 'archived', 'Approved archive recovery location changed');
            const { manifest } = await preflight(false, true);
            const job = await readJob();
            requireMatch(job?.notification_status === 'sent' && job.wp_post_id, 'Archive recovery requires confirmed notification');
            await provider.wordpress.verifyDraft(job, manifest);
            await verifyDurableNotification(job.wp_post_id);
            return;
          }
          const folder = await provider.folder(setup.ready.id);
          requireMatch(folder.parent === setup.ready.parent && folder.id === setup.ready.id &&
            folder.name === setup.job && folder.etag, 'Move precondition changed');
          const job = await readJob();
          const { manifest } = await preflight(false);
          requireMatch(job?.notification_status === 'sent' && job.wp_post_id, 'Archive requires confirmed notification');
          await provider.wordpress.verifyDraft(job, manifest);
          await verifyDurableNotification(job.wp_post_id);
          await guard('archive');
          await provider.move(folder, d.archiveParent);
        },
      }, {
        graphToken: unavailable, extract: unavailable, format: unavailable,
        createDraft: guarded('draft', async (...args) => {
          await recordWordPressIntent('draft');
          const postId = await provider.writes.createDraft(...args);
          if (route) await observeDraft(postId);
          if (supervisedWordPress) {
            await assertOperationalOwner();
            await authorize(key, 'draft');
          }
          return postId;
        }),
        attachImage: async (...args): Promise<number> => {
          if (!route) {
            await guard('media');
            return provider.writes.attachImage(...args);
          }
          const [, postId, fileId, etag, name, bytes] = args;
          const manifest = verified.manifest;
          const binding = routeMediaBinding(manifest, postId);
          requireMatch(binding && fileId === key + ':featured' && etag === manifestDigest &&
            'name' in manifest.featured && name === manifest.featured.name && hash(bytes) === binding.sha256,
          'Routed media request differs from approved source');
          const attach = provider.attachExistingMedia;
          requireMatch(attach, 'Routed media requires conditional attachment');
          const observe = async () => observeRecoveryMedia(manifest, await observeDraft(postId) ?? null);
          const approvedAsset = recoveryPlan?.attachExistingMediaId;
          let assetId: number;
          if (approvedAsset !== undefined) {
            assetId = approvedAsset;
          } else {
            requireMatch(provider.uploadRouteMedia, 'Routed media requires a conditional upload');
            assetId = await provider.uploadRouteMedia(structuredClone(binding), name, bytes.slice(), async () => {
              await recordWordPressIntent('upload', postId);
              await guard('media', async () => {
                requireMatch((await observe())?.kind === 'absent', 'Definitive routed media absence required before upload');
              });
            });
            requireMatch(Number.isSafeInteger(assetId) && assetId > 0, 'Invalid routed upload identity');
          }
          await attach(structuredClone(binding), assetId, async () => {
            await recordWordPressIntent('attach', postId, assetId);
            await guard('media', async () => {
              const media = await observe();
              requireMatch(media?.kind === 'unattached' && media.assetId === assetId,
                approvedAsset === undefined ? 'Newly uploaded media identity changed before attachment' :
                  'Approved existing media identity changed before attachment');
            });
          });
          const attached = await observe();
          requireMatch(attached?.kind === 'attached' && attached.assetId === assetId,
            'Routed media attachment could not be verified');
          if (supervisedWordPress) {
            await assertOperationalOwner();
            await authorize(key, 'media');
          }
          return attached.assetId;
        },
        writePromotion: async (...args) => {
          const job = await readJob();
          requireMatch(job?.media_status === 'attached' || job?.media_status === 'missing',
            'Promotion requires a confirmed media checkpoint');
          await guard('promotion');
          await provider.writes.writePromotion(...args);
        },
        notify: guarded('teams', async (...args) => {
          const postId = args[3];
          requireMatch(!await readNotificationIdentity(postId), 'Teams message identity already recorded');
          if (route) await guard('teams');
          await provider.writes.notify(...args);
          const messageId = await provider.verifyNotification(key, postId);
          requireMatch(typeof messageId === 'string' && messageId, 'Teams message identity missing');
          await authorize(key, 'teams');
          await deps.db.prepare('INSERT INTO local_article_events (job_key, stage, evidence) VALUES (?, ?, ?)')
            .bind(key, 'dispatch:notification_verified', JSON.stringify({ postId, messageId })).run();
        }),
      }, {
        findDraft: async (key, digest) => {
          if (recoveryPlan?.observedPostId !== undefined) {
            const observed = await provider.inspect?.();
            requireMatch(observed?.draft?.postId === recoveryPlan.observedPostId,
              'Recovered WordPress draft identity changed before adoption');
            if (route) await observeDraft(recoveryPlan.observedPostId);
            return recoveryPlan.observedPostId;
          }
          requireMatch(await provider.wordpress.findDraft(key, digest) === null,
            'An existing draft requires separately approved reconciliation');
          if (route) await observeDraft();
          return null;
        },
        verifyDraft: async (job, manifest) => {
          if (route) {
            requireMatch(job.wp_post_id, 'Pinned draft checkpoint is missing');
            await observeDraft(job.wp_post_id);
          }
          await provider.wordpress.verifyDraft(job, manifest);
        },
        authorize: unavailable, schedule: unavailable, observe: unavailable, verifyPublished: unavailable,
      }, setup.inputs, route && { route,
        beforeImport: async () => { await preflight(false, Boolean(recoveryPlan?.archived), 'dispatch', assertOperationalOwner); },
        beforeHandoff: async (job, manifest) => {
          requireMatch(job.wp_post_id && await location() === 'archived', 'Pinned handoff requires the archived draft');
          const draft = await observeDraft(job.wp_post_id);
          requireMatch(draft?.mediaVerified && draft.promotionVerified && draft.attachmentId === job.wp_attachment_id,
            'Pinned draft media or promotion not confirmed');
          await provider.wordpress.verifyDraft(job, manifest);
          await verifyDurableNotification(job.wp_post_id);
          await preflight(false, true, 'handoff', assertOperationalOwner);
        },
      });

    const preflight = async (terminal: boolean, archived = terminal, phase?: PinnedPhase,
      recheck?: () => Promise<void>): Promise<{ row: Row; manifest: Manifest }> => {
      const readOnly = terminal || phase === 'reconcile';
      await authorize(key, undefined, readOnly);
      const [row, journal, raw] = await Promise.all([readRow(), deps.producer(key), provider.folder(setup.raw.id)]);
      requireMatch(journal && row && row.state === (terminal ? 'awaiting_editor' : 'ready') &&
        journal.key === key && journal.setupDigest === hash(JSON.stringify(setup)) &&
        row.manifest === journal.manifest && row.manifest_digest === manifestDigest &&
        hash(journal.manifest) === manifestDigest && row.intake_digest === journal.intakeDigest,
      'Missing or conflicting trusted READY checkpoint');
      const decision = journal.decision;
      const reviewedEvidence = JSON.stringify({ decision, manifestDigest });
      const originalRow = { ...row, state: 'ready', evidence: reviewedEvidence };
      requireMatch(hash(JSON.stringify(originalRow)) === rowDigest && (terminal || row.evidence === reviewedEvidence),
        'READY database row does not match approved producer evidence');
      requireMatch(raw.id === setup.raw.id && raw.parent === setup.raw.parent && raw.name === setup.job,
        'RAW folder identity changed');
      const listOriginals = async () => [...await provider.files(setup.raw.id)].sort((a, b) => a.id.localeCompare(b.id));
      const originalFiles = await listOriginals();
      requireMatch(originalFiles.length === setup.originals.length && setup.originals.every(original =>
        originalFiles.some(file => file.kind === 'file' && file.id === original.id && file.name === original.name &&
          file.parent === original.parent && file.etag === original.etag && file.size === original.size)),
      'RAW inventory changed');
      const { manifest, article, image } = await journey.verifyReleasedPackage(archived ? 'archived' : 'ready', row);
      requireMatch(JSON.stringify(manifest) === row.manifest && decision.action === 'approve' &&
        matchesReleaseActor(decision, setup.editor, deps.supervisedRelease) && decision.reason.trim() &&
        isDeepStrictEqual(manifest.approval, manifestApproval(decision)) &&
        matchesReviewedReadyPin(setup, decision.reviewedEditorial) &&
        decision.binding.companyId === setup.company && decision.binding.jobId === setup.job &&
        decision.binding.revision === setup.editorialRevision &&
        decision.binding.reportHash === manifest.report.sha256 &&
        isDeepStrictEqual(manifest.originals, setup.originals.map(({ id, name, sha256, etag }) => ({ id, name, sha256, etag }))),
      'Exact editorial approval or RAW provenance mismatch');
      requireMatch(manifest.article.name === setup.job + '.txt' && manifest.report.name === 'preparation.json' &&
        manifest.publication.requested === (setup.plannedPublishAt ?? null) &&
        manifest.publication.exception === evaluatePublication(setup.plannedPublishAt, setup.evaluatedAt).exception,
      'Approved package shape or publication exception changed');
      if (image) {
        requireMatch('sourceId' in setup.featured && 'sourceId' in manifest.featured &&
          manifest.featured.sourceId === setup.featured.sourceId &&
          image.name.startsWith(setup.job + '.featured.'), 'Wrong selected image');
        validateImage(image.bytes, image.name);
      } else {
        requireMatch('waiver' in setup.featured && isDeepStrictEqual(manifest.featured, setup.featured) &&
          setup.featured.waiver.trim(), 'Missing approved image waiver');
      }
      const names = [article.name, manifest.report.name, 'manifest.json', 'READY', ...(image ? [image.name] : [])];
      const inventory = await provider.files(setup.ready.id);
      requireMatch(inventory.length === names.length && new Set(inventory.map(file => file.id)).size === names.length &&
        names.every(name => !/[\\/]/.test(name) && inventory.filter(file =>
          file.kind === 'file' && file.parent === setup.ready.id && file.name === name).length === 1),
      'Unexpected prepared folder inventory');
      const promotion = parseAdvertorial(article.text).promotion;
      requireMatch(promotion.kind === 'structured' && (promotion.value.image !== 'featured' || image), 'Invalid approved CTA');
      const { heading, body, url, buttonLabel, image: imagePolicy, closingText } = promotion.value;
      requireMatch(hash(JSON.stringify([heading, body, url, buttonLabel, imagePolicy, closingText])) === ctaDigest,
        'CTA does not match approval');
      requireMatch(isDeepStrictEqual(raw, await provider.folder(setup.raw.id)) &&
        isDeepStrictEqual(originalFiles, await listOriginals()), 'RAW folder changed during preflight');
      if (route) {
        await routing!.verifyPinned(setup, route, terminal ? 'terminal' : phase ?? 'dispatch', journal, async () => {
          if (!readOnly) await authorize(key);
          await recheck?.();
        });
        if (!readOnly) checkAttemptWindow();
      }
      return { row, manifest };
    };

    const current = await readJob();
    const claim = await readClaim();
    const terminal = current?.status === 'archived' && (await readRow())?.state === 'awaiting_editor';
    requireMatch(!deps.terminalOnly || terminal, 'Terminal dispatch checkpoint changed');
    if (claim) requireMatch(JSON.parse(claim).approval === approval, 'Conflicting dispatch claim');
    requireMatch(!current || claim, 'Import exists outside the guarded dispatch');
    const archived = terminal || (Boolean(claim) && await location() === 'archived');
    let reconcileOnly = false;
    const verified = await preflight(terminal, archived).catch(error => {
      if (!route || terminal || !claim || !deps.recover || !provider.inspect || !deps.assertRecoveryOwner) throw error;
      reconcileOnly = true;
      return preflight(false, archived, 'reconcile', async () => {
        await assertOwner();
        await deps.assertRecoveryOwner!(key);
      });
    });
    let recoveryPlan: DispatchRecoveryPlan | undefined;
    let recoverySnapshotValue: DispatchRecoverySnapshot | undefined;
    let recoveryInspection: DispatchInspection | undefined;
    let recoveryMedia: RouteMediaEvidence | undefined;
    if (deps.recoveryAdmissionOnly) requireMatch(route && claim && !terminal && deps.recover && provider.inspect, 'Archive recovery evidence required');
    if (claim && !terminal) {
      if (!deps.recover || !provider.inspect) return async () => ({ key, outcome: 'held' as const, job: current });
      const snapshot = await readDispatchRecoverySnapshot(deps.db, key);
      recoverySnapshotValue = snapshot;
      requireMatch(snapshot.claim === claim && snapshot.events.filter(event => event.stage === CLAIM).length === 1,
        'Dispatch recovery claim changed or is duplicated');
      const { attachExistingMedia: _attach, uploadRouteMedia: _upload, ...recoveryProvider } = provider;
      recoveryPlan = structuredClone(await deps.recover({ approval, attempt: structuredClone(attempt), entry: structuredClone(entry), key,
        claim, snapshot: structuredClone(snapshot), snapshotDigest: dispatchRecoverySnapshotDigest(snapshot),
        manifest: structuredClone(verified.manifest) as unknown as Readonly<Record<string, unknown>>, provider: recoveryProvider }));
      requireMatch(/^[a-zA-Z0-9_-]{1,128}$/.test(recoveryPlan.recoveryAttemptId) &&
        Array.isArray(recoveryPlan.remainingEffects) && new Set(recoveryPlan.remainingEffects).size ===
        recoveryPlan.remainingEffects.length && recoveryPlan.remainingEffects.every(effect => effects.includes(effect) &&
          attempt.effects.includes(effect)), 'Recovery effects exceed the current execution approval');
      if (route && recoveryPlan.readOnly === true) reconcileOnly = true;
      if (reconcileOnly) requireMatch(recoveryPlan.remainingEffects.length === 0 && recoveryPlan.attachExistingMediaId === undefined,
        'Read-only reconciliation cannot authorize provider effects');
      const inspection = structuredClone(await provider.inspect());
      if (route) await observeDraft(inspection.draft?.postId);
      recoveryInspection = inspection;
      requireMatch(Number.isSafeInteger(inspection.notification.count) && inspection.notification.count >= 0 &&
        inspection.notification.count <= 1, 'Recovery read-back found an ambiguous Teams result');
      const observed = inspection.draft;
      if (recoveryPlan.observedPostId !== undefined) {
        requireMatch(Number.isSafeInteger(recoveryPlan.observedPostId) && recoveryPlan.observedPostId > 0 &&
          observed?.postId === recoveryPlan.observedPostId, 'Recovery WordPress draft read-back changed');
      } else requireMatch(!observed, 'Recovery omitted the existing WordPress draft identity');
      if (current?.wp_post_id !== null && current?.wp_post_id !== undefined)
        requireMatch(observed?.postId === current.wp_post_id, 'D1 and WordPress draft identities differ');
      if (current?.wp_attachment_id != null)
        requireMatch(observed?.attachmentId === current.wp_attachment_id, 'D1 and WordPress attachment identities differ');
      if (recoveryPlan.observedAttachmentId !== undefined)
        requireMatch(Number.isSafeInteger(recoveryPlan.observedAttachmentId) && recoveryPlan.observedAttachmentId > 0 &&
          observed?.attachmentId === recoveryPlan.observedAttachmentId && observed.mediaVerified,
        'Recovery media read-back changed');
      if (route) {
        recoveryMedia = await observeRecoveryMedia(verified.manifest, observed);
        if (!reconcileOnly) checkMediaContinuation(recoveryPlan, recoveryMedia);
      }
      if (recoveryPlan.promotionVerified)
        requireMatch(observed?.promotionVerified === true, 'Recovery promotion read-back changed');
      if (recoveryPlan.notificationMessageId !== undefined)
        requireMatch(inspection.notification.count === 1 && inspection.notification.messageId === recoveryPlan.notificationMessageId &&
          inspection.notification.postId === (recoveryPlan.observedPostId ?? current?.wp_post_id),
        'Recovery Teams card identity changed');
      else requireMatch(inspection.notification.count === 0, 'Recovery omitted the existing Teams card identity');
      if (inspection.notification.count === 1) requireMatch(!recoveryPlan.remainingEffects.includes('teams'),
        'A confirmed Teams card cannot be sent again');
      if (recoveryPlan.observedPostId !== undefined) requireMatch(!recoveryPlan.remainingEffects.includes('draft'),
        'An existing draft cannot be created again');
      if (recoveryPlan.observedAttachmentId !== undefined) requireMatch(!recoveryPlan.remainingEffects.includes('media'),
        'An existing attachment cannot be uploaded again');
      if (recoveryPlan.promotionVerified) requireMatch(!recoveryPlan.remainingEffects.includes('promotion'),
        'A verified promotion cannot be written again');
      if (current?.notification_status === 'unknown' || current?.notification_status === 'sending')
        requireMatch(inspection.notification.count === 1 && !!recoveryPlan.notificationMessageId,
          'Unknown Teams delivery remains held until its exact card is verified');
      const archivedNow = await location() === 'archived';
      if (recoveryPlan.archived) requireMatch(archivedNow, 'Recovery archive location is not confirmed');
      else requireMatch(!archivedNow, 'Recovery omitted the moved prepared folder identity');
      if (recoveryPlan.archived) requireMatch(recoveryPlan.remainingEffects.length === 0,
        'Archived recovery cannot issue further provider effects');
      if (recoveryPlan.archived) await preflight(false, true, reconcileOnly ? 'reconcile' : undefined);
      if (recoveryPlan.notificationMessageId) {
        const postId = recoveryPlan.observedPostId ?? current?.wp_post_id;
        requireMatch(postId, 'Recovered Teams card has no bound draft');
        await provider.wordpress.verifyDraft({ ...((current ?? {}) as ArticleJob), wp_post_id: postId,
          wp_attachment_id: recoveryPlan.observedAttachmentId ?? current?.wp_attachment_id ?? null,
          media_status: recoveryPlan.observedAttachmentId ? 'attached' : current?.media_status,
          file_id: key, source_etag: manifestDigest } as ArticleJob, verified.manifest);
        const durableId = await readNotificationIdentity(postId);
        requireMatch(await provider.verifyNotification(key, postId) === recoveryPlan.notificationMessageId &&
          (!durableId || durableId === recoveryPlan.notificationMessageId), 'Recovery Teams message identity changed');
      }
    }
    const recordReconciledHold = async () => {
      requireMatch(route && claim && recoveryPlan && recoverySnapshotValue && recoveryInspection && deps.assertRecoveryOwner,
        'Missing read-only routed recovery evidence');
      const snapshot = recoverySnapshotValue;
      const inspection = await provider.inspect!();
      requireMatch(isDeepStrictEqual(inspection, recoveryInspection), 'Recovery observation changed before recording');
      await observeDraft(inspection.draft?.postId);
      requireMatch(isDeepStrictEqual(await observeRecoveryMedia(verified.manifest, inspection.draft), recoveryMedia),
        'Recovery media observation changed before recording');
      await preflight(false, await location() === 'archived', 'reconcile', async () => {
        await assertOwner();
        await deps.assertRecoveryOwner!(key);
      });
      requireMatch(dispatchRecoverySnapshotDigest(await readDispatchRecoverySnapshot(deps.db, key)) ===
        dispatchRecoverySnapshotDigest(snapshot), 'D1 recovery observation changed before recording');
      const stage = 'dispatch:reconciled_hold:' + recoveryPlan.recoveryAttemptId;
      const evidence = JSON.stringify({ routeDecisionDigest: route.decisionDigest, manifestDigest,
        snapshotDigest: dispatchRecoverySnapshotDigest(snapshot), inspection, media: recoveryMedia, plan: recoveryPlan });
      requireMatch(Buffer.byteLength(evidence) <= 256_000, 'Routed reconciliation evidence exceeds its bound');
      const prior = await deps.db.prepare('SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = ?')
        .bind(key, stage).first<string>('evidence');
      if (prior) {
        const { snapshotDigest: _priorSnapshot, ...priorEvidence } = JSON.parse(prior);
        const { snapshotDigest: _currentSnapshot, ...currentEvidence } = JSON.parse(evidence);
        requireMatch(isDeepStrictEqual(priorEvidence, currentEvidence), 'Conflicting read-only reconciliation evidence');
        return;
      }
      const recorded = await deps.db.prepare(`INSERT INTO local_article_events (job_key, stage, evidence)
        SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = ? AND evidence = ?)
          AND (SELECT COUNT(*) FROM local_article_events WHERE job_key = ?) = ?
          AND NOT EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = ?) RETURNING job_key`)
        .bind(key, stage, evidence, key, CLAIM, claim, key, snapshot.events.length, key, stage).first<string>('job_key');
      requireMatch(recorded === key, 'Read-only reconciliation checkpoint changed');
    };
    const repairRecoveryCheckpoint = async () => {
      if (!claim || !recoveryPlan || !recoverySnapshotValue || !recoveryInspection) return;
      requireMatch(deps.assertRecoveryOwner, 'Recovery owner assertion is required before checkpoint repair');
      await authorize(key);
      const latestInspection = await provider.inspect!();
      if (route) await observeDraft(latestInspection.draft?.postId);
      requireMatch(isDeepStrictEqual(latestInspection, recoveryInspection), 'Provider recovery read-back changed before checkpoint repair');
      const checkRecoveryMedia = async () => {
        if (!route) return;
        const draft = await observeDraft(latestInspection.draft?.postId);
        requireMatch(isDeepStrictEqual(await observeRecoveryMedia(verified.manifest, draft ?? null), recoveryMedia),
          'Recovery media read-back changed before checkpoint repair');
      };
      await checkRecoveryMedia();
      const archivedNow = await location() === 'archived';
      requireMatch(archivedNow === Boolean(recoveryPlan.archived), 'Prepared folder location changed before checkpoint repair');
      await preflight(false, archivedNow);
      const latest = await readDispatchRecoverySnapshot(deps.db, key);
      requireMatch(dispatchRecoverySnapshotDigest(latest) === dispatchRecoverySnapshotDigest(recoverySnapshotValue),
        'D1 recovery snapshot changed before checkpoint repair');
      if (route) requireMatch(Buffer.byteLength(JSON.stringify(latest)) <= 512_000,
        'Routed recovery snapshot exceeds its bound');
      const expected = latest.job;
      const changes: Partial<ArticleJob> = {};
      if (expected) {
        if (recoveryPlan.observedAttachmentId !== undefined) {
          requireMatch(expected.wp_post_id === (recoveryPlan.observedPostId ?? expected.wp_post_id) &&
            expected.image_file_id && expected.image_move_status !== 'moved', 'D1 media checkpoint conflicts with recovery evidence');
          changes.wp_attachment_id = recoveryPlan.observedAttachmentId;
          changes.media_status = 'attached';
        } else if (expected.media_status === 'needs_attention' && recoveryPlan.remainingEffects.includes('media')) {
          requireMatch(expected.wp_post_id && expected.image_file_id && !recoveryInspection.draft?.attachmentId,
            'Uncertain media effect cannot be retried');
          changes.media_status = 'pending';
        }
        if (recoveryPlan.promotionVerified) {
          requireMatch(expected.wp_post_id && recoveryInspection.draft?.promotionVerified,
            'D1 promotion checkpoint conflicts with recovery evidence');
          changes.promo_status = 'written';
        }
        if (recoveryPlan.notificationMessageId) {
          requireMatch(expected.wp_post_id === (recoveryPlan.observedPostId ?? expected.wp_post_id) &&
            recoveryInspection.draft?.mediaVerified && recoveryInspection.draft.promotionVerified,
          'Confirmed notification lacks a complete verified draft');
          changes.notification_status = 'sent';
          changes.status = 'archive_pending';
          changes.last_error = null;
        }
        if (expected.status === 'needs_attention') {
          if (recoveryPlan.notificationMessageId) changes.status = 'archive_pending';
          else if (changes.media_status === 'pending' || changes.media_status === 'attached' || changes.promo_status === 'written')
            changes.status = expected.wp_post_id ? 'media_complete' : 'claimed';
          else if (recoveryPlan.observedPostId !== undefined || recoveryPlan.remainingEffects.includes('draft')) {
            requireMatch(expected.attempts < 5, 'Dispatch attempt limit prevents recovery continuation');
            changes.status = expected.wp_post_id || recoveryPlan.observedPostId ? 'draft_created' : 'claimed';
          }
          else requireMatch(false, 'Recovery cannot resume this attention checkpoint');
        }
        changes.lease_until = null;
        changes.retry_after = null;
      }
      const updated = expected && Object.keys(changes).some(name => {
        const keyName = name as keyof ArticleJob;
        return changes[keyName] !== expected[keyName];
      });
      const eventGuard = (value: DispatchRecoverySnapshot, expectedEventCount = value.events.length,
        appended = false) => {
        const parts: string[] = [];
        const values: unknown[] = [];
        const record = (fields: object) => Object.entries(fields).flatMap(([name]) => [`'${name}'`, name]).join(', ');
        if (value.claim === null) parts.push(`NOT EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = ?)`),
          values.push(key, CLAIM);
        else parts.push(`EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = ? AND evidence = ?)`),
          values.push(key, CLAIM, value.claim);
        if (eligiblePin) {
          parts.push(eligiblePin.sql);
          values.push(...eligiblePin.values);
        }
        if (value.journey === null) parts.push('NOT EXISTS (SELECT 1 FROM local_article_journeys WHERE job_key = ?)'), values.push(key);
        else {
          parts.push(`(SELECT json_object(${record(value.journey)}) FROM local_article_journeys WHERE job_key = ?) IS ?`);
          values.push(key, JSON.stringify(value.journey));
        }
        if (value.job === null) parts.push('NOT EXISTS (SELECT 1 FROM article_jobs WHERE file_id = ?)'), values.push(key);
        else {
          const fields = Object.entries(value.job);
          // Keep each new routed query under D1's 32 arguments per SQL function.
          const groups = route ? [fields.slice(0, 16), fields.slice(16)].filter(group => group.length) : [fields];
          for (const group of groups) {
            const expected = Object.fromEntries(group);
            parts.push(`(SELECT json_object(${record(expected)}) FROM article_jobs WHERE file_id = ?) IS ?`);
            values.push(key, JSON.stringify(expected));
          }
        }
        if (value.processed === null) parts.push('NOT EXISTS (SELECT 1 FROM processed_files WHERE file_id = ?)'), values.push(key);
        else {
          const processed = { file_id: key, ...value.processed };
          parts.push(`(SELECT json_object(${record(processed)}) FROM processed_files WHERE file_id = ?) IS ?`);
          values.push(key, JSON.stringify(processed));
        }
        parts.push('(SELECT COUNT(*) FROM local_article_events WHERE job_key = ?) = ?');
        values.push(key, expectedEventCount);
        const eventFilter = appended ? ' AND sequence <= ?' : '';
        parts.push(`COALESCE((SELECT json_group_array(json(record)) FROM (
          SELECT json_object('sequence', sequence, 'stage', stage, 'recorded_at', recorded_at, 'evidence', evidence) AS record
          FROM local_article_events WHERE job_key = ?${eventFilter} ORDER BY sequence
        )), '[]') IS ?`);
        values.push(key, ...(appended ? [value.events.at(-1)?.sequence ?? 0] : []), JSON.stringify(value.events));
        return { sql: parts.join(' AND '), values };
      };
      const stamp = new Date(deps.now()).toISOString();
      const audit = JSON.stringify({ recoveryAttemptId: recoveryPlan.recoveryAttemptId,
        snapshotDigest: dispatchRecoverySnapshotDigest(recoverySnapshotValue), media: recoveryMedia, plan: recoveryPlan });
      if (route) requireMatch(Buffer.byteLength(audit) <= 256_000, 'Routed recovery evidence exceeds its bound');
      const eventStage = 'dispatch:recovered';
      const batch: D1PreparedStatement[] = [];
      if (expected && updated) {
        const beforeGuard = eventGuard(latest);
        const columns = Object.keys(expected) as (keyof (ArticleJob & { created_at: string; updated_at: string }))[];
        const jobWhere = columns.map(column => `${String(column)} IS ?`).join(' AND ');
        const setFields = Object.entries(changes);
        const update = deps.db.prepare(`UPDATE article_jobs SET ${[...setFields.map(([name]) => `${name} = ?`),
          'updated_at = ?'].join(', ')} WHERE file_id = ? AND ${jobWhere} AND ${beforeGuard.sql}`)
          .bind(...setFields.map(([, value]) => value), stamp, key, ...columns.map(column => expected[column]), ...beforeGuard.values);
        batch.push(update);
        const nextJob = { ...expected, ...changes, updated_at: stamp } as typeof expected;
        const triggered = JSON.stringify({ postId: nextJob.wp_post_id, attachmentId: nextJob.wp_attachment_id,
          media: nextJob.media_status, cta: nextJob.promo_status, notification: nextJob.notification_status,
          attempt: nextJob.attempts, error: nextJob.last_error, at: stamp });
        const after = { ...latest, job: nextJob };
        const maxSequence = latest.events.at(-1)?.sequence ?? 0;
        const afterGuard = eventGuard(after, latest.events.length + 1,
          true);
        const triggerGuard = `EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND sequence > ? AND stage = ? AND evidence = ?)`;
        const recoveryInsert = deps.db.prepare(`INSERT INTO local_article_events (job_key, stage, evidence)
          SELECT CASE WHEN (${afterGuard.sql}) AND ${triggerGuard} THEN ? ELSE NULL END, ?, ?`)
          .bind(...afterGuard.values, key, maxSequence,
            `import:${nextJob.status}`, triggered, key, eventStage, audit);
        batch.push(recoveryInsert);
      } else {
        const guard = eventGuard(latest);
        batch.push(deps.db.prepare(`INSERT INTO local_article_events (job_key, stage, evidence)
          SELECT CASE WHEN (${guard.sql}) THEN ? ELSE NULL END, ?, ?`)
          .bind(...guard.values, key, eventStage, audit));
      }
      await deps.assertRecoveryOwner(key);
      if (route) await preflight(false, archivedNow, 'dispatch', async () => {
        await checkRecoveryMedia();
        await assertOperationalOwner();
      });
      const results = await deps.db.batch(batch);
      requireMatch(results.at(-1)?.meta.changes === 1,
        'D1 recovery checkpoint compare-and-swap failed');
    };
    const verifyTerminal = async () => {
      const job = await readJob();
      const { row, manifest } = await preflight(true);
      const processed = await deps.db.prepare('SELECT etag, status, wp_post_id FROM processed_files WHERE file_id = ?')
        .bind(key).first();
      const evidence = JSON.stringify({ postId: job?.wp_post_id,
        ...(route && { routeDecisionDigest: route.decisionDigest, categoryIds: [category] }) });
      requireMatch(job?.status === 'archived' && job.client_slug === setup.company &&
        job.source_etag === manifestDigest && job.notification_status === 'sent' && job.wp_post_id &&
        job.source_move_status === 'moved' && job.promo_status === 'written' && row.evidence === evidence &&
        processed?.etag === manifestDigest && processed.status === 'draft_created' && processed.wp_post_id === job.wp_post_id,
      'Terminal import not confirmed');
      const observed = route ? await observeDraft(job.wp_post_id, true) : undefined;
      let editorialCategoryChange: { accepted: number[]; current: number[] } | undefined;
      if (observed && !isDeepStrictEqual(observed.categoryIds, [category])) {
        const current = [...observed.categoryIds];
        requireMatch(observed.mediaVerified && observed.promotionVerified && observed.attachmentId === job.wp_attachment_id &&
          await provider.confirmEditorialCategories?.({
            postId: job.wp_post_id, packageKey: key, manifestDigest, accepted: [category], current,
          }) === true, 'Changed draft categories require authorized editorial reconciliation');
        editorialCategoryChange = { accepted: [category], current };
      } else await provider.wordpress.verifyDraft(job, manifest);
      await verifyDurableNotification(job.wp_post_id);
      return { job, ...(editorialCategoryChange && { editorialCategoryChange }) };
    };
    if (terminal) await verifyTerminal();
    if (!claim) {
      requireMatch((wordpressOnly ? attempt.effects.includes('draft') && attempt.effects.includes('media') :
        effects.every(operation => attempt.effects.includes(operation))),
        'Execution approval does not include required dispatch effects');
      await authorize();
      requireMatch(await provider.wordpress.findDraft(key, manifestDigest) === null,
        'An existing draft requires separately approved reconciliation');
      if (route) await observeDraft();
    }
    const installGuard = (ownership: string) => {
      guard = async (effect, verifyEvidence) => {
        const authorizeEffect = async () => {
          if (verifyEvidence) await verifyEvidence();
          if (recoveryPlan) requireMatch(recoveryPlan.remainingEffects.includes(effect),
            'Recovery decision does not permit this remaining effect');
          requireMatch(await readClaim() === ownership && deps.now() < attempt.expiresAt,
            'Dispatch ownership or authorization lost');
          await assertOperationalOwner();
          await authorize(key, effect);
        };
        if (route) {
          const job = await readJob();
          if (effect === 'draft') await observeDraft();
          else {
            requireMatch(job?.wp_post_id, 'Pinned draft checkpoint is missing before effect');
            const draft = await observeDraft(job.wp_post_id);
            if (effect !== 'media') requireMatch(draft?.mediaVerified && draft.attachmentId === job.wp_attachment_id,
              'Pinned featured media differs from its checkpoint');
            if (effect === 'teams' || effect === 'archive') requireMatch(draft?.promotionVerified,
              'Pinned promotion differs from its checkpoint');
          }
          await preflight(false, Boolean(recoveryPlan?.archived), effect, authorizeEffect);
        } else {
          await preflight(false, Boolean(recoveryPlan?.archived));
          await authorizeEffect();
        }
      };
    };
    return async () => {
      if (terminal) return { key, outcome: 'archived' as const, ...await verifyTerminal() };
      if (reconcileOnly) {
        await recordReconciledHold();
        return { key, outcome: 'held' as const, job: current };
      }
      if (claim && !recoveryPlan) return { key, outcome: 'held' as const, job: current };
      let ownership: string;
      if (claim) {
        ownership = claim;
        await repairRecoveryCheckpoint();
      } else {
        await authorize();
        if (route) await preflight(false, false, 'dispatch', assertOwner);
        ownership = JSON.stringify({ approval, attempt, owner: randomUUID() });
        const inserted = await deps.db.prepare(`INSERT INTO local_article_events (job_key, stage, evidence)
          SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM local_article_events WHERE job_key = ? AND stage = ?)
          AND EXISTS (SELECT 1 FROM local_article_journeys WHERE job_key = ? AND state = 'ready'
            AND manifest = ? AND evidence = ?)
          AND NOT EXISTS (SELECT 1 FROM article_jobs WHERE file_id = ?)
          ${eligiblePin ? `AND ${eligiblePin.sql}` : ''}`)
          .bind(key, CLAIM, ownership, key, CLAIM, key, verified.row.manifest, verified.row.evidence, key,
            ...(eligiblePin?.values ?? [])).run();
        if (!inserted.meta.changes) return { key, outcome: 'held' as const, job: await readJob() };
      }
      installGuard(ownership);
      try {
        await preflight(false, Boolean(recoveryPlan?.archived));
        if (!claim) await authorize();
        else await authorize(key);
        const job = await journey.ingest({ now: deps.now, wordpressOnly });
        if (wordpressOnly && job.wp_post_id && (job.media_status === 'attached' || job.media_status === 'missing'))
          return { key, outcome: 'wordpress_ready' as const, job };
        if (job.status !== 'archived') return { key, outcome: 'held' as const, job };
        return { key, outcome: 'archived' as const, ...await verifyTerminal() };
      } finally {
        guard = unavailable;
      }
    };
  }));
  if (deps.recoveryAdmissionOnly) return [];
  return Promise.allSettled(jobs.map(run => run()));
}
