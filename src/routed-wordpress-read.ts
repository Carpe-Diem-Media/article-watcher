import { createHash } from 'node:crypto';
import { extractAbilityResult, readJsonBounded } from './dispatch-wordpress-teams';
import { buildAcfPromotionPhp } from './promo-wordpress';
import { sameSite, type RoutingSite } from './routing/policy';
import type { TaxonomyReader, TaxonomyReadRequest, TaxonomySnapshot } from './routing/taxonomy';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** Narrow transport. The implementation must attach credentials only for this exact endpoint. */
export interface RoutedWordPressReadTransport {
  request(url: string, init: RequestInit): Promise<Response>;
}

export interface RoutedDraftExpectation {
  site: RoutingSite;
  packageKey: string;
  manifestDigest: string;
  categoryIds: readonly number[];
  title: string;
  excerpt: string;
  content: string;
  seoTitle?: string;
  focusKeyword: string;
  description: string;
  attachmentSourceId?: string;
  attachmentSourceETag?: string;
  attachmentSha256?: string;
  cta?: { postId: number; attachmentId: number | null; promotion: Parameters<typeof buildAcfPromotionPhp>[3] };
}

export interface WordPressReadObservationVerifier {
  principal: string;
  verify(input: {
    site: RoutingSite;
    operation: 'taxonomy' | 'drafts';
    nonce: string;
    principal: string;
    observedPrincipal: string;
    observedAt: string;
    responseDigest: string;
    sessionId: string;
    response: Readonly<Record<string, unknown>>;
  }): Promise<{ readAuthority: string } | null>;
}

export interface RoutedDraftObservation {
  site: RoutingSite;
  readId: string;
  observedAt: string;
  readAuthority: string;
  complete: boolean;
  matches: readonly {
    postId: number;
    packageKey: string;
    manifestDigest: string;
    status: string;
    categoryIds: readonly number[];
    title: string;
    excerpt: string;
    content: string;
    seoTitle?: string;
    focusKeyword: string;
    description: string;
    attachmentId: number | null;
    categoryVerified: boolean;
    contentVerified: boolean;
    mediaVerified: boolean;
    promotionVerified: boolean;
  }[];
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function php(value: unknown): string {
  return "json_decode(base64_decode('" + Buffer.from(JSON.stringify(value), 'utf8').toString('base64') + "'), true)";
}

/** Read-only Novamira PHP ability client bound to the approved exact endpoint. */
export function createRoutedWordPressReader(approvedSite: RoutingSite, transport: RoutedWordPressReadTransport,
  observationVerifier: WordPressReadObservationVerifier) {
  const site = structuredClone(approvedSite);
  const endpoint = new URL(site.endpoint);
  assert(endpoint.protocol === 'https:' && endpoint.origin === site.origin && endpoint.href === site.origin + '/wp-json/mcp/novamira' &&
    !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash &&
    /^[a-f0-9]{64}$/.test(site.databaseFingerprint) && /^[a-f0-9]{64}$/.test(site.uploadsFingerprint),
  'Invalid pinned WordPress endpoint');

  const request = transport.request.bind(transport);
  const verifyObservation = observationVerifier.verify.bind(observationVerifier);
  const principal = observationVerifier.principal;
  assert(typeof principal === 'string' && principal.trim(), 'WordPress read principal is missing');

  const call = async (code: string): Promise<Record<string, unknown>> => {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    const send = async (body: unknown, session?: string) => {
      const response = await request(site.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { ...headers, ...(session ? { 'Mcp-Session-Id': session } : {}) }, body: JSON.stringify(body),
      });
      assert(!response.redirected && (!response.url || response.url === site.endpoint), 'WordPress read redirected');
      return response;
    };
    const initResponse = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'article-watcher-read', version: '1.0.0' },
    } });
    assert(initResponse.ok, 'WordPress read initialization failed');
    const session = initResponse.headers.get('mcp-session-id') ?? undefined;
    const response = await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'mcp-adapter-execute-ability', arguments: { ability_name: 'novamira/execute-php', parameters: { code } },
    } }, session);
    const result = await readJsonBounded(response);
    return { ...extractAbilityResult(result), __sessionId: session ?? '', __status: response.status };
  };

  const binding = (value: Record<string, unknown>, nonce: string) => {
    const observedAt = new Date().toISOString();
    const providerSeconds = value.observedAtSeconds;
    const observedPrincipal = value.observedPrincipal;
    assert(typeof value.siteOrigin === 'string' && value.siteOrigin.replace(/\/$/, '') === site.origin &&
      value.databaseFingerprint === site.databaseFingerprint && value.uploadsFingerprint === site.uploadsFingerprint &&
      value.environment === site.environment && value.nonce === nonce && typeof providerSeconds === 'number' &&
      Number.isSafeInteger(providerSeconds) && Math.abs(Date.parse(observedAt) - providerSeconds * 1000) <= 30_000 && typeof observedPrincipal === 'string' &&
      observedPrincipal.length > 0 && value.completeReadCapability === true && value.__status === 200 &&
      typeof value.__sessionId === 'string', 'WordPress read binding or capability changed');
    const payload = Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith('__')));
    return { observedAt, observedPrincipal, payload, sessionId: value.__sessionId as string,
      responseDigest: digest(JSON.stringify(payload)) };
  };

  const authorizeObservation = async (value: Record<string, unknown>, nonce: string, operation: 'taxonomy' | 'drafts') => {
    const current = binding(value, nonce);
    const authorization = await verifyObservation({ site: structuredClone(site), operation, nonce,
      principal, observedPrincipal: current.observedPrincipal,
      observedAt: current.observedAt, responseDigest: current.responseDigest,
      sessionId: current.sessionId, response: current.payload });
    assert(authorization && typeof authorization.readAuthority === 'string' && authorization.readAuthority.trim().length > 0,
      'WordPress observation was not independently authenticated');
    return { ...current, readAuthority: authorization.readAuthority };
  };

  const taxonomy: TaxonomyReader = {
    async read(request: TaxonomyReadRequest): Promise<TaxonomySnapshot> {
      assert(sameSite(request.site, site) && request.termIds.length > 0 &&
        request.termIds.every(id => Number.isSafeInteger(id) && id > 1) && new Set(request.termIds).size === request.termIds.length,
      'Taxonomy request is outside the pinned site');
      const nonce = crypto.randomUUID();
      const ids = php(request.termIds);
      const value = await call(`$nonce = ${php(nonce)}; $ids = ${ids}; $terms = [];
        foreach ($ids as $id) { $term = get_term((int) $id); if (!$term || is_wp_error($term)) continue;
          $terms[] = ['termId' => (int) $term->term_id, 'slug' => (string) $term->slug,
            'taxonomy' => (string) $term->taxonomy, 'parentId' => (int) $term->parent]; }
        $uploads = wp_get_upload_dir(); $base = realpath($uploads['basedir'] ?? '');
        return ['nonce' => $nonce, 'observedAtSeconds' => time(), 'observedPrincipal' => (string) get_current_user_id(),
          'siteOrigin' => home_url('/'), 'environment' => wp_get_environment_type(),
          'databaseFingerprint' => hash('sha256', DB_HOST . '/' . DB_NAME),
          'uploadsFingerprint' => $base ? hash('sha256', $base) : '',
          'completeReadCapability' => current_user_can('edit_posts') && current_user_can(get_taxonomy('category')->cap->assign_terms), 'terms' => $terms];`);
      const auth = await authorizeObservation(value, nonce, 'taxonomy');
      assert(Array.isArray(value.terms), 'WordPress taxonomy response was inconclusive');
      return { site: structuredClone(site), readId: request.readId, observedAt: auth.observedAt,
        readAuthority: auth.readAuthority, terms: value.terms as TaxonomySnapshot['terms'] };
    },
  };

  async function inspectDraft(input: RoutedDraftExpectation): Promise<RoutedDraftObservation> {
    const expected = structuredClone(input);
    assert(sameSite(expected.site, site) && /^package:[a-z0-9][a-z0-9_-]{0,79}:[a-z0-9][a-z0-9_-]{0,79}$/.test(expected.packageKey) &&
      /^[a-f0-9]{64}$/.test(expected.manifestDigest) && expected.categoryIds.length > 0 &&
      expected.categoryIds.every(id => Number.isSafeInteger(id) && id > 1) && new Set(expected.categoryIds).size === expected.categoryIds.length,
    'Draft expectation is not bound to the pinned route');
    const readId = crypto.randomUUID();
    const nonce = crypto.randomUUID();
    const e = php({ key: expected.packageKey, nonce });
    const promotionCheck = expected.cta ? `
        if ($id === ${expected.cta.postId}) {
          $checked = (static function () { ${buildAcfPromotionPhp(expected.cta.postId, expected.packageKey,
            expected.manifestDigest, expected.cta.promotion, expected.cta.attachmentId, true)} })();
          $promotion_verified = ($checked['verified'] ?? false) === true;
        }` : '';
    const value = await call(`$expected = ${e};
      if (!current_user_can('edit_others_posts') || !current_user_can('read_private_posts'))
        return ['error' => 'Complete draft read capability is missing'];
      global $wpdb;
      $ids = $wpdb->get_col($wpdb->prepare(
        "SELECT DISTINCT p.ID FROM {$wpdb->posts} p JOIN {$wpdb->postmeta} m ON m.post_id = p.ID
         WHERE p.post_type = 'post' AND m.meta_key = '_article_watcher_source_file_id'
         AND m.meta_value = %s ORDER BY p.ID LIMIT 101", $expected['key']));
      if ($wpdb->last_error || count($ids) > 100) return ['error' => 'Draft inventory incomplete'];
      $matches = [];
      foreach ($ids as $id) {
        $id = (int) $id; $post = get_post($id);
        $keys = get_post_meta($id, '_article_watcher_source_file_id');
        $digests = get_post_meta($id, '_article_watcher_source_etag');
        if (!$post || count($keys) !== 1 || $keys[0] !== $expected['key'] || count($digests) !== 1)
          return ['error' => 'Conflicting draft provenance'];
        $thumb = (int) get_post_thumbnail_id($id);
        $promotion_verified = false;
        ${promotionCheck}
        $attachment = $thumb ? get_post($thumb) : null;
        $matches[] = ['postId' => $id, 'packageKey' => (string) get_post_meta($id, '_article_watcher_source_file_id', true),
          'manifestDigest' => (string) get_post_meta($id, '_article_watcher_source_etag', true), 'status' => $post->post_status,
          'categoryIds' => array_map('intval', wp_get_post_categories($id)), 'title' => $post->post_title,
          'excerpt' => $post->post_excerpt, 'content' => $post->post_content,
          'seoTitle' => (string) get_post_meta($id, '_yoast_wpseo_title', true),
          'focusKeyword' => (string) get_post_meta($id, '_yoast_wpseo_focuskw', true),
          'description' => (string) get_post_meta($id, '_yoast_wpseo_metadesc', true),
          'promotionVerified' => $promotion_verified, 'attachmentId' => $thumb ?: null, 'attachment' => $attachment ? ['parent' => (int) $attachment->post_parent,
            'sourceId' => (string) get_post_meta($thumb, '_article_watcher_source_image_id', true),
            'sourceETag' => (string) get_post_meta($thumb, '_article_watcher_source_image_etag', true),
            'sha256' => hash_file('sha256', wp_get_original_image_path($thumb))] : null];
      }
      $uploads = wp_get_upload_dir(); $base = realpath($uploads['basedir'] ?? '');
      return ['nonce' => $expected['nonce'], 'observedAtSeconds' => time(),
        'observedPrincipal' => (string) get_current_user_id(), 'siteOrigin' => home_url('/'),
        'environment' => wp_get_environment_type(), 'databaseFingerprint' => hash('sha256', DB_HOST . '/' . DB_NAME),
        'uploadsFingerprint' => $base ? hash('sha256', $base) : '',
        'completeReadCapability' => current_user_can('edit_others_posts') && current_user_can('read_private_posts'),
        'matches' => $matches, 'complete' => count($ids) === count($matches)];`);
    const auth = await authorizeObservation(value, nonce, 'drafts');
    assert(Array.isArray(value.matches) && value.complete === true, 'Exact-key draft inventory is incomplete');
    const matches = value.matches.map((raw: RoutedDraftObservation['matches'][number] & { attachment?: {
      sourceId: string; sourceETag: string; sha256: string; parent: number;
    } }) => {
      assert(Number.isSafeInteger(raw?.postId) && raw.postId > 0 && raw.packageKey === expected.packageKey &&
        typeof raw.manifestDigest === 'string' && typeof raw.status === 'string' &&
        Array.isArray(raw.categoryIds) && raw.categoryIds.every(id => Number.isSafeInteger(id) && id > 0) &&
        new Set(raw.categoryIds).size === raw.categoryIds.length &&
        (raw.attachmentId === null || Number.isSafeInteger(raw.attachmentId) && raw.attachmentId > 0),
      'Draft inventory contains malformed provenance');
      const categories = raw.categoryIds;
      const categoryVerified = JSON.stringify([...categories].sort((a: number, b: number) => a - b)) ===
        JSON.stringify([...expected.categoryIds].sort((a, b) => a - b));
      const contentVerified = raw.title === expected.title && raw.excerpt === expected.excerpt && raw.content === expected.content &&
        raw.focusKeyword === expected.focusKeyword && raw.description === expected.description &&
        (expected.seoTitle === undefined || raw.seoTitle === expected.seoTitle);
      const attachment = raw.attachment;
      const mediaVerified = raw.attachmentId !== null && expected.attachmentSourceId !== undefined &&
        !!expected.attachmentSourceETag && !!expected.attachmentSha256 && Boolean(
        attachment && attachment.sourceId === expected.attachmentSourceId && attachment.sourceETag === expected.attachmentSourceETag &&
          attachment.sha256 === expected.attachmentSha256 && attachment.parent === raw.postId);
      return { postId: raw.postId, packageKey: raw.packageKey, manifestDigest: raw.manifestDigest, status: raw.status,
        categoryIds: categories, title: raw.title, excerpt: raw.excerpt, content: raw.content,
        ...(expected.seoTitle !== undefined && { seoTitle: raw.seoTitle }),
        focusKeyword: raw.focusKeyword, description: raw.description, attachmentId: raw.attachmentId,
        categoryVerified, contentVerified, mediaVerified,
        promotionVerified: !!expected.cta && raw.postId === expected.cta.postId &&
          raw.attachmentId === expected.cta.attachmentId && raw.promotionVerified === true };
    });
    return { site: structuredClone(site), readId, observedAt: auth.observedAt, readAuthority: auth.readAuthority,
      complete: true, matches };
  }
  return {
    taxonomy,
    inspectDraft,
    bindRouteDraftExpectation(input: RoutedDraftExpectation) {
      const expected = structuredClone(input);
      return { inspectRoute: () => inspectDraft(expected) };
    },
  };
}
