/** VAW-6: explicit promotional source contract and fail-closed ACF writer tests. */
import {describe, expect, it} from 'vitest';
import {parseAdvertorial,buildArticleHtml} from '../src/article-content';
import {parsePromotionCtaLines, isSafePromotionUrl, SourcePromotionError, type PromotionSpec} from '../src/promo-cta';
import {buildAcfPromotionPhp} from '../src/promo-wordpress';

const validLines = [
  'CTA opskrif: Beplan jou geleentheid',
  'CTA teks: Duidelike tegniese voorbereiding.',
  'CTA bestemming: https://example.com/vaw-32-qa',
  'CTA knoppie: Lees meer',
  'CTA slot: Kontak ons vir meer besonderhede.',
  'CTA beeld: featured',
];
const valid = parsePromotionCtaLines(validLines);
const promo:PromotionSpec = valid.kind==='structured'? valid.value: (()=>{throw Error('test fixture invalid')})();
const source=(lines:string[])=>`1 – Opskrif
Voorbeeld QA titel
2 – Samevatting van artikel
Kort QA opsomming.
3 – Subopskrif 1
Eerste afdeling
Die eerste artikel paragraaf staan hier.
4 – Subopskrif 2
Tweede afdeling
Die tweede artikel paragraaf staan hier.
5 – Oproep tot aksie
${lines.join('\n')}
6 – Google sleutelwoorde en -frases
#toets`;

describe('Article Watcher v0.4.0 source CTA',()=>{
  it('parses explicit labelled fields without duplicating closing text in saved WordPress content',()=>{
    const parsed=parseAdvertorial(source(validLines));
    expect(parsed.promotion).toMatchObject({kind:'structured',value:{
      heading:'Beplan jou geleentheid',buttonLabel:'Lees meer',image:'featured',placement:'auto',
    }});
    const content=buildArticleHtml(parsed);
    expect(content).not.toContain('Kontak ons vir meer besonderhede.');
    expect(content).not.toContain('<a href=');
    expect(content).not.toContain('CTA bestemming:');
    expect(content.match(/<h2 /g)).toHaveLength(2);
  });
  it('preserves legacy free-text CTA and never manufactures missing field values',()=>{
    const parsed=parseAdvertorial(source(['Besoek https://example.com vir meer besonderhede.']));
    expect(parsed.promotion.kind).toBe('unstructured');
    expect(buildArticleHtml(parsed)).toContain('href="https://example.com"');
  });
  it('accepts optional CTA image omission as none (not a guessed thumbnail)',()=>{
    const p=parsePromotionCtaLines(validLines.slice(0,5));
    expect(p.kind==='structured'&&p.value.image).toBe('none');
  });
  it.each([
    ['missing destination',validLines.filter(x=>!x.startsWith('CTA bestemming:'))],
    ['empty text',validLines.map(x=>x.startsWith('CTA teks:')?'CTA teks: ':x)],
    ['unsafe javascript',validLines.map(x=>x.startsWith('CTA bestemming:')?'CTA bestemming: javascript:alert(1)':x)],
    ['http scheme',validLines.map(x=>x.startsWith('CTA bestemming:')?'CTA bestemming: http://example.com':x)],
    ['localhost',validLines.map(x=>x.startsWith('CTA bestemming:')?'CTA bestemming: https://localhost':x)],
    ['credentials in URL',validLines.map(x=>x.startsWith('CTA bestemming:')?'CTA bestemming: https://name:pass@example.com':x)],
    ['duplicate label',[...validLines,'CTA opskrif: Dubbel']],
    ['unknown CTA key',[...validLines,'CTA teiken: Meer']],
    ['unlabelled content',[...validLines,'Nog n paragraaf']],
    ['unexpected image mode',validLines.map(x=>x.startsWith('CTA beeld:')?'CTA beeld: guessed':x)],
    ['HTML injection',validLines.map(x=>x.startsWith('CTA opskrif:')?'CTA opskrif: <script>':x)],
  ])('rejects %s instead of creating incomplete active ACF fields',(_label,lines)=>{
    expect(()=>parseAdvertorial(source(lines))).toThrow(SourcePromotionError);
  });
  it('escapes structured closing text instead of injecting supplied HTML',()=>{
    const parsed=parseAdvertorial(source(validLines.map(line=>line.startsWith('CTA slot:')
      ? 'CTA slot: Kom ons gesels & bespreek.' :line)));
    expect(parsed.promotion.kind==='structured'&&parsed.promotion.value.closingText).toBe('Kom ons gesels & bespreek.');
    expect(buildArticleHtml(parsed)).not.toContain('Kom ons gesels');
  });
  it('allows only public HTTPS domains, not private URLs or credentials',()=>{
    for(const url of ['http://example.com','https://localhost','https://127.0.0.1/','https://[::1]/','https://user:password@example.com','https://intranet.internal','https://example.com/<x>']) {
      expect(isSafePromotionUrl(url)).toBe(false);
    }
    expect(isSafePromotionUrl('https://www.example.co.za/ontdek?source=promosie')).toBe(true);
  });
  it('generates PHP with exact ACF field keys and ownership/draft protection',()=>{
    const code=buildAcfPromotionPhp(125500,'graph-file-id','etag-source',promo,125501);
    for(const snippet of [
      "get_post_status($post_id) !== 'draft'", "_article_watcher_source_file_id",
      "field_vg_promo_v1_items", "field_vg_promo_v1_mode",
      "field_vg_promo_v1_heading", "field_vg_promo_v1_body",
      "field_vg_promo_v1_url", "field_vg_promo_v1_button",
      "field_vg_promo_v1_image", "field_vg_promo_v1_closing",
      "field_vg_promo_v1_position", "_article_watcher_promo_signature",
      "if ($has_cta && !$matches())", "get_field('vg_promo_ctas', $post_id)",
    ]) expect(code).toContain(snippet);
    expect(code).not.toContain('wp_publish_post(');
    expect(code).not.toContain('wp_update_post(');
    expect(code).not.toContain('get_field(\'vg_promo_ctas\', $post_id, false)');
  });
  it('rejects invalid image ID and unsafe promotion payload before generating PHP',()=>{
    expect(()=>buildAcfPromotionPhp(1,'id','etag',promo,-1)).toThrow();
    expect(()=>buildAcfPromotionPhp(0,'id','etag',promo,1)).toThrow();
    expect(()=>buildAcfPromotionPhp(1,'id','etag',{...promo,url:'http://example.com'},1)).toThrow();
  });
});
