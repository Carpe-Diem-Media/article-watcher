/** Regression tests for the Word RTF and Afrikaans advertiser-template failure. */
import { describe, expect, it } from 'vitest';
import { extractRtfText, parseAdvertorial, buildArticleHtml } from '../src/article-content';

const SAMPLE_RTF = String.raw`{\rtf1\ansi\ansicpg1252\uc1
{\fonttbl{\f0\fnil Calibri;}}{\*\generator Word;}{\stylesheet{\s0 Normal;}}
{\*\unknownexternal 0123456789abcdef}
\pard Promosie-artikel\par
1 \endash  Opskrif\par
The THEME or MAIN IDEA of article\par
\u8217?n Tegniese oplossing vir 'n geleentheid\par
[10 woorde + bold + sonder punt]\par
2 \endash Samevatting van artikel\par
Focus on the WHAT, WHO, WHY and HOW\par
Die onderneming bied beligting en klank.\par
3 \endash Subopskrif 1 (van 3)\par
Attract attention, be SPECIFIC and PRACTICAL, NOT vague\par
Beligting vir professionele geleenthede\par
Teks 1\par
Ons bied beligting vir elke lokaal.\par
Nog 'n paragraaf.\par
4 \endash Subopskrif 2 (van 3)\par
Klank vir geleenthede\par
Teks 2\par
Ons verskaf klank.\par
5 \endash Subopskrif 3 (van 3)\par
Verho\'eb en strukture\par
Teks 3\par
Ons bou verho\'eb en strukture.\par
6 \endash Oproep tot aksie\par
What people should DO and WHY, NOT Learn more\par
Besoek voorbeeld.co.za of e-pos redaksie@voorbeeld.co.za.\par
7 \endash Google sleutelwoorde en -frases\par
#Beligting vir geleenthede\par
8 \endash Hashtags\par
#Verkoop\par
9 \endash Teikenmark\par
Veldtog\par
}`;

describe('RTF extraction and first advertiser-template baseline', () => {
  it('removes nested RTF metadata, preserves Unicode and converts paragraphs', () => {
    const text = extractRtfText(SAMPLE_RTF);
    expect(text).toContain('1 – Opskrif');
    expect(text).toContain('’n Tegniese oplossing');
    expect(text).toContain('Verhoë en strukture');
    expect(text).not.toContain('Calibri');
    expect(text).not.toContain('0123456789abcdef');
    expect(text).not.toContain('\\fonttbl');
  });

  it('extracts all 3 article sections, CTA and SEO keyword without campaign instructions', () => {
    const article = parseAdvertorial(extractRtfText(SAMPLE_RTF));
    expect(article.headline).toBe('’n Tegniese oplossing vir \'n geleentheid');
    expect(article.sections).toHaveLength(3);
    expect(article.sections[0].paragraphs).toEqual(['Ons bied beligting vir elke lokaal.', "Nog 'n paragraaf."]);
    expect(article.callToAction).toContain('redaksie@voorbeeld.co.za');
    expect(article.seoKeywords).toEqual(['Beligting vir geleenthede']);
    const html = buildArticleHtml(article);
    expect(html).toContain('href="mailto:redaksie@voorbeeld.co.za"');
    expect(html).toContain('href="https://voorbeeld.co.za"');
    expect(html).not.toContain('Hashtags');
    expect(html).not.toContain('Veldtog');
    expect(html.match(/<!-- wp:heading -->/g)).toHaveLength(3);
  });

  it('encodes untrusted advertiser HTML as text, including in the CTA', () => {
    const article = parseAdvertorial(extractRtfText(SAMPLE_RTF));
    article.sections[0].paragraphs[0] = '<script>alert(1)</script>';
    article.callToAction = '<img src=x onerror=alert(1)> voorbeeld.co.za';
    const html = buildArticleHtml(article);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
  });

  it('fails closed for a non-advertorial RTF layout', () => {
    expect(() => parseAdvertorial('A blog with no template')).toThrow(/Unsupported or incomplete/);
    expect(() => extractRtfText('This is not RTF')).toThrow(/not an RTF/);
  });
});


describe('Markdown advertorial template normalization', () => {
  it('parses Markdown headings that use the exact numbered editorial template', () => {
    const markdown = `# 1 – Opskrif
**My artikel**
## 2 – Samevatting van artikel
Opsomming van die artikel.
## 3 – Subopskrif 1
**Eerste subopskrif**
Eerste paragraaf.
## 4 – Subopskrif 2
Tweede subopskrif
Tweede paragraaf.
## 5 – Subopskrif 3
Derde subopskrif
Derde paragraaf.
## 6 – Oproep tot aksie
Besoek voorbeeld.co.za.
## 7 – Google sleutelwoorde en -frases
#Sleutelwoord`;
    const parsed = parseAdvertorial(markdown);
    expect(parsed.headline).toBe('My artikel');
    expect(parsed.sections.map(s => s.heading)).toEqual(['Eerste subopskrif','Tweede subopskrif','Derde subopskrif']);
    expect(parsed.callToAction).toContain('voorbeeld.co.za');
  });
  it('rejects free-form Markdown without required advertorial sections', () => {
    expect(() => parseAdvertorial('# My blog\nJust some text')).toThrow(/Unsupported or incomplete/);
  });
});


describe('Numbered advertorial templates with variable-length article bodies', () => {
  /** Synthetic source matching the 1 title, 2 summary, N headings, CTA, SEO pattern. */
  function sourceWithSections(count: number): string {
    const lines = ['# 1 – Opskrif', '**Toetsartikel oor Afrikaanse geleenthede**',
      '## 2 – Samevatting van artikel', 'Samevatting vir ons kliënt.'];
    for (let i = 1; i <= count; i++) {
      lines.push(`## ${i + 2} – Subopskrif ${i} (van ${count})`,
        `Afdeling ${i}: Unieke opskrif`, `Teks ${i}`,
        `Hierdie is die unieke paragraaf ${i} van ${count}.`);
    }
    lines.push(`## ${count + 3} – Oproep tot aksie`,
      'Kontak ons via info@voorbeeld.co.za.',
      `## ${count + 4} – Google sleutelwoorde en -frases`,
      '#Geleenthede', `## ${count + 5} – Hashtags`, '#Promo',
      `## ${count + 6} – Teikenmark`, 'Veldtog: Bereik');
    return lines.join('\n');
  }

  for (const count of [1, 3, 5, 8, 10]) {
    it(`extracts and renders all ${count} sections with a CTA in the correct dynamic position`, () => {
      const parsed = parseAdvertorial(sourceWithSections(count));
      expect(parsed.sections).toHaveLength(count);
      expect(parsed.callToAction).toBe('Kontak ons via info@voorbeeld.co.za.');
      const html = buildArticleHtml(parsed);
      const positions: number[] = [];
      for (let i = 1; i <= count; i++) {
        const para = `Hierdie is die unieke paragraaf ${i} van ${count}.`;
        expect(html).toContain(para);
        positions.push(html.indexOf(para));
      }
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expect((html.match(/<!-- wp:heading -->/g) || [])).toHaveLength(count);
      expect(html).not.toContain('Veldtog');
      expect(html).not.toContain('#Promo');
    });
  }

  it('rejects missing middle body section rather than silently dropping words', () => {
    const source = sourceWithSections(5).replace(/## 5 – Subopskrif 3[\s\S]*?(?=## 6 – Subopskrif 4)/, '');
    expect(() => parseAdvertorial(source)).toThrow(/Unsupported or incomplete/);
  });
  it('rejects a duplicate or out-of-order numbered heading', () => {
    const source = sourceWithSections(5).replace('## 6 – Subopskrif 4', '## 5 – Subopskrif 4');
    expect(() => parseAdvertorial(source)).toThrow(/duplicate or out-of-order/);
  });
  it('rejects numbered sections the parser does not recognise', () => {
    const source = sourceWithSections(3).replace('## 6 – Oproep tot aksie', '## 6 – Ander onbekende afdeling');
    expect(() => parseAdvertorial(source)).toThrow(/unrecognised numbered heading/);
  });
  it('rejects a CTA before the last subsection', () => {
    const source = sourceWithSections(3).replace('## 5 – Subopskrif 3 (van 3)', '## 5 – Oproep tot aksie');
    expect(() => parseAdvertorial(source)).toThrow(/Unsupported or incomplete/);
  });
  it('rejects section indexes over the bounded maximum', () => {
    expect(() => parseAdvertorial(sourceWithSections(25))).toThrow(/max 24/);
  });
});
