import { validateStaffIntake, type StaffIntakeContext } from './staff-intake';
import { digest } from './editorial-transform';
import { boundedBody } from './trusted-ready-graph';
import type { RoutedDiscoverySource } from './routed-job-discovery';

export const articleJobsColumns = {
  company: 'Company', job: 'JobReference', article: 'ArticleFilename', featuredImage: 'FeaturedImageFilename',
  heading: 'CtaHeading', body: 'CtaBody', url: 'CtaUrl', buttonLabel: 'CtaButtonLabel',
  closingText: 'CtaClosingText', image: 'CtaImage', requestedLocal: 'RequestedLocal', language: 'Language',
} as const;

export class ArticleJobsCorrection extends Error {
  constructor(readonly field: string, message: string) {
    super(`ARTICLE_JOBS_CORRECTION (${field}): ${message}`);
  }
}

interface ArticleJobsPin {
  tenant: string;
  site: string;
  list: string;
  item: string;
  etag: string;
  columns: Record<keyof typeof articleJobsColumns, string>;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeRow(raw: string) {
  try {
    // Validate grammar once. Then inspect every raw key before projecting
    // any fields. JSON.parse on the key decodes equivalent escaped names.
    const row: unknown = JSON.parse(raw);
    const stack: (Set<string> | null)[] = [];
    for (const token of raw.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
      const spelling = token[0];
      if (spelling === '{' || spelling === '[') stack.push(spelling === '{' ? new Set() : null);
      else if (spelling === '}' || spelling === ']') stack.pop();
      else if (stack.at(-1) && /^\s*:/.test(raw.slice(token.index + spelling.length))) {
        const keys = stack.at(-1)!;
        const key: string = JSON.parse(spelling);
        if (keys.has(key)) throw new ArticleJobsCorrection('row', 'Remove duplicate metadata fields.');
        keys.add(key);
      }
    }
    if (!object(row) || !object(row.fields)) throw new ArticleJobsCorrection('row', 'Read an item with expanded fields.');
    return { id: row.id, etag: row.eTag, fields: row.fields };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ArticleJobsCorrection('row', 'The metadata response is not valid JSON.');
  }
}

/** The transport must be scoped to the verified tenant and honor AbortSignal. */
export async function readArticleJobsProposal(
  graph: Pick<RoutedDiscoverySource, 'tenant' | 'request'>,
  expectedSite: string,
  pin: ArticleJobsPin,
  context: StaffIntakeContext,
  assertCurrent: () => Promise<void>,
) {
  const { tenant, site, list, item, etag, columns } = structuredClone(pin);
  const trustedContext = structuredClone(context);
  const names = (Object.keys(articleJobsColumns) as (keyof typeof columns)[]).map(key => columns[key]);
  if (tenant !== graph.tenant || site !== expectedSite || ![site, list, item].every(id => /^[\w,-]+$/.test(id)) ||
      !validETag(etag) || names.some(name => typeof name !== 'string' || !/^[A-Za-z_][\w]*$/.test(name)) ||
      new Set(names.map(name => name.toLowerCase())).size !== names.length)
    throw new Error('ARTICLE_JOBS_CONFIGURATION_INVALID');
  const url = 'https://graph.microsoft.com/v1.0/sites/' + encodeURIComponent(site) +
    '/lists/' + encodeURIComponent(list) + '/items/' + encodeURIComponent(item) +
    '?$expand=fields($select=' + names.join(',') + ')';

  async function read() {
    await assertCurrent();
    const signal = AbortSignal.timeout(10_000);
    signal.throwIfAborted();
    const response = await graph.request(url, { method: 'GET', redirect: 'error', signal });
    if (!response.ok) throw new Error('ARTICLE_JOBS_HTTP_' + response.status);
    const bytes = await boundedBody(response, 64 * 1024);
    signal.throwIfAborted();
    await assertCurrent();
    const row = decodeRow(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (row.id !== item) throw new ArticleJobsCorrection('row', 'Read the list item assigned to this job.');
    if (!validETag(row.etag) || row.etag !== etag)
      throw new ArticleJobsCorrection('row', 'The list item revision changed or is missing. Verify the current revision.');
    const field = (key: keyof typeof columns, optional = false) => {
      const value = Object.hasOwn(row.fields, columns[key]) ? row.fields[columns[key]] : undefined;
      if (optional && (value === undefined || value === null || value === '')) return undefined;
      if (typeof value !== 'string') {
        const path = ['heading', 'body', 'url', 'buttonLabel', 'closingText', 'image'].includes(key) ? 'cta.' + key : key;
        throw new ArticleJobsCorrection(path, 'Supply a value in the configured text column.');
      }
      return value;
    };
    const proposal = {
      company: field('company'), job: field('job'), article: field('article'), featuredImage: field('featuredImage'),
      cta: { heading: field('heading'), body: field('body'), url: field('url'), buttonLabel: field('buttonLabel'),
        closingText: field('closingText'), image: field('image') },
      requestedLocal: field('requestedLocal', true), language: field('language', true),
    };
    const result = validateStaffIntake(proposal, trustedContext);
    if (result.status === 'needs_correction') {
      const [first] = result.corrections;
      throw new ArticleJobsCorrection(first.field, first.message);
    }
    return result;
  }

  const result = await read();
  return {
    ...result,
    metadataDigest: digest([tenant, site, list, item, etag, names, result.proposalDigest]),
    async assertMetadataCurrent() {
      if ((await read()).proposalDigest !== result.proposalDigest)
        throw new ArticleJobsCorrection('row', 'Editorial metadata changed. Revalidate the verified proposal.');
    },
  };
}

function validETag(value: unknown): value is string {
  return typeof value === 'string' && /^(?:W\/)?"[^"\u0000-\u001f\u007f]{1,254}"$/.test(value);
}

type CandidateRead = Awaited<ReturnType<import('./supervised-operator').OfflineStandingOperatorBinding['readCandidate']>>;

/** Compose at readCandidate after the existing verified file read. */
export async function applyArticleJobsMetadata(
  candidate: CandidateRead,
  graph: Pick<RoutedDiscoverySource, 'tenant' | 'request'>,
  pin: ArticleJobsPin,
  context: Omit<StaffIntakeContext, 'inventory'>,
  assertCurrent: () => Promise<void>,
): Promise<CandidateRead> {
  const { observed, setup } = candidate;
  const { article, media, companyId, jobId } = observed.submission;
  if (graph.tenant !== observed.location.tenant ||
      companyId !== context.company || jobId !== context.job)
    throw new ArticleJobsCorrection('row', 'The metadata selection must match the verified job.');
  const inventory = [article, ...media].map(file => {
    const identity = observed.originals.find(item => item.id === file.id);
    if (!identity) throw new ArticleJobsCorrection('inventory', 'Refresh the verified source inventory.');
    return { ...file, etag: identity.etag };
  });
  const result = await readArticleJobsProposal(graph, observed.location.site, pin, { ...context, inventory }, assertCurrent);
  const { plannedPublishAt: _previousDate, ...template } = setup;
  return {
    ...candidate,
    observed: { ...observed, submission: result.submission },
    setup: { ...template, evaluatedAt: context.now, language: result.language,
      inputs: { ...template.inputs, ...result.inputs } },
    metadata: { digest: result.metadataDigest, assertCurrent: result.assertMetadataCurrent },
  };
}
