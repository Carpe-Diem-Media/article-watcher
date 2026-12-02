import { canonicalEditorialRevision, type Submission } from '../editorial-source-revision';
import { canonicalJson, sha256 } from './canonical';
import { isDigest, isKey, type RoutingSite } from './policy';

interface Folder { id: string; parent: string }
interface SourceLocation {
  tenant: string;
  site: string;
  drive: string;
  companyLane: Folder;
  raw: Folder;
  ready: Folder;
  archive: Folder;
}
interface SourceItem { id: string; parent: string; etag: string }

export interface PreviewRequest {
  company: string;
  job: string;
  sourceRevision: string;
}

export interface IntakeBinding extends PreviewRequest {
  reference: string;
  authorityRevision: string;
  profile: string;
  location: SourceLocation;
  originals: readonly (SourceItem & { sha256: string })[];
  destination: RoutingSite;
  admissionMode: 'route-aware-v2';
  campaign?: { id: string; reference: string };
}

export interface SourceObservation {
  location: SourceLocation;
  originals: SourceItem[];
  submission: Submission;
  campaignId?: string;
}

type IntakeHold = { kind: 'hold'; code: 'unknown_company' | 'unauthorized_intake' | 'invalid_campaign_evidence' };

export interface IntakeDependencies {
  /** Batch qualification must distinguish dependency failures from explicit intake denials. */
  propagateDependencyErrors?: boolean;
  /** Return current authenticated intake authority for this exact job, independently of the source. */
  lookup(company: string, job: string): Promise<{ kind: 'approved'; binding: IntakeBinding } |
    { kind: 'unknown_company' | 'unauthorized_intake' }>;
  /** Read observations and original bytes under the granted source scope. */
  readSource(binding: IntakeBinding): Promise<SourceObservation>;
}

const folders = ['companyLane', 'raw', 'ready', 'archive'] as const;
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

function sameLocation(actual: SourceLocation, expected: SourceLocation): boolean {
  return (['tenant', 'site', 'drive'] as const).every(key => nonempty(expected[key]) && actual[key] === expected[key]) &&
    folders.every(key => nonempty(expected[key]?.id) && nonempty(expected[key]?.parent) &&
      actual[key]?.id === expected[key].id && actual[key]?.parent === expected[key].parent) &&
    new Set(folders.map(key => expected[key].id)).size === folders.length;
}

async function sameOriginals(observed: SourceObservation, binding: IntakeBinding): Promise<boolean> {
  const metadataById = new Map(observed.originals.map(item => [item.id, item]));
  const { article, media } = observed.submission;
  const files = [article, ...media, ...(observed.submission.instructions ? [observed.submission.instructions] : [])];
  const byId = new Map(files.map(file => [file.id, file]));
  const approved = binding.originals;
  if (files.length !== approved.length || byId.size !== approved.length ||
    metadataById.size !== approved.length || metadataById.size !== observed.originals.length ||
    new Set(approved.map(item => item.id)).size !== approved.length) return false;
  for (const expected of approved) {
    const metadata = metadataById.get(expected.id);
    const file = byId.get(expected.id);
    if (!nonempty(expected.id) || !nonempty(expected.etag) || !isDigest(expected.sha256) ||
      expected.parent !== binding.location.raw.id || metadata?.parent !== expected.parent ||
      metadata.etag !== expected.etag || !(file?.bytes instanceof Uint8Array) ||
      await sha256(file.bytes) !== expected.sha256) return false;
  }
  return true;
}

export async function verifyIntake(
  input: PreviewRequest, deps: IntakeDependencies,
): Promise<{ kind: 'verified'; binding: IntakeBinding & { profile: 'sponsored' } } | IntakeHold> {
  const denied = { kind: 'hold', code: 'unauthorized_intake' } as const;
  try {
    if (!input || Object.keys(input).length !== 3 || !Object.hasOwn(input, 'company') ||
      !Object.hasOwn(input, 'job') || !Object.hasOwn(input, 'sourceRevision') ||
      !isKey(input.company) || !isKey(input.job) || !isDigest(input.sourceRevision)) return denied;
    const { company, job, sourceRevision } = input;
    const authority = await deps.lookup(company, job);
    if (authority.kind === 'unknown_company') return { kind: 'hold', code: 'unknown_company' };
    if (authority.kind !== 'approved') return denied;
    const binding = structuredClone(authority.binding);
    if (company !== binding.company || job !== binding.job || sourceRevision !== binding.sourceRevision ||
      !nonempty(binding.reference) || !nonempty(binding.authorityRevision) || binding.profile !== 'sponsored' ||
      binding.admissionMode !== 'route-aware-v2') return denied;
    const observed = structuredClone(await deps.readSource(structuredClone(binding)));
    if (observed.submission.companyId !== company || observed.submission.jobId !== job ||
      !sameLocation(observed.location, binding.location) || !(await sameOriginals(observed, binding)) ||
      canonicalEditorialRevision(observed.submission) !== sourceRevision) return denied;
    if ((binding.campaign !== undefined && (!isKey(binding.campaign?.id) || !nonempty(binding.campaign?.reference))) ||
      binding.campaign?.id !== observed.campaignId) return { kind: 'hold', code: 'invalid_campaign_evidence' };
    return { kind: 'verified', binding: { ...binding, profile: binding.profile } };
  } catch (error) {
    if (deps.propagateDependencyErrors) throw error;
    return denied;
  }
}

export function bindingIdentity(binding: IntakeBinding): string {
  const originals = [...binding.originals].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return canonicalJson({ ...binding, originals });
}

/** Authenticate the entire original grant again, including the authority revision. */
export async function isCurrentIntake(binding: IntakeBinding, deps: Pick<IntakeDependencies, 'lookup' | 'propagateDependencyErrors'>): Promise<boolean> {
  try {
    const current = await deps.lookup(binding.company, binding.job);
    return current.kind === 'approved' && bindingIdentity(current.binding) === bindingIdentity(binding);
  } catch (error) {
    if (deps.propagateDependencyErrors) throw error;
    return false;
  }
}
