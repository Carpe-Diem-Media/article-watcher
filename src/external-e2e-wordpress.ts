import { Buffer } from 'node:buffer';
import { buildArticleHtml, parseAdvertorial } from './article-content';
import type { ArticleJob } from './article-pipeline';
import { executeNovamiraAbility, type ClientConfig } from './index';
import { buildAcfPromotionPhp } from './promo-wordpress';
import { sha256, stagingOrigin } from './external-e2e-adapters';

const phpValue = (value: unknown) => "json_decode(base64_decode('" +
  Buffer.from(JSON.stringify(value)).toString('base64') + "'), true)";

export async function readStaging<T>(client: ClientConfig, code: string, request: typeof fetch = fetch): Promise<T> {
  try {
    const response = await executeNovamiraAbility(client, 'novamira/execute-php', { code }, request) as {
      result?: {
        structuredContent?: { data?: { return_value?: T }; result?: T };
        content?: Array<{ text?: string }>;
        isError?: boolean;
      };
    };
    const result = response.result;
    if (!result || result.isError) throw new Error();
    const inline = result.structuredContent;
    let value = inline?.data?.return_value ?? inline?.result;
    if (value === undefined && result.content?.[0]?.text) {
      const decoded = JSON.parse(result.content[0].text);
      value = decoded.data?.return_value ?? decoded.result ?? decoded;
    }
    if (!value || typeof value !== 'object' || 'error' in value) throw new Error();
    return value;
  } catch {
    throw new Error('Staging Novamira read-back failed');
  }
}

export async function preflightWordPress(client: ClientConfig,
  { origin = stagingOrigin, request = fetch }: { origin?: string; request?: typeof fetch } = {}) {
  const target = new URL(origin);
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const state = await readStaging<{ state: boolean; database: string; uploads: string }>(client, `
    $uploads = wp_get_upload_dir();
    $mode = function_exists('acf_get_field') ? acf_get_field('field_vg_promo_v1_mode') : null;
    $items = function_exists('acf_get_field') ? acf_get_field('field_vg_promo_v1_items') : null;
    $fields = array_column((array) ($items['sub_fields'] ?? []), 'key');
    $expected = array_map(static function ($name) { return 'field_vg_promo_v1_' . $name; },
      ['active','heading','body','url','button','image','closing','position','position_index']);
    $db_local = preg_match('/^(localhost|127\\.0\\.0\\.1)(:[0-9]+)?$/', DB_HOST);
    return [
      'state' => home_url() === ${phpValue(origin)} && site_url() === ${phpValue(origin)} &&
        in_array(wp_get_environment_type(), ['staging','local'], true) && $db_local &&
        defined('DISABLE_WP_CRON') && DISABLE_WP_CRON &&
        current_user_can('edit_posts') && current_user_can('upload_files') &&
        term_exists(${client.default_category_id}, 'category') &&
        wp_parse_url($uploads['baseurl'], PHP_URL_HOST) === ${phpValue(target.hostname)} &&
        (int) wp_parse_url($uploads['baseurl'], PHP_URL_PORT) === ${port} &&
        !empty($uploads['basedir']) && is_dir($uploads['basedir']) && is_writable($uploads['basedir']) &&
        ($mode['name'] ?? '') === 'vg_promo_mode' && ($items['name'] ?? '') === 'vg_promo_ctas' &&
        ($items['type'] ?? '') === 'repeater' && !array_diff($expected, $fields),
      'database' => hash('sha256', DB_HOST . '/' . DB_NAME),
      'uploads' => hash('sha256', (string) realpath($uploads['basedir'])),
    ];`, request);
  if (!state.state || !/^[a-f0-9]{64}$/.test(state.database) || !/^[a-f0-9]{64}$/.test(state.uploads))
    throw new Error('Staging failed site, database, uploads, cron, permissions, category or ACF preflight');
  return { database: state.database, uploads: state.uploads };
}

export async function findStagingDraft(client: ClientConfig, key: string, digest: string, request: typeof fetch = fetch): Promise<number | null> {
  const result = await readStaging<{ matches: Array<{ id: number; digest: string; status: string }> }>(client, `
    $posts = get_posts(['post_type' => 'post', 'post_status' => array_values(get_post_stati()),
      'posts_per_page' => 2, 'suppress_filters' => true,
      'meta_key' => '_article_watcher_source_file_id', 'meta_value' => ${phpValue(key)}]);
    return ['matches' => array_map(static function ($p) { return [
      'id' => (int) $p->ID, 'status' => $p->post_status,
      'digest' => (string) get_post_meta($p->ID, '_article_watcher_source_etag', true),
    ]; }, $posts)];`, request);
  if (!Array.isArray(result.matches)) throw new Error('Staging draft lookup was inconclusive');
  const [match] = result.matches;
  if (!result.matches.length) return null;
  if (result.matches.length !== 1 || !Number.isSafeInteger(match.id) || match.id <= 0 ||
      match.digest !== digest || match.status !== 'draft') throw new Error('Staging draft identity is ambiguous');
  return match.id;
}

export async function verifyStagingDraft(client: ClientConfig, job: ArticleJob, canonical: string, imageHash: string) {
  const post = job.wp_post_id;
  const attachment = job.wp_attachment_id;
  if (!post || !attachment || await findStagingDraft(client, job.file_id, job.source_etag) !== post)
    throw new Error('Staging draft or featured attachment was not confirmed');
  const article = parseAdvertorial(canonical);
  if (article.promotion.kind !== 'structured') throw new Error('Approved CTA is missing');
  const expected = {
    title: article.headline, excerpt: article.summary, content: buildArticleHtml(article),
    category: client.default_category_id, hash: imageHash, imageKey: job.image_file_id, digest: job.source_etag,
  };
  const stored = await readStaging<{ verified: boolean }>(client, `
    $expected = ${phpValue(expected)};
    $post = get_post(${post});
    $image = wp_get_original_image_path(${attachment});
    $uploads = wp_get_upload_dir();
    $base = realpath($uploads['basedir']);
    $path = $image ? realpath($image) : false;
    return ['verified' => $post && $post->post_status === 'draft' &&
      $post->post_title === $expected['title'] && $post->post_excerpt === $expected['excerpt'] &&
      $post->post_content === $expected['content'] &&
      wp_get_post_categories(${post}) === [$expected['category']] &&
      (int) get_post_thumbnail_id(${post}) === ${attachment} &&
      get_post_type(${attachment}) === 'attachment' && get_post_mime_type(${attachment}) === 'image/png' &&
      get_post_meta(${attachment}, '_article_watcher_source_image_id', true) === $expected['imageKey'] &&
      get_post_meta(${attachment}, '_article_watcher_source_image_etag', true) === $expected['digest'] &&
      $base && $path && str_starts_with($path, $base . DIRECTORY_SEPARATOR) && is_file($path) &&
      hash_file('sha256', $path) === $expected['hash']];`);
  if (!stored.verified) throw new Error('Staging draft content, category or featured media did not match');
  const promotion = await readStaging<{ verified: boolean }>(client, buildAcfPromotionPhp(post, job.file_id,
    job.source_etag, article.promotion.value, attachment, true));
  if (!promotion.verified) throw new Error('Staging CTA did not match the approved package');
}

export function webhookMatches(webhook: string, digest: string) {
  const url = new URL(webhook);
  return url.protocol === 'https:' && !url.username && !url.password &&
    /(?:^|\.)(?:office\.com|powerautomate\.com|logic\.azure\.com|powerplatform\.com)$/i.test(url.hostname) &&
    /^[a-f0-9]{64}$/.test(digest) && sha256(webhook) === digest;
}
