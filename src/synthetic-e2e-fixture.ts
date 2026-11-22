import { strToU8, zipSync } from 'fflate';

export const body = ['Workshop news', 'Meet the team.', 'Details', 'Product A costs R99.', 'Our team can help.'];
// ZIP records use local calendar fields, so construct a fixed local time.
export const rawDocument = zipSync({
  '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
  '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
  'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body.map(line => '<w:p><w:r><w:t>' + line + '</w:t></w:r></w:p>').join('') + '</w:body></w:document>'),
}, { mtime: new Date(2020, 0, 1) });
export const rawImage = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwaDgAAAKEAYEml6crAAAAAElFTkSuQmCC', 'base64',
));
export const ctaLines = ['CTA opskrif: Shop', 'CTA teks: See the range.', 'CTA bestemming: https://example.com/range',
  'CTA knoppie: Browse', 'CTA slot: Visit the shop.', 'CTA beeld: featured'];
