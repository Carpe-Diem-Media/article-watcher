import { readFileSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';

const read = (name: string) => readFileSync(new URL('../fixtures/editorial/' + name, import.meta.url), 'utf8');
const withImage = (text: string) => text.replace('CTA Beeld: none', 'CTA Beeld: featured');
const rtfText = withImage(read('strict-expected.txt')).trimEnd();
const canonical = rtfText.replace('1 – Opskrif', '1 - Opskrif') + '\n';
const cta = canonical.trimEnd().split('\n').slice(-6);
const markdown = withImage(read('Kliënt se kopie.md'));
const markdownCta = markdown.trimEnd().split('\n').slice(-6);
const canonicalMarkdown = [
  '1 - Opskrif', 'Leer om jou fiets te herstel', '',
  '2 - Samevatting van artikel', "Die werkswinkel wys jou hoe om 'n pap band reg te maak.", '',
  '3 - Subopskrif 1', 'Bring jou fiets', 'Jy kan met jou eie fiets oefen.', '',
  '4 - Oproep tot aksie', ...markdownCta, '',
].join('\n');
const docx = (text: string) => zipSync({
  '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
  '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
  'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    text.split('\n').map(line => '<w:p><w:r><w:t xml:space="preserve">' +
      line.replaceAll('&', '&amp;').replaceAll('<', '&lt;') + '</w:t></w:r></w:p>').join('') + '</w:body></w:document>'),
});

const strictRtf = withImage(read('strict-source.rtf'));
export const standingFormats = [
  { name: 'structured.docx', bytes: docx(rtfText), extracted: rtfText, canonical, cta },
  { name: 'structured.md', bytes: strToU8(markdown), extracted: markdown, canonical: canonicalMarkdown, cta: markdownCta },
  { name: 'strict.rtf', bytes: strToU8(strictRtf), extracted: rtfText, canonical, cta },
];

export const standingFormatHolds = [
  { name: 'unstructured.docx', bytes: docx('Workshop news\n“Bring 2 bande.”'), cta, diagnostic: 'malformed_article' },
  { name: 'office-header.rtf', bytes: strToU8(strictRtf.replace('\\uc1', '\\uc1{\\fonttbl{\\f0 Arial;}}')),
    cta, diagnostic: 'rtf_unsupported' },
  { name: 'conflicting.md', bytes: strToU8(markdown),
    cta: markdownCta.map(line => line.replace('Lees meer', 'Bespreek nou')), diagnostic: 'cta_conflict' },
  { name: 'ambiguous.md', bytes: strToU8(markdown), cta: markdownCta },
];
