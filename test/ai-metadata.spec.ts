/** Validate fallback behaviour when Cloudflare AI sends broken/truncated JSON. */
import { describe, expect, it } from 'vitest';
import { rewriteArticleWithWorkersAI, type Env } from '../src/index';
import { type ParsedAdvertorial } from '../src/article-content';

const parsed: ParsedAdvertorial = {
  headline: 'Advertensie titel',
  summary: 'Betroubare tegniese dienste vir ondernemings.',
  sections: [
    { heading: 'Eerste opskrif', paragraphs: ['Die eerste paragraaf bevat nuttige feite.'] },
    { heading: 'Tweede opskrif', paragraphs: ['Die tweede paragraaf bevat nuttige feite.'] },
    { heading: 'Derde opskrif', paragraphs: ['Die derde paragraaf bevat nuttige feite.'] },
  ],
  callToAction: 'Besoek voorbeeld.co.za vir meer besonderhede.',
  promotion: {kind:'unstructured',legacyClosingText:'Besoek voorbeeld.co.za vir meer besonderhede.'},
  seoKeywords: ['Tegniese dienste'],
};

const client = { company_name: 'Toetskliënt', style_notes: null };

describe('Short-output AI editorial metadata with safe deterministic body', () => {
  it('does not fail the entire WordPress draft when AI returns truncated JSON', async () => {
    const env = { AI: { run: async () => ({ response: '{"title":"Onvolledig' }) } } as unknown as Env;
    const result = await rewriteArticleWithWorkersAI(env, client as never, 'test.rtf', parsed);
    expect(result.editorial_status).toBe('deterministic_fallback');
    expect(result.title).toBe(parsed.headline);
    expect(result.content_html).toContain('Die tweede paragraaf bevat nuttige feite.');
    expect(result.content_html).not.toContain('Onvolledig');
    expect(result.content_html).toContain('href="https://voorbeeld.co.za"');
  });

  it('uses AI suggestions for short metadata, but preserves original body and CTA', async () => {
    const suggestions = {
      title: 'Geredigeerde titel',
      excerpt: 'Geredigeerde kort opsomming.',
      headings: ['Geredigeerde eerste opskrif', 'Geredigeerde tweede opskrif', 'Geredigeerde derde opskrif'],
      focus_keyword: 'Tegniese dienste',
    };
    const env = { AI: { run: async () => ({ response: suggestions }) } } as unknown as Env;
    const result = await rewriteArticleWithWorkersAI(env, client as never, 'test.rtf', parsed);
    expect(result.editorial_status).toBe('ai_metadata_edited');
    expect(result.title).toBe('Geredigeerde titel');
    expect(result.content_html).toContain('Geredigeerde derde opskrif');
    expect(result.content_html).toContain('Die derde paragraaf bevat nuttige feite.');
    expect(result.content_html).toContain('Besoek');
  });
});


describe('Variable-length AI editorial heading contract', () => {
  it('preserves all eight headings and paragraphs in order when AI returns matching suggestions', async () => {
    const sections = Array.from({length: 8}, (_, index) => ({
      heading: `Bron subopskrif ${index + 1}`,
      paragraphs: [`Unieke paragraaf ${index + 1} van die dokument.`],
    }));
    const source = {...parsed, sections};
    const editedHeadings = sections.map((_, index) => `Geredigeerde subopskrif ${index + 1}`);
    const env = {AI:{run:async () => ({response:{
      title:'Opgedateerde titel', excerpt:source.summary, headings: editedHeadings, focus_keyword:'Tegniese dienste',
    }})}} as unknown as Env;
    const result = await rewriteArticleWithWorkersAI(env, client as never, 'eight.md', source);
    expect(result.editorial_status).toBe('ai_metadata_edited');
    expect((result.content_html.match(/<h2/g) || [])).toHaveLength(8);
    for(let i=1;i<=8;i++) {
      expect(result.content_html).toContain(`Geredigeerde subopskrif ${i}`);
      expect(result.content_html).toContain(`Unieke paragraaf ${i} van die dokument.`);
    }
  });

  it('rejects an AI heading-array with fewer entries without dropping source sections', async () => {
    const sections = Array.from({length: 5}, (_, index) => ({
      heading: `Bron ${index + 1}`,
      paragraphs: [`Oorspronklike paragraaf ${index + 1}.`],
    }));
    const source = {...parsed, sections};
    const env = {AI:{run:async () => ({response:{
      title:'Ingekort', excerpt:source.summary, headings:['Net een'], focus_keyword:'Tegnies',
    }})}} as unknown as Env;
    const result = await rewriteArticleWithWorkersAI(env, client as never, 'five.md', source);
    expect(result.editorial_status).toBe('deterministic_fallback');
    expect(result.content_html.match(/<h2/g)).toHaveLength(5);
    expect(result.content_html).not.toContain('Net een');
    for(let i=1;i<=5;i++) expect(result.content_html).toContain(`Oorspronklike paragraaf ${i}.`);
  });
});
