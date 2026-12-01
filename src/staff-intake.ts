import { validJobSegment } from './article-pipeline';
import { evaluatePublication } from './editorial-preparation';
import { canonicalEditorialRevision, type SourceFile, type Submission } from './editorial-source-revision';
import { copyTransformInputs, digest, isEditorialInputLine } from './editorial-transform';
import { isSupportedArticleFile, ImageValidationError, validateImage } from './pipeline-utils';
import { isCanonicalPromotionUrl, parsePromotionCtaLines, SourcePromotionError } from './promo-cta';

type InventoryFile = SourceFile & { etag: string };

export interface StaffIntakeContext {
  company: string;
  job: string;
  profiles: Readonly<Record<string, 'af' | 'en'>>;
  // Inventory and its expected fingerprint come from independently verified
  // readback and the trusted selection snapshot, respectively.
  inventory: readonly InventoryFile[];
  expectedInventoryDigest: string;
  ctaAuthority: string;
  now: number;
  reviewedProposalDigest?: string;
}

export function staffInventoryDigest(files: readonly InventoryFile[]) {
  return digest(files.map(file => [file.id, file.name, file.etag, digest(Buffer.from(file.bytes).toString('base64'))])
    .sort((a, b) => a[0].localeCompare(b[0])));
}

const fields = ['company', 'job', 'article', 'featuredImage', 'cta', 'requestedLocal', 'language'];
const labels = {
  heading: 'CTA Opskrif', body: 'CTA Teks', url: 'CTA Bestemming', buttonLabel: 'CTA Knoppie',
  closingText: 'CTA Slot', image: 'CTA Beeld',
} as const;

function object(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value as Record<string, unknown>;
}

export function validateStaffIntake(input: unknown, context: StaffIntakeContext) {
  const corrections: { field: string; message: string }[] = [];
  const correct = (field: string, message: string) => corrections.push({ field, message });
  const proposal = object(input) ?? {};
  if (!object(input) || Object.keys(proposal).some(key => !fields.includes(key)))
    correct('proposal', 'Use only the worksheet fields. Remove any extra configuration or authority fields.');

  const { company, job, article, featuredImage, cta, requestedLocal, language } = proposal;
  const profile = Object.hasOwn(context.profiles, context.company) ? context.profiles[context.company] : undefined;
  if (!profile || company !== context.company) correct('company', 'Select the registered company assigned to this job.');
  if (typeof job !== 'string' || !validJobSegment(job) || job !== context.job)
    correct('job', 'Enter the assigned job reference using lowercase letters, digits, hyphens or underscores.');

  const select = (name: unknown) => context.inventory.filter(file => file.name === name);
  const [source] = select(article);
  if (select(article).length !== 1 || !source?.bytes.length || !isSupportedArticleFile(source.name))
    correct('article', 'Select one supported article from the verified file list.');
  const [image] = select(featuredImage);
  if (select(featuredImage).length !== 1 || !image || image.id === source?.id)
    correct('featuredImage', 'Select exactly one image from the verified file list.');
  else {
    try { validateImage(image.bytes, image.name.replace(/\.(jpe?g|png|webp)$/i, '.featured.$1')); }
    catch (error) {
      if (!(error instanceof ImageValidationError)) throw error;
      correct('featuredImage', 'Choose a valid JPEG, PNG or WebP image within the supported size limit.');
    }
  }
  if (context.inventory.length !== 2 || new Set(context.inventory.map(file => file.id)).size !== 2)
    correct('inventory', 'Use a verified package with exactly one article and one selected image.');
  if (staffInventoryDigest(context.inventory) !== context.expectedInventoryDigest)
    correct('inventory', 'Files changed since selection. Refresh the verified inventory and select the current files.');
  if (language !== undefined && language !== profile) correct('language', 'Use the configured language for this company.');

  const values = object(cta) ?? {};
  if (!object(cta) || Object.keys(values).some(key => !Object.hasOwn(labels, key)))
    correct('cta', 'Use each of the six named CTA fields once. Remove extra fields.');
  const lines = Object.entries(labels).map(([key, label]) => {
    const value = values[key];
    if (!isEditorialInputLine(value) || !isEditorialInputLine(label + ': ' + value))
      correct('cta.' + key, 'Enter one non-empty line without unsupported characters or surrounding whitespace.');
    return label + ': ' + (typeof value === 'string' ? value.trim() : '');
  });
  if (!corrections.some(issue => issue.field === 'cta' || issue.field.startsWith('cta.'))) {
    try {
      const promotion = parsePromotionCtaLines(lines);
      if (promotion.kind === 'structured' && !isCanonicalPromotionUrl(promotion.value.url))
        correct('cta.url', 'Enter an explicit public HTTPS URL with no trailing dot on the hostname.');
    }
    catch (error) {
      if (!(error instanceof SourcePromotionError)) throw error;
      const field = error.message.match(/^Missing or invalid CTA (\w+)$/)?.[1]
        ?? (error.message.startsWith('CTA destination') ? 'url' : 'image');
      correct('cta.' + field, error.message);
    }
  }
  if (typeof values.image === 'string' && values.image.trim().toLowerCase() === 'featured' &&
      corrections.some(issue => issue.field === 'featuredImage' || issue.field === 'inventory'))
    correct('cta.image', 'Select a verified featured image before choosing featured in the CTA.');

  // Modern South African editorial dates use UTC+02:00. The worksheet
  // accepts local wall time only, so a supplied offset cannot override it.
  const plannedPublishAt = requestedLocal === undefined || requestedLocal === '' ? undefined
    : typeof requestedLocal === 'string' && /^[2-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(requestedLocal)
      ? requestedLocal + ':00+02:00' : '';
  const evaluated = evaluatePublication(plannedPublishAt, context.now);
  const publication = evaluated.exception;
  if (corrections.length || !source || !image || !profile)
    return { status: 'needs_correction' as const, corrections, publication };

  const copyFile = (file: InventoryFile): SourceFile => ({ id: file.id, name: file.name, bytes: Uint8Array.from(file.bytes) });
  const submission: Submission = {
    companyId: context.company, jobId: context.job, article: copyFile(source), media: [copyFile(image)],
    featured: { sourceId: image.id },
    ...(plannedPublishAt !== undefined && { plannedPublishAt }),
  };
  const inputs = copyTransformInputs({ cta: { authority: context.ctaAuthority, lines } });
  const revision = canonicalEditorialRevision(submission);
  const proposalDigest = digest([context.expectedInventoryDigest, revision, profile, inputs, typeof requestedLocal === 'string' ? requestedLocal : plannedPublishAt ?? null]);
  if (context.reviewedProposalDigest !== undefined && proposalDigest !== context.reviewedProposalDigest)
    return { status: 'needs_correction' as const, corrections: [
      { field: 'proposal', message: 'Intake metadata changed. Revalidate and obtain a fresh review of the corrected proposal.' },
    ], publication };
  return { status: 'proposal_valid' as const, submission, inputs, revision, proposalDigest, language: profile, publication };
}
