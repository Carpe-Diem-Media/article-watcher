/** Injected-provider entry point for supervised preparation only. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { canonicalEditorialRevision, type Submission } from './editorial-preparation';
import type { Binding, TransformInputs } from './editorial-transform';
import { LocalArticleJourney, manifestApproval, matchesReleaseActor, type LocalPackageStore, type MachineReleaseProvenance, type ReviewDecision } from './local-article-journey';
import { selectPackageMode, type PackageRoute, type RoutePackages, type RoutePreparation } from './routing/route-package';
import { reviewedOriginalRoles, reviewedReadyCandidate, type ReviewedReadyPin } from './reviewed-ready';
import type { ApprovedFolderEditorial, FolderEditorialProposal } from './folder-editorial';
import { validateImage } from './pipeline-utils';
import type { Env } from './index';

const hash = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex');
const jsonDigest = (input: unknown) => hash(JSON.stringify(input));
const unavailable = async (): Promise<never> => { throw new Error('Capability unavailable during READY preparation'); };

interface FolderIdentity { id: string; parent: string }
interface OriginalMetadata extends FolderIdentity { name: string; etag: string; size: number }
interface Original extends OriginalMetadata { sha256: string }

export interface ReadySetup {
  decision: string;
  admissionMode?: 'legacy-v1' | 'route-aware-v2';
  sourceSha: string;
  operator: string;
  databaseId: string;
  company: string;
  job: string;
  raw: FolderIdentity;
  ready: FolderIdentity;
  /** Ordered article first, followed by original media. */
  originals: Original[];
  reviewedEditorial?: ReviewedReadyPin;
  featured: NonNullable<Submission['featured']>;
  plannedPublishAt?: string;
  editorialRevision: string;
  evaluatedAt: number;
  editor: string;
  language: 'af' | 'en';
  inputs: TransformInputs;
  destination: {
    tenant: string; site: string; drive: string; archiveParent: string;
    wpOrigin: string; wpEndpoint: string; category: number;
    databaseFingerprint: string; uploadsFingerprint: string;
    team: string; channel: string; mode: 'workflows-webhook';
  };
}

export interface ProducerCheckpoint {
  key: string;
  setupDigest: string;
  intakeDigest: string;
  manifest: string;
  decision: ReviewDecision;
}

/** All operations take the approved binding. The only write is conditional create in the existing READY folder. */
export interface PreparationStorage {
  folder(setup: ReadySetup, id: string): Promise<FolderIdentity>;
  originals(setup: ReadySetup): Promise<readonly OriginalMetadata[]>;
  readOriginal(setup: ReadySetup, id: string, maxBytes: number): Promise<Uint8Array>;
  readyNames(setup: ReadySetup): Promise<readonly string[]>;
  readReady(setup: ReadySetup, name: string): Promise<Uint8Array | null>;
  /** Reassert this active session immediately before every provider mutation. */
  createReadyFile(setup: ReadySetup, name: string, bytes: Uint8Array, assertOwner: () => Promise<void>): Promise<void>;
}

export interface ProducerSession {
  assertOwner(): Promise<void>;
  read(): Promise<ProducerCheckpoint | null>;
  /** Persist once, independently of D1, with a current ownership check. */
  record(checkpoint: ProducerCheckpoint): Promise<void>;
}

export interface ProducerDependencies {
  db: D1Database;
  databaseId: string;
  /** Authenticate setup, exact allowlist, permissions and editor against operator-owned authority. Throw on mismatch. */
  verifySetup(setup: ReadySetup): Promise<void>;
  review(candidate: { binding: Binding; article: string; report: string; featured: ReadySetup['featured'] }): Promise<ReviewDecision>;
  /** Load through FolderEditorialPreparation.loadApproved with current human authorization. */
  loadReviewedEditorial?(setup: ReadySetup): Promise<ApprovedFolderEditorial>;
  loadMachineEditorial?(setup: ReadySetup): Promise<FolderEditorialProposal>;
  assertMachineDraftCurrent?(): Promise<void>;
  /** Attest the release mapping using the existing route approval evidence. */
  verifyReviewedRelease?(decision: ReviewDecision): Promise<void>;
  storage: PreparationStorage;
  /** A durable scoped lock and journal. No expiry takeover while an earlier owner can still write. */
  exclusive<T>(key: string, work: (session: ProducerSession) => Promise<T>): Promise<T>;
  routing?: RoutePackages;
  machineReleaseProvenance?: MachineReleaseProvenance;
}

class BoundPreparationStore implements LocalPackageStore {
  constructor(private readonly setup: ReadySetup, private readonly storage: PreparationStorage,
    private readonly session: ProducerSession,
    private readonly approvedCheckpoint: () => Promise<ProducerCheckpoint>,
    private readonly routeRun?: RoutePreparation,
    private readonly assertReviewed?: () => Promise<void>) {}

  private async folder(expected: FolderIdentity) {
    const current = await this.storage.folder(this.setup, expected.id);
    if (current.id !== expected.id || current.parent !== expected.parent) throw new Error('Approved folder identity changed');
  }

  private async verifyOriginals() {
    await this.folder(this.setup.raw);
    const live = await this.storage.originals(this.setup);
    if (live.length !== this.setup.originals.length || this.setup.originals.some(expected =>
      live.filter(item => item.id === expected.id && item.name === expected.name &&
        item.parent === expected.parent && item.etag === expected.etag && item.size === expected.size).length !== 1))
      throw new Error('RAW inventory or metadata changed');
  }

  async snapshot() {
    await this.verifyOriginals();
    const files = [];
    for (const original of this.setup.originals) {
      const bytes = Uint8Array.from(await this.storage.readOriginal(this.setup, original.id, original.size));
      if (bytes.length !== original.size || hash(bytes) !== original.sha256) throw new Error('RAW bytes changed');
      files.push({ id: original.id, name: original.name, bytes });
    }
    await this.verifyOriginals();
    return files;
  }

  private get suffix() { return `${this.setup.company}/${this.setup.job}`; }

  async put(folder: string, name: string, bytes: Uint8Array) {
    if (folder === '00-raw-unedited/' + this.suffix) {
      if (hash(await this.read(folder, name)) !== hash(bytes)) throw new Error('RAW put does not match approved original');
      return;
    }
    await this.putInExistingFolder(folder, name, bytes);
  }

  async putInExistingFolder(folder: string, name: string, bytes: Uint8Array) {
    if (folder !== '01-ready-for-wp/' + this.suffix || !name || /[/\\]/.test(name))
      throw new Error('Write outside the approved READY package');
    await this.folder(this.setup.ready);
    if (name === 'manifest.json' && hash((await this.approvedCheckpoint()).manifest) !== hash(bytes))
      throw new Error('Manifest does not match trusted approval');
    if (name === 'READY') {
      await this.snapshot();
      const checkpoint = await this.approvedCheckpoint();
      if (hash(checkpoint.manifest) !== new TextDecoder().decode(bytes))
        throw new Error('Missing trusted marker approval');
      await this.verifyInventory(checkpoint, false);
    }
    const matches = async () => {
      const existing = await this.storage.readReady(this.setup, name);
      if (existing === null) return false;
      if (hash(existing) !== hash(bytes)) throw new Error('Existing READY artifact conflicts');
      return true;
    };
    if (await matches()) return;
    await this.session.assertOwner();
    const assertMutationOwner = async () => {
      await this.session.assertOwner();
      if (this.routeRun) {
        if (name === 'manifest.json' || name === 'READY')
          await this.routeRun.verify('release', await this.approvedCheckpoint());
        else await this.routeRun.verify('stage');
      }
      if (this.setup.reviewedEditorial?.machineDraft || name === 'READY') await this.assertReviewed?.();
    };
    if (this.routeRun) await assertMutationOwner();
    try {
      await this.storage.createReadyFile(this.setup, name, bytes, assertMutationOwner);
    } catch (error) {
      if (error instanceof DefinitiveReadyCreateError) throw error;
      await this.folder(this.setup.ready);
      if (!await matches()) throw error;
    }
    await this.folder(this.setup.ready);
    if (!await matches()) throw new Error('READY artifact write could not be verified');
  }

  async read(folder: string, name: string) {
    if (folder === '00-raw-unedited/' + this.suffix) {
      const file = (await this.snapshot()).find(item => item.name === name);
      if (!file) throw new Error('Unknown RAW original');
      return file.bytes;
    }
    if (folder !== '01-ready-for-wp/' + this.suffix) throw new Error('Read outside approved package');
    await this.folder(this.setup.ready);
    const bytes = await this.storage.readReady(this.setup, name);
    if (bytes === null) throw new Error('Missing READY artifact');
    return Uint8Array.from(bytes);
  }

  async verifyInventory(checkpoint: ProducerCheckpoint, markerRequired: boolean) {
    await this.folder(this.setup.ready);
    const manifest = JSON.parse(checkpoint.manifest) as {
      article: { name: string }; report: { name: string }; featured: { name?: string };
    };
    const names = [...await this.storage.readyNames(this.setup)];
    const expected = [manifest.article.name, manifest.report.name, 'manifest.json'];
    if (manifest.featured.name) expected.push(manifest.featured.name);
    if (markerRequired || names.includes('READY')) expected.push('READY');
    if (JSON.stringify(names.sort()) !== JSON.stringify(expected.sort())) throw new Error('Unexpected READY inventory');
  }

  async location(ready: string, archive: string): Promise<'ready'> {
    if (ready !== '01-ready-for-wp/' + this.suffix || archive !== '02-drafts-created/' + this.suffix)
      throw new Error('Package path mismatch');
    await this.folder(this.setup.ready);
    return 'ready';
  }

  move = unavailable;
}

export class DefinitiveReadyCreateError extends Error {}

export class TrustedReadyHeldError extends Error {
  constructor(readonly state: string) { super('Preparation held in state ' + state); }
}

export async function prepareTrustedReady(approvedSetup: ReadySetup, deps: ProducerDependencies) {
  const setup = structuredClone(approvedSetup);
  const key = preparedArticleKey(setup.company, setup.job);
  const { raw, ready, destination } = setup;
  if (setup.databaseId !== deps.databaseId || !setup.databaseId || !setup.decision || !setup.operator ||
      !setup.editor || !/^[a-f0-9]{40}$/.test(setup.sourceSha) || !Number.isFinite(setup.evaluatedAt) ||
      new Set([raw.id, raw.parent, ready.id, ready.parent, destination.archiveParent]).size !== 5 ||
      [raw.id, raw.parent, ready.id, ready.parent, destination.archiveParent].some(id => !id))
    throw new Error('Invalid setup binding');
  if (!setup.originals.length || setup.originals.length > 16 ||
      new Set(setup.originals.map(file => file.id)).size !== setup.originals.length ||
      new Set(setup.originals.map(file => file.name.toLowerCase())).size !== setup.originals.length ||
      setup.originals.some(file => !file.id || !file.name || !file.etag || file.parent !== raw.id ||
        !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 4 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(file.sha256)))
    throw new Error('Invalid approved RAW inventory');
  await deps.verifySetup(structuredClone(setup));
  const packageMode = await selectPackageMode(setup, deps.routing);
  const setupDigest = jsonDigest(setup);
  const machine = deps.machineReleaseProvenance?.kind === 'owner-authorized-ai-draft-only'
    ? deps.machineReleaseProvenance : undefined;
  if (machine && (!setup.reviewedEditorial?.machineDraft || !deps.loadMachineEditorial ||
      !deps.assertMachineDraftCurrent || !machine.machineActor || packageMode !== 'route-aware-v2'))
    throw new Error('Machine draft release requires current scoped authority and a pinned route');
  if (setup.reviewedEditorial && !machine && (setup.reviewedEditorial.machineDraft ||
      !deps.loadReviewedEditorial || deps.machineReleaseProvenance || packageMode !== 'route-aware-v2'))
    throw new Error('Reviewed editorial release requires current human approval and a pinned route');

  async function loadReviewed() {
    if (!setup.reviewedEditorial) return;
    if (machine) {
      await deps.assertMachineDraftCurrent!();
      const proposal = await deps.loadMachineEditorial!(structuredClone(setup));
      await deps.assertMachineDraftCurrent!();
      return reviewedReadyCandidate(setup, proposal, {
        actor: machine.machineActor!, binding: proposal.binding, grantDigest: machine.approvalDigest,
      });
    }
    return reviewedReadyCandidate(setup, await deps.loadReviewedEditorial!(structuredClone(setup)));
  }

  const run = async (session: ProducerSession, routeRun?: RoutePreparation) => {
    const readRow = () => deps.db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?').bind(key)
      .first<{ job_key: string; intake_digest: string; state: string; manifest: string; manifest_digest: string; evidence: string }>();
    const verifyRow = (row: Awaited<ReturnType<typeof readRow>>, checkpoint: ProducerCheckpoint | null) => {
      if (!row || !checkpoint || checkpoint.key !== key || checkpoint.setupDigest !== setupDigest ||
          row.job_key !== key || row.state !== 'ready' || row.intake_digest !== checkpoint.intakeDigest ||
          row.manifest !== checkpoint.manifest || row.manifest_digest !== hash(checkpoint.manifest) ||
          row.evidence !== JSON.stringify({ decision: checkpoint.decision, manifestDigest: row.manifest_digest }))
        throw new Error('No matching trusted Ready checkpoint');
      return row;
    };

    const approvedCheckpoint = async () => {
      const checkpoint = await session.read();
      verifyRow(await readRow(), checkpoint);
      if (!checkpoint) throw new Error('Missing producer evidence');
      return checkpoint;
    };
    const reviewed = await loadReviewed();
    const assertReviewed = reviewed && (async () => {
      if (!isDeepStrictEqual(await loadReviewed(), reviewed))
        throw new Error('Reviewed editorial proposal changed before READY release');
    });
    const store = new BoundPreparationStore(setup, deps.storage, session, approvedCheckpoint, routeRun, assertReviewed);
    const files = await store.snapshot();
    const roles = reviewed && reviewedOriginalRoles(setup);
    const article = roles ? files.find(file => file.id === roles.article.id)! : files[0];
    const media = roles ? files.filter(file => file.id === roles.image.id) : files.slice(1);
    if (roles) validateImage(media[0].bytes, media[0].name.replace(/\.(jpe?g|png|webp)$/i, '.featured.$1'));
    const source = { companyId: setup.company, jobId: setup.job, article, media,
      featured: setup.featured, plannedPublishAt: setup.plannedPublishAt,
      ...(roles?.instructions[0] && { instructions: files.find(file => file.id === roles.instructions[0].id)! }),
    };
    if (canonicalEditorialRevision(source) !== setup.editorialRevision) throw new Error('Editorial source revision changed');

    let existing = await readRow();
    const recorded = await session.read();
    if (existing || recorded) {
      if (existing && !recorded && existing.state !== 'ready') throw new TrustedReadyHeldError(existing.state);
      if (!(['needs_attention', 'awaiting_review'].includes(existing?.state ?? '') && recorded)) verifyRow(existing, recorded);
    } else {
      await store.location(`01-ready-for-wp/${setup.company}/${setup.job}`, `02-drafts-created/${setup.company}/${setup.job}`);
      if ((await deps.storage.readyNames(setup)).length) throw new Error('New READY folder must be empty');
    }

    // The journey needs only D1 during prepare. Every import callback is disabled.
    const journey = new LocalArticleJourney({ watcher_state: deps.db } as Env, {
      company_slug: setup.company, company_name: setup.company, wp_site_url: destination.wpOrigin,
      novamira_mcp_url: destination.wpEndpoint, default_category_id: routeRun?.route.decision.child.termId ?? destination.category,
      wp_auth_header: '', style_notes: null,
    }, setup.job, store, {
      graphToken: unavailable, extract: unavailable, format: unavailable, createDraft: unavailable,
      attachImage: unavailable, writePromotion: unavailable, notify: unavailable,
    }, {
      findDraft: unavailable, verifyDraft: unavailable, authorize: unavailable, schedule: unavailable,
      observe: unavailable, verifyPublished: unavailable,
    }, setup.inputs, routeRun && { route: routeRun.route, prepare: routeRun });

    // The immutable producer checkpoint precedes the D1 READY commit. If that
    // commit failed, recover only the still-empty D1 fields from the exact
    // checkpoint after checking every staged artifact and source byte again.
    if (existing && ['needs_attention', 'awaiting_review'].includes(existing.state) && recorded) {
      if (recorded.key !== key || recorded.setupDigest !== setupDigest ||
          recorded.intakeDigest !== existing.intake_digest || existing.manifest !== null ||
          existing.manifest_digest !== null) throw new Error('Pending trusted approval changed');
      const manifest = JSON.parse(recorded.manifest) as {
        company: string; job: string; revision: string; originals: Original[];
        article: { name: string; sha256: string }; report: { name: string; sha256: string };
        featured: { name?: string; sha256?: string; sourceId?: string; sourceETag?: string; waiver?: string };
        approval: ReturnType<typeof manifestApproval>;
      };
      const decision = recorded.decision;
      const approvedNames = [manifest.article.name, manifest.report.name];
      if (manifest.featured.name) approvedNames.push(manifest.featured.name);
      const setupOriginals = setup.originals.map(({ id, name, etag, sha256 }) => ({ id, name, etag, sha256 }));
      if (reviewed) await deps.verifyReviewedRelease?.(structuredClone(decision));
      const validActor = matchesReleaseActor(decision, setup.editor, deps.machineReleaseProvenance) &&
        (!deps.machineReleaseProvenance || packageMode === 'route-aware-v2' && setup.admissionMode === 'route-aware-v2');
      const validDecision = decision.action === 'approve' && validActor && !!decision.reason.trim() &&
        isDeepStrictEqual(manifestApproval(decision), manifest.approval) &&
        isDeepStrictEqual(decision.reviewedEditorial, reviewed?.evidence) &&
        decision.binding.companyId === setup.company && decision.binding.jobId === setup.job &&
        decision.binding.revision === setup.editorialRevision &&
        decision.binding.candidateHash === manifest.article.sha256 &&
        decision.binding.reportHash === manifest.report.sha256;
      if (manifest.company !== setup.company || manifest.job !== setup.job ||
          manifest.revision !== setup.editorialRevision || manifest.approval.actor !== decision.actor ||
          !isDeepStrictEqual(manifest.originals, setupOriginals) || !validDecision ||
          new Set(approvedNames).size !== approvedNames.length || approvedNames.some(name => !name || /[/\\]/.test(name)))
        throw new Error('Producer checkpoint does not match the approved setup');
      const names = [...await deps.storage.readyNames(setup)].sort();
      if (JSON.stringify(names) !== JSON.stringify([...approvedNames].sort()))
        throw new Error('Pending READY inventory changed');
      for (const artifact of [manifest.article, manifest.report,
        ...(manifest.featured.name && manifest.featured.sha256 ? [manifest.featured as { name: string; sha256: string }] : [])]) {
        const bytes = await deps.storage.readReady(setup, artifact.name);
        if (!bytes || hash(bytes) !== artifact.sha256) throw new Error('Pending READY artifact changed');
      }
      await store.snapshot();
      await session.assertOwner();
      if (routeRun) {
        const checkpoint = { intakeDigest: recorded.intakeDigest, manifest: recorded.manifest, decision: recorded.decision };
        await routeRun.verify('pin', checkpoint);
        if (machine) await assertReviewed?.();
        await routeRun.commit(checkpoint);
      } else {
        await journey.recoverTrustedReady(recorded);
      }
      existing = await readRow();
      verifyRow(existing, recorded);
    }

    // An existing marker is a completed release assertion. Verify it before any repair.
    if (recorded && await deps.storage.readReady(setup, 'READY') !== null) {
      await journey.verifyReleasedPackage('ready', verifyRow(existing, recorded));
      await store.verifyInventory(recorded, true);
    }

    let approved: ReviewDecision | undefined;
    await session.assertOwner();
    const state = await journey.prepare(source, Object.fromEntries(setup.originals.map(file => [file.id, file.etag])), {
      profiles: { [setup.company]: setup.language }, propose: unavailable,
      authorize: ({ actor, action, ...binding }) => approved?.actor === actor && approved.action === action &&
        isDeepStrictEqual(approved.binding, binding),
    }, async (binding, article, report) => {
      await assertReviewed?.();
      if (reviewed && (article !== reviewed.article || report !== reviewed.report))
        throw new Error('Reviewed editorial proposal changed before release');
      const decision: ReviewDecision = reviewed
        ? { binding, actor: reviewed.evidence.version === 2 ? reviewed.evidence.machine.actor : reviewed.evidence.human.actor,
          action: 'approve', reason: machine ? 'Owner-authorized machine draft release; awaiting editorial review' :
            'Release mapping of the exact recorded human approval',
          reviewedEditorial: reviewed.evidence, ...(machine && { provenance: machine }) }
        : structuredClone(await deps.review({ binding: structuredClone(binding), article, report,
          featured: structuredClone(setup.featured) }));
      if (decision.provenance && (packageMode !== 'route-aware-v2' || setup.admissionMode !== 'route-aware-v2'))
        throw new Error('OWNER_PROVENANCE_REQUIRES_ROUTED_MODE');
      const validActor = matchesReleaseActor(decision, setup.editor, deps.machineReleaseProvenance) &&
        (!deps.machineReleaseProvenance || packageMode === 'route-aware-v2' && setup.admissionMode === 'route-aware-v2');
      if ((decision.action !== 'approve' && decision.action !== 'reject') ||
          !validActor || !decision.reason.trim() ||
          !isDeepStrictEqual(decision.binding, binding) || binding.revision !== setup.editorialRevision)
        throw new Error('Editor decision conflicts with the reviewed package');
      await store.snapshot();
      await session.assertOwner();
      if (reviewed) await deps.verifyReviewedRelease?.(structuredClone(decision));
      approved = decision;
      return decision;
    }, setup.evaluatedAt, {
      ...(reviewed && { reviewed: { ...reviewed, files, featured: media[0], revision: setup.editorialRevision } }),
      async beforeReady(checkpoint) {
        await assertReviewed?.();
        await store.snapshot();
        await session.assertOwner();
        if (machine) await assertReviewed?.();
        await session.record({ ...checkpoint, key, setupDigest });
        await session.assertOwner();
      },
    });
    if (state !== 'ready') throw new TrustedReadyHeldError(state);
    const checkpoint = await session.read();
    const row = verifyRow(await readRow(), checkpoint);
    if (!checkpoint) throw new Error('Missing producer evidence');
    await journey.verifyReleasedPackage('ready', row);
    await store.verifyInventory(checkpoint, true);
    return {
      ...checkpoint, setupDecision: setup.decision, sourceSha: setup.sourceSha, operator: setup.operator,
      databaseId: setup.databaseId, rowDigest: jsonDigest(row), manifestDigest: row.manifest_digest,
      originals: setup.originals, readyFolderId: ready.id,
    };
  };
  return deps.exclusive(key, async session => {
    if (packageMode === 'legacy-v1') return run(session);
    if (!deps.routing) throw new Error('Route-aware setup requires routing services');
    return deps.routing.withPreparation(setup, async () => {
      await session.assertOwner();
      if (machine) await deps.assertMachineDraftCurrent!();
    }, routeRun => run(session, routeRun));
  });
}
