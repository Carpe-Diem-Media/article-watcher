import { setTimeout as delay } from 'node:timers/promises';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ArticleJob } from './article-pipeline';
import { preparedArticleKey } from './article-pipeline';
import { buildArticleHtml, parseAdvertorial } from './article-content';
import type { FormattedArticle } from './index';
import { buildAcfPromotionPhp } from './promo-wordpress';
import type { PromotionSpec } from './promo-cta';
import { sameSite, type RoutingSite } from './routing/policy';
import type { BoundProviders, Effect, Entry, RouteMediaBinding } from './ready-dispatch';
import { validateImage } from './pipeline-utils';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const MAX_GRAPH_PAGES = 20;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const phpValue = (value: unknown) => "json_decode(base64_decode('" +
  Buffer.from(JSON.stringify(value)).toString('base64') + "'), true)";

export interface DispatchImage {
  bytes: Uint8Array;
  name: string;
  sourceId: string;
  sourceETag: string;
  sha256: string;
}

export interface DispatchInputs {
  canonical: string;
  image?: DispatchImage;
  /** SHA-256 of the approved private Teams workflow URL, never the URL itself. */
  webhookSha256: string;
}

export interface DispatchTransport {
  /** Private wrapper supplies credentials only for the configured bound origins. */
  request(url: string, init: RequestInit): Promise<Response>;
  /** Resolve an opaque credential reference and attest the exact configured channel. */
  resolveWorkflowWebhook(reference: string, target: {
    tenantId: string; teamId: string; channelId: string;
  }): Promise<{ url: string; tenantId: string; teamId: string; channelId: string }>;
}

interface ConfirmationAuthority {
  now(): number;
  expiresAt: number;
  assertCurrent(): Promise<void>;
  sleep?(milliseconds: number): Promise<void>;
}

const confirmationWindow = 30_000;
const confirmationAttempts = 8;
const transientGraphStatuses = new Set([408, 429, 500, 502, 503, 504]);
const transientTransportCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);

class TransientTeamsRead extends Error {
  constructor(readonly retryAfter?: string | null) {
    super('Transient Teams read failed');
  }
}

function transientTransport(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, cause } = error as Error & { code?: string; cause?: { code?: string } };
  return error.name === 'TimeoutError' || transientTransportCodes.has(code ?? cause?.code ?? '');
}

function retryAfterDelay(header: string | null | undefined, now: number) {
  if (!header) return 0;
  const value = header.trim();
  const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isNaN(milliseconds) ? 0 : Math.max(milliseconds, 0);
}

export interface DispatchInspection {
  draft: null | {
    postId: number;
    attachmentId: number | null;
    mediaVerified: boolean;
    promotionVerified: boolean;
  };
  notification: { count: number; postId?: number; messageId?: string };
}

export type DispatchProviders = Pick<BoundProviders, 'wordpress' | 'writes' | 'verifyNotification' |
  'inspectRoute' | 'inspectRouteMedia' | 'uploadRouteMedia' | 'attachExistingMedia' | 'supervisedWordPress'> & {
  inspect(): Promise<DispatchInspection>;
  inspectUnstarted(): Promise<boolean>;
};

class ReviewRequired extends Error {}

type JsonRecord = Record<string, unknown>;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function validHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password &&
      !url.search && !url.hash;
  } catch { return false; }
}

function expectedEndpoint(origin: string, endpoint: string): boolean {
  return endpoint === origin + '/wp-json/mcp/novamira';
}

export async function readJsonBounded(response: Response, classifyTeamsRead = false): Promise<unknown> {
  if (!response.body) throw new Error('Provider response had no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let tooLarge = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) {
        tooLarge = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (classifyTeamsRead && transientTransport(cause)) throw new TransientTeamsRead();
    throw new Error('Provider response could not be read');
  } finally { reader.releaseLock(); }
  if (tooLarge) throw new Error('Provider response exceeded the size limit');
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error('Provider response was invalid JSON'); }
}

export function extractAbilityResult(value: unknown): JsonRecord {
  const response = value as {
    result?: { isError?: boolean; structuredContent?: { data?: { return_value?: unknown }; result?: unknown };
      content?: Array<{ text?: string }> };
  };
  const result = response?.result;
  if (!result || result.isError) throw new Error('Novamira ability failed');
  let data = result.structuredContent?.data?.return_value ?? result.structuredContent?.result;
  if (data === undefined && result.content?.[0]?.text) {
    let parsed: { data?: { return_value?: unknown }; result?: unknown };
    try { parsed = JSON.parse(result.content[0].text); }
    catch { throw new Error('Novamira response was inconclusive'); }
    data = parsed.data?.return_value ?? parsed.result ?? parsed;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Novamira response was inconclusive');
  if ('error' in data) throw new Error('WordPress operation was rejected');
  return data as JsonRecord;
}

function utf8Base64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

function imageBase64(value: Uint8Array): string {
  return Buffer.from(value).toString('base64');
}

function acfVerificationPhp(postId: number, expected: PromotionSpec, attachmentId: number | null,
  sourceId: string, sourceETag: string): string {
  const check = buildAcfPromotionPhp(postId, sourceId, sourceETag, expected, attachmentId, true);
  return `
$post_id = ${postId};
$mode = get_field('vg_promo_mode', $post_id);
$field_keys = ['vg_promo_ctas_0_vg_promo_cta_active','vg_promo_ctas_0_vg_promo_cta_heading',
  'vg_promo_ctas_0_vg_promo_cta_body','vg_promo_ctas_0_vg_promo_cta_url',
  'vg_promo_ctas_0_vg_promo_cta_button_label','vg_promo_ctas_0_vg_promo_cta_image',
  'vg_promo_ctas_0_vg_promo_cta_closing_text','vg_promo_ctas_0_vg_promo_cta_placement',
  'vg_promo_ctas_0_vg_promo_cta_placement_index'];
$field_keys = array_merge($field_keys, array_map(static function ($key) { return '_' . $key; }, $field_keys));
$has_fields = false;
foreach ($field_keys as $field_key) if (metadata_exists('post', $post_id, $field_key)) $has_fields = true;
$present = ($mode !== false && $mode !== null && $mode !== '') ||
  (int) get_post_meta($post_id, 'vg_promo_ctas', true) > 0 || $has_fields ||
  metadata_exists('post', $post_id, '_article_watcher_promo_signature');
if (!$present) return ['present' => false, 'verified' => false];
$check = (static function () { ${check} })();
return ['present' => true, 'verified' => is_array($check) && ($check['verified'] ?? false) === true];`.trim();
}

function promotionWritePhp(postId: number, sourceId: string, sourceETag: string, promo: PromotionSpec,
  attachmentId: number | null): string {
  const keys = ['active','heading','body','url','button_label','image','closing_text','placement','placement_index']
    .map(name => `vg_promo_ctas_0_vg_promo_cta_${name}`);
  const keyList = phpValue(keys);
  const writer = buildAcfPromotionPhp(postId, sourceId, sourceETag, promo, attachmentId);
  return `
$post_id = ${postId};
if (!current_user_can('edit_post', $post_id)) return ['error' => 'Draft editing permission is missing'];
$mode = function_exists('get_field') ? get_field('vg_promo_mode', $post_id) : false;
$has_cta = ($mode !== false && $mode !== null && $mode !== '') ||
  (int) get_post_meta($post_id, 'vg_promo_ctas', true) > 0 ||
  metadata_exists('post', $post_id, '_article_watcher_promo_signature');
foreach (${keyList} as $field_key) {
  if (metadata_exists('post', $post_id, $field_key) || metadata_exists('post', $post_id, '_' . $field_key)) $has_cta = true;
}
if ($has_cta) return ['error' => 'Existing ACF promotional state requires explicit recovery'];
${writer}`.trim();
}

function encodeCardText(value: unknown): string[] {
  const seen = new Set<object>();
  const output: string[] = [];
  const visit = (item: unknown) => {
    if (typeof item === 'string') {
      output.push(item);
      try { visit(JSON.parse(item)); } catch { /* ordinary card text */ }
    } else if (item && typeof item === 'object' && !seen.has(item as object)) {
      seen.add(item as object);
      if (Array.isArray(item)) item.forEach(visit);
      else Object.values(item as JsonRecord).forEach(visit);
    }
  };
  visit(value);
  return output;
}

function nextGraphLink(value: string, expectedPrefix: string): string {
  const url = new URL(value);
  assert(url.origin === 'https://graph.microsoft.com' && !url.username &&
    !url.password && !url.hash && url.pathname === new URL(expectedPrefix).pathname,
  'Unsafe Teams pagination link');
  return url.toString();
}

function matchesWorkflowCard(card: JsonRecord, expected: {
  body: { type: string; text: string; weight?: string }[];
  actions: { type: string; title: string; url: string }[];
}) {
  if (isDeepStrictEqual(card, expected)) return true;
  // Power Automate reserializes as 1.2 and appends its template footer.
  // The actual pilot texts and action must still match exactly.
  if (Object.keys(card).length !== 4 || card.type !== 'AdaptiveCard' || card.version !== '1.2' ||
      !isDeepStrictEqual(card.actions, expected.actions) || !Array.isArray(card.body) || card.body.length !== 4 ||
      !isDeepStrictEqual(card.body.slice(0, 3), [{ ...expected.body[0], weight: 'bolder' }, ...expected.body.slice(1)]))
    return false;
  const footer = card.body[3];
  const text = footer?.items?.[0]?.text;
  if (typeof text !== 'string' || !isDeepStrictEqual(footer, { type: 'Container', separator: true, items: [
    { type: 'TextBlock', size: 'small', text, weight: 'lighter', wrap: true },
  ] })) return false;
  const match = /^[^\n]{1,128} used a Workflow template to send this card\. \[Get template\]\((https:\/\/[^\s]+)\)$/.exec(text);
  if (!match) return false;
  try {
    const link = new URL(match[1]);
    const template = new URL(link.searchParams.get('url') ?? '');
    return link.origin === 'https://teams.microsoft.com' && !link.username && !link.password && !link.hash &&
      /^\/l\/task\/[a-f0-9-]{36}$/i.test(link.pathname) && link.searchParams.get('launchAgent') === 'workflowsFooter' &&
      template.origin === 'https://make.powerautomate.com' && template.pathname === '/teams/store/flowCreation' &&
      !template.username && !template.password && !template.hash;
  } catch { return false; }
}

export function createDispatchWordPressTeams(entry: Entry, inputs: DispatchInputs,
  transports: DispatchTransport, guard: (effect: Effect) => Promise<void>, routeSite?: RoutingSite, authorizeHandoff?: (effect: Effect) => Promise<void>,
  confirmation?: ConfirmationAuthority): DispatchProviders {
  const { setup } = entry;
  const destination = setup.destination;
  const supervised = setup.admissionMode === 'route-aware-v2';
  assert(!supervised || routeSite && routeSite.origin === destination.wpOrigin &&
    routeSite.endpoint === destination.wpEndpoint && routeSite.databaseFingerprint === destination.databaseFingerprint &&
    routeSite.uploadsFingerprint === destination.uploadsFingerprint, 'Supervised WordPress requires the approved site');
  const key = preparedArticleKey(setup.company, setup.job);
  const wpOrigin = destination.wpOrigin;
  const endpoint = destination.wpEndpoint;
  assert(validHttpsOrigin(wpOrigin) && expectedEndpoint(wpOrigin, endpoint),
    'WordPress target must use the exact HTTPS Novamira endpoint');
  assert(destination.mode === 'workflows-webhook' && destination.tenant && destination.team && destination.channel &&
    /^[a-f0-9]{64}$/.test(inputs.webhookSha256), 'Teams workflow binding is incomplete');
  assert(Number.isSafeInteger(destination.category) && destination.category > 1,
    'Invalid approved WordPress category');
  const parsed = parseAdvertorial(inputs.canonical);
  assert(parsed.promotion.kind === 'structured', 'Approved canonical article has no structured CTA');
  const promotion = parsed.promotion.value;
  const article: FormattedArticle = {
    title: parsed.headline,
    excerpt: parsed.summary,
    content_html: buildArticleHtml(parsed),
    suggested_publish_iso: 'No approved publication date',
    focus_keyword: parsed.seoKeywords[0] ?? parsed.headline,
    editorial_status: 'approved_canonical',
  };
  const seo = setup.reviewedEditorial?.seo;
  assert(!seo || supervised, 'Reviewed SEO requires routed dispatch');
  const expectedSeo = { title: seo?.title, focusKeyword: seo?.focusKeyword ?? article.focus_keyword,
    description: seo?.description ?? article.excerpt };
  const matchesSeo = (value: JsonRecord) => value.focusKeyword === expectedSeo.focusKeyword &&
    value.description === expectedSeo.description && (!seo || value.seoTitle === expectedSeo.title);
  const imageMime = inputs.image && validateImage(inputs.image.bytes, inputs.image.name);
  const expectedOriginal = inputs.image && setup.originals.find(original => original.id === inputs.image!.sourceId);
  if (inputs.image) {
    const media = inputs.image;
    assert('sourceId' in setup.featured && setup.featured.sourceId === media.sourceId &&
      expectedOriginal && media.name.startsWith(`${setup.job}.featured.`) &&
      expectedOriginal.etag === media.sourceETag &&
      expectedOriginal.sha256 === media.sha256 && /^[a-f0-9]{64}$/.test(media.sha256) &&
      hash(media.bytes) === media.sha256 && (supervised || imageMime === 'image/jpeg'), 'Featured image hash, MIME or RAW provenance changed');
  } else {
    assert('waiver' in setup.featured && setup.featured.waiver.trim() && promotion.image !== 'featured',
      'Approved media waiver does not match the CTA');
  }

  const send = async (url: string, init: RequestInit, teamsReadTimeout?: number) => {
    let target: URL;
    try { target = new URL(url); }
    catch { throw new Error('Provider request target is invalid'); }
    assert(target.protocol === 'https:' && !target.username && !target.password && !target.hash,
      'Provider request target is not approved HTTPS');
    let response: Response;
    try {
      response = await transports.request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(teamsReadTimeout ?? 15_000) });
    } catch (error) {
      if (teamsReadTimeout !== undefined && transientTransport(error)) throw new TransientTeamsRead();
      throw new Error('Provider transport failed; delivery status may be unknown');
    }
    if (!response.ok) {
      if (teamsReadTimeout !== undefined && transientGraphStatuses.has(response.status)) {
        const retryAfter = response.headers.get('Retry-After');
        void response.body?.cancel().catch(() => {});
        throw new TransientTeamsRead(retryAfter);
      }
      throw new Error(`Provider request failed with HTTP ${response.status}`);
    }
    return response;
  };
  const ability = async (code: string, effect?: Effect, beforeWrite?: () => Promise<void>) => {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'User-Agent': 'ArticleWatcher-Dispatch/1.0' };
    const init = await send(endpoint, { method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'article-watcher', version: '1.0.0' },
      },
    }) });
    const session = init.headers.get('mcp-session-id');
    try {
      if (beforeWrite) await beforeWrite();
      else if (effect) await guard(effect);
    } catch (error) {
      if (!supervised) throw error;
      throw new ReviewRequired('WordPress operation admission failed; manual review required', { cause: error });
    }
    const response = await send(endpoint, { method: 'POST', headers: { ...headers, ...(session ? { 'Mcp-Session-Id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'mcp-adapter-execute-ability', arguments: { ability_name: 'novamira/execute-php', parameters: { code } },
      } }) });
    return extractAbilityResult(await readJsonBounded(response));
  };

  const stagingCheck = async () => {
    const category = destination.category;
    const origin64 = utf8Base64(wpOrigin);
    const state = await ability(`
      $uploads = wp_get_upload_dir();
      $mode = function_exists('acf_get_field') ? acf_get_field('field_vg_promo_v1_mode') : null;
      $items = function_exists('acf_get_field') ? acf_get_field('field_vg_promo_v1_items') : null;
      $keys = array_column((array) ($items['sub_fields'] ?? []), 'key');
      $expected = ['active','heading','body','url','button','image','closing','position','position_index'];
      $expected = array_map(static function ($name) { return 'field_vg_promo_v1_' . $name; }, $expected);
      $db_local = preg_match('/^(localhost|127\\.0\\.0\\.1)(:[0-9]+)?$/', DB_HOST);
      $base = realpath($uploads['basedir'] ?? '');
      return ['environment' => wp_get_environment_type(), 'database' => hash('sha256', DB_HOST . '/' . DB_NAME),
        'uploads' => $base ? hash('sha256', $base) : '',
        'state' => home_url() === base64_decode('${origin64}', true) && site_url() === base64_decode('${origin64}', true) &&
          in_array(wp_get_environment_type(), ['staging','local'], true) && $db_local &&
          defined('DISABLE_WP_CRON') && DISABLE_WP_CRON && current_user_can('edit_posts') &&
          current_user_can('upload_files') && term_exists(${category}, 'category') &&
          (${supervised && !authorizeHandoff ? 'true || ' : ''}(($mode['name'] ?? '') === 'vg_promo_mode' && ($items['name'] ?? '') === 'vg_promo_ctas' &&
          ($items['type'] ?? '') === 'repeater' && count($keys) === count($expected) &&
          count(array_unique($keys)) === count($expected) && !array_diff($expected, $keys))) &&
          is_dir($uploads['basedir']) && is_writable($uploads['basedir'])];
    `);
    assert(state.state === true && state.database === destination.databaseFingerprint &&
      (!supervised || state.environment === routeSite?.environment) && state.uploads === destination.uploadsFingerprint && /^[a-f0-9]{64}$/.test(String(state.database)) &&
      /^[a-f0-9]{64}$/.test(String(state.uploads)), 'WordPress staging, fingerprint, permission or ACF check failed');
  };

  // Query all statuses by exact scope, including assets detached from their draft.
  const scopedInventory = (type: 'post' | 'attachment', meta: string, value: string) => `
    global $wpdb;
    $ids = $wpdb->get_col($wpdb->prepare(
      "SELECT DISTINCT p.ID FROM {$wpdb->posts} p JOIN {$wpdb->postmeta} m ON m.post_id = p.ID
       WHERE p.post_type = %s AND m.meta_key = %s AND m.meta_value = %s ORDER BY p.ID LIMIT 3",
      '${type}', '${meta}', ${value}));
    if ($wpdb->last_error) return ['error' => 'WordPress inventory unavailable'];
  `;

  const findDraftDetails = async (sourceId: string, sourceETag: string) => {
    const expected = { sourceId, sourceETag };
    const result = await ability(`
      $expected = ${phpValue(expected)};
      ${supervised ? `${scopedInventory('post', '_article_watcher_source_file_id', "$expected['sourceId']")}
      $posts = array_map('get_post', $ids);` : `$posts = get_posts(['post_type' => 'post', 'post_status' => array_values(get_post_stati()),
        'posts_per_page' => 3, 'suppress_filters' => true,
        'meta_key' => '_article_watcher_source_file_id', 'meta_value' => $expected['sourceId']]);`}
      ${supervised ? `foreach ($posts as $post) {
        if (!$post || get_post_meta($post->ID, '_article_watcher_source_file_id') !== [$expected['sourceId']] ||
            count(get_post_meta($post->ID, '_article_watcher_source_etag')) !== 1 ||
            get_post_meta($post->ID, '_article_watcher_editorial_status') !== ['approved_canonical'])
          return ['matches' => [null, null]];
      }` : ''}
      return ['matches' => array_map(static function ($post) use ($expected) {
        return ['id' => (int) $post->ID, 'status' => $post->post_status,
          'sourceETag' => (string) get_post_meta($post->ID, '_article_watcher_source_etag', true),
          'title' => $post->post_title, 'excerpt' => $post->post_excerpt, 'content' => $post->post_content,
          'seoTitle' => (string) get_post_meta($post->ID, '_yoast_wpseo_title', true),
          'focusKeyword' => (string) get_post_meta($post->ID, '_yoast_wpseo_focuskw', true),
          'description' => (string) get_post_meta($post->ID, '_yoast_wpseo_metadesc', true),
          'editorial' => get_post_meta($post->ID, '_article_watcher_editorial_status', true),
          'rawThumbnail' => get_post_meta($post->ID, '_thumbnail_id'),
          'category' => wp_get_post_categories($post->ID), 'thumbnail' => (int) get_post_thumbnail_id($post->ID)];
      }, $posts)];
    `);
    assert(Array.isArray(result.matches), 'WordPress draft lookup was inconclusive');
    const matches = result.matches as JsonRecord[];
    if (matches.length > 1) throw new ReviewRequired('WordPress draft identity is ambiguous; manual review required');
    return matches[0] ?? null;
  };

  const findMediaDetails = async (postId: number) => {
    if (!inputs.image) return null;
    const expected = inputs.image;
    const result = await ability(`
      $post_id = ${postId};
      ${supervised ? `${scopedInventory('attachment', '_article_watcher_source_image_id', phpValue(expected.sourceId))}
      $matches = array_map('get_post', $ids);` : `$matches = get_posts(['post_type' => 'attachment', 'post_status' => array_values(get_post_stati()), 'posts_per_page' => 3,
        'meta_key' => '_article_watcher_source_image_id', 'meta_value' => ${phpValue(expected.sourceId)}]);`}
      ${supervised ? `foreach ($matches as $item) {
        if (!$item || get_post_meta($item->ID, '_article_watcher_source_image_id') !== [${phpValue(expected.sourceId)}] ||
            count(get_post_meta($item->ID, '_article_watcher_source_image_etag')) !== 1 ||
            count(get_post_meta($item->ID, '_article_watcher_media_package')) !== 1 ||
            count(get_post_meta($item->ID, '_article_watcher_media_manifest')) !== 1)
          return ['matches' => [null, null]];
      }` : ''}
      $items = array_map(static function ($item) use ($post_id) { return ['id' => (int) $item->ID,
        'etag' => (string) get_post_meta($item->ID, '_article_watcher_source_image_etag', true),
        'status' => $item->post_status, 'mime' => get_post_mime_type($item->ID), 'parent' => (int) $item->post_parent,
        'thumbnail' => (int) get_post_thumbnail_id($post_id), 'source' => (string) get_post_meta($item->ID, '_article_watcher_source_image_id', true),
        'hash' => hash_file('sha256', wp_get_original_image_path($item->ID)),
        'size' => filesize(wp_get_original_image_path($item->ID)),
        'package' => get_post_meta($item->ID, '_article_watcher_media_package', true),
        'manifest' => get_post_meta($item->ID, '_article_watcher_media_manifest', true),
        'name' => basename(${supervised ? 'wp_get_original_image_path($item->ID)' : 'get_attached_file($item->ID)'})]; }, $matches);
      return ['matches' => $items];
    `);
    assert(Array.isArray(result.matches), 'WordPress media lookup was inconclusive');
    const matches = result.matches as JsonRecord[];
    if (matches.length > 1) throw new ReviewRequired('WordPress media identity is ambiguous; manual review required');
    return matches[0] ?? null;
  };

  const editUrl = (postId: number) => `${wpOrigin}/wp-admin/post.php?post=${postId}&action=edit`;
  const cardIdentity = { key, manifestDigest: entry.manifestDigest, company: setup.company, job: setup.job };
  const makeCard = (postId: number) => ({
    type: 'message',
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
      body: [
        { type: 'TextBlock', weight: 'Bolder', text: 'Draft ready for editorial review' },
        { type: 'TextBlock', text: `Article Watcher ${JSON.stringify(cardIdentity)}` },
        { type: 'TextBlock', text: `WordPress draft ${postId}` },
      ],
      actions: [{ type: 'Action.OpenUrl', title: 'Review draft', url: editUrl(postId) }],
    } }],
  });

  const webhookTarget = async () => {
    let resolved: Awaited<ReturnType<DispatchTransport['resolveWorkflowWebhook']>>;
    try {
      resolved = await transports.resolveWorkflowWebhook(entry.teamsCredentialReference, {
        tenantId: destination.tenant, teamId: destination.team, channelId: destination.channel,
      });
    } catch {
      throw new Error('Approved Teams workflow target could not be resolved');
    }
    assert(resolved.tenantId === destination.tenant && resolved.teamId === destination.team &&
      resolved.channelId === destination.channel, 'Workflow webhook does not bind the approved Teams channel');
    let url: URL;
    try { url = new URL(resolved.url); }
    catch { throw new Error('Approved Teams workflow URL is invalid'); }
    assert(url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      /(?:^|\.)(?:office\.com|powerautomate\.com|logic\.azure\.com|powerplatform\.com)$/i.test(url.hostname) &&
      hash(resolved.url) === inputs.webhookSha256, 'Workflow webhook target digest does not match approval');
    return resolved.url;
  };

  const now = confirmation?.now ?? Date.now;
  const sleep = confirmation?.sleep ?? delay;
  const checkConfirmation = async (deadline: number) => {
    await confirmation?.assertCurrent();
    const remaining = Math.floor(deadline - now());
    assert(remaining > 0, 'Teams confirmation window expired');
    return Math.min(15_000, remaining);
  };

  const listMatchingCards = async (postId?: number, deadline?: number) => {
    const prefix = `${GRAPH}/teams/${encodeURIComponent(destination.team)}/channels/${encodeURIComponent(destination.channel)}/messages`;
    let next: string | undefined = `${prefix}?$top=50`;
    const matches: Array<{ id: string; postId: number }> = [];
    const pageUrls = new Set<string>();
    const messageIds = new Set<string>();
    for (let page = 0; next && page < MAX_GRAPH_PAGES; page++) {
      const pageUrl = next;
      assert(!pageUrls.has(pageUrl), 'Teams pagination repeated a page');
      pageUrls.add(pageUrl);
      const timeout = deadline === undefined ? undefined : await checkConfirmation(deadline);
      const response = await send(pageUrl, { method: 'GET', headers: { Accept: 'application/json' } }, timeout);
      const body = await readJsonBounded(response, timeout !== undefined) as
        { value?: JsonRecord[]; '@odata.nextLink'?: string };
      if (deadline !== undefined) await checkConfirmation(deadline);
      assert(Array.isArray(body.value), 'Teams channel listing was incomplete');
      assert(body.value.length <= 50, 'Teams page exceeded the requested bound');
      for (const message of body.value) {
        assert(typeof message.id === 'string' && message.id && !messageIds.has(message.id),
          'Teams message listing repeated a message ID');
        messageIds.add(message.id);
        const attachments = Array.isArray(message.attachments) ? message.attachments as JsonRecord[] : [];
        const adaptive = attachments.filter(attachment => attachment.contentType === 'application/vnd.microsoft.card.adaptive');
        const texts = encodeCardText(adaptive);
        if (!texts.some(text => {
          if (!text.startsWith('Article Watcher ')) return false;
          try {
            const identity = JSON.parse(text.slice('Article Watcher '.length)) as Partial<typeof cardIdentity> | null;
            return identity?.key === key || (identity?.company === setup.company && identity.job === setup.job);
          } catch {
            return text.includes(JSON.stringify(key));
          }
        })) continue;
        assert(attachments.length === 1 && adaptive.length === 1, 'Teams card attachment is ambiguous');
        let card = adaptive[0].content;
        if (typeof card === 'string') {
          try { card = JSON.parse(card); }
          catch { throw new Error('Teams adaptive card content is invalid'); }
        }
        assert(card && typeof card === 'object' && !Array.isArray(card), 'Teams adaptive card content is invalid');
        const cardObject = card as JsonRecord;
        const postMatch = texts.find(text => /^WordPress draft [1-9][0-9]*$/.test(text));
        const candidate = postMatch ? Number(postMatch.slice('WordPress draft '.length)) : NaN;
        const expectedCard = Number.isSafeInteger(candidate) && candidate > 0 ? makeCard(candidate).attachments[0].content : null;
        assert(expectedCard && (postId === undefined || candidate === postId) && matchesWorkflowCard(cardObject, expectedCard),
        'Teams card identity or draft link is conflicting');
        matches.push({ id: message.id, postId: candidate });
        if (deadline !== undefined) assert(matches.length === 1, 'Teams card is duplicate');
      }
      next = body['@odata.nextLink'] ? nextGraphLink(body['@odata.nextLink'], prefix) : undefined;
    }
    if (next) throw new Error('Teams read-back exceeded the complete pagination bound');
    return matches;
  };

  let submittedPostId: number | undefined;
  const verifyNotification = async (sourceKey: string, postId: number) => {
    assert(sourceKey === key && Number.isSafeInteger(postId) && postId > 0, 'Notification binding changed');
    if (submittedPostId === postId && supervised) {
      submittedPostId = undefined;
      const deadline = Math.min(now() + confirmationWindow, confirmation?.expiresAt ?? Infinity);
      for (let index = 0; index < confirmationAttempts; index++) {
        let retryAfter: string | null | undefined;
        try {
          const matches = await listMatchingCards(postId, deadline);
          if (matches.length === 1) return matches[0].id;
        } catch (error) {
          if (!(error instanceof TransientTeamsRead)) throw error;
          retryAfter = error.retryAfter;
        }
        const pause = Math.max(Math.min(250 * 2 ** index, 5000), retryAfterDelay(retryAfter, now()));
        if (index + 1 === confirmationAttempts || pause >= deadline - now()) break;
        await checkConfirmation(deadline);
        await sleep(pause);
      }
      throw new Error('Teams card is missing or could not be confirmed within the retry budget');
    }
    let matches = await listMatchingCards(postId);
    if (submittedPostId === postId) {
      const deadline = Date.now() + 30_000;
      while (!matches.length && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        matches = await listMatchingCards(postId);
      }
      submittedPostId = undefined;
    }
    assert(matches.length === 1 && matches[0].postId === postId, 'Teams card is missing, duplicate or mismatched');
    return matches[0].id;
  };

  const inspect = async (): Promise<DispatchInspection> => {
    await stagingCheck();
    const draftRecord = await findDraftDetails(key, entry.manifestDigest);
    let draft: DispatchInspection['draft'] = null;
    if (draftRecord) {
      const postId = Number(draftRecord.id);
      assert(Number.isSafeInteger(postId) && postId > 0 && draftRecord.status === 'draft' &&
        draftRecord.sourceETag === entry.manifestDigest && draftRecord.title === article.title &&
        draftRecord.excerpt === article.excerpt && draftRecord.content === article.content_html &&
        matchesSeo(draftRecord) &&
        Array.isArray(draftRecord.category) && draftRecord.category.length === 1 &&
        Number(draftRecord.category[0]) === destination.category,
      'Existing WordPress draft content or provenance conflicts');
      const media = await findMediaDetails(postId);
      if (inputs.image && media) assert(Number.isSafeInteger(Number(media.id)) && Number(media.id) > 0 &&
        media.etag === inputs.image.sourceETag && media.source === inputs.image.sourceId && media.status === 'inherit' && media.mime === imageMime &&
        media.name === inputs.image.name && Number(media.parent) === postId &&
        Number(media.thumbnail) === Number(media.id) && media.hash === inputs.image.sha256 &&
        Number(draftRecord.thumbnail) === Number(media.id), 'Existing WordPress attachment provenance conflicts');
      else if (inputs.image && !media) assert(Number(draftRecord.thumbnail) === 0,
        'WordPress draft has an unverified featured image');
      else assert(media === null && Number(draftRecord.thumbnail) === 0, 'Unexpected WordPress media exists');
      const promotionResult = await ability(acfVerificationPhp(postId, promotion, media ? Number(media.id) : null,
        key, entry.manifestDigest));
      const promotionVerified = promotionResult.verified === true;
      const promotionPresent = promotionResult.present === true;
      assert(!promotionPresent || (promotionVerified && (!inputs.image || Boolean(media))),
        'Existing ACF CTA conflicts with approved values or selected media');
      draft = { postId, attachmentId: media ? Number(media.id) : null,
        mediaVerified: !inputs.image || Boolean(media), promotionVerified };
    }
    const cards = await listMatchingCards(draft?.postId);
    return { draft, notification: cards.length === 1
      ? { count: 1, postId: cards[0].postId, messageId: cards[0].id }
      : { count: cards.length } };
  };

  const wordpress: BoundProviders['wordpress'] = {
    findDraft: async (sourceId, sourceETag) => {
      assert(sourceId === key && sourceETag === entry.manifestDigest, 'Draft lookup is outside the approved package');
      await stagingCheck();
      const match = await findDraftDetails(sourceId, sourceETag);
      if (match) throw new Error('Existing WordPress draft requires separately authorized recovery');
      return null;
    },
    verifyDraft: async (job: ArticleJob) => {
      assert(job.file_id === key && job.source_etag === entry.manifestDigest && job.wp_post_id,
        'Draft verification is outside the approved package');
      const result = await inspect();
      assert(result.draft?.postId === job.wp_post_id && result.draft.promotionVerified &&
        result.draft.mediaVerified && result.draft.attachmentId === job.wp_attachment_id &&
        job.media_status === (inputs.image ? 'attached' : 'missing'), 'WordPress draft did not match the approved package');
    },
  };

  const exactDraft = (saved: JsonRecord) => saved.status === 'draft' &&
    saved.sourceETag === entry.manifestDigest && saved.title === article.title && saved.excerpt === article.excerpt &&
    saved.content === article.content_html && matchesSeo(saved) && Array.isArray(saved.category) && saved.category.length === 1 &&
    saved.category[0] === destination.category && (!supervised || saved.editorial === 'approved_canonical');

  const exactMedia = (saved: JsonRecord, postId: number) => Boolean(inputs.image &&
    saved.etag === inputs.image.sourceETag && saved.source === inputs.image.sourceId &&
    saved.status === 'inherit' && saved.mime === imageMime && saved.parent === postId &&
    saved.name === inputs.image.name && saved.hash === inputs.image.sha256 && saved.size === inputs.image.bytes.length &&
    saved.package === key && saved.manifest === entry.manifestDigest);

  const verifySaved = async (operation: string, write: () => Promise<JsonRecord>, field: string,
    read: () => Promise<number | undefined>) => {
    const response = await write().catch(error => {
      if (error instanceof ReviewRequired) throw error;
      return undefined;
    });
    const reported = response?.[field];
    for (const pause of [0, 250, 1000]) {
      if (pause) await delay(pause);
      const id = await read().catch(error => {
        if (error instanceof ReviewRequired) throw error;
        return undefined;
      });
      if (id !== undefined) {
        assert(!Number.isSafeInteger(reported) || reported === id, 'WordPress result conflicts; manual review required');
        return id;
      }
    }
    throw new ReviewRequired('WordPress ' + operation + ' outcome is uncertain; manual review required');
  };

  const upload = async (postId: number, sourceId: string, sourceETag: string, filename: string, bytes: Uint8Array,
    beforeWrite?: () => Promise<void>) => {
    assert(inputs.image && inputs.image.sourceId === sourceId && inputs.image.sourceETag === sourceETag &&
      inputs.image.name === filename && hash(bytes) === inputs.image.sha256 && bytes.length === inputs.image.bytes.length &&
      validateImage(bytes, filename) === imageMime, 'Upload bytes do not match the approved RAW image');
    await stagingCheck();
    const draft = await findDraftDetails(key, entry.manifestDigest);
    assert(draft && Number(draft.id) === postId && draft.status === 'draft', 'Media upload requires the exact new draft');
    if (supervised) assert(exactDraft(draft) && draft.thumbnail === 0 &&
      Array.isArray(draft.rawThumbnail) && draft.rawThumbnail.length === 0, 'Draft is not eligible for featured media');
    if (await findMediaDetails(postId)) throw new Error('Existing attachment requires explicit recovery');
    const payload = { postId, sourceId, sourceETag, filename, articleKey: key,
      articleETag: entry.manifestDigest, imageSha256: inputs.image.sha256,
      mime: imageMime, image: imageBase64(bytes) };
    const write = () => ability(`
      $p = ${phpValue(payload)};
      $post_id = (int) $p['postId'];
      $raw = base64_decode($p['image'], true);
      $existing = get_posts(['post_type' => 'attachment', 'post_status' => array_values(get_post_stati()), 'posts_per_page' => 3,
        'fields' => 'ids', 'meta_key' => '_article_watcher_source_image_id', 'meta_value' => $p['sourceId']]);
      if (!$raw || hash('sha256', $raw) !== $p['imageSha256'] || count($existing) !== 0 ||
          get_post_type($post_id) !== 'post' || get_post_status($post_id) !== 'draft' ||
          (string) get_post_meta($post_id, '_article_watcher_source_file_id', true) !== $p['articleKey'] ||
          (string) get_post_meta($post_id, '_article_watcher_source_etag', true) !== $p['articleETag'] ||
          !current_user_can('edit_post', $post_id) || !current_user_can('upload_files') ||
          (int) get_post_thumbnail_id($post_id) !== 0)
        return ['error' => 'Image, draft, uniqueness or permission check failed'];
      require_once ABSPATH . 'wp-admin/includes/file.php';
      require_once ABSPATH . 'wp-admin/includes/media.php';
      require_once ABSPATH . 'wp-admin/includes/image.php';
      $tmp = wp_tempnam($p['filename']);
      if (!$tmp) return ['error' => 'Could not stage image'];
      try {
        if (file_put_contents($tmp, $raw) !== strlen($raw)) return ['error' => 'Could not stage image'];
        $info = @getimagesize($tmp);
        if (!$info || $info['mime'] !== $p['mime']) return ['error' => 'Only the verified image MIME is allowed'];
        $type = wp_check_filetype_and_ext($tmp, $p['filename']);
        if (($type['type'] ?? '') !== $p['mime']) return ['error' => 'Image filename and MIME do not match'];
        $id = media_handle_sideload(['name' => sanitize_file_name($p['filename']), 'tmp_name' => $tmp,
          'size' => strlen($raw), 'type' => $p['mime'], 'error' => 0], $post_id, null, ['post_status' => 'inherit']);
        if (is_wp_error($id)) return ['error' => 'WordPress media insert failed'];
        update_post_meta($id, '_article_watcher_source_image_id', $p['sourceId']);
        update_post_meta($id, '_article_watcher_source_image_etag', $p['sourceETag']);
        ${supervised ? `update_post_meta($id, '_article_watcher_media_package', $p['articleKey']);
        update_post_meta($id, '_article_watcher_media_manifest', $p['articleETag']);` : `if (!set_post_thumbnail($post_id, $id) && (int) get_post_thumbnail_id($post_id) !== (int) $id)
          return ['error' => 'Could not set featured image'];`}
        return ['attachment_id' => (int) $id];
      } finally { if (file_exists($tmp)) @unlink($tmp); }
    `, 'media', beforeWrite);
    if (supervised) return verifySaved('upload', write, 'attachment_id', async () => {
      const saved = await findMediaDetails(postId);
      if (!saved) return;
      if (!exactMedia(saved, postId) || saved.thumbnail !== 0 || !Number.isSafeInteger(saved.id) || Number(saved.id) <= 0)
        throw new ReviewRequired('WordPress upload differs from the approved image; manual review required');
      return Number(saved.id);
    });
    const attachmentId = Number((await write()).attachment_id);
    assert(Number.isSafeInteger(attachmentId) && attachmentId > 0, 'WordPress upload response was inconclusive');
    const saved = await findMediaDetails(postId);
    assert(saved && Number(saved.id) === attachmentId && saved.etag === inputs.image.sourceETag &&
      saved.source === inputs.image.sourceId && saved.status === 'inherit' && saved.mime === 'image/jpeg' && Number(saved.parent) === postId &&
      saved.name === inputs.image.name && Number(saved.thumbnail) === attachmentId && saved.hash === inputs.image.sha256,
    'New WordPress media failed immediate provenance read-back');
    return attachmentId;
  };

  const writes: BoundProviders['writes'] = {
    createDraft: async (_client, formatted, sourceId, sourceETag) => {
      assert(sourceId === key && sourceETag === entry.manifestDigest &&
        (!supervised || formatted.focus_keyword === article.focus_keyword) && formatted.title === article.title && formatted.excerpt === article.excerpt &&
        formatted.content_html === article.content_html && formatted.editorial_status === 'approved_canonical',
      'Draft create payload differs from the approved canonical article');
      await stagingCheck();
      if (await findDraftDetails(sourceId, sourceETag)) throw new Error('Existing draft requires explicit recovery');
      const payload = { title: formatted.title, content: formatted.content_html, excerpt: formatted.excerpt,
        focusKeyword: seo?.focusKeyword ?? formatted.focus_keyword, seoDescription: expectedSeo.description,
        ...(seo && { seoTitle: seo.title }), sourceId, sourceETag, category: destination.category };
      const create = () => ability(`
        $p = ${phpValue(payload)};
        $existing = get_posts(['post_type' => 'post', 'post_status' => array_values(get_post_stati()),
          'posts_per_page' => 3, 'fields' => 'ids', 'meta_key' => '_article_watcher_source_file_id',
          'meta_value' => $p['sourceId']]);
        if (count($existing) !== 0 || !term_exists((int) $p['category'], 'category') ||
            !current_user_can('edit_posts')) return ['error' => 'Draft uniqueness, category or permission check failed'];
        $data = ['post_type' => 'post', 'post_status' => 'draft', 'post_title' => $p['title'],
          'post_content' => $p['content'], 'post_excerpt' => $p['excerpt'], 'post_category' => [(int) $p['category']],
          'meta_input' => ['_article_watcher_source_file_id' => $p['sourceId'],
            '_article_watcher_source_etag' => $p['sourceETag'],
            '_article_watcher_editorial_status' => 'approved_canonical']];
        $post = wp_insert_post(${supervised ? 'wp_slash($data)' : '$data'}, true);
        if (is_wp_error($post)) return ['error' => 'WordPress draft insert failed'];
        update_post_meta($post, '_yoast_wpseo_focuskw', ${supervised ? "wp_slash($p['focusKeyword'])" : "$p['focusKeyword']"});
        update_post_meta($post, '_yoast_wpseo_metadesc', ${supervised ? "wp_slash($p['seoDescription'])" : "$p['seoDescription']"});
        if (array_key_exists('seoTitle', $p)) update_post_meta($post, '_yoast_wpseo_title', wp_slash($p['seoTitle']));
        return ['post_id' => (int) $post];
      `, 'draft');
      if (supervised) return verifySaved('draft', create, 'post_id', async () => {
        const saved = await findDraftDetails(key, entry.manifestDigest);
        if (!saved) return;
        if (!exactDraft(saved) || !Number.isSafeInteger(saved.id) || Number(saved.id) <= 0 ||
            saved.thumbnail !== 0 || !Array.isArray(saved.rawThumbnail) || saved.rawThumbnail.length)
          throw new ReviewRequired('WordPress draft differs from the approved package; manual review required');
        return Number(saved.id);
      });
      const postId = Number((await create()).post_id);
      assert(Number.isSafeInteger(postId) && postId > 0, 'WordPress create response did not confirm a new draft');
      const saved = await findDraftDetails(key, entry.manifestDigest);
      assert(saved && Number(saved.id) === postId && saved.status === 'draft' &&
        saved.sourceETag === entry.manifestDigest && saved.title === article.title && saved.excerpt === article.excerpt &&
        saved.content === article.content_html && matchesSeo(saved) && Array.isArray(saved.category) && saved.category.length === 1 &&
        Number(saved.category[0]) === destination.category && Number(saved.thumbnail) === 0,
      'New WordPress draft failed immediate read-back');
      return postId;
    },
    attachImage: async (_client, postId, sourceId, sourceETag, filename, bytes) => {
      assert(!supervised, 'Supervised media requires separate upload and attachment');
      return upload(postId, sourceId, sourceETag, filename, bytes);
    },
    writePromotion: async (_client, postId, sourceId, sourceETag, suppliedPromotion, attachmentId) => {
      if (supervised) assert(authorizeHandoff, 'Promotion requires a separate release');
      assert(sourceId === key && sourceETag === entry.manifestDigest &&
        JSON.stringify(suppliedPromotion) === JSON.stringify(promotion), 'Promotion differs from the approved CTA');
      await stagingCheck();
      const draft = await findDraftDetails(key, entry.manifestDigest);
      assert(draft && Number(draft.id) === postId && draft.status === 'draft', 'Promotion requires the exact draft');
      const media = inputs.image ? await findMediaDetails(postId) : null;
      assert(inputs.image ? media && Number(media.id) === attachmentId : attachmentId === null && media === null,
        'Promotion attachment does not match the approved media');
      const priorPromotion = await ability(acfVerificationPhp(postId, promotion, attachmentId, key, entry.manifestDigest));
      assert(priorPromotion.present === false, 'Existing ACF promotional state requires explicit recovery');
      if (supervised) {
        await verifySaved('promotion', () => ability(promotionWritePhp(postId, key, entry.manifestDigest,
          promotion, attachmentId), 'promotion', () => authorizeHandoff!('promotion')), 'post_id', async () => {
          const observed = await findDraftDetails(key, entry.manifestDigest);
          if (observed?.id !== postId || !exactDraft(observed)) return undefined;
          const fields = await ability(acfVerificationPhp(postId, promotion, attachmentId, key, entry.manifestDigest));
          return fields.verified === true ? postId : undefined;
        });
        return;
      }
      const result = await ability(promotionWritePhp(postId, key, entry.manifestDigest, promotion, attachmentId), 'promotion');
      assert(result.promo_status === 'written' && Number(result.post_id) === postId && result.reconciled === false,
        'WordPress did not confirm the single automatic CTA row');
      const readback = await ability(acfVerificationPhp(postId, promotion, attachmentId, key, entry.manifestDigest));
      assert(readback.verified === true, 'WordPress CTA read-back failed');
    },
    notify: async (_env, _client, _fileName, postId, _article, _mediaMessage, _promoMessage) => {
      if (supervised) assert(authorizeHandoff, 'Teams requires a separate release');
      await stagingCheck();
      const wp = await findDraftDetails(key, entry.manifestDigest);
      assert(wp && Number(wp.id) === postId && wp.status === 'draft', 'Teams card requires exact staging draft');
      const snapshot = await inspect();
      assert(snapshot.draft?.postId === postId && snapshot.draft.mediaVerified && snapshot.draft.promotionVerified,
        'Teams card requires verified media and ACF values');
      const existing = await listMatchingCards(postId);
      if (existing.length) throw new Error('Existing Teams card requires explicit recovery');
      const url = await webhookTarget();
      const payload = makeCard(postId);
      await (supervised ? authorizeHandoff! : guard)('teams');
      // An error or lost response is uncertain. The caller must hold this attempt and inspect read-back.
      try {
        await send(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        submittedPostId = postId;
      } catch (error) {
        if (!supervised) throw error;
        submittedPostId = postId;
        await verifyNotification(key, postId);
      }
    },
  };

  const boundPost = (binding: RouteMediaBinding) => {
    assert(routeSite && sameSite(routeSite, binding.site) && binding.packageKey === key &&
      binding.manifestDigest === entry.manifestDigest && inputs.image &&
      inputs.image.sourceId === binding.sourceId && inputs.image.sourceETag === binding.sourceETag &&
      inputs.image.sha256 === binding.sha256 && Number.isSafeInteger(binding.postId) && binding.postId! > 0,
    'Media request differs from the approved package');
    return binding.postId!;
  };

  const routePorts: Pick<DispatchProviders, 'inspectRoute' | 'inspectRouteMedia' | 'uploadRouteMedia' | 'attachExistingMedia'> =
    supervised && routeSite ? {
      inspectRoute: async () => {
        await stagingCheck();
        const saved = await findDraftDetails(key, entry.manifestDigest);
        if (!saved) return { site: routeSite, matches: [] };
        const postId = Number(saved.id);
        assert(Number.isSafeInteger(postId) && postId > 0, 'Invalid draft ID');
        const thumbnail = Number(saved.thumbnail);
        assert(thumbnail ? isDeepStrictEqual(saved.rawThumbnail, [String(thumbnail)]) :
          isDeepStrictEqual(saved.rawThumbnail, []), 'WordPress featured image state conflicts');
        const media = thumbnail ? await findMediaDetails(postId) : null;
        return { site: routeSite, matches: [{ postId, packageKey: key, manifestDigest: String(saved.sourceETag),
          status: String(saved.status), categoryIds: saved.category as number[], contentVerified: exactDraft(saved),
          attachmentId: thumbnail || null,
          mediaVerified: inputs.image ? Boolean(media && media.id === thumbnail && exactMedia(media, postId)) : !thumbnail,
          promotionVerified: authorizeHandoff ? (await ability(acfVerificationPhp(postId, promotion,
            thumbnail || null, key, entry.manifestDigest))).verified === true : false }] };
      },
      inspectRouteMedia: async binding => {
        const postId = boundPost(binding);
        const media = await findMediaDetails(postId);
        return { binding, complete: !media || exactMedia(media, postId), matches: media ? [{
          id: Number(media.id), sourceId: String(media.source), sourceETag: String(media.etag),
          sha256: String(media.hash), parentPostId: Number(media.parent), featured: media.thumbnail === media.id,
        }] : [] };
      },
      uploadRouteMedia: async (binding, name, bytes, beforeWrite) =>
        upload(boundPost(binding), binding.sourceId, binding.sourceETag, name, bytes, beforeWrite),
      attachExistingMedia: async (binding, assetId, beforeWrite) => {
        const postId = boundPost(binding);
        assert(Number.isSafeInteger(assetId) && assetId > 0, 'Invalid attachment ID');
        const saved = await findMediaDetails(postId);
        assert(saved && saved.id === assetId && exactMedia(saved, postId), 'Attachment provenance changed');
        const payload = phpValue({ postId, assetId, key, manifest: entry.manifestDigest,
          sourceId: binding.sourceId, etag: binding.sourceETag, sha256: binding.sha256, size: inputs.image!.bytes.length,
          category: destination.category });
        await verifySaved('featured association', () => ability(`
          $p = ${payload};
          $post = $p['postId']; $asset = $p['assetId'];
          $file = wp_get_original_image_path($asset);
          if (!current_user_can('edit_post', $post) || get_post_type($post) !== 'post' ||
              get_post_status($post) !== 'draft' || wp_get_post_categories($post) !== [$p['category']] ||
              get_post_meta($post, '_article_watcher_source_file_id') !== [$p['key']] ||
              get_post_meta($post, '_article_watcher_source_etag') !== [$p['manifest']] ||
              get_post_type($asset) !== 'attachment' || (int) wp_get_post_parent_id($asset) !== $post ||
              get_post_meta($asset, '_article_watcher_media_package') !== [$p['key']] ||
              get_post_meta($asset, '_article_watcher_media_manifest') !== [$p['manifest']] ||
              get_post_meta($asset, '_article_watcher_source_image_id') !== [$p['sourceId']] ||
              get_post_meta($asset, '_article_watcher_source_image_etag') !== [$p['etag']] ||
              !$file || filesize($file) !== $p['size'] || hash_file('sha256', $file) !== $p['sha256'] ||
              metadata_exists('post', $post, '_thumbnail_id') || get_post_thumbnail_id($post))
            return ['error' => 'Featured association precondition failed'];
          if (!set_post_thumbnail($post, $asset)) return ['error' => 'Featured association failed'];
          return ['attachment_id' => $asset];
        `, 'media', beforeWrite), 'attachment_id', async () => {
          const draft = await findDraftDetails(key, entry.manifestDigest);
          const media = await findMediaDetails(postId);
          if (draft?.id === postId && exactDraft(draft) && media?.id === assetId && exactMedia(media, postId) &&
              media.thumbnail === assetId && draft.thumbnail === assetId &&
              isDeepStrictEqual(draft.rawThumbnail, [String(assetId)])) return assetId;
          if (draft?.thumbnail || (Array.isArray(draft?.rawThumbnail) && draft.rawThumbnail.length))
            throw new ReviewRequired('Featured image conflicts with approved attachment; manual review required');
        });
      },
    } : {};

  async function inspectUnstarted() {
    assert(supervised, 'Unstarted inspection requires an authenticated routed package');
    const { draft, notification } = await inspect();
    if (draft || notification.count !== 0) return false;
    const result = await ability(`
      ${scopedInventory('attachment', '_article_watcher_media_package', phpValue(key))}
      return ['matches' => $ids];
    `);
    assert(Array.isArray(result.matches), 'WordPress media lookup was inconclusive');
    return result.matches.length === 0 && await findMediaDetails(0) === null;
  }

  return { ...(supervised && { supervisedWordPress: true as const }), ...routePorts, wordpress, writes, verifyNotification, inspect, inspectUnstarted };
}
