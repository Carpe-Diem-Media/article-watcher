/** Node entry point for the isolated local journey. No Worker route imports it. */
import { editorialSubmission, prepareEditorialCopy, type EditorialFile, type EditorialRoute } from './editorial-folder';
import { createHash } from 'node:crypto';
import { importPreparedArticle, preparedArticleKey, type ArticleJob, type PipelineDependencies } from './article-pipeline';
import { EditorialPreparation, evaluatePublication, type Submission } from './editorial-preparation';
import { copyTransformInputs, type Binding, type TransformInputs, type TransformOptions } from './editorial-transform';
import { canonicalJson } from './routing/canonical';
import type { PackageRoute, RoutePreparation } from './routing/route-package';
import { verifyReviewedReadyBytes, type ReviewedReadyEvidence } from './reviewed-ready';
import type { SourceFile } from './editorial-source-revision';
import type { ClientConfig, Env } from './index';

const encode = (value: string) => new TextEncoder().encode(value);
const decode = (value: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export class PreparationContentError extends Error {}
export class ReadyPackageContentError extends Error {}

export interface LocalPackageStore {
  /** The same bytes may be written again. Conflicting writes must fail. */
  put(folder: string, name: string, bytes: Uint8Array): Promise<void>;
  /** Update an existing folder. A move must never allow the old folder to be recreated. */
  putInExistingFolder(folder: string, name: string, bytes: Uint8Array): Promise<void>;
  read(folder: string, name: string): Promise<Uint8Array>;
  location(ready: string, archive: string): Promise<'ready' | 'archived'>;
  move(ready: string, archive: string): Promise<void>;
}

type Original = { id: string; name: string; sha256: string; etag: string };

/**
 * Canonical identity recorded when the raw package is first prepared.
 * Keep the original ordering and undefined requested-date semantics: this
 * digest is deliberately DIFFERENT from the editorial approval revision.
 */
export function canonicalIntakeSnapshot(
  originals: readonly Original[], selected: Submission['featured'],
  requested: Submission['plannedPublishAt'], contractDigest: string,
) {
  return { originals, selected, requested, contractDigest };
}
type Artifact = { name: string; sha256: string };
interface ManifestBase {
  revision: string;
  contractDigest: string;
  editorial?: EditorialRoute['pin'];
  company: string;
  job: string;
  originals: Original[];
  article: Artifact;
  featured: (Artifact & { sourceId: string; sourceETag: string }) | { waiver: string };
  report: Artifact;
  approval: { actor: string; binding: Binding; reviewedEditorial?: ReviewedReadyEvidence; provenance?: MachineReleaseProvenance };
  publication: { requested: string | null; exception: string | null };
}
export type Manifest = ManifestBase & ({ version: 1; route?: never } | {
  version: 2;
  route: PackageRoute;
  routeDecisionDigest: string;
});

export type RouteJourneyOptions = {
  route: PackageRoute;
  prepare?: RoutePreparation;
  beforeImport?: () => Promise<void>;
  beforeHandoff?: (job: ArticleJob, manifest: Manifest) => Promise<void>;
};

type ApprovedCheckpoint = { manifest: string | null; manifest_digest: string | null };

interface Journey extends ApprovedCheckpoint {
  state: string;
  intake_digest: string;
  evidence: string;
}

export interface LocalWordPress {
  findDraft(key: string, digest: string): Promise<number | null>;
  verifyDraft(job: ArticleJob, manifest: Manifest): Promise<void>;
  authorize(session: string, company: string, postId: number): Promise<string | null>;
  schedule(postId: number, at: string): Promise<void>;
  observe(postId: number): Promise<{ status: 'draft' | 'future' | 'publish'; at?: string; url?: string }>;
  verifyPublished(postId: number, url: string, manifest: Manifest): Promise<void>;
}

interface TrustedPreparation {
  reviewed?: { evidence: ReviewedReadyEvidence; article: string; report: string; files: SourceFile[];
    featured: SourceFile; revision: string };
  beforeReady(checkpoint: { intakeDigest: string; manifest: string; decision: ReviewDecision }): Promise<void>;
}

export interface ReviewDecision {
  binding: Binding;
  actor: string;
  reason: string;
  action: 'approve' | 'reject';
  reviewedEditorial?: ReviewedReadyEvidence;
  provenance?: {
    kind: 'owner-authorized-machine-release' | 'owner-authorized-ai-draft-only';
    machineActor?: string;
    approvalReference: string;
    approvalDigest: string;
    ownerActor: string;
  };
}

export function manifestApproval(decision: ReviewDecision): Manifest['approval'] {
  return { actor: decision.actor, binding: decision.binding,
    ...(decision.reviewedEditorial && { reviewedEditorial: decision.reviewedEditorial }),
    ...(decision.provenance?.kind === 'owner-authorized-ai-draft-only' && { provenance: decision.provenance }) };
}

export type MachineReleaseProvenance = NonNullable<ReviewDecision['provenance']>;

export function matchesReleaseActor(decision: ReviewDecision, editor: string, expected?: MachineReleaseProvenance) {
  return expected
    ? (expected.kind === 'owner-authorized-ai-draft-only'
      ? !!expected.machineActor && expected.machineActor !== expected.ownerActor && expected.machineActor !== editor &&
        decision.actor === expected.machineActor && decision.reviewedEditorial?.version === 2 &&
        decision.reviewedEditorial.machine.actor === expected.machineActor &&
        decision.reviewedEditorial.machine.grantDigest === expected.approvalDigest &&
        decision.provenance?.machineActor === expected.machineActor
      : !decision.reviewedEditorial && decision.actor === expected.ownerActor) &&
      decision.provenance?.kind === expected.kind &&
      decision.provenance.ownerActor === expected.ownerActor &&
      decision.provenance.approvalDigest === expected.approvalDigest &&
      decision.provenance.approvalReference === expected.approvalReference
    : decision.provenance === undefined && decision.reviewedEditorial?.version !== 2 && decision.actor === editor;
}

export class LocalArticleJourney {
  readonly key: string;
  readonly raw: string;
  readonly ready: string;
  readonly archive: string;
  private readonly inputs: TransformInputs;
  private readonly contractDigest: string;

  constructor(private readonly env: Env, private readonly client: ClientConfig, private readonly jobId: string,
    private readonly store: LocalPackageStore, private readonly importer: PipelineDependencies,
    private readonly wordpress: LocalWordPress, inputs: TransformInputs,
    private readonly routeOptions?: RouteJourneyOptions, private readonly editorial?: EditorialRoute) {
    if (editorial) {
      const { pin } = editorial;
      if (routeOptions || Object.keys(inputs).length || pin.company !== client.company_slug ||
          pin.observed.job !== jobId || client.wp_site_url !== pin.site.origin || client.novamira_mcp_url !== pin.site.endpoint)
        throw new Error('Editorial category folder does not match intake');
      this.editorial = { pin: structuredClone(pin), assertCurrent: editorial.assertCurrent };
      client = { ...client, default_category_id: pin.child.termId };
    }
    this.client = { ...client };
    this.inputs = copyTransformInputs(inputs);
    const { company_slug: company, wp_site_url: site, novamira_mcp_url: endpoint, default_category_id: category } = this.client;
    if (!Number.isSafeInteger(category) || category <= 1) throw new Error('Missing approved WordPress category');
    this.key = preparedArticleKey(company, jobId);
    // Credentials can rotate without invalidating the reviewed business destination.
    const route = routeOptions?.route;
    if (routeOptions && (!route || category !== route.decision.child.termId))
      throw new Error('WordPress category does not match pinned route');
    const digestPayload = routeOptions ? {
      version: 2, inputs: this.inputs, destination: { site, endpoint, category },
      routeDecisionDigest: routeOptions.route.decisionDigest,
    } : { inputs: this.inputs, destination: { site, endpoint, category }, ...(editorial && { editorial: editorial.pin }) };
    this.contractDigest = hash(routeOptions ? canonicalJson(digestPayload) : JSON.stringify(digestPayload));
    const suffix = `${company}/${jobId}`;
    this.raw = `00-raw-unedited/${suffix}`;
    this.ready = `01-ready-for-wp/${suffix}`;
    this.archive = `02-drafts-created/${suffix}`;
  }

  private get db() { return this.env.watcher_state; }

  private async row(): Promise<Journey> {
    const row = await this.db.prepare('SELECT * FROM local_article_journeys WHERE job_key = ?')
      .bind(this.key).first<Journey>();
    if (!row) throw new Error('Unknown local job');
    return row;
  }

  private async transition(from: string, to: string, details: object): Promise<void> {
    const result = await this.db.prepare(
      'UPDATE local_article_journeys SET state = ?, evidence = ? WHERE job_key = ? AND state = ?',
    ).bind(to, JSON.stringify(details), this.key, from).run();
    if (!result.meta.changes) throw new Error('Job state changed before transition');
  }

  async prepareEditorialDrop(files: readonly EditorialFile[], authorize: TransformOptions['authorize'], now: number) {
    if (!this.editorial) throw new Error('Select an authorized editorial folder first');
    const { source, etags } = editorialSubmission(this.editorial.pin, files);
    return this.#preparePackage(source, etags, { profiles: {}, authorize,
      async propose() { throw new Error('Editorial folder preparation cannot invoke a model'); } },
      async () => { throw new Error('Editorial folder preparation cannot act as an editor'); }, now);
  }

  async prepare(source: Submission, etags: Readonly<Record<string, string>>, options: TransformOptions,
    review: (binding: Binding, candidate: string, report: string) => Promise<ReviewDecision>, now: number,
    trustedPreparation?: TrustedPreparation) {
    if (this.editorial) throw new Error('Editorial intake requires verified folder files');
    return this.#preparePackage(source, etags, options, review, now, trustedPreparation);
  }

  async #preparePackage(source: Submission, etags: Readonly<Record<string, string>>, options: TransformOptions,
    review: (binding: Binding, candidate: string, report: string) => Promise<ReviewDecision>, now: number,
    trustedPreparation?: TrustedPreparation) {
    if (this.routeOptions && !this.routeOptions.prepare)
      throw new Error('Route-aware preparation requires the pinned route transaction');
    if (source.jobId !== this.jobId || source.companyId !== this.client.company_slug)
      throw new Error('Submission identity does not match job');
    // Copy caller-owned buffers before the first asynchronous boundary.
    source = structuredClone(source);
    etags = { ...etags };
    const copy = this.editorial && await prepareEditorialCopy(source, this.editorial.pin);
    await this.editorial?.assertCurrent(this.editorial.pin);
    const reviewed = trustedPreparation?.reviewed && structuredClone(trustedPreparation.reviewed);
    if (reviewed && !this.routeOptions) throw new Error('Reviewed editorial release requires routed preparation');
    if (source.instructions && !reviewed) throw new Error('Instructions require the reviewed editorial release path');
    const files = reviewed?.files ?? [source.article, ...source.media];
    if (new Set(files.map(file => file.name)).size !== files.length ||
        new Set(files.map(file => file.id)).size !== files.length)
      throw new Error('Original files require unique names and IDs');
    const originals = files.map(file => {
      const etag = etags[file.id];
      if (!etag || !file.id || !file.name || /[/\\\x00-\x1f]/.test(file.name) || /^\.{1,2}$/.test(file.name))
        throw new Error('Invalid original file reference');
      return { id: file.id, name: file.name, sha256: hash(file.bytes), etag };
    });
    const intake = canonicalIntakeSnapshot(originals, source.featured, source.plannedPublishAt, this.contractDigest);
    const revision = hash(JSON.stringify(intake));
    const routeRun = this.routeOptions?.prepare;
    const inserted = routeRun ? await routeRun.begin(revision, JSON.stringify({
      ...intake, route: routeRun.route, admissionMode: 'route-aware-v2',
    })) : Boolean((await this.db.prepare(
      "INSERT OR IGNORE INTO local_article_journeys VALUES (?, ?, 'received', NULL, NULL, ?)",
    ).bind(this.key, revision, JSON.stringify(intake)).run()).meta.changes);
    if (!inserted) {
      const row = await this.row();
      if (row.intake_digest !== revision) throw new Error('Existing job has a different intake revision or authority contract; reconciliation required');
      if (row.state === 'ready') await this.release(row);
      return row.state;
    }

    try {
      for (const file of files) await this.store.put(this.raw, file.name, file.bytes);
      const preparation = new EditorialPreparation([source.companyId], options);
      let candidateText: string;
      let reportText: string;
      let binding: Binding;
      let history: unknown[];
      let publication: ReturnType<typeof evaluatePublication>;
      let image: { name: string; bytes: Uint8Array } | undefined;
      let imageReport: { sourceId: string } | { waiver: string };
      let deterministic = false;
      if (copy) {
        candidateText = copy.text;
        reportText = JSON.stringify(copy.report);
        history = [];
        publication = evaluatePublication(undefined, now);
        image = copy.featured;
        imageReport = copy.report.image;
        deterministic = true;
        binding = { companyId: source.companyId, jobId: source.jobId, revision, attempt: 1,
          candidateHash: hash(candidateText), reportHash: hash(reportText) };
      } else if (reviewed) {
        verifyReviewedReadyBytes(reviewed.evidence, reviewed.article, reviewed.report);
        candidateText = reviewed.article;
        reportText = reviewed.report;
        history = [];
        publication = evaluatePublication(source.plannedPublishAt, now);
        image = { name: this.jobId + '.featured.' + reviewed.featured.name.split('.').at(-1)!.toLowerCase(),
          bytes: reviewed.featured.bytes };
        imageReport = { sourceId: reviewed.featured.id };
        deterministic = true;
        binding = {
          companyId: source.companyId, jobId: source.jobId, revision: reviewed.revision,
          attempt: (reviewed.evidence.version === 2 ? reviewed.evidence.machine.binding : reviewed.evidence.human.binding).attempt, candidateHash: hash(candidateText), reportHash: hash(reportText),
          routeDecisionDigest: this.routeOptions!.route.decisionDigest, admissionMode: 'route-aware-v2',
        };
      } else {
        preparation.receive(source);
        const proposal = await preparation.transform(source.jobId, now, this.inputs, !!trustedPreparation);
        const direct = trustedPreparation && proposal.status === 'ready' ? proposal : undefined;
        const transformed = trustedPreparation ? undefined : proposal.editorial?.review;
        const candidate = direct ?? transformed;
        if (!candidate && proposal.status === 'needs_attention')
          throw new PreparationContentError(proposal.reason.code + ': ' + proposal.reason.detail);
        if (!candidate) throw new Error(
          'reason' in proposal ? proposal.reason.code + ': ' + proposal.reason.detail : 'Exact proposal review is required',
        );
        deterministic = !!direct;
        history = direct ? proposal.history.filter(event => event.state !== 'ready') : proposal.history;
        candidateText = candidate.canonical.text;
        image = candidate.canonical.featured;
        imageReport = candidate.report.featured;
        publication = candidate.publication;
        reportText = JSON.stringify({
          preparation: candidate.report, transformation: transformed?.transformation, history,
        });
        binding = transformed?.binding ?? {
          companyId: source.companyId, jobId: source.jobId, revision: proposal.revision,
          attempt: 1, candidateHash: hash(candidateText), reportHash: hash(reportText),
          ...(this.routeOptions && { routeDecisionDigest: this.routeOptions.route.decisionDigest, admissionMode: 'route-aware-v2' as const }),
        };
      }
      await this.transition('received', 'awaiting_review', { binding, history,
        ...(this.editorial && { release: 'machine-draft-only', folder: this.editorial.pin }) });
      await this.routeOptions?.prepare?.verify('approval');
      const decision: ReviewDecision = this.editorial
        ? { binding, actor: this.editorial.pin.machineActor, action: 'approve', reason: 'Offline draft-only folder release' }
        : await review(structuredClone(binding), candidateText, reportText);
      if (deterministic && (Object.keys(decision.binding).length !== Object.keys(binding).length ||
          !Object.entries(binding).every(([key, value]) => decision.binding[key as keyof Binding] === value) ||
          !decision.actor.trim() || !decision.reason.trim() ||
          !options.authorize({ ...binding, actor: decision.actor, action: decision.action })))
        throw new Error('Deterministic preparation requires exact authorized review');
      await routeRun?.verify('approval', undefined, decision);
      if (decision.action === 'reject') {
        const rejectedHistory = deterministic ? history
          : preparation.rejectTransform(decision.binding, decision.actor, decision.reason).history;
        await this.transition('awaiting_review', 'rejected', { decision, history: rejectedHistory });
        return 'rejected';
      }

      const write = async (name: string, bytes: Uint8Array): Promise<Artifact> => {
        await this.editorial?.assertCurrent(this.editorial.pin);
        await this.routeOptions?.prepare?.verify('stage');
        await this.store.put(this.ready, name, bytes);
        return { name, sha256: hash(bytes) };
      };
      const article = await write(this.jobId + '.txt', encode(candidateText));
      let featured: Manifest['featured'];
      if (image && 'sourceId' in imageReport) {
        const original = originals.find(file => file.id === imageReport.sourceId);
        if (!original) throw new Error('Selected image does not belong to this intake');
        featured = { ...await write(image.name, image.bytes), sourceId: original.id, sourceETag: original.etag };
      } else if ('waiver' in imageReport) {
        featured = imageReport;
      } else {
        throw new Error('Featured media or explicit waiver required');
      }
      const report = await write('preparation.json', encode(reportText));
      if (!deterministic) {
        const result = preparation.approveTransform(decision.binding, decision.actor, decision.reason);
        if (result.status !== 'ready') throw new Error('Exact-artifact approval did not produce a Ready candidate');
        publication = result.publication;
      }
      const commonManifest = {
        revision: decision.binding.revision, contractDigest: this.contractDigest,
        company: source.companyId, job: source.jobId, originals, article, featured, report,
        approval: manifestApproval(decision),
        ...(this.editorial && { editorial: this.editorial.pin }),
        publication: { requested: publication.plannedPublishAt ?? null, exception: publication.exception },
      };
      const manifest: Manifest = this.routeOptions
        ? { version: 2, ...commonManifest, route: this.routeOptions.route,
          routeDecisionDigest: this.routeOptions.route.decisionDigest }
        : { version: 1, ...commonManifest };
      const serialized = JSON.stringify(manifest);
      const checkpoint = { intakeDigest: revision, manifest: serialized, decision: structuredClone(decision) };
      if (routeRun) await routeRun.verify('pin', checkpoint);
      await trustedPreparation?.beforeReady(checkpoint);
      if (routeRun) await routeRun.commit(checkpoint);
      else {
        const saved = await this.db.prepare(`UPDATE local_article_journeys
          SET state = 'ready', manifest = ?, manifest_digest = ?, evidence = ?
          WHERE job_key = ? AND state = 'awaiting_review'`)
          .bind(serialized, hash(serialized), JSON.stringify({ decision, manifestDigest: hash(serialized) }), this.key).run();
        if (!saved.meta.changes) throw new Error('Review state changed before release');
      }
      await this.release(await this.row());
      return 'ready';
    } catch (error) {
      const { state } = await this.row();
      if (state === 'received' || state === 'awaiting_review')
        await this.transition(state, 'needs_attention', { error: String(error) });
      throw error;
    }
  }

  private async release(row: Journey) {
    if (this.routeOptions && !this.routeOptions.prepare)
      throw new Error('Route-aware release requires the pinned route transaction');
    const { manifest, manifest_digest: digest } = row;
    if (!manifest || !digest) throw new Error('Missing durable package approval');
    this.approvedManifest(row);
    if (await this.store.location(this.ready, this.archive) === 'archived') return;
    try {
      await this.editorial?.assertCurrent(this.editorial.pin);
      await this.routeOptions?.prepare?.verify('release', this.releaseCheckpoint(row));
      await this.store.putInExistingFolder(this.ready, 'manifest.json', encode(manifest));
      await this.readPackage(this.ready, row);
      await this.editorial?.assertCurrent(this.editorial.pin);
      await this.routeOptions?.prepare?.verify('release', this.releaseCheckpoint(row));
      await this.store.putInExistingFolder(this.ready, 'READY', encode(digest));
    } catch (error) {
      if (await this.store.location(this.ready, this.archive) === 'ready') throw error;
      await this.readPackage(this.archive, row);
    }
  }

  private releaseCheckpoint(row: Journey) {
    if (!row.manifest || !row.manifest_digest) throw new Error('Missing trusted release checkpoint');
    return { intakeDigest: row.intake_digest, manifest: row.manifest,
      decision: JSON.parse(row.evidence).decision as ReviewDecision };
  }

  private approvedManifest(row: ApprovedCheckpoint): Manifest {
    if (!row.manifest || hash(row.manifest) !== row.manifest_digest) throw new Error('Unapproved manifest');
    const manifest: Manifest = JSON.parse(row.manifest);
    const expectedVersion = this.routeOptions ? 2 : 1;
    if (manifest.version !== expectedVersion || manifest.company !== this.client.company_slug || manifest.job !== this.jobId ||
        (!this.routeOptions && Object.hasOwn(manifest, 'route')) ||
        manifest.approval.binding.revision !== manifest.revision ||
        manifest.approval.binding.candidateHash !== manifest.article.sha256)
      throw new Error('Manifest does not match the approved job and article');
    if (this.routeOptions && (manifest.version !== 2 || JSON.stringify(manifest.route) !== JSON.stringify(this.routeOptions.route) ||
        manifest.routeDecisionDigest !== this.routeOptions.route.decisionDigest ||
        manifest.approval.binding.routeDecisionDigest !== this.routeOptions.route.decisionDigest ||
        manifest.approval.binding.admissionMode !== 'route-aware-v2'))
      throw new Error('Manifest does not match the pinned route');
    if (JSON.stringify(manifest.editorial) !== JSON.stringify(this.editorial?.pin) ||
        this.editorial && (manifest.approval.actor !== this.editorial.pin.machineActor ||
          manifest.approval.binding.reportHash !== manifest.report.sha256 || 'waiver' in manifest.featured))
      throw new Error('Editorial folder release mismatch');
    if (manifest.contractDigest !== this.contractDigest)
      throw new Error('Approved inputs or WordPress destination changed; reconciliation required');
    return manifest;
  }

  private async readPackage(folder: string, row: ApprovedCheckpoint) {
    const manifest = this.approvedManifest(row);
    const serialized = decode(await this.store.read(folder, 'manifest.json'));
    if (serialized !== row.manifest) throw new ReadyPackageContentError('Unapproved manifest');
    const read = async (artifact: Artifact) => {
      const bytes = await this.store.read(folder, artifact.name);
      if (hash(bytes) !== artifact.sha256) throw new ReadyPackageContentError('Package artifact changed: ' + artifact.name);
      return bytes;
    };
    const article = { name: manifest.article.name, text: decode(await read(manifest.article)) };
    let image: { name: string; bytes: Uint8Array } | undefined;
    const featured = manifest.featured;
    if ('sourceId' in featured) {
      const original = manifest.originals.find(file => file.id === featured.sourceId);
      if (!original || original.etag !== featured.sourceETag || original.sha256 !== featured.sha256)
        throw new ReadyPackageContentError('Featured media does not match the selected original');
      image = { name: featured.name, bytes: await read(featured) };
    }
    const report = await read(manifest.report);
    if (manifest.approval.reviewedEditorial)
      verifyReviewedReadyBytes(manifest.approval.reviewedEditorial, article.text, decode(report));
    for (const original of manifest.originals) {
      if (hash(await this.store.read(this.raw, original.name)) !== original.sha256)
        throw new ReadyPackageContentError('Original changed: ' + original.name);
    }
    return { manifest, article, image };
  }

  private async readReleasedPackage(folder: string, row: ApprovedCheckpoint) {
    const approved = await this.readPackage(folder, row);
    if (decode(await this.store.read(folder, 'READY')) !== row.manifest_digest) throw new ReadyPackageContentError('Missing approved Ready marker');
    return approved;
  }

  async verifyReleasedPackage(expected: 'ready' | 'archived', checkpoint?: ApprovedCheckpoint) {
    const row = checkpoint ?? await this.row();
    if (await this.store.location(this.ready, this.archive) !== expected)
      throw new Error(expected === 'archived' ? 'Prepared package archive not confirmed' : 'Prepared package READY location not confirmed');
    const approved = await this.readReleasedPackage(expected === 'ready' ? this.ready : this.archive, row);
    return { ...approved, digest: row.manifest_digest! };
  }

  /** Commit an independently journaled approval after its first D1 commit failed. */
  async recoverTrustedReady(checkpoint: { intakeDigest: string; manifest: string; decision: ReviewDecision }) {
    if (this.routeOptions || this.editorial) throw new Error('Route-aware recovery requires the pinned route transaction');
    const current = await this.row();
    if (!['needs_attention', 'awaiting_review'].includes(current.state) || current.intake_digest !== checkpoint.intakeDigest ||
        current.manifest !== null || current.manifest_digest !== null)
      throw new Error('Pending trusted approval no longer matches the journey');
    const digest = hash(checkpoint.manifest);
    this.approvedManifest({ manifest: checkpoint.manifest, manifest_digest: digest });
    const evidence = JSON.stringify({ decision: checkpoint.decision, manifestDigest: digest });
    const saved = await this.db.prepare(`UPDATE local_article_journeys
      SET state = 'ready', manifest = ?, manifest_digest = ?, evidence = ?
      WHERE job_key = ? AND state IN ('needs_attention', 'awaiting_review') AND intake_digest = ?
        AND manifest IS NULL AND manifest_digest IS NULL`)
      .bind(checkpoint.manifest, digest, evidence, this.key, checkpoint.intakeDigest).run();
    if (!saved.meta.changes) throw new Error('Pending trusted approval changed before recovery');
    return this.row();
  }

  async verifyArchivedPackage() {
    return this.verifyReleasedPackage('archived');
  }

  async ingest(options?: { now: () => number; wordpressOnly?: boolean }) {
    const row = await this.row();
    if (['awaiting_editor', 'schedule_requested', 'scheduled', 'published'].includes(row.state)) {
      const { manifest } = await this.verifyArchivedPackage();
      const { job } = await this.archivedDraft();
      if (this.editorial) await this.wordpress.verifyDraft(job, manifest);
      return job;
    }
    if (row.state !== 'ready') throw new Error('Job has no approved Ready package');
    const folder = await this.store.location(this.ready, this.archive) === 'archived' ? this.archive : this.ready;
    const { manifest, article, image } = await this.readReleasedPackage(folder, row);
    if (manifest.version === 2) {
      if (!this.routeOptions?.beforeImport || !this.routeOptions.beforeHandoff)
        throw new Error('Route-aware draft handoff requires its route guards');
      await this.routeOptions.beforeImport();
    }
    const job = await importPreparedArticle(this.env, this.client, {
      key: this.key, digest: row.manifest_digest!, article, image, readyFolder: this.ready, archiveFolder: this.archive,
      wordpressOnly: options?.wordpressOnly,
      editorial: this.editorial,
      featuredImageWaived: 'waiver' in manifest.featured && Boolean(manifest.featured.waiver.trim()),
      requestedDate: manifest.publication.exception || (options &&
        evaluatePublication(manifest.publication.requested ?? undefined, options.now()).exception)
        ? null : manifest.publication.requested,
      findDraft: () => this.wordpress.findDraft(this.key, row.manifest_digest!),
      verifyDraft: job => this.wordpress.verifyDraft(job, manifest),
      archive: async () => {
        if (await this.store.location(this.ready, this.archive) === 'ready') {
          await this.readReleasedPackage(this.ready, row);
          await this.editorial?.assertCurrent(this.editorial.pin);
          await this.store.move(this.ready, this.archive);
        }
        await this.verifyArchivedPackage();
      },
    }, this.importer);
    if (job.status === 'archived') {
      // A previous process may have archived the package before recording the handoff.
      if (this.editorial) {
        await this.wordpress.verifyDraft(job, manifest);
        await this.verifyArchivedPackage();
      }
      await this.routeOptions?.beforeHandoff?.(job, manifest);
      const terminalEvidence = JSON.stringify({ postId: job.wp_post_id,
        routeDecisionDigest: this.routeOptions?.route.decisionDigest,
        ...(this.routeOptions && { categoryIds: [this.routeOptions.route.decision.child.termId] }),
      });
      if (this.routeOptions) {
        const digest = row.manifest_digest!;
        const result = await this.db.prepare(`UPDATE local_article_journeys SET state = 'awaiting_editor', evidence = ?
          WHERE job_key = ? AND state = 'ready' AND manifest_digest = ? AND intake_digest = ? AND evidence = ?
            AND EXISTS (SELECT 1 FROM routing_job_pins AS pin
              JOIN routing_policy_versions AS policy
                ON policy.site_key = pin.site_key AND policy.environment = pin.environment
                AND policy.revision = pin.policy_revision AND policy.digest = pin.policy_digest
              WHERE pin.job_key = ? AND pin.manifest_digest = ? AND pin.decision_digest = ?
                AND json_extract(pin.route, '$.decisionDigest') = ?
                AND policy.state IN ('active', 'superseded')) RETURNING job_key`)
          .bind(terminalEvidence, this.key, digest, row.intake_digest, row.evidence, this.key, digest,
            this.routeOptions.route.decisionDigest, this.routeOptions.route.decisionDigest).first<string>('job_key');
        if (result !== this.key) throw new Error('Pinned route changed before editorial handoff');
      } else {
        await this.db.prepare(`UPDATE local_article_journeys SET state = 'awaiting_editor', evidence = ?
          WHERE job_key = ? AND state = 'ready'`)
          .bind(JSON.stringify({ postId: job.wp_post_id }), this.key).run();
      }
    }
    return job;
  }

  private async archivedDraft() {
    const job = await this.db.prepare('SELECT * FROM article_jobs WHERE file_id = ?').bind(this.key).first<ArticleJob>();
    if (!job?.wp_post_id || job.status !== 'archived') throw new Error('Verified draft ingestion required');
    return { job, postId: job.wp_post_id };
  }

  async schedule(session: string, postId: number, at: string, now: number) {
    if (this.routeOptions || this.editorial) throw new Error('Route-aware packages end at verified draft handoff');
    const { job, postId: expected } = await this.archivedDraft();
    const actor = postId === expected ? await this.wordpress.authorize(session, this.client.company_slug, postId) : null;
    if (!actor) throw new Error('Editor is not authorized for this post');
    const instant = Date.parse(at);
    if (!Number.isFinite(now) || !Number.isFinite(instant) || new Date(instant).toISOString() !== at || instant <= now)
      throw new Error('An explicit future UTC publication time is required');
    const row = await this.row();
    const { manifest } = await this.readPackage(this.archive, row);
    if (row.state !== 'awaiting_editor') throw new Error('Job is not awaiting editorial authorization');
    await this.wordpress.verifyDraft(job, manifest);
    await this.transition('awaiting_editor', 'schedule_requested', { actor, postId, at, manifest: row.manifest_digest });
    await this.wordpress.schedule(postId, at);
    await this.reconcilePublication();
  }

  async reconcilePublication() {
    if (this.routeOptions || this.editorial) throw new Error('Route-aware packages end at verified draft handoff');
    const row = await this.row();
    if (row.state !== 'schedule_requested' && row.state !== 'scheduled')
      throw new Error('No authorized schedule to reconcile');
    const { postId } = await this.archivedDraft();
    const { manifest } = await this.readPackage(this.archive, row);
    const approval = JSON.parse(row.evidence) as { actor: string; postId: number; at: string };
    const observed = await this.wordpress.observe(postId);
    if (approval.postId !== postId || observed.at !== approval.at)
      throw new Error('Publication time does not match authorized schedule');
    if (row.state === 'schedule_requested' && observed.status === 'future') {
      await this.transition(row.state, 'scheduled', approval);
    } else if (observed.status === 'publish' && observed.url) {
      await this.wordpress.verifyPublished(postId, observed.url, manifest);
      await this.transition(row.state, 'published', { ...approval, url: observed.url });
    } else if (observed.status !== 'future') {
      throw new Error('Publication state requires reconciliation');
    }
  }
}
