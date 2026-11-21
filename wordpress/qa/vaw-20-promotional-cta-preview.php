<?php
/**
 * VAW-20 | Promotional CTA — QA preview renderer v0.4.0.
 *
 * TARGET: LIVE WordPress / Astra + Elementor + ACF Pro.
 * SCOPE: Explicit existing QA drafts OR signed Article Watcher CTA drafts; authenticated editor previews only. No database writes.
 * INSTALL: Temporary WPCode PHP snippet (frontend only), using one PHP opener.
 * ROLLBACK: Deactivate this one snippet.
 *
 * IMPORTANT:
 * - This is a narrow proof of rendering, NOT the production renderer.
 * - Existing Elementor 8471 articles are never modified.
 * - Article Watcher v0.3.x imports its closing CTA into post_content; the
 *   new v0.4.0 structured CTA does NOT. It comes from the saved ACF row.
 *   The signature meta key distinguishes these safely.
 * - First repeater row is primary; extra non-empty rows are NOT rendered.
 * - Empty placeholder rows are ignored; editors see a QA-only warning for
 *   populated additional rows that would otherwise be silently skipped.
 *
 * Authority: Plane VAW-20/VAW-6; field contract v0.1.0.
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

// CHANGE ONLY THIS ID if a different verified DRAFT is selected for QA.
if ( ! defined( 'VG_VAW20_QA_POST_ID' ) ) {
    define( 'VG_VAW20_QA_POST_ID', 125152 );
}

/**
 * Verify the exact viewing context. Never render on public articles,
 * archive cards, REST, emails, feeds or the WordPress editor screen.
 */
function vg_vaw20_qa_is_allowed() {
    if ( is_admin() || is_feed() || ! is_preview() || ! is_singular( 'post' ) ) {
        return false;
    }

    $post_id = (int) get_queried_object_id();
    if ( get_post_status( $post_id ) !== 'draft' || ! current_user_can( 'edit_post', $post_id ) ) {
        return false;
    }

    // Explicit existing manual/legacy QA posts remain allowlisted.
    if ( in_array( $post_id, array( 125152, 125175, 125199 ), true ) ) {
        return true;
    }

    // New v0.4.0 imports qualify AUTOMATICALLY, but only after a confirmed
    // source-owned ACF write. No public rendering, no unrelated draft previews.
    $source_id = (string) get_post_meta( $post_id, '_article_watcher_source_file_id', true );
    $signature = (string) get_post_meta( $post_id, '_article_watcher_promo_signature', true );
    return $source_id !== '' && preg_match( '/^[a-f0-9]{64}$/D', $signature ) === 1;
}

/** Count readable words in an eligible Gutenberg block (UTF-8 aware). */
function vg_vaw20_qa_word_count( $html ) {
    $plain = html_entity_decode( wp_strip_all_tags( (string) $html ), ENT_QUOTES | ENT_HTML5, 'UTF-8' );
    preg_match_all( "/[\\p{L}\\p{N}]+(?:[’'\\-][\\p{L}\\p{N}]+)*/u", $plain, $matches );
    return count( $matches[0] );
}

/**
 * Find a safe insertion index between top-level Gutenberg blocks.
 * The word-count target is 60%; prefer a section boundary in 50–67%,
 * otherwise use a complete paragraph boundary in 35–80%.
 *
 * @return int|null Zero-based index BEFORE which the HTML card is inserted.
 */
function vg_vaw20_qa_find_position( array $blocks, $mode, $requested_index ) {
    $total = 0;
    $headings = 0;
    $paragraphs = 0;
    $paragraph_candidates = array();
    $section_candidates   = array();
    $manual_heading       = null;
    $manual_paragraph     = null;

    foreach ( $blocks as $block ) {
        if ( ! empty( $block['innerBlocks'] ) ) {
            // Nested Gutenberg structures are not candidate insertion points.
            continue;
        }
        $name = isset( $block['blockName'] ) ? $block['blockName'] : null;
        if ( $name === 'core/heading' ) {
            $level = isset( $block['attrs']['level'] ) ? (int) $block['attrs']['level'] : 2;
            if ( $level === 2 ) {
                ++$headings;
            }
        }
        if ( $name === 'core/paragraph' ) {
            ++$paragraphs;
        }
        if ( $name === 'core/heading' || $name === 'core/paragraph' ) {
            $total += vg_vaw20_qa_word_count( isset( $block['innerHTML'] ) ? $block['innerHTML'] : '' );
        }
    }

    // Very short articles need an explicit editorial position, not guesswork.
    if ( $total < 40 || $headings < 2 || $paragraphs < 2 ) {
        return null;
    }

    $read_words = 0;
    $heading_num = 0;
    $paragraph_num = 0;
    $seen_paragraph = false;

    foreach ( $blocks as $index => $block ) {
        if ( ! empty( $block['innerBlocks'] ) ) {
            continue;
        }
        $name = isset( $block['blockName'] ) ? $block['blockName'] : null;
        $html = isset( $block['innerHTML'] ) ? $block['innerHTML'] : '';
        if ( $name === 'core/heading' ) {
            $level = isset( $block['attrs']['level'] ) ? (int) $block['attrs']['level'] : 2;
            if ( $level === 2 ) {
                ++$heading_num;
                if ( $heading_num >= 2 && $seen_paragraph ) {
                    $section_candidates[] = array( 'index' => $index, 'ratio' => $read_words / $total );
                    if ( $heading_num === $requested_index ) {
                        $manual_heading = $index;
                    }
                }
            }
            $read_words += vg_vaw20_qa_word_count( $html );
        } elseif ( $name === 'core/paragraph' ) {
            ++$paragraph_num;
            $seen_paragraph = true;
            $read_words += vg_vaw20_qa_word_count( $html );
            if ( $paragraph_num < $paragraphs ) {
                $paragraph_candidates[] = array( 'index' => $index + 1, 'ratio' => $read_words / $total );
            }
            if ( $paragraph_num === $requested_index ) {
                $manual_paragraph = $index + 1;
            }
        }
    }

    if ( $mode === 'before_h2' ) {
        return $manual_heading;
    }
    if ( $mode === 'after_paragraph' ) {
        return $manual_paragraph;
    }
    if ( $mode !== 'auto' ) {
        return null;
    }

    // Prefer a complete section boundary inside the designated reading band.
    $eligible = array_values( array_filter( $section_candidates, static function ( $item ) {
        return $item['ratio'] >= 0.50 && $item['ratio'] <= 0.67;
    } ) );
    if ( empty( $eligible ) ) {
        $eligible = array_values( array_filter( $paragraph_candidates, static function ( $item ) {
            return $item['ratio'] >= 0.35 && $item['ratio'] <= 0.80;
        } ) );
    }
    if ( empty( $eligible ) ) {
        return null;
    }
    usort( $eligible, static function ( $a, $b ) {
        return abs( $a['ratio'] - 0.60 ) <=> abs( $b['ratio'] - 0.60 );
    } );
    return (int) $eligible[0]['index'];
}

/** Build a native Gutenberg HTML block without modifying saved post_content. */
function vg_vaw20_qa_html_block( $html ) {
    return array(
        'blockName'    => 'core/html',
        'attrs'        => array(),
        'innerBlocks'  => array(),
        'innerHTML'    => $html,
        'innerContent' => array( $html ),
    );
}

/**
 * Does a secondary row contain real editorial content?
 * ACF may create blank extra rows pre-filled with default active/button/placement.
 * Defaults alone do not constitute an editorially meaningful CTA.
 */
function vg_vaw20_qa_row_is_populated( array $row ) {
    foreach ( array( 'vg_promo_cta_heading', 'vg_promo_cta_body', 'vg_promo_cta_url',
                    'vg_promo_cta_closing_text', 'vg_promo_cta_image' ) as $key ) {
        $value = $row[ $key ] ?? '';
        if ( is_scalar( $value ) && trim( (string) $value ) !== '' && (string) $value !== '0' ) {
            return true;
        }
        if ( is_array( $value ) && ! empty( $value ) ) {
            return true;
        }
    }
    return false;
}

/** Render the ACF CTA card into a safe Gutenberg boundary on one QA draft. */
function vg_vaw20_qa_content_filter( $content ) {
    if ( ! vg_vaw20_qa_is_allowed() || ! function_exists( 'get_field' ) || ! has_blocks( $content ) ) {
        return $content;
    }

    $post_id = (int) get_queried_object_id();
    if ( (int) get_the_ID() !== $post_id ) {
        return $content;
    }
    if ( preg_match( '~\[elementor-template\b[^\]]*\bid\s*=\s*[\"\']?8471(?:[\"\']|\s|\])~i', $content ) || strpos( $content, 'vg-promo-qa__card' ) !== false ) {
        // Prevent conflicts with the historical Elementor renderer and re-entry.
        return $content;
    }
    if ( get_field( 'vg_promo_mode', $post_id ) !== 'auto' ) {
        return $content;
    }

    // Unformatted ACF data prevents textarea auto-<br> formatting and ensures
    // image values are attachment IDs, not generated HTML or image arrays.
    $rows = get_field( 'vg_promo_ctas', $post_id );
    if ( ! is_array( $rows ) || count( $rows ) < 1 || ! isset( $rows[0] ) || ! is_array( $rows[0] ) ) {
        return $content;
    }

    // The first row has sole authority in this pilot. Never silently promote
    // row 2 or 3 to primary when row 1 is inactive or incomplete.
    $row = $rows[0];
    $additional_populated_rows = 0;
    foreach ( array_slice( $rows, 1 ) as $other_row ) {
        if ( is_array( $other_row ) && vg_vaw20_qa_row_is_populated( $other_row ) ) {
            ++$additional_populated_rows;
        }
    }
    if ( empty( $row['vg_promo_cta_active'] ) ) {
        return $content;
    }

    $heading = trim( (string) ( $row['vg_promo_cta_heading'] ?? '' ) );
    $body = trim( (string) ( $row['vg_promo_cta_body'] ?? '' ) );
    $url_raw = trim( (string) ( $row['vg_promo_cta_url'] ?? '' ) );
    $button = trim( (string) ( $row['vg_promo_cta_button_label'] ?? '' ) );
    $closing = trim( (string) ( $row['vg_promo_cta_closing_text'] ?? '' ) );

    $url_parts = wp_parse_url( $url_raw );
    if ( $heading === '' || $body === '' || $button === '' || strlen( $heading ) > 720 || strlen( $button ) > 260 || strlen( $body ) > 12000 ||
         ! is_array( $url_parts ) || strtolower( $url_parts['scheme'] ?? '' ) !== 'https' ||
         empty( $url_parts['host'] ) || isset( $url_parts['user'] ) || isset( $url_parts['pass'] ) ) {
        return $content; // Incomplete or unsafe CTA: fail closed.
    }
    $url = esc_url( $url_raw, array( 'https' ) );
    if ( $url === '' ) {
        return $content;
    }

    $blocks = parse_blocks( $content );
    $placement = (string) ( $row['vg_promo_cta_placement'] ?? 'auto' );
    $placement_number = max( 0, (int) ( $row['vg_promo_cta_placement_index'] ?? 0 ) );
    $insert_at = vg_vaw20_qa_find_position( $blocks, $placement, $placement_number );
    if ( $insert_at === null ) {
        return $content; // No eligible complete block boundary.
    }

    $image = '';
    $image_id = absint( $row['vg_promo_cta_image'] ?? 0 );
    if ( $image_id > 0 ) {
        $image = wp_get_attachment_image( $image_id, 'medium', false, array( 'class' => 'vg-promo-qa__image', 'loading' => 'lazy' ) );
    }

    $card = '<aside class="vg-promo-qa__card" aria-label="Geborgde promosie">'
          . '<div class="vg-promo-qa__copy">'
          . '<h3 class="vg-promo-qa__heading">' . esc_html( $heading ) . '</h3>'
          . '<p class="vg-promo-qa__description">' . nl2br( esc_html( $body ) ) . '</p>'
          . '<a class="vg-promo-qa__button" href="' . $url . '" rel="sponsored">' . esc_html( $button ) . '</a>'
          . '</div>'
          . ( $image ? '<div class="vg-promo-qa__media">' . $image . '</div>' : '' )
          . '</aside>';

    array_splice( $blocks, $insert_at, 0, array( vg_vaw20_qa_html_block( $card ) ) );

    // QA-only visible message so extra populated rows cannot be silently lost.
    // Production multi-row placement is separate and not enabled here.
    if ( $additional_populated_rows > 0 ) {
        $warning = '<p class="vg-promo-qa__notice" role="status">'
                 . esc_html( sprintf( '%d ekstra promosiekaartjie(s) is gestoor maar word nie in hierdie toets vertoon nie.', $additional_populated_rows ) )
                 . '</p>';
        array_splice( $blocks, $insert_at + 1, 0, array( vg_vaw20_qa_html_block( $warning ) ) );
    }

    // v0.3.x imported drafts have a hardcoded closing CTA; do not add another.
    // v0.4.0 structured imports deliberately omit that paragraph. Their
    // ACF signature authorises dynamic closing output from the same row.
    $imported_from_watcher = (string) get_post_meta( $post_id, '_article_watcher_source_file_id', true ) !== '';
    $signed_acf_import = preg_match( '/^[a-f0-9]{64}$/D',
        (string) get_post_meta( $post_id, '_article_watcher_promo_signature', true ) ) === 1;
    // An exact closing phrase already in the editorial body must not be
    // repeated (even on a manually created article).
    $closing_already_in_body = $closing !== '' && stripos(
        html_entity_decode( wp_strip_all_tags( $content ), ENT_QUOTES | ENT_HTML5, 'UTF-8' ),
        $closing
    ) !== false;
    if ( ( ! $imported_from_watcher || $signed_acf_import ) && $closing !== '' && ! $closing_already_in_body ) {
        $closing_html = '<p class="vg-promo-qa__closing"><a rel="sponsored" href="' . $url . '">'
                      . esc_html( $closing ) . '</a></p>';
        $blocks[] = vg_vaw20_qa_html_block( $closing_html );
    }

    return serialize_blocks( $blocks );
}
add_filter( 'the_content', 'vg_vaw20_qa_content_filter', 8 );

/** QA-only styles; must later be migrated to the site's agreed style system. */
function vg_vaw20_qa_styles() {
    if ( ! vg_vaw20_qa_is_allowed() ) {
        return;
    }
    echo <<<'VG_PROMO_QA_CSS'
    <style id="vg-vaw20-qa-style-v040">
      .vg-promo-qa__card{--vg-promo-accent:#edc001;display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:1.5rem;align-items:center;border-left:3px solid var(--vg-promo-accent);padding:1.25rem;margin:2rem 0;background:#fffdf4}
      .vg-promo-qa__heading{color:#3c414b;font-size:1.2rem;line-height:1.4;margin:0 0 .65rem}
      .vg-promo-qa__description{color:#3c414b;margin:0 0 1rem;line-height:1.55}
      .vg-promo-qa__button{display:inline-block;background:#665100;color:#fff!important;font-size:.9rem;font-weight:700;border-radius:999px;padding:.55rem 1.1rem;text-decoration:none}
      .vg-promo-qa__button:hover,.vg-promo-qa__button:focus{background:#423400;color:#fff!important}
      .vg-promo-qa__media{min-width:0;text-align:center}
      .vg-promo-qa__image{width:min(100%,160px);height:auto;aspect-ratio:1/1;object-fit:cover;border-radius:50%;display:inline-block}
      .vg-promo-qa__closing a{color:#665100;font-weight:700;text-decoration:underline}
      .vg-promo-qa__notice{font-size:.85rem;padding:.6rem .8rem;background:#fff3cd;border-left:3px solid #c58300;color:#493700}
      @media(max-width:640px){.vg-promo-qa__card{grid-template-columns:1fr}.vg-promo-qa__media{order:-1}}
    </style>
VG_PROMO_QA_CSS;
}
add_action( 'wp_head', 'vg_vaw20_qa_styles', 99 );
