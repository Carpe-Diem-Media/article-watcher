/** Synthetic standing grants for offline intake only. */
import { preparedArticleKey } from './article-pipeline';
import { canonicalEditorialRevision, isClientInstructions } from './editorial-source-revision';
import { verifyIntake, type IntakeBinding, type SourceObservation } from './routing/intake';
import { ImageValidationError, isSupportedArticleFile, validateImage } from './pipeline-utils';
import { isDigest } from './routing/policy';
import { canonicalJson, sha256 } from './routing/canonical';
import type { DiscoveredJob, DiscoveryCompany } from './routed-job-discovery';

type Namespace = Omit<DiscoveryCompany, 'company'> & {
  tenant: string;
  site: string;
  drive: string;
  rootId: string;
  readyParentId: string;
  archiveParentId: string;
};

const stages = ['admission', 'qualification', 'preparation'] as const;
type Stage = typeof stages[number];

export interface StandingGrant {
  payload: {
    issuer: string;
    reference: string;
    revision: string;
    company: string;
    namespace: Namespace;
    validFrom: number;
    validUntil: number;
    stages: readonly Stage[];
    destinations: { wordpress: string; team: string; channel: string };
    media?: { singleImage: boolean; selectedSourceIds?: readonly string[]; waiver?: string };
    campaigns?: ReadonlyArray<NonNullable<IntakeBinding['campaign']>>;
  };
  digest: string;
  withdrawn?: boolean;
}

export interface StandingCompany extends DiscoveryCompany {
  enabled: boolean;
  standingGrant?: StandingGrant;
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export async function currentStandingGrant(
  config: StandingCompany | undefined, namespace: Namespace, now: number, stage: Stage = 'admission',
  issuer = 'article-watcher-offline-fixture',
): Promise<StandingGrant | null> {
  if (config?.enabled !== true || !config.standingGrant) return null;
  const grant = structuredClone(config.standingGrant);
  const { payload } = grant;
  if (grant.withdrawn || payload.issuer !== issuer ||
      !nonempty(payload.reference) || !nonempty(payload.revision) || payload.company !== config.company ||
      config.companyId !== namespace.companyId || config.rawParentId !== namespace.rawParentId ||
      !Object.values(namespace).every(nonempty) ||
      canonicalJson(namespace) !== canonicalJson(payload.namespace) ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(payload.validFrom) ||
      !Number.isSafeInteger(payload.validUntil) || now < payload.validFrom || now >= payload.validUntil ||
      !Array.isArray(payload.stages) || payload.stages.some(item => !stages.includes(item)) ||
      !payload.stages.includes(stage) ||
      ![payload.destinations.wordpress, payload.destinations.team, payload.destinations.channel].every(nonempty) ||
      await sha256(canonicalJson(payload)) !== grant.digest) return null;
  return grant;
}

/** Derive authority only after the scoped reader has observed the original bytes. */
export async function deriveStandingIntake(
  config: StandingCompany | undefined, namespace: Namespace, now: number,
  candidate: DiscoveredJob, observed: SourceObservation, policyDigest: string,
  destination: IntakeBinding['destination'], campaign?: IntakeBinding['campaign'], issuer?: string,
): Promise<{ binding: IntakeBinding; featured: NonNullable<SourceObservation['submission']['featured']> } | null> {
  const grant = await currentStandingGrant(config, namespace, now, 'admission', issuer);
  if (!grant || candidate.company !== config?.company ||
      candidate.key !== preparedArticleKey(candidate.company, candidate.job) ||
      candidate.folder.parent !== namespace.rawParentId || candidate.folder.drive !== namespace.drive ||
      !isDigest(policyDigest) || grant.payload.destinations.wordpress !== destination.origin) return null;
  const { submission, location } = observed;
  if (location.ready.parent !== namespace.readyParentId ||
      location.archive.id !== namespace.archiveParentId || location.archive.parent !== namespace.companyId) return null;
  const files = new Map([submission.article, ...submission.media,
    ...(submission.instructions ? [submission.instructions] : [])].map(file => [file.id, file]));
  if (!isSupportedArticleFile(submission.article.name) ||
      (submission.instructions && !isClientInstructions(submission.instructions.name)) ||
      observed.campaignId !== campaign?.id || campaign && !grant.payload.campaigns?.some(
        allowed => allowed.id === campaign.id && allowed.reference === campaign.reference)) return null;

  const media = grant.payload.media;
  const selected = submission.media.length === 1 && media?.singleImage ? submission.media :
    submission.media.filter(file => media?.selectedSourceIds?.includes(file.id));
  let featured: NonNullable<typeof submission.featured>;
  if (selected.length === 1) {
    const image = selected[0];
    try { validateImage(image.bytes, image.name.replace(/\.(jpe?g|png|webp)$/i, '.featured.$1')); }
    catch (error) {
      if (error instanceof ImageValidationError) return null;
      throw error;
    }
    featured = { sourceId: image.id };
  } else if (submission.media.length === 0 && nonempty(media?.waiver)) {
    featured = { waiver: media.waiver };
  } else return null;
  const source = { ...observed, submission: { ...submission, featured } };
  const originals = [];
  for (const item of candidate.originals) {
    const file = files.get(item.id);
    if (!file || file.name !== item.name || file.bytes.byteLength !== item.size ||
        item.drive !== namespace.drive || item.parent !== candidate.folder.id) return null;
    originals.push({ id: item.id, parent: item.parent, etag: item.etag, sha256: await sha256(file.bytes) });
  }
  const binding: IntakeBinding = {
    company: candidate.company, job: candidate.job, sourceRevision: canonicalEditorialRevision(source.submission),
    reference: grant.payload.reference,
    authorityRevision: await sha256(canonicalJson([grant.digest, policyDigest, candidate.inventoryRevision])),
    profile: 'sponsored', admissionMode: 'route-aware-v2', destination,
    location: {
      tenant: namespace.tenant, site: namespace.site, drive: namespace.drive,
      companyLane: { id: namespace.companyId, parent: namespace.rootId },
      raw: { id: candidate.folder.id, parent: namespace.rawParentId },
      ready: location.ready, archive: location.archive,
    },
    originals, ...(campaign ? { campaign } : {}),
  };
  const result = await verifyIntake({
    company: binding.company, job: binding.job, sourceRevision: binding.sourceRevision,
  }, {
    lookup: async () => ({ kind: 'approved', binding }),
    readSource: async () => source,
  });
  return result.kind === 'verified' ? { binding: result.binding, featured } : null;
}
