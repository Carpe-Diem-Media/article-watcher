/** Pipeline A offline entry point. The Worker does not import this module. */
import { createHash } from 'node:crypto';
import { parseAdvertorial } from './article-content';
import { parsePromotionCtaLines, SourcePromotionError } from './promo-cta';
import { extractOfflineRtf, OfflineRtfIssue } from './offline-rtf';
import { extractOfflineDocx, type DocxExtraction } from './offline-docx';
import {
  buildTransformRequest, copyTransformInputs, digest, limits, proposeWithDeadline, TransformIssue, validateProposal, validateTransformMarkers,
  type Binding, type TransformInputs, type TransformOptions, type TransformReport,
} from './editorial-transform';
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

interface EditorialEvidence {
  attempts: { attempt: number; inputHash: string; outcome: string; reason?: Reason; report?: TransformReport }[];
  review?: Candidate & { binding: Binding; transformation: TransformReport };
  decision?: { binding: Binding; actor: string; reason: string; action: 'approve' | 'reject' };
}

interface Snapshot {
  original: Submission;
  revision: string;
  history: HistoryEvent[];
  editorial?: EditorialEvidence;
  extraction?: DocxExtraction & { sourceId: string; sourceName: string; sourceSha256: string };
}

type Result = Snapshot & (
  | { status: 'raw_received' | 'raw_validating' | 'extracting' | 'editing' | 'canonical_validating' | 'cancelled' }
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

/** Editorial source revision; intentionally independent of the durable intake digest. */
export function canonicalEditorialRevision(source: Submission): string {
  const media = source.media.map(file => JSON.stringify(fileIdentity(file))).sort();
  const choice = source.featured;
  return sha256(JSON.stringify([
    source.jobId, source.companyId, fileIdentity(source.article), media,
    choice && ('sourceId' in choice ? ['source', choice.sourceId] : ['waiver', choice.waiver]),
    source.plannedPublishAt,
  ]));
}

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
  const revision = canonicalEditorialRevision(original);
  return { original, revision, history: [{ state: 'raw_received', revision }] };
}

function next(job: Snapshot, state: State, reason?: string): Snapshot {
  const { original, revision, history, extraction, editorial } = job;
  return { original, revision, ...(extraction && { extraction }), ...(editorial && { editorial }), history: [...history, { state, revision, ...(reason ? { reason } : {}) }] };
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

export function evaluatePublication(plannedPublishAt: string | undefined, now: number): Candidate['publication'] {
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

  readonly #transformOptions?: TransformOptions;
  readonly #processing = new Set<string>();
  readonly #attemptInputs = new Map<string, { revision: string; inputs: TransformInputs }>();
  #attempt = 0;

  constructor(companyIds: Iterable<string>, options?: TransformOptions) {
    this.#companies = new Set(companyIds);
    if (options) {
      const deadline = options.deadlineMs ?? limits.deadlineMs;
      if (!Number.isSafeInteger(deadline) || deadline < 1 || deadline > limits.deadlineMs) {
        throw new Error('Supply a supported transform deadline.');
      }
      this.#transformOptions = { ...options, profiles: { ...options.profiles } };
    }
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
    this.#requireDeterministicEntry(job);
    if (/\.docx$/i.test(job.original.article.name)) throw new Error('Use prepareDocx for DOCX submissions.');
    return this.#finish(job, now);
  }

  async prepareDocx(jobId: string, now: number): Promise<Result> {
    let job = this.#start(jobId, now);
    this.#requireDeterministicEntry(job);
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

  async transform(jobId: string, now: number, inputs: TransformInputs = {}): Promise<Result> {
    const options = this.#transformOptions;
    if (!options) throw new Error('Configure the opt-in offline transformation adapter.');
    let job = this.#start(jobId, now);
    const source = job.original;
    this.#processing.add(jobId);
    const identity = { companyId: source.companyId, jobId, revision: job.revision, attempt: ++this.#attempt };
    const attempts = [...job.editorial?.attempts ?? []];
    let inputHash = digest(identity);
    try {
      const trusted = copyTransformInputs(inputs);
      const previous = this.#attemptInputs.get(jobId);
      inputHash = digest(trusted);
      if (previous?.revision === job.revision && digest(previous.inputs) !== inputHash) {
        throw new TransformIssue('authoritative_input_changed', 'Correct the source revision before changing authoritative inputs.');
      }
      this.#attemptInputs.set(jobId, { revision: job.revision, inputs: trusted });
      validateSubmission(source, this.#companies);
      prepareMedia(source);
      job = next(job, 'extracting');
      this.#jobs.set(jobId, { ...job, status: 'extracting' });
      if (/\.docx$/i.test(source.article.name)) {
        job.extraction = {
          ...await extractOfflineDocx(source.article.bytes),
          sourceId: source.article.id, sourceName: source.article.name, sourceSha256: sha256(source.article.bytes),
        };
        if (job.extraction.outcome !== 'complete') {
          const diagnostic = job.extraction.diagnostics[0];
          throw new InputIssue(diagnostic.code, diagnostic.detail);
        }
      }
      const docx = job.extraction?.outcome === 'complete' ? job.extraction : undefined;
      const extracted = docx?.text ?? extract(source.article);
      validateTransformMarkers(extracted, docx);
      const deterministic = this.#finish(job, now, extracted, false);
      if (deterministic.status === 'ready') {
        if (trusted.cta) {
          const approved = parsePromotionCtaLines(trusted.cta.lines);
          if (!trusted.cta.authority.trim() || digest(approved) !== digest(parseAdvertorial(deterministic.canonical.text).promotion)) {
            throw new InputIssue('cta_conflict', 'Resolve the conflict between source and approved CTA.');
          }
        }
        attempts.push({ attempt: identity.attempt, inputHash, outcome: 'deterministic_ready' });
        return this.#save({ ...deterministic, editorial: { attempts } });
      }
      if (deterministic.status !== 'needs_attention' ||
          !['malformed_article', 'docx_editorial_reconstruction', 'missing_structured_cta', 'ambiguous_text'].includes(deterministic.reason.code)) {
        if (deterministic.status !== 'needs_attention' && deterministic.status !== 'failed') throw new Error('Unexpected preparation state.');
        throw new TransformIssue(deterministic.reason.code, deterministic.reason.detail, deterministic.status === 'failed');
      }
      const context = buildTransformRequest(identity, sha256(source.article.bytes), sha256(extracted), extracted,
        docx, Object.hasOwn(options.profiles, source.companyId) ? options.profiles[source.companyId] : undefined, trusted);
      inputHash = digest(context);
      job = next(job, 'editing');
      this.#jobs.set(jobId, { ...job, status: 'editing' });
      const response = await proposeWithDeadline(options, context.request);
      job = next(job, 'canonical_validating');
      this.#jobs.set(jobId, { ...job, status: 'canonical_validating' });
      const proposal = validateProposal(response, context);
      const candidate = this.#candidate(job.original, now, extracted, proposal.text);
      if (digest(parseAdvertorial(candidate.canonical.text)) !== digest(proposal.expected)) {
        throw new InputIssue('canonical_round_trip', 'The canonical parser would reinterpret proposed copy.');
      }
      const binding: Binding = {
        ...identity, candidateHash: sha256(candidate.canonical.text),
        reportHash: digest({ preparation: candidate.report, transformation: proposal.report }),
      };
      const reason = { code: 'editorial_review_required', detail: 'Review the exact candidate and source changes.' };
      attempts.push({ attempt: identity.attempt, inputHash, outcome: reason.code, report: proposal.report });
      return this.#save({
        ...next(job, 'needs_attention', reason.code), status: 'needs_attention', reason,
        editorial: { attempts, review: { ...candidate, binding, transformation: proposal.report } },
      });
    } catch (error) {
      const failure = this.#failure(job, error, false);
      if (failure.status !== 'failed' && failure.status !== 'needs_attention') throw error;
      attempts.push({ attempt: identity.attempt, inputHash, outcome: failure.reason.code, reason: failure.reason });
      return this.#save({ ...failure, editorial: { attempts } });
    } finally {
      this.#processing.delete(jobId);
    }
  }

  approveTransform(binding: Binding, actor: string, reason: string): Result {
    return this.#decide(binding, actor, reason, 'approve');
  }

  rejectTransform(binding: Binding, actor: string, reason: string): Result {
    return this.#decide(binding, actor, reason, 'reject');
  }

  #decide(binding: Binding, actor: string, reason: string, action: 'approve' | 'reject'): Result {
    const current = this.#guard(binding.jobId, binding.revision, reason);
    const evidence = current.editorial;
    const review = evidence?.review;
    if (current.status !== 'needs_attention' || current.reason.code !== 'editorial_review_required' || !review ||
      Object.keys(binding).length !== Object.keys(review.binding).length ||
      !Object.entries(review.binding).every(([key, value]) => binding[key as keyof Binding] === value)) {
      throw new Error('Review requires the exact current artifact binding.');
    }
    const jobId = review.binding.jobId;
    this.#processing.add(jobId);
    try {
      if (!actor.trim() || this.#transformOptions?.authorize({ ...review.binding, actor, action }) !== true) {
        throw new Error('The editor is not authorized for this company and job.');
      }
      const { canonical, report, transformation, publication: publicationState, ingestion } = review;
      const source = current.original;
      const docx = current.extraction?.outcome === 'complete' ? current.extraction : undefined;
      const extracted = docx?.text ?? extract(source.article);
      const pinned = this.#attemptInputs.get(jobId);
      if (pinned?.revision !== current.revision) throw new Error('Authoritative inputs changed.');
      const context = buildTransformRequest(transformation.identity, sha256(source.article.bytes), sha256(extracted),
        extracted, docx, this.#transformOptions.profiles[source.companyId], pinned.inputs);
      const replay = validateProposal(JSON.stringify({
        version: 1, kind: 'proposal', diagnostics: transformation.diagnostics,
        blocks: transformation.changes.map(({ role, after, refs }) => ({ role, text: after, refs })),
      }), context);
      const check = this.#candidate(source, publicationState.evaluatedAtMs, extracted, replay.text);
      if (check.canonical.text !== canonical.text ||
          digest(check.report) !== digest(report) || digest(replay.report) !== digest(transformation) ||
          digest(parseAdvertorial(check.canonical.text)) !== digest(replay.expected) ||
          review.binding.candidateHash !== sha256(canonical.text) ||
          review.binding.reportHash !== digest({ preparation: report, transformation })) {
        throw new Error('The artifact failed deterministic approval checks.');
      }
      const editorial = { attempts: evidence.attempts, decision: { binding: { ...review.binding }, actor, reason: reason.trim(), action } };
      if (action === 'reject') {
        const rejection = { code: 'editorial_rejected', detail: 'Correct the source revision or cancel the job.' };
        return this.#save({ ...next(current, 'needs_attention', rejection.code), status: 'needs_attention', reason: rejection, editorial });
      }
      return this.#save({
        ...next(current, 'ready'), status: 'ready', canonical, report,
        publication: publicationState, ingestion, editorial,
      });
    } finally {
      this.#processing.delete(jobId);
    }
  }

  #requireDeterministicEntry(job: Snapshot) {
    if (this.#attemptInputs.get(job.original.jobId)?.revision === job.revision) {
      throw new Error('Retry the current revision through the editorial transformation entry point.');
    }
  }

  #start(jobId: string, now: number): Snapshot {
    const current = this.#job(jobId);
    if (this.#processing.has(jobId)) throw new Error('Preparation is in progress.');
    if (current.status !== 'raw_received' && current.status !== 'raw_validating') {
      throw new Error('Preparation requires newly received input or an explicit correction or retry.');
    }
    if (!Number.isFinite(now)) throw new Error('Supply a valid evaluation time in epoch milliseconds.');
    return current.status === 'raw_received' ? next(current, 'raw_validating') : current;
  }

  #finish(initial: Snapshot, now: number, suppliedText?: string, persist = true): Result {
    let job = initial;
    const source = job.original;
    try {
      let extracted = suppliedText;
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
      job = next(next(job, 'editing'), 'canonical_validating');
      const candidate = this.#candidate(source, now, extracted, undefined, featured);
      const ready: Result = { ...next(job, 'ready'), status: 'ready', ...candidate };
      return persist ? this.#save(ready) : ready;
    } catch (error) {
      return this.#failure(job, error, persist);
    }
  }

  #candidate(source: Submission, now: number, extracted: string, proposal?: string, featured = prepareMedia(source)): Candidate {
    const { text, ...changes } = normalize(proposal ?? extracted);
    const promotion = validateCanonical(text);
    if (promotion.image === 'featured' && !featured.output) {
      throw new InputIssue('cta_media_required', 'The CTA explicitly requests the featured image. Select an asset or correct the CTA.');
    }
    const name = source.jobId + '.txt';
    return {
      canonical: { name, text, featured: featured.output },
      report: {
        contractVersion: '0.4.0',
        article: {
          sourceId: source.article.id, sourceName: source.article.name, sourceSha256: sha256(source.article.bytes),
          extractedSha256: sha256(extracted), outputName: name, outputSha256: sha256(text), ...changes,
        },
        featured: featured.report,
      },
      ingestion: { state: 'not_started' },
      publication: evaluatePublication(source.plannedPublishAt, now),
    };
  }

  #failure(job: Snapshot, error: unknown, persist = true): Result {
    const issue = error instanceof SourcePromotionError ? new InputIssue('invalid_cta', error.message)
      : error instanceof InputIssue || error instanceof OfflineRtfIssue || error instanceof TransformIssue ? error : undefined;
    const status = issue && !(issue instanceof TransformIssue && issue.failed) ? 'needs_attention' : 'failed';
    const reason = issue ? { code: issue.code, detail: issue.message }
      : { code: 'preparation_failed', detail: 'A local preparation step failed. Resolve the failure before retrying.' };
    const result: Result = { ...next(job, status, reason.code), status, reason };
    return persist ? this.#save(result) : result;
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
    const cancelled = next(current, 'cancelled', reason.trim());
    if (cancelled.editorial) {
      const { attempts, decision } = cancelled.editorial;
      cancelled.editorial = { attempts, ...(decision && { decision }) };
    }
    return this.#save({ ...cancelled, status: 'cancelled' });
  }

  #guard(jobId: string, expectedRevision: string, reason: string) {
    const current = this.#job(jobId);
    if (this.#processing.has(jobId)) throw new Error('Editorial processing is in progress.');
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
