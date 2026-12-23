/** Offline editorial intake. No Worker or protected production entry point selects this profile. */
import { advertorialLine } from './article-content';
import { isDeepStrictEqual } from 'node:util';
import { canonicalEditorialRevision, extractEditorialText, prepareMedia, type Submission } from './editorial-preparation';
import { isSupportedArticleFile } from './pipeline-utils';
import { isClientInstructions, type SourceFile } from './editorial-source-revision';
import { isEditorialInputLine } from './editorial-transform';
import { extractOfflineDocx } from './offline-docx';
import { categoryRegistry, uniqueIndex, type Category } from './routing/category-registry';
import { isolatedSponsor, parseCategory, parseSite, type RoutingSite } from './routing/policy';
import { verifyTaxonomy, type TaxonomyReader, type AuthorizeTaxonomyRead } from './routing/taxonomy';

export interface EditorialFolderAuthority {
  reference: string;
  machineActor: string;
  company: string;
  site: RoutingSite;
  drive: string;
  parentId: string;
  folders: { id: string; categoryKey: string }[];
  categories: Category[];
}

export interface EditorialFolderObservation {
  drive: string;
  parentId: string;
  folderId: string;
  job: string;
  revision: string;
}

/** The trusted reader returns null on withdrawal, expiry, or loss of access. */
export async function resolveEditorialFolder(
  read: () => Promise<{ authority: EditorialFolderAuthority; observed: EditorialFolderObservation } | null>,
  taxonomy: TaxonomyReader, authorize: AuthorizeTaxonomyRead,
) {
  const initial = structuredClone(await read());
  if (!initial) throw new Error('Editorial folder not authorized');
  const { authority, observed } = initial;
  const { reference, machineActor, company, drive, parentId } = authority;
  const site = parseSite(authority.site);
  const terms = categoryRegistry(authority.categories.map(parseCategory));
  const folder = uniqueIndex(authority.folders, item => item.id).get(observed.folderId);
  const child = folder && terms.get(folder.categoryKey);
  const parent = child?.parentKey && terms.get(child.parentKey);
  if (company === isolatedSponsor || !child || child.eligibility !== 'assignment' || !parent || parent.eligibility !== 'hierarchy' ||
      ![reference, machineActor, company, drive, parentId, observed.folderId, observed.job].every(isEditorialInputLine) ||
      !/^[a-f0-9]{64}$/.test(observed.revision) || observed.drive !== drive || observed.parentId !== parentId ||
      observed.folderId === parentId || site.environment !== 'offline' || !new URL(site.origin).hostname.endsWith('.test'))
    throw new Error('Unapproved editorial category folder');
  const pin = { profile: 'editorial-folder-v1' as const, reference, machineActor, company, site, observed, child, parent };
  async function assertCurrent(expected: typeof pin) {
    if (!isDeepStrictEqual(pin, expected)) throw new Error('Editorial route pin changed');
    if (!isDeepStrictEqual(initial, await read())) throw new Error('Editorial folder authority changed');
    const result = await verifyTaxonomy({ site, categories: [pin.parent, pin.child] }, taxonomy, authorize);
    if (result.kind !== 'verified') throw new Error(result.code);
    if (!isDeepStrictEqual(initial, await read())) throw new Error('Editorial folder authority changed');
  }
  await assertCurrent(pin);
  return { pin: structuredClone(pin), assertCurrent };
}

export type EditorialRoute = Awaited<ReturnType<typeof resolveEditorialFolder>>;

export type EditorialFile = SourceFile & { drive: string; parentId: string; etag: string };

/** One isolated package, with the category selected by its registered parent folder. */
export function editorialSubmission(pin: EditorialRoute['pin'], files: readonly EditorialFile[]) {
  const article = files.find(item => isSupportedArticleFile(item.name) && !isClientInstructions(item.name));
  const image = files.find(item => /\.(jpe?g|png|webp)$/i.test(item.name));
  if (files.length !== 2 || !article || !image || files.some(file =>
      file.drive !== pin.observed.drive || file.parentId !== pin.observed.folderId || !file.etag.trim()))
    throw new Error('Expected one article and one image in the selected editorial folder');
  const source: Submission = { companyId: pin.company, jobId: pin.observed.job, article, media: [image],
    featured: { sourceId: image.id } };
  return { source, etags: Object.fromEntries(files.map(file => [file.id, file.etag])) };
}

export async function prepareEditorialCopy(source: Submission, pin: EditorialRoute['pin']) {
  if (source.media.length !== 1 || !source.featured || !('sourceId' in source.featured) ||
      source.featured.sourceId !== source.media[0].id || source.plannedPublishAt !== undefined ||
      source.instructions || canonicalEditorialRevision(source) !== pin.observed.revision)
    throw new Error('Editorial source or featured image does not match the selected package');
  const featured = prepareMedia(source);
  if (!featured.output || !('sourceId' in featured.report)) throw new Error('Editorial image required');
  let text: string;
  if (/\.docx$/i.test(source.article.name)) {
    const extraction = await extractOfflineDocx(source.article.bytes);
    if (extraction.outcome !== 'complete') throw new Error('Incomplete editorial DOCX');
    text = extraction.text;
  } else {
    text = extractEditorialText(source.article);
  }
  const lines = text.split(/\r\n?|\n/).filter(line => line.length);
  if (!lines.length || text.length > 100_000 || lines.some(line => !isEditorialInputLine(line) ||
      /^(?:\*\*)?(?:\d+\s*[–-]\s*Oproep tot aksie\b|CTA\b)/i.test(advertorialLine(line))))
    throw new Error('Unsafe or promotional editorial source');
  return { text, featured: featured.output, report: { route: pin, image: featured.report, paragraphs: lines.length } };
}
