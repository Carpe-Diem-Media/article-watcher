/**
 * Article Watcher v0.4.0: resumable SharePoint → WP draft → image → Teams → archive pipeline.
 * All side effects are sequenced behind durable D1 checkpoints and a single-owner lease.
 * This module has no publishing/scheduling capabilities.
 */
import {
  graphNextLink, imagePairing, isOldEnoughForScan, isSupportedArticleFile,
  isValidJobFileIdentity, validateImage, MAX_IMAGE_BYTES,
  type GraphFile,
} from './pipeline-utils';
import type { Env, ClientConfig, FormattedArticle, ScanOptions, ScanSummary } from './index';
import { buildArticleHtml, editorialParagraphHtml, parseAdvertorial } from './article-content';
import type { EditorialRoute } from './editorial-folder';
import { SourcePromotionError, type PromotionSpec } from './promo-cta';

const ROOT_FOLDER_ID = '01LCOY4GWJN6DHJ2ZZWJG32E6AOSE2LG2B';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const MAX_PAGES = 5;
const MAX_ATTEMPTS = 5;
// Longer than the 15-minute scheduled invocation ceiling; avoids reclaiming an active job.
const LEASE_MS = 20 * 60_000;
const RETRY_MS = 5 * 60_000;

export interface ArticleJob {
  file_id: string;
  source_etag: string;
  source_name: string;
  client_slug: string;
  ready_folder_id: string;
  archive_folder_id: string;
  source_created_at: string;
  status: 'claimed'|'draft_created'|'media_complete'|'notification_sending'|'notification_unknown'|'notification_sent'|'archive_pending'|'archive_partial'|'archived'|'needs_attention';
  wp_post_id: number | null;
  article_title: string | null;
  article_excerpt: string | null;
  suggested_publish_iso: string | null;
  editorial_status: string | null;
  image_file_id: string | null;
  image_etag: string | null;
  image_name: string | null;
  wp_attachment_id: number | null;
  media_status: 'pending'|'attached'|'missing'|'needs_attention';
  promo_status: 'pending'|'written'|'not_provided'|'needs_attention';
  notification_status: 'pending'|'sending'|'sent'|'unknown';
  source_move_status: 'pending'|'moved';
  image_move_status: 'not_required'|'pending'|'moved';
  lease_until: string | null;
  attempts: number;
  retry_after: string | null;
  last_error: string | null;
}

export interface PipelineDependencies {
  graphToken(env: Env): Promise<string>;
  extract(token: string, driveId: string, fileId: string, name: string): Promise<string>;
  format(env: Env, client: ClientConfig, name: string, content: string): Promise<FormattedArticle>;
  createDraft(client: ClientConfig, article: FormattedArticle, fileId: string, etag: string): Promise<number>;
  attachImage(client: ClientConfig, postId: number, imageId: string, imageETag: string,
    imageName: string, bytes: Uint8Array): Promise<number>;
  /** Idempotent ACF writer: must reject non-draft, changed source, or editor-owned fields. */
  writePromotion(client: ClientConfig, postId: number, fileId: string, etag: string,
    promotion: PromotionSpec, attachmentId: number | null): Promise<void>;
  notify(env: Env, client: ClientConfig, fileName: string, postId: number,
    article: FormattedArticle, mediaMessage: string, promoMessage: string): Promise<void>;
}

const nowIso = () => new Date().toISOString();
const isoIn = (millis: number) => new Date(Date.now() + millis).toISOString();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const graphUrl = (drive: string, item: string, tail = '') =>
  `${GRAPH}/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(item)}${tail}`;

async function graphJson<T>(url: string, token: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { ...options, headers: { ...auth(token), ...(options.headers || {}) } });
  if (!res.ok) throw new Error(`Microsoft Graph ${res.status} ${res.statusText} at ${new URL(url).pathname}`);
  return res.json() as Promise<T>;
}

async function graphChildren(url: string, token: string): Promise<GraphFile[]> {
  const files: GraphFile[] = [];
  let next: string | undefined = url;
  for (let page = 0; next && page < MAX_PAGES; page++) {
    const body: { value?: GraphFile[]; '@odata.nextLink'?: string } = await graphJson(next, token);
    files.push(...(body.value ?? []));
    next = body['@odata.nextLink'] ? graphNextLink(body['@odata.nextLink']) : undefined;
  }
  if (next) throw new Error('Graph folder listing exceeded pagination safety limit');
  return files;
}

/** A signed SharePoint preauthenticated download redirect is handled by fetch automatically. */
async function graphBytes(token: string, driveId: string, fileId: string, maxBytes: number): Promise<Uint8Array> {
  const res = await fetch(graphUrl(driveId, fileId, '/content'), { headers: auth(token) });
  if (!res.ok) throw new Error(`Image download failed: HTTP ${res.status}`);
  const length = Number(res.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) { await res.body?.cancel(); throw new Error('Image exceeds maximum permitted size'); }
  // Bounded streaming avoids allocating an unexpectedly large image body.
  if (!res.body) throw new Error('Image download had no response body');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel(); throw new Error('Image exceeds maximum permitted size'); }
    chunks.push(value);
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}

async function sqlJob(env: Env, fileId: string): Promise<ArticleJob | null> {
  return env.watcher_state.prepare('SELECT * FROM article_jobs WHERE file_id = ?')
    .bind(fileId).first<ArticleJob>();
}
async function updateJob(env: Env, fileId: string, fields: Partial<ArticleJob>): Promise<void> {
  const names = Object.keys(fields).filter(k => k !== 'file_id' && k !== 'updated_at');
  if (!names.length) return;
  // Keys originate solely from our typed server-side state machine, not from source files.
  const allowed = new Set([
    'status','wp_post_id','article_title','article_excerpt','suggested_publish_iso','editorial_status',
    'image_file_id','image_etag','image_name','wp_attachment_id','media_status','promo_status','notification_status',
    'source_move_status','image_move_status','lease_until','retry_after','last_error',
  ]);
  if (!names.every(n => allowed.has(n))) throw new Error('Unapproved article_jobs column update');
  const pairs = names.map(k => `${k} = ?`).join(', ');
  const params = names.map(n => fields[n as keyof ArticleJob] ?? null);
  await env.watcher_state.prepare(`UPDATE article_jobs SET ${pairs}, updated_at = ? WHERE file_id = ?`)
    .bind(...params, nowIso(), fileId).run();
}

async function acquireJob(env: Env, fileId: string, etag: string): Promise<ArticleJob | null> {
  const timestamp = nowIso();
  const result = await env.watcher_state.prepare(`
    UPDATE article_jobs
    SET lease_until = ?, attempts = attempts + 1, retry_after = NULL, updated_at = ?
    WHERE file_id = ? AND source_etag = ? AND status NOT IN ('archived','needs_attention','notification_unknown')
      AND (lease_until IS NULL OR lease_until < ?)
      AND (retry_after IS NULL OR retry_after <= ?)
      AND attempts < ?
    RETURNING *
  `).bind(isoIn(LEASE_MS), timestamp, fileId, etag, timestamp, timestamp, MAX_ATTEMPTS).first<ArticleJob>();
  return result ?? null;
}

async function insertJob(env: Env, client: string, item: GraphFile, readyId: string,
  archiveId: string, image: GraphFile | null): Promise<void> {
  const timestamp = nowIso();
  await env.watcher_state.prepare(`
    INSERT OR IGNORE INTO article_jobs
      (file_id, source_etag, source_name, client_slug, ready_folder_id, archive_folder_id,
       source_created_at, image_file_id, image_etag, image_name, image_move_status,
       created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(item.id, item.eTag!, item.name, client, readyId, archiveId, item.createdDateTime!,
    image?.id ?? null, image?.eTag ?? null, image?.name ?? null,
    image ? 'pending' : 'not_required', timestamp, timestamp).run();
}

async function recordFailure(env: Env, job: ArticleJob, err: unknown): Promise<void> {
  const message = String(err).slice(0, 450);
  const changes: Partial<ArticleJob> = {
    last_error: message,
    retry_after: isoIn(RETRY_MS),
    lease_until: null,
  };
  if (job.attempts >= MAX_ATTEMPTS) {
    changes.status = 'needs_attention';
    changes.retry_after = null;
  }
  await updateJob(env, job.file_id, changes);
}

function asFormatted(job: ArticleJob): FormattedArticle {
  if (!job.article_title || !job.article_excerpt || !job.suggested_publish_iso || !job.editorial_status)
    throw new Error('Saved article notification metadata is incomplete; human reconciliation required');
  return {
    title: job.article_title, excerpt: job.article_excerpt,
    suggested_publish_iso: job.suggested_publish_iso,
    editorial_status: job.editorial_status as FormattedArticle['editorial_status'],
    content_html: '', // Notifications never require or store the full article body in D1.
    focus_keyword: '',
  };
}

/** Move exactly one item; reconcile a previous successful move before retrying. */
async function moveAndVerify(token: string, driveId: string, fileId: string,
  sourceFolder: string, archiveFolder: string, expectedETag: string): Promise<void> {
  const lookup = () => graphJson<GraphFile>(graphUrl(driveId, fileId,
    '?$select=id,name,eTag,parentReference'), token);
  const before = await lookup();
  if (before.parentReference?.id === archiveFolder) return; // HTTP timed out after prior successful move.
  if (before.parentReference?.id !== sourceFolder)
    throw new Error('Source item is neither in the approved ready folder nor in archive; manual reconciliation required');
  if (before.eTag !== expectedETag) throw new Error('SharePoint source changed since claiming; move refused');
  try {
    await graphJson<GraphFile>(graphUrl(driveId, fileId), token, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': expectedETag },
      body: JSON.stringify({ parentReference: { id: archiveFolder } }),
    });
  } catch (error) {
    // A lost response is not necessarily a failed move. Verify location before reporting failure.
    const afterFailure = await lookup().catch(() => null);
    if (afterFailure?.parentReference?.id !== archiveFolder) throw error;
  }
  const after = await lookup();
  if (after.parentReference?.id !== archiveFolder) throw new Error('Graph did not confirm destination folder');
}

// Graph item IDs and prepared business-job keys must never share a claim namespace.
const preparedPrefix = 'package:';
export const validJobSegment = (value: string) => /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value);

export function preparedArticleKey(company: string, jobId: string): string {
  if (!validJobSegment(company) || !validJobSegment(jobId)) throw new Error('Invalid company or job identity');
  return preparedPrefix + company + ':' + jobId;
}

export interface PreparedImport {
  key: string;
  digest: string;
  article: { name: string; text: string };
  image?: { name: string; bytes: Uint8Array };
  featuredImageWaived?: boolean;
  editorial?: EditorialRoute;
  wordpressOnly?: boolean;
  readyFolder: string;
  archiveFolder: string;
  requestedDate: string | null;
  /** Return null only after an authoritative lookup confirms no draft exists. */
  findDraft(): Promise<number | null>;
  verifyDraft(job: ArticleJob): Promise<void>;
  archive(): Promise<void>;
}

export async function importPreparedArticle(env: Env, client: ClientConfig, prepared: PreparedImport,
  deps: PipelineDependencies) {
  if (prepared.key !== preparedArticleKey(client.company_slug, prepared.key.split(':').at(-1) ?? ''))
    throw new Error('Prepared import requires a company-scoped package key');
  if (prepared.editorial) {
    const { pin } = prepared.editorial;
    if (pin.profile !== 'editorial-folder-v1' || pin.site.environment !== 'offline' ||
        prepared.key !== preparedArticleKey(pin.company, pin.observed.job) ||
        pin.site.origin !== client.wp_site_url || pin.site.endpoint !== client.novamira_mcp_url ||
        pin.child.termId !== client.default_category_id || !prepared.image || prepared.featuredImageWaived ||
        prepared.wordpressOnly || prepared.requestedDate !== null || !prepared.article.text.trim())
      throw new Error('Editorial import does not match the selected folder');
    await prepared.editorial.assertCurrent(pin);
  } else {
    const parsed = parseAdvertorial(prepared.article.text);
    if (parsed.promotion.kind !== 'structured') throw new Error('An approved structured CTA is required');
    if (parsed.promotion.value.image === 'featured' && !prepared.image) throw new Error('CTA requires featured media');
  }
  if (prepared.image) validateImage(prepared.image.bytes, prepared.image.name);
  const source = { id: prepared.key, eTag: prepared.digest, name: prepared.article.name, createdDateTime: nowIso() };
  const image = prepared.image && { id: prepared.key + ':featured', eTag: prepared.digest, name: prepared.image.name };
  await insertJob(env, client.company_slug, source, prepared.readyFolder, prepared.archiveFolder, image ?? null);
  const existing = await sqlJob(env, source.id);
  if (!existing || existing.source_etag !== source.eTag || existing.client_slug !== client.company_slug)
    throw new Error('Prepared revision conflicts with the existing ingestion claim');
  const job = await acquireJob(env, source.id, source.eTag);
  if (!job) return existing;
  try {
    await processClaimedJob(env, client, '', job, deps, prepared);
  } catch (error) {
    if (prepared.wordpressOnly) {
      await updateJob(env, source.id, { status: 'needs_attention', retry_after: null,
        last_error: String(error).slice(0, 450) });
    } else {
      await recordFailure(env, (await sqlJob(env, source.id)) ?? job, error);
    }
    throw error;
  } finally {
    await updateJob(env, source.id, { lease_until: null });
  }
  return (await sqlJob(env, source.id))!;
}

/** Resumes from durable checkpoints; never recreates a known WP draft after later failures. */
async function processClaimedJob(env: Env, client: ClientConfig, token: string,
  current: ArticleJob, deps: PipelineDependencies, prepared?: PreparedImport): Promise<{ postId: number; status: string }> {
  let job = current;
  const id = job.file_id;
  const checkpoint = async (fields: Partial<ArticleJob>) => {
    await updateJob(env, id, fields);
    const saved = await sqlJob(env, id);
    if (!saved) throw new Error('D1 job vanished during checkpoint');
    job = saved;
  };
  let sourceText: string | undefined;
  if (!job.wp_post_id) {
    let formatted: FormattedArticle;
    if (prepared?.editorial) {
      // Use a provisional title and excerpt without consuming or rewriting any original paragraph.
      const [title, excerpt = title] = prepared.article.text.split(/\r\n?|\n/).filter(Boolean);
      formatted = { title, excerpt, content_html: editorialParagraphHtml(prepared.article.text),
        focus_keyword: '', suggested_publish_iso: 'No approved publication date', editorial_status: 'editorial_draft' };
    } else if (prepared) {
      sourceText = prepared.article.text;
      const parsed = parseAdvertorial(sourceText);
      formatted = {
        title: parsed.headline, excerpt: parsed.summary, content_html: buildArticleHtml(parsed),
        focus_keyword: parsed.seoKeywords[0] ?? parsed.headline,
        suggested_publish_iso: prepared.requestedDate ?? 'No approved publication date',
        editorial_status: 'approved_canonical',
      };
    } else {
      // If a previous create succeeded but D1 was unavailable, createDraft is idempotent via WP source metadata.
      const source = await graphJson<GraphFile>(graphUrl(env.DRIVE_ID, id, '?$select=id,eTag,parentReference'), token);
      if (source.eTag !== job.source_etag || source.parentReference?.id !== job.ready_folder_id) {
        await checkpoint({ status: 'needs_attention', last_error: 'Source changed/moved before drafting' });
        return { postId: 0, status: 'needs_attention' };
      }
      sourceText = await deps.extract(token, env.DRIVE_ID, id, job.source_name);
      if (!sourceText.trim()) throw new Error('No extracted article content');
      try {
        formatted = await deps.format(env, client, job.source_name, sourceText);
      } catch (error) {
        if (error instanceof SourcePromotionError) {
          // Invalid advertiser fields are a stable editorial problem, not an AI retry.
          await checkpoint({status:'needs_attention',promo_status:'needs_attention',
            last_error:`CTA source rejected: ${error.message.slice(0,260)}`});
          return {postId:0,status:'needs_attention'};
        }
        throw error;
      }
    }
    const found = prepared ? await prepared.findDraft() : null;
    await prepared?.editorial?.assertCurrent(prepared.editorial.pin);
    const postId = found ?? await deps.createDraft(client, formatted, id, job.source_etag);
    if (!Number.isSafeInteger(postId) || postId <= 0) throw new Error('Invalid WordPress post ID');
    await checkpoint({ wp_post_id: postId, article_title: formatted.title,
      article_excerpt: formatted.excerpt, suggested_publish_iso: formatted.suggested_publish_iso,
      editorial_status: formatted.editorial_status, status: 'draft_created' });
  }
  if (job.media_status === 'pending') {
    if (!job.image_file_id) {
      await checkpoint({ media_status: 'missing', status: 'media_complete' });
    } else {
      try {
        let bytes = prepared?.image?.bytes;
        if (!bytes) {
          const image = await graphJson<GraphFile>(graphUrl(env.DRIVE_ID, job.image_file_id,
            '?$select=id,name,eTag,size,parentReference,file'), token);
          if (image.parentReference?.id !== job.ready_folder_id || image.eTag !== job.image_etag)
            throw new Error('Featured image changed or moved before attachment');
          if (image.size !== undefined && image.size > MAX_IMAGE_BYTES)
            throw new Error('Featured image exceeds 3 MiB');
          bytes = await graphBytes(token, env.DRIVE_ID, job.image_file_id, MAX_IMAGE_BYTES);
          validateImage(bytes, job.image_name!, image.size);
        }
        await prepared?.editorial?.assertCurrent(prepared.editorial.pin);
        const attachmentId = await deps.attachImage(client, job.wp_post_id!, job.image_file_id,
          job.image_etag!, job.image_name!, bytes);
        if (!Number.isSafeInteger(attachmentId) || attachmentId <= 0)
          throw new Error('Invalid WordPress media attachment ID');
        await checkpoint({ wp_attachment_id: attachmentId, media_status: 'attached', status: 'media_complete' });
      } catch (error) {
        // Notify the editor about the draft/image problem, but never archive a failed asset.
        await checkpoint({ media_status: 'needs_attention', status: 'media_complete',
          last_error: `Featured image requires manual attention: ${String(error).slice(0, 280)}` });
      }
    }
  }
  if (prepared?.wordpressOnly) {
    if (job.media_status === 'needs_attention') await checkpoint({ status: 'needs_attention' });
    return { postId: job.wp_post_id!, status: job.status };
  }
  // CTA fields are a separate checkpoint after featured media (for CTA beeld: featured).
  // Re-read only on retry; never call Workers AI a second time. No new file is required.
  if (prepared?.editorial && job.promo_status === 'pending') {
    await checkpoint({ promo_status: 'not_provided' });
  } else if (job.promo_status === 'pending') {
    if (!prepared) {
      const source = await graphJson<GraphFile>(graphUrl(env.DRIVE_ID, id,
        '?$select=id,eTag,parentReference'), token);
      if (source.eTag !== job.source_etag || source.parentReference?.id !== job.ready_folder_id) {
        await checkpoint({status:'needs_attention',promo_status:'needs_attention',
          last_error:'Source changed or moved before promotional ACF write'});
        return {postId:job.wp_post_id!,status:'needs_attention'};
      }
    }
    sourceText ??= prepared?.article.text ?? await deps.extract(token, env.DRIVE_ID, id, job.source_name);
    let promotion: ReturnType<typeof parseAdvertorial>['promotion'];
    try {
      promotion = parseAdvertorial(sourceText).promotion;
    } catch (error) {
      if (error instanceof SourcePromotionError) {
        await checkpoint({status:'needs_attention',promo_status:'needs_attention',
          last_error:`CTA source rejected: ${error.message.slice(0,260)}`});
        return {postId:job.wp_post_id!,status:'needs_attention'};
      }
      throw error;
    }
    if (promotion.kind === 'unstructured') {
      // Older documents retain original ending and ACF mode=off. Do not invent offers.
      await checkpoint({promo_status:'not_provided'});
    } else {
      await deps.writePromotion(client, job.wp_post_id!, id, job.source_etag,
        promotion.value, job.wp_attachment_id);
      await checkpoint({promo_status:'written'});
    }
  }
  if (job.promo_status === 'needs_attention') {
    await checkpoint({status:'needs_attention'});
    return {postId:job.wp_post_id!,status:'needs_attention'};
  }
  if (prepared) {
    const incomplete = prepared.editorial
      ? job.media_status !== 'attached' || !job.wp_attachment_id || job.promo_status !== 'not_provided'
      : job.media_status === 'needs_attention' || job.promo_status !== 'written';
    if (incomplete) {
      await checkpoint({ status: 'needs_attention' });
      return { postId: job.wp_post_id!, status: 'needs_attention' };
    }
    if (job.notification_status === 'pending' || (prepared.editorial && job.notification_status === 'sent'))
      await prepared.verifyDraft(job);
  }
  // Notification send has no provider idempotency key. Don't automatically resend unknown outcomes.
  if (job.notification_status === 'sending' || job.notification_status === 'unknown') {
    await checkpoint({ notification_status: 'unknown', status: 'notification_unknown',
      last_error: 'Teams result ambiguous; check channel and reconcile manually before resending' });
    return { postId: job.wp_post_id!, status: 'notification_unknown' };
  }
  if (job.notification_status === 'pending') {
    if (!env.TEAMS_WEBHOOK_URL) throw new Error('Teams webhook is not configured');
    await prepared?.editorial?.assertCurrent(prepared.editorial.pin);
    await checkpoint({ notification_status: 'sending', status: 'notification_sending' });
    const mediaMessage = job.media_status === 'missing'
      ? (prepared?.featuredImageWaived ? 'Featured image waived by editorial approval'
        : 'Featured image missing — editor must add before publication')
      : job.media_status === 'needs_attention'
        ? 'Featured image failed — editor intervention required; source not archived'
        : 'Featured image attached to draft';
    try {
      const promoMessage = job.promo_status === 'written'
        ? 'Post-local ACF promotional CTA populated automatically; preview-only renderer still gated'
        : 'No structured promotion supplied; ACF promotional mode remains off and editor review required';
      await deps.notify(env, client, job.source_name, job.wp_post_id!, asFormatted(job), mediaMessage, promoMessage);
    } catch (error) {
      await checkpoint({ notification_status: 'unknown', status: 'notification_unknown',
        last_error: `Teams delivery not confirmed: ${String(error).slice(0, 230)}` });
      return { postId: job.wp_post_id!, status: 'notification_unknown' };
    }
    await checkpoint({ notification_status: 'sent', status: 'notification_sent' });
  }
  // Preserve legacy processed_files read path, but only after Teams success.
  const commit = await env.watcher_state.prepare(`
    INSERT INTO processed_files (file_id, etag, status, wp_post_id, processed_at)
    VALUES (?, ?, 'draft_created', ?, ?)
    ON CONFLICT(file_id) DO UPDATE SET
      status = excluded.status, wp_post_id = excluded.wp_post_id, processed_at = excluded.processed_at
    WHERE processed_files.etag = excluded.etag
  `).bind(id, job.source_etag, job.wp_post_id, nowIso()).run();
  if (!commit.meta?.changes) throw new Error('Existing processed file eTag mismatch; archive refused');
  if (job.media_status === 'needs_attention') {
    await checkpoint({status:'needs_attention'});
    return {postId:job.wp_post_id!,status:'needs_attention'};
  }
  await checkpoint({ status: 'archive_pending' });
  if (prepared) {
    await prepared.editorial?.assertCurrent(prepared.editorial.pin);
    await prepared.archive();
    await checkpoint({ status: 'archived', source_move_status: 'moved',
      image_move_status: prepared.image ? 'moved' : 'not_required', last_error: null, retry_after: null });
    return { postId: job.wp_post_id!, status: job.status };
  }
  // Archive image first. If document move then failed, resume using its stable Graph ID.
  if (job.image_file_id && job.image_move_status === 'pending') {
    await moveAndVerify(token, env.DRIVE_ID, job.image_file_id, job.ready_folder_id,
      job.archive_folder_id, job.image_etag!);
    await checkpoint({ image_move_status: 'moved', status: 'archive_partial' });
  }
  if (job.source_move_status === 'pending') {
    await moveAndVerify(token, env.DRIVE_ID, job.file_id, job.ready_folder_id,
      job.archive_folder_id, job.source_etag);
    await checkpoint({ source_move_status: 'moved' });
  }
  if (job.source_move_status === 'moved' &&
      (job.image_move_status === 'moved' || job.image_move_status === 'not_required')) {
    await checkpoint({ status: 'archived', last_error: null, retry_after: null });
  }
  return { postId: job.wp_post_id!, status: job.status };
}

export async function runArticlePipeline(env: Env, options: {companySlug?: string; createdAfterUtc?: string; maxFiles?: number},
  deps: PipelineDependencies): Promise<ScanSummary> {
  const started = Date.now();
  const token = await deps.graphToken(env);
  const records: Array<Record<string, unknown>> = [];
  const debug: Array<Record<string, unknown>> = [];
  const skipped: Array<{file: string; reason: string}> = [];
  const skipReasons: Record<string, number> = {};
  let discoveredCount = 0, attemptedCount = 0, processedCount = 0;
  const recordSkip = (file: string, reason: string) => {
    skipReasons[reason] = (skipReasons[reason] || 0) + 1;
    if (skipped.length < 20) skipped.push({file, reason});
  };
  const maxFiles = options.maxFiles ?? 1;
  let targetFolders = 0;
  let folders: GraphFile[];
  try {
    folders = await graphChildren(graphUrl(env.DRIVE_ID, ROOT_FOLDER_ID,
      '/children?$select=id,name,folder&$top=200'), token);
  } catch (err) {
    return {ok:false,status:'failed',elapsedMs:Date.now()-started,discoveredCount:0,
      attemptedCount:0,processedCount:0,skippedCount:0,skipReasons:{},skipped:[],
      failedCount:1,debug:[],results:[{step:'list_clients',error:String(err)}]};
  }
  for (const folder of folders) {
    if (!('folder' in folder)) continue;
    const slug = folder.name.toLowerCase();
    if (options.companySlug && slug !== options.companySlug) continue;
    targetFolders++;
    const client = await env.watcher_state.prepare('SELECT * FROM clients WHERE company_slug = ?')
      .bind(slug).first<ClientConfig>();
    if (!client || !Number.isSafeInteger(client.default_category_id) || client.default_category_id <= 1) {
      records.push({company:slug,error:'Missing client or approved WordPress category configuration'});
      continue;
    }
    let archiveFolder: GraphFile;
    let readyFolder: GraphFile;
    let siblings: GraphFile[];
    try {
      [archiveFolder, readyFolder] = await Promise.all([
        graphJson<GraphFile>(graphUrl(env.DRIVE_ID, folder.id, ':/02-drafts-created'), token),
        graphJson<GraphFile>(graphUrl(env.DRIVE_ID, folder.id, ':/01-ready-for-wp'), token),
      ]);
      if (!archiveFolder.id || !readyFolder.id) throw new Error('Ready/archive folder IDs missing');
      siblings = await graphChildren(graphUrl(env.DRIVE_ID, readyFolder.id,
        '/children?$select=id,name,eTag,file,folder,createdDateTime,lastModifiedDateTime,size,parentReference&$top=200'), token);
    } catch (err) {
      records.push({company:slug,error:`Ready/archive folder lookup failed: ${String(err)}`});
      continue;
    }
    debug.push({folder:folder.name,clientMatched:client.company_name,filesFound:siblings.map(f=>f.name)});
    const active = await env.watcher_state.prepare(`
      SELECT file_id, source_etag, source_name FROM article_jobs
      WHERE client_slug = ? AND status NOT IN ('archived','needs_attention','notification_unknown')
        AND (retry_after IS NULL OR retry_after <= ?)
        AND file_id NOT GLOB ?
      ORDER BY created_at LIMIT 5
    `).bind(slug, nowIso(), preparedPrefix + '*').all<{file_id:string; source_etag:string; source_name:string}>();
    const pendingIds = new Set((active.results || []).map(x => x.file_id));
    // Retry/checkpoint previously claimed jobs even when the source has already moved from inbox.
    for (const pending of active.results || []) {
      if (attemptedCount >= maxFiles) break;
      const job = await acquireJob(env, pending.file_id, pending.source_etag);
      if (!job) continue;
      attemptedCount++;
      try {
        const result = await processClaimedJob(env, client, token, job, deps);
        if (result.status === 'archived') processedCount++;
        records.push({file:job.source_name,company:slug,postId:result.postId,status:result.status,resumed:true});
      } catch (err) {
        await recordFailure(env, (await sqlJob(env, job.file_id)) || job, err);
        records.push({file:job.source_name,company:slug,error:String(err),resumed:true});
      } finally {
        await updateJob(env, job.file_id, {lease_until:null});
      }
    }
    for (const item of siblings) {
      if (!item.file) continue;
      discoveredCount++;
      if (item.name.startsWith('~$')) { recordSkip(item.name,'office_lock_file'); continue; }
      if (!isSupportedArticleFile(item.name)) {
        recordSkip(item.name, 'non_article_asset');
        continue;
      }
      if (pendingIds.has(item.id)) { recordSkip(item.name,'already_queued_for_resume'); continue; }
      if (!isValidJobFileIdentity(item)) { recordSkip(item.name,'missing_source_identity'); continue; }
      if (item.id.startsWith(preparedPrefix)) { recordSkip(item.name,'reserved_prepared_identity'); continue; }
      if (options.createdAfterUtc && Date.parse(item.createdDateTime!) <= Date.parse(options.createdAfterUtc)) {
        recordSkip(item.name,'pre_activation'); continue;
      }
      if (!isOldEnoughForScan(item, Date.now())) { recordSkip(item.name,'recent_upload_settling'); continue; }
      const existing = await env.watcher_state.prepare('SELECT etag FROM processed_files WHERE file_id = ?')
        .bind(item.id).first<{etag:string}>();
      if (existing) {
        if (existing.etag === item.eTag) recordSkip(item.name,'already_processed');
        else records.push({file:item.name,company:slug,error:'Source modified after processing — manual reconciliation'});
        continue;
      }
      const previouslyClaimed = await sqlJob(env, item.id);
      if (previouslyClaimed) {
        if (previouslyClaimed.source_etag !== item.eTag) records.push({file:item.name,company:slug,error:'Source eTag changed after claim'});
        else recordSkip(item.name,'claim_waiting_or_manual_attention');
        continue;
      }
      if (attemptedCount >= maxFiles) { recordSkip(item.name,'run_limit_reached'); continue; }
      const pairing = imagePairing(item.name, siblings);
      if (pairing.kind === 'ambiguous') {
        records.push({file:item.name,company:slug,error:`Multiple candidate featured images: ${pairing.filenames.join(', ')}`});
        continue;
      }
      const image = pairing.kind === 'matched' ? pairing.image : null;
      if (image && (!image.eTag || !isOldEnoughForScan(image, Date.now()))) {
        recordSkip(item.name,'image_upload_settling_or_missing_etag'); continue;
      }
      await insertJob(env, slug, item, readyFolder.id, archiveFolder.id, image);
      const job = await acquireJob(env, item.id, item.eTag!);
      if (!job) {recordSkip(item.name,'claim_held');continue;}
      attemptedCount++;
      try {
        const result = await processClaimedJob(env, client, token, job, deps);
        if (result.status === 'archived') processedCount++;
        records.push({file:item.name,company:slug,postId:result.postId,status:result.status});
      } catch (err) {
        await recordFailure(env, (await sqlJob(env, job.file_id)) || job, err);
        records.push({file:item.name,company:slug,error:String(err)});
      } finally {
        await updateJob(env, job.file_id, {lease_until:null});
      }
    }
  }
  if (options.companySlug && targetFolders === 0)
    records.push({company:options.companySlug,error:'Configured SharePoint client folder not found'});
  const failedCount = records.filter(v=>typeof v.error==='string').length;
  const attentionCount = records.filter(v=>v.status==='needs_attention'||v.status==='notification_unknown').length;
  const skippedCount = Object.values(skipReasons).reduce((s,n)=>s+n,0);
  const ok = failedCount===0 && attentionCount===0;
  return {ok,status:ok?(processedCount?'completed':'completed_no_changes'):'failed',
    elapsedMs:Date.now()-started,discoveredCount,attemptedCount,processedCount,skippedCount,
    skipReasons,skipped,failedCount:failedCount+attentionCount,debug,results:records};
}
