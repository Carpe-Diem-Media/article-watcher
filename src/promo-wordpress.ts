/**
 * Article Watcher v0.4.0 — guarded WordPress ACF write program.
 * Target: the LIVE Astra/Elementor WordPress site (NOT Voelgoed Nova).
 *
 * Only a known, still-draft Article Watcher native post may be updated. The
 * first successful write is marked with a source-derived signature; retries
 * reconcile exact stored values and never overwrite subsequent editor edits.
 */
import { isSafePromotionUrl, type PromotionSpec } from './promo-cta';

function encodeB64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let pos = 0; pos < bytes.length; pos += 8192) {
    binary += String.fromCharCode(...bytes.subarray(pos, pos + 8192));
  }
  return btoa(binary);
}

/** No arbitrary source document HTML or URL is executed inside PHP. */
export function buildAcfPromotionPhp(postId: number, sourceFileId: string, sourceETag: string,
  promo: PromotionSpec, attachmentId: number | null, readOnly = false): string {
  if (!Number.isSafeInteger(postId) || postId <= 0) throw new Error('Invalid post ID');
  if (!sourceFileId || !sourceETag || sourceFileId.length > 512 || sourceETag.length > 512)
    throw new Error('Invalid source file identity');
  if (!isSafePromotionUrl(promo.url) || !promo.heading || promo.heading.length > 180 ||
      !promo.body || promo.body.length > 1500 || !promo.buttonLabel || promo.buttonLabel.length > 65 ||
      !promo.closingText || promo.closingText.length > 300 || !['featured','none'].includes(promo.image)) {
    throw new Error('Invalid promotional payload');
  }
  const imageId = attachmentId === null ? 0 : Number(attachmentId);
  if (!Number.isSafeInteger(imageId) || imageId < 0) throw new Error('Invalid image attachment ID');
  const payload = encodeB64(JSON.stringify({sourceFileId,sourceETag,promo,imageId}));

  // Persist sub-field keys, not only names: ACF must create its hidden reference
  // metadata for a repeater that has never been saved on a brand-new post.
  return `
$post_id = ${postId};
$payload_json = base64_decode('${payload}', true);
$data = $payload_json === false ? null : json_decode($payload_json, true);
if (!is_array($data) || !is_array($data['promo'] ?? null)) {
  return ['error' => 'Invalid promotional JSON payload'];
}
$promo = $data['promo'];
$source_file_id = (string) ($data['sourceFileId'] ?? '');
$source_etag = (string) ($data['sourceETag'] ?? '');

// Never update an unrelated post, a published post or a changed source revision.
if (get_post_type($post_id) !== 'post' || get_post_status($post_id) !== 'draft' ||
    (string) get_post_meta($post_id, '_article_watcher_source_file_id', true) !== $source_file_id ||
    (string) get_post_meta($post_id, '_article_watcher_source_etag', true) !== $source_etag) {
  return ['error' => 'Post is no longer the approved Article Watcher source draft'];
}
if (!function_exists('update_field') || !function_exists('get_field') || !function_exists('acf_get_field')) {
  return ['error' => 'ACF Pro is not available'];
}
$mode_field = acf_get_field('field_vg_promo_v1_mode');
$items_field = acf_get_field('field_vg_promo_v1_items');
if (!is_array($mode_field) || ($mode_field['name'] ?? '') !== 'vg_promo_mode' ||
    !is_array($items_field) || ($items_field['name'] ?? '') !== 'vg_promo_ctas' ||
    ($items_field['type'] ?? '') !== 'repeater') {
  return ['error' => 'Expected ACF promotional field-group schema not installed'];
}
$url = (string) ($promo['url'] ?? '');
$parts = wp_parse_url($url);
if (!is_array($parts) || ($parts['scheme'] ?? '') !== 'https' || empty($parts['host']) ||
    isset($parts['user']) || isset($parts['pass']) || esc_url_raw($url, ['https']) !== $url) {
  return ['error' => 'Unsafe promotional destination'];
}
$heading = sanitize_text_field((string) ($promo['heading'] ?? ''));
$body = sanitize_textarea_field((string) ($promo['body'] ?? ''));
$button = sanitize_text_field((string) ($promo['buttonLabel'] ?? ''));
$closing = sanitize_textarea_field((string) ($promo['closingText'] ?? ''));
if (!$heading || !$body || !$button || !$closing ||
    (function_exists('mb_strlen') ? mb_strlen($heading) : strlen($heading)) > 180 ||
    (function_exists('mb_strlen') ? mb_strlen($body) : strlen($body)) > 1500 ||
    (function_exists('mb_strlen') ? mb_strlen($button) : strlen($button)) > 65 ||
    (function_exists('mb_strlen') ? mb_strlen($closing) : strlen($closing)) > 300) {
  return ['error' => 'Invalid promotional text'];
}
$image = 0;
if (($promo['image'] ?? 'none') === 'featured') {
  $image = (int) ($data['imageId'] ?? 0);
  // Optional image: if none supplied, the card renders without one.
  if ($image > 0 && ((int) get_post_thumbnail_id($post_id) !== $image ||
      get_post_type($image) !== 'attachment')) {
    return ['error' => 'CTA image does not match article featured attachment'];
  }
}

// The signature is for idempotency, not a secret. Bind it to this exact source
// document revision and the already-imported image attachment ID.
$signature = hash('sha256', $payload_json);
$previous_signature = (string) get_post_meta($post_id, '_article_watcher_promo_signature', true);
if ($previous_signature !== '' && !hash_equals($previous_signature, $signature)) {
  return ['error' => 'Previously imported CTA differs; manual editorial reconciliation required'];
}

// Raw WP meta is used ONLY to verify the written values; get_field(..., false)
// on an ACF Repeater can return an unformatted row count instead of an array.
$expected_meta = [
  'vg_promo_ctas_0_vg_promo_cta_active' => '1',
  'vg_promo_ctas_0_vg_promo_cta_heading' => $heading,
  'vg_promo_ctas_0_vg_promo_cta_body' => $body,
  'vg_promo_ctas_0_vg_promo_cta_url' => $url,
  'vg_promo_ctas_0_vg_promo_cta_button_label' => $button,
  'vg_promo_ctas_0_vg_promo_cta_image' => (string) $image,
  'vg_promo_ctas_0_vg_promo_cta_closing_text' => $closing,
  'vg_promo_ctas_0_vg_promo_cta_placement' => 'auto',
  'vg_promo_ctas_0_vg_promo_cta_placement_index' => '',
];
$matches = static function () use ($post_id, $expected_meta) {
  if (get_field('vg_promo_mode', $post_id) !== 'auto' ||
      (int) get_post_meta($post_id, 'vg_promo_ctas', true) !== 1) return false;
  $rows = get_field('vg_promo_ctas', $post_id); // formatted rows for proper ACF shape
  if (!is_array($rows) || count($rows) !== 1 || !is_array($rows[0])) return false;
  foreach ($expected_meta as $key => $expected) {
    $actual = (string) get_post_meta($post_id, $key, true);
    // ACF versions may persist an unselected optional image as either '' or 0.
    if ($key === 'vg_promo_ctas_0_vg_promo_cta_image' && $expected === '0' &&
        ($actual === '' || $actual === '0')) continue;
    if ($actual !== $expected) return false;
  }
  return true;
};
${readOnly ? `return ['verified' => $previous_signature !== '' && $matches()];` : `
if ($previous_signature !== '') {
  if (!$matches()) return ['error' => 'ACF CTA changed after import; refusing overwrite'];
  return ['promo_status' => 'written', 'post_id' => $post_id, 'reconciled' => true];
}

// If another editor populated ACF first, do not replace their work. A matching
// partial prior write may be safely adopted after exact field verification.
$has_cta = get_field('vg_promo_mode', $post_id) === 'auto' ||
  (int) get_post_meta($post_id, 'vg_promo_ctas', true) > 0;
if ($has_cta && !$matches()) {
  return ['error' => 'ACF promotional fields already contain editorial data; refusing overwrite'];
}
if (!$has_cta) {
  $row = [
    'field_vg_promo_v1_active' => 1,
    'field_vg_promo_v1_heading' => $heading,
    'field_vg_promo_v1_body' => $body,
    'field_vg_promo_v1_url' => $url,
    'field_vg_promo_v1_button' => $button,
    'field_vg_promo_v1_image' => $image,
    'field_vg_promo_v1_closing' => $closing,
    'field_vg_promo_v1_position' => 'auto',
    'field_vg_promo_v1_position_index' => '',
  ];
  update_field('field_vg_promo_v1_items', [$row], $post_id);
  // Switch mode on LAST, after the repeater row exists.
  update_field('field_vg_promo_v1_mode', 'auto', $post_id);
}
if (!$matches()) return ['error' => 'ACF fields did not verify after update_field'];
update_post_meta($post_id, '_article_watcher_promo_signature', $signature);
return ['promo_status' => 'written', 'post_id' => $post_id, 'reconciled' => false];
`}
`.trim();
}
