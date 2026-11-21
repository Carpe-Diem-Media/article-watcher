/** Pipeline A offline entry point. The Worker does not import this module. */
import { createHash } from 'node:crypto';
import { parseAdvertorial } from './article-content';
import { parsePromotionCtaLines, SourcePromotionError } from './promo-cta';
import { extractOfflineRtf, OfflineRtfIssue } from './offline-rtf';
import { extractOfflineDocx, type DocxExtraction } from './offline-docx';
import { validateImage } from './pipeline-utils';

interface SourceFile {
  id: string;
  name: string;
  bytes: Uint8Array;
}

export interface Submission {
  jobId: string;
  companyId: string;
  article: SourceFile;
  media: SourceFile[];
  featured?: { sourceId: string } | { waiver: string };
  plannedPublishAt?: string;
}

type State = 'raw_received' | 'raw_validating' | 'extracting' | 'editing' | 'canonical_validating'
  | 'ready' | 'needs_attention' | 'failed' | 'cancelled';

interface HistoryEvent {
  state: State;
  revision: string;
  reason?: string;
}

interface Reason {
  code: string;
  detail: string;
}

interface FileReport {
  sourceId: string;
  sourceName: string;
  sourceSha256: string;
  outputName: string;
  outputSha256: string;
}

interface Candidate {
  canonical: { name: string; text: string; featured?: { name: string; bytes: Uint8Array } };
  report: {
    contractVersion: '0.4.0';
    article: FileReport & {
      extractedSha256: string;
      removedUtf8Bom: boolean;
      normalizedLineEndings: boolean;
      addedFinalNewline: boolean;
      lineChanges: { line: number; before: string; after: string }[];
    };
    featured: FileReport | { waiver: string };
  };
  ingestion: { state: 'not_started' };
  publication: {
    state: 'awaiting_editorial_authorization';
    plannedPublishAt?: string;
    evaluatedAtMs: number;
    exception: 'date_missing' | 'invalid_date' | 'late_submission' | null;
  };
}

interface Snapshot {
  original: Submission;
  revision: string;
  history: HistoryEvent[];
  extraction?: DocxExtraction & { sourceId: string; sourceName: string; sourceSha256: string };
}

type Result = Snapshot & (
  | { status: 'raw_received' | 'raw_validating' | 'extracting' | 'cancelled' }
  | { status: 'needs_attention' | 'failed'; reason: Reason }
  | ({ status: 'ready' } & Candidate)
);

class InputIssue extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const fileIdentity = ({ id, name, bytes }: SourceFile) => [id, name, sha256(bytes)];

function snapshot(source: Submission): Snapshot {
  const copyFile = (file: SourceFile): SourceFile => ({
    id: file.id, name: file.name, bytes: Uint8Array.from(file.bytes),
  });
  const original: Submission = {
    ...source,
    article: copyFile(source.article),
    media: source.media.map(copyFile),
    featured: source.featured && { ...source.featured },
  };
  const media = original.media.map(file => JSON.stringify(fileIdentity(file))).sort();
  const choice = original.featured;
  const revision = sha256(JSON.stringify([
    original.jobId, original.companyId, fileIdentity(original.article), media,
    choice && ('sourceId' in choice ? ['source', choice.sourceId] : ['waiver', choice.waiver]),
    original.plannedPublishAt,
  ]));
  return { original, revision, history: [{ state: 'raw_received', revision }] };
}

function next(job: Snapshot, state: State, reason?: string): Snapshot {
  const { original, revision, history, extraction } = job;
  return { original, revision, ...(extraction && { extraction }), history: [...history, { state, revision, ...(reason ? { reason } : {}) }] };
}

function prepareMedia(source: Submission) {
  const choice = source.featured;
  if (choice && 'waiver' in choice && choice.waiver.trim()) {
    return { report: { waiver: choice.waiver } };
  }
  const file = choice && 'sourceId' in choice ? source.media.find(asset => asset.id === choice.sourceId) : undefined;
  if (!file) throw new InputIssue('media_selection_required', 'Select a featured asset from this job by source ID or record a waiver.');
  const extension = file.name.match(/\.(jpe?g|png|webp)$/i)?.[1].toLowerCase();
  if (!extension) throw new InputIssue('invalid_media', 'Choose a JPEG, PNG or WebP featured asset.');
  const name = source.jobId + '.featured.' + extension;
  try {
    validateImage(file.bytes, name);
  } catch (error) {
    throw new InputIssue('invalid_media', (error as Error).message);
  }
  const digest = sha256(file.bytes);
  return {
    output: { name, bytes: file.bytes.slice() },
    report: { sourceId: file.id, sourceName: file.name, sourceSha256: digest, outputName: name, outputSha256: digest },
  };
}

function extract(file: SourceFile) {
  if (!/\.(txt|md|rtf)$/i.test(file.name)) throw new InputIssue('unsupported_file', 'Supply UTF-8 TXT, Markdown or supported RTF.');
  if (!file.bytes.length || file.bytes.length > 400_000) {
    throw new InputIssue('invalid_text', 'Article is empty or exceeds the offline text limit.');
  }
  if (/\.rtf$/i.test(file.name)) return extractOfflineRtf(file.bytes);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    return decoder.decode(file.bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new InputIssue('invalid_text', 'Article must be valid UTF-8.');
  }
}

const numberedHeading = /^\d{1,3}\s*[–-]\s*[A-Za-zÀ-ÿ]/;

function normalize(extracted: string) {
  const removedUtf8Bom = extracted.startsWith('\uFEFF');
  const text = (removedUtf8Bom ? extracted.slice(1) : extracted).replace(/\r\n?/g, '\n');
  if (!text.trim() || text.length > 100_000) throw new InputIssue('invalid_text', 'Article is empty or exceeds the offline text limit.');
  if (/[\u0000-\u0008\u000B-\u001F\u007F\uFEFF\u202A-\u202E\u2066-\u2069]/u.test(text)) {
    throw new InputIssue('unsafe_text', 'Article contains unexpected control characters.');
  }
  if (/<[!?/]?[A-Za-z]|<!--|!\[|^\s{0,3}(?:~~~|\x60{3})/m.test(text)) {
    throw new InputIssue('unsafe_text', 'Resolve embedded markup, code blocks or inline media before preparation.');
  }
  const lineChanges: Candidate['report']['article']['lineChanges'] = [];
  const lines = text.split('\n').map((before, index) => {
    const trimmed = before.trim();
    const unwrapped = trimmed.replace(/^#{1,6}\s+/, '').replace(/^\*\*(.+)\*\*$/, '$1');
    const after = numberedHeading.test(unwrapped) ? unwrapped.replace(/^(\d{1,3})\s*[–-]\s*/, '$1 - ') : trimmed;
    if (before !== after) lineChanges.push({ line: index + 1, before, after });
    return after;
  });
  const addedFinalNewline = !text.endsWith('\n');
  return {
    text: lines.join('\n') + (addedFinalNewline ? '\n' : ''),
    lineChanges, removedUtf8Bom, normalizedLineEndings: extracted.includes('\r'), addedFinalNewline,
  };
}

interface CanonicalBlock {
  heading: string;
  lines: string[];
}

function validateTrailingMetadata(blocks: CanonicalBlock[], parsedKeywords: string[]) {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const { heading, lines } of blocks) {
    const title = heading.replace(/^\d{1,3} - /, '');
    const kind = title.toLowerCase();
    // The parser accepts suffixes on these headings but never returns them.
    if (!['google sleutelwoorde', 'hashtags', 'teikenmark'].includes(kind)) {
      throw new InputIssue('unsupported_metadata_heading', 'The parser would discard part of the trailing heading: ' + heading);
    }
    if (seen.has(kind)) {
      throw new InputIssue('duplicate_metadata_section', 'Use only one trailing ' + title + ' section.');
    }
    seen.add(kind);
    if (kind !== 'google sleutelwoorde') {
      if (lines.length) {
        throw new InputIssue('unsupported_campaign_metadata', 'The v0.4.0 parser has no output field for content in ' + heading + '.');
      }
      continue;
    }

    for (const [index, line] of lines.entries()) {
      const location = heading + ', entry ' + (index + 1);
      if (/^#{1,6}\s/.test(line)) {
        throw new InputIssue('ambiguous_keyword', location + ' resembles a Markdown heading and will be stripped by the parser.');
      }
      // One adjacent hash marks a keyword. Keep the source spelling in the
      // candidate and compare every decoded value and its order to the parser.
      if (!/^#[^#\s]/.test(line)) {
        throw new InputIssue('invalid_keyword', location + ' must start with one # immediately followed by the keyword.');
      }
      keywords.push(line.slice(1));
    }
  }
  if (keywords.length !== parsedKeywords.length || keywords.some((keyword, index) => keyword !== parsedKeywords[index])) {
    throw new InputIssue('invalid_keyword', 'The v0.4.0 parser would omit or reinterpret a Google sleutelwoorde entry.');
  }
}

function validateCanonical(text: string) {
  let article;
  try {
    article = parseAdvertorial(text);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new InputIssue(error instanceof SourcePromotionError ? 'invalid_cta' : 'malformed_article', error.message);
  }
  if (article.promotion.kind !== 'structured') {
    throw new InputIssue('missing_structured_cta', 'Supply the explicit v0.4.0 CTA fields, including the client destination.');
  }

  // The production parser tolerates preambles and skips template instructions.
  // Refuse a candidate if it would silently lose or reinterpret core copy.
  const blocks: CanonicalBlock[] = [];
  for (const line of text.split('\n').filter(Boolean)) {
    if (numberedHeading.test(line)) blocks.push({ heading: line, lines: [] });
    else if (blocks.length) blocks[blocks.length - 1].lines.push(line);
    else throw new InputIssue('ambiguous_text', 'Resolve text before the first template heading.');
  }
  const coreLines = [[article.headline], [article.summary], ...article.sections.map(section => [section.heading, ...section.paragraphs])];
  const bodyMatches = coreLines.every((expected, index) => {
    const actual = index === 1 ? [blocks[index]?.lines.join(' ')] : blocks[index]?.lines;
    return JSON.stringify(actual) === JSON.stringify(expected);
  });
  let ctaMatches = false;
  try {
    ctaMatches = JSON.stringify(parsePromotionCtaLines(blocks[coreLines.length]?.lines ?? [])) === JSON.stringify(article.promotion);
  } catch (error) {
    if (!(error instanceof SourcePromotionError)) throw error;
  }
  if (!bodyMatches || !ctaMatches) throw new InputIssue('ambiguous_text', 'The parser would omit or reinterpret article or CTA text.');
  validateTrailingMetadata(blocks.slice(coreLines.length + 1), article.seoKeywords);
  const { url } = article.promotion.value;
  // Reject URL spellings that rely on WHATWG repair or bypass the legacy
  // hostname suffix checks via a trailing DNS root dot.
  if (!/^https:\/\/[^/]/i.test(url) || new URL(url).hostname.endsWith('.')) {
    throw new InputIssue('invalid_cta', 'Supply an explicit HTTPS destination with a hostname and no trailing DNS root dot.');
  }
  return article.promotion.value;
}

function publication(plannedPublishAt: string | undefined, now: number): Candidate['publication'] {
  const local = plannedPublishAt?.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/)?.[1];
  const localTime = local ? new Date(local + 'Z') : undefined;
  const milliseconds = plannedPublishAt === undefined ? NaN : Date.parse(plannedPublishAt);
  const valid = localTime && Number.isFinite(localTime.getTime()) &&
    localTime.toISOString().slice(0, 19) === local && Number.isFinite(milliseconds);
  return {
    state: 'awaiting_editorial_authorization',
    plannedPublishAt,
    evaluatedAtMs: now,
    exception: plannedPublishAt === undefined ? 'date_missing'
      : !valid ? 'invalid_date'
        : milliseconds <= now ? 'late_submission' : null,
  };
}

function validateSubmission(source: Submission, companies: ReadonlySet<string>) {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(source.jobId)) {
    throw new InputIssue('invalid_job_id', 'Provide a stable, path-safe job ID.');
  }
  if (!companies.has(source.companyId)) throw new InputIssue('unknown_company', 'Use a registered company ID. Cancel and re-intake this job if the assignment was wrong.');
  const files = [source.article, ...source.media];
  if (new Set(files.map(file => file.id)).size !== files.length ||
      files.some(file => !file.id.trim() || !file.name.trim() || /[/\\\u0000-\u001F\u007F]/.test(file.name))) {
    throw new InputIssue('invalid_source_identity', 'Provide distinct source IDs and original filenames without directory paths.');
  }
}

/** In-memory job ownership for local fixtures. Results are detached copies. */
export class EditorialPreparation {
  readonly #companies: ReadonlySet<string>;
  readonly #jobs = new Map<string, Result>();
  readonly #previous = new Map<string, Map<string, Result>>();

  constructor(companyIds: Iterable<string>) {
    this.#companies = new Set(companyIds);
  }

  receive(source: Submission): Result {
    const candidate = snapshot(source);
    const current = this.#jobs.get(source.jobId);
    if (!current) return this.#save({ ...candidate, status: 'raw_received' });
    if (current.revision === candidate.revision) return structuredClone(current);
    return {
      ...next(candidate, 'needs_attention', 'job_conflict'),
      status: 'needs_attention',
      reason: { code: 'job_conflict', detail: 'Job already has another revision or company. Use the guarded correction path.' },
    };
  }

  get(jobId: string, revision?: string): Result {
    const current = this.#job(jobId);
    if (revision === undefined || current.revision === revision) return structuredClone(current);
    const previous = this.#previous.get(jobId)?.get(revision);
    if (!previous) throw new Error('Unknown job revision.');
    return structuredClone(previous);
  }

  prepare(jobId: string, now: number): Result {
    const job = this.#start(jobId, now);
    if (/\.docx$/i.test(job.original.article.name)) throw new Error('Use prepareDocx for DOCX submissions.');
    return this.#finish(job, now);
  }

  async prepareDocx(jobId: string, now: number): Promise<Result> {
    let job = this.#start(jobId, now);
    const source = job.original;
    if (!/\.docx$/i.test(source.article.name)) throw new Error('Use prepare for TXT, Markdown or RTF submissions.');
    try {
      validateSubmission(source, this.#companies);
      job = next(job, 'extracting');
      this.#jobs.set(jobId, { ...job, status: 'extracting' });
      job.extraction = {
        ...await extractOfflineDocx(source.article.bytes),
        sourceId: source.article.id,
        sourceName: source.article.name,
        sourceSha256: sha256(source.article.bytes),
      };
      return this.#finish(job, now);
    } catch (error) {
      return this.#failure(job, error);
    }
  }

  #start(jobId: string, now: number): Snapshot {
    const current = this.#job(jobId);
    if (current.status !== 'raw_received' && current.status !== 'raw_validating') {
      throw new Error('Preparation requires newly received input or an explicit correction or retry.');
    }
    if (!Number.isFinite(now)) throw new Error('Supply a valid evaluation time in epoch milliseconds.');
    return current.status === 'raw_received' ? next(current, 'raw_validating') : current;
  }

  #finish(initial: Snapshot, now: number): Result {
    let job = initial;
    const source = job.original;
    try {
      let extracted;
      if (job.extraction) {
        const result = job.extraction;
        if (result.outcome !== 'complete') {
          const diagnostic = result.diagnostics[0];
          throw new InputIssue(diagnostic.code, diagnostic.detail);
        }
        // The canonical parser treats each line as a separate paragraph and
        // has no quotation-role field. Preserve these documents for editing.
        if (result.paragraphs.some(paragraph => {
          const tokens = paragraph.runs.flatMap(run => run.tokens);
          return paragraph.role === 'quotation' || paragraph.runs.some(run => run.role !== undefined) ||
            (paragraph.role === 'heading' && !numberedHeading.test(tokens.map(token =>
              token.kind === 'text' ? token.value : ' ').join('').trim())) ||
            tokens.some(token => token.kind === 'break' || (token.kind === 'text' && /[\r\n]/.test(token.value)));
        })) {
          throw new InputIssue('docx_editorial_reconstruction', 'Review Word headings, quotation styles and inline breaks before canonical preparation.');
        }
        extracted = result.text;
      } else {
        validateSubmission(source, this.#companies);
      }
      const featured = prepareMedia(source);
      if (extracted === undefined) {
        job = next(job, 'extracting');
        extracted = extract(source.article);
      }
      const extractedSha256 = sha256(extracted);
      job = next(job, 'editing');
      const { text, ...changes } = normalize(extracted);
      job = next(job, 'canonical_validating');
      const promotion = validateCanonical(text);
      if (promotion.image === 'featured' && !featured.output) {
        throw new InputIssue('cta_media_required', 'The CTA explicitly requests the featured image. Select an asset or correct the CTA.');
      }
      const name = source.jobId + '.txt';
      return this.#save({
        ...next(job, 'ready'), status: 'ready',
        canonical: { name, text, featured: featured.output },
        report: {
          contractVersion: '0.4.0',
          article: {
            sourceId: source.article.id, sourceName: source.article.name, sourceSha256: sha256(source.article.bytes),
            extractedSha256, outputName: name, outputSha256: sha256(text), ...changes,
          },
          featured: featured.report,
        },
        ingestion: { state: 'not_started' },
        publication: publication(source.plannedPublishAt, now),
      });
    } catch (error) {
      return this.#failure(job, error);
    }
  }

  #failure(job: Snapshot, error: unknown): Result {
    const inputIssue = error instanceof InputIssue || error instanceof OfflineRtfIssue;
    const status = inputIssue ? 'needs_attention' : 'failed';
    const reason = inputIssue ? { code: error.code, detail: error.message }
      : { code: 'preparation_failed', detail: 'A local preparation step failed. Resolve the failure before retrying.' };
    return this.#save({ ...next(job, status, reason.code), status, reason });
  }

  correct(source: Submission, expectedRevision: string, reason: string): Result {
    const current = this.#guard(source.jobId, expectedRevision, reason);
    const corrected = snapshot(source);
    const previous = this.#previous.get(source.jobId) ?? new Map<string, Result>();
    if (current.status !== 'needs_attention' || current.original.companyId !== source.companyId ||
        current.revision === corrected.revision || previous.has(corrected.revision)) {
      throw new Error('Correction requires a new revision of the same company job in needs_attention.');
    }
    previous.set(current.revision, current);
    this.#previous.set(source.jobId, previous);
    return this.#save({
      ...next({ ...corrected, history: current.history }, 'raw_validating', reason.trim()),
      status: 'raw_validating',
    });
  }

  retry(jobId: string, expectedRevision: string, reason: string): Result {
    const current = this.#guard(jobId, expectedRevision, reason);
    if (current.status !== 'failed') throw new Error('Retry requires a failed attempt.');
    return this.#save({ ...next(current, 'raw_validating', reason.trim()), status: 'raw_validating' });
  }

  cancel(jobId: string, expectedRevision: string, reason: string): Result {
    const current = this.#guard(jobId, expectedRevision, reason);
    if (current.status === 'cancelled' || current.status === 'ready') throw new Error('Preparation already reached a terminal state.');
    return this.#save({ ...next(current, 'cancelled', reason.trim()), status: 'cancelled' });
  }

  #guard(jobId: string, expectedRevision: string, reason: string) {
    const current = this.#job(jobId);
    if (current.status === 'extracting') throw new Error('DOCX extraction is in progress.');
    if (current.revision !== expectedRevision || !reason.trim()) throw new Error('Supply the current revision and an explicit reason.');
    return current;
  }

  #job(jobId: string) {
    const result = this.#jobs.get(jobId);
    if (!result) throw new Error('Unknown job ID.');
    return result;
  }

  #save(result: Result) {
    this.#jobs.set(result.original.jobId, result);
    return structuredClone(result);
  }
}
