/**
 * VAW-28 Slice 1 — operator-supplied staging inputs.
 *
 * This is a private, supervised synthetic-namespace input contract, NOT staff
 * intake or a production AI adapter. Validate supplied source bytes, images,
 * editorial spans and CTA locally BEFORE the Graph/WordPress/Teams write path.
 */
import { lstat, readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { sha256 } from './external-e2e-adapters';
import { EditorialPreparation } from './editorial-preparation';
import { copyTransformInputs, type TransformRequest } from './editorial-transform';
import { validateImage } from './pipeline-utils';

const MAX_SOURCE = 3 * 1024 * 1024; // Existing GraphPackageStore upload limit.
const MAX_SPEC = 512 * 1024;
const SHA = /^[0-9a-f]{64}$/;

type JsonRecord = Record<string, unknown>;
type Source = { name: string; bytes: Uint8Array; sha256: string };

export interface StagingInput {
  article: Source;
  image: Source;
  cta: { authority: string; lines: string[] };
  language: 'af' | 'en';
  proposalJson: string;
  candidateHash: string;
  /** Binds ALL operator-supplied content to the existing private D1 run. */
  digest: string;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exact(value: unknown, fields: string[], label: string): asserts value is JsonRecord {
  if (!isRecord(value) || fields.some(field => !Object.hasOwn(value, field)) ||
      Object.keys(value).some(field => !fields.includes(field))) {
    throw new Error('Invalid staging input ' + label + ' fields');
  }
}

function filename(path: string, extension: RegExp) {
  if (!isAbsolute(path)) throw new Error('Staging input files require absolute paths');
  const name = basename(path);
  if (!name || !extension.test(name) || /[\\/:*?"<>|#%\x00-\x1f\x7f]/u.test(name) || /^\.{1,2}$/.test(name))
    throw new Error('Unsupported or unsafe staging input filename');
  return name;
}

async function boundedFile(path: string, limit: number) {
  const before = await lstat(path);
  if (!before.isFile() || before.size <= 0 || before.size > limit)
    throw new Error('Staging input is not a bounded regular file');
  const bytes = Uint8Array.from(await readFile(path));
  const after = await lstat(path);
  if (bytes.byteLength !== before.size || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
    throw new Error('Staging input file changed while reading');
  return bytes;
}

async function source(value: unknown, extension: RegExp, label: string): Promise<Source> {
  exact(value, ['path', 'sha256'], label);
  if (typeof value.path !== 'string' || typeof value.sha256 !== 'string' || !SHA.test(value.sha256))
    throw new Error('Invalid staging ' + label + ' path or SHA-256');
  const name = filename(value.path, extension);
  const bytes = await boundedFile(value.path, MAX_SOURCE);
  if (sha256(bytes) !== value.sha256) throw new Error('Staging ' + label + ' source SHA-256 mismatch');
  return { name, bytes, sha256: value.sha256 };
}

function sourceBoundProposal(request: TransformRequest, input: Pick<StagingInput, 'article' | 'proposalJson'>,
  jobId: string) {
  if (request.sourceHash !== input.article.sha256 ||
      request.identity.jobId !== jobId || request.identity.companyId !== 'synthetic')
    throw new Error('Operator editorial proposal is not bound to the approved source and job');
  return input.proposalJson;
}

/**
 * An input JSON contains version/jobId, absolute article and featured paths
 * with expected SHA-256, authoritative CTA, language, and a v1 proposal with
 * an explicit original source SHA. The proposal is NOT produced by a model.
 *
 * Proposals are validated through the actual editorial transformation library
 * using deterministic local IDs; actual Graph IDs are bound later by journey.
 */
export async function loadStagingInput(path: string, jobId: string): Promise<StagingInput> {
  const raw = await boundedFile(path, MAX_SPEC);
  let value: unknown;
  try { value = JSON.parse(Buffer.from(raw).toString('utf8')); }
  catch { throw new Error('Staging input must be a valid JSON object'); }
  exact(value, ['version', 'jobId', 'article', 'featured', 'cta', 'editorial'], 'manifest');
  if (value.version !== 1 || value.jobId !== jobId) throw new Error('Staging input job identity mismatch');
  const [article, image] = await Promise.all([
    source(value.article, /\.docx$/i, 'article'),
    source(value.featured, /\.(png|jpe?g|webp)$/i, 'featured'),
  ]);
  if (article.name === image.name || (isRecord(value.article) && isRecord(value.featured) &&
      value.article.path === value.featured.path)) throw new Error('Original staging filenames must be distinct');
  // The shared validator intentionally accepts *canonical* .featured image names,
  // while source originals retain arbitrary client filenames.
  const imageExt = image.name.match(/\.(jpe?g|png|webp)$/i)?.[1].toLowerCase();
  if (!imageExt) throw new Error('Unsupported staging image extension');
  validateImage(image.bytes, jobId + '.featured.' + imageExt);

  exact(value.cta, ['authority', 'lines'], 'CTA');
  if (typeof value.cta.authority !== 'string' ||
      !Array.isArray(value.cta.lines) || !value.cta.lines.every(line => typeof line === 'string'))
    throw new Error('Invalid staging CTA');
  const cta = copyTransformInputs({ cta: {
    authority: value.cta.authority, lines: value.cta.lines as string[],
  } }).cta!;

  exact(value.editorial, ['language', 'sourceSha256', 'proposal'], 'editorial');
  const language = value.editorial.language;
  if ((language !== 'af' && language !== 'en') || value.editorial.sourceSha256 !== article.sha256 ||
      !isRecord(value.editorial.proposal))
    throw new Error('Editorial proposal source hash or language mismatch');
  const proposalJson = JSON.stringify(value.editorial.proposal);
  if (Buffer.byteLength(proposalJson, 'utf8') > 256_000) throw new Error('Editorial proposal is oversized');
  const bound = { article, proposalJson };
  const preparation = new EditorialPreparation(['synthetic'], {
    profiles: { synthetic: language }, authorize: () => false,
    propose: async request => sourceBoundProposal(request, bound, jobId),
  });
  preparation.receive({
    jobId, companyId: 'synthetic',
    article: { id: 'offline-source', name: article.name, bytes: article.bytes },
    media: [{ id: 'offline-featured', name: image.name, bytes: image.bytes }],
    featured: { sourceId: 'offline-featured' },
  });
  const preview = await preparation.transform(jobId, Date.now(), { cta });
  const candidate = preview.editorial?.review;
  if (!candidate) {
    const reason = 'reason' in preview ? preview.reason.code : preview.status;
    throw new Error('Supplied editorial proposal failed local validation: ' + reason);
  }
  const candidateHash = sha256(candidate.canonical.text);
  if (candidate.binding.candidateHash !== candidateHash)
    throw new Error('Local editorial candidate hash mismatch');

  const digest = sha256(JSON.stringify({
    version: 1, jobId, article: { name: article.name, sha256: article.sha256 },
    featured: { name: image.name, sha256: image.sha256 },
    cta, language, proposal: value.editorial.proposal,
  }));
  return { article, image, cta, language, proposalJson, candidateHash, digest };
}

/** Validate against the REAL source identity used during guarded preparation. */
export function approvedStagingProposal(request: TransformRequest, input: StagingInput, jobId: string): string {
  return sourceBoundProposal(request, input, jobId);
}
