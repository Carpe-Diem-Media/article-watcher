import { createHash } from 'node:crypto';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { expect, it, vi } from 'vitest';
import { EditorialPreparation } from '../src/editorial-preparation';
import { extractOfflineDocx } from '../src/offline-docx';
import * as docxModule from '../src/offline-docx';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
function files(body: string): Record<string, Uint8Array> {
  return {
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(`<w:document xmlns:w="${word}"><w:body>${body}</w:body></w:document>`),
  };
}
const article = (body: string) => zipSync(files(body));
const p = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</w:t></w:r></w:p>`;

it('preserves ordered paragraphs, Unicode, and inline boundaries', async () => {
  const result = await extractOfflineDocx(article('<w:p><w:r><w:t>“Só”</w:t><w:tab/><w:t xml:space="preserve"> a</w:t><w:br/><w:t>b</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>Volgende</w:t></w:r></w:p>'));
  expect(result).toMatchObject({ outcome: 'complete', text: '“Só”\t a\nb\n\nVolgende', paragraphs: [
    { runs: [{ tokens: [{ kind: 'text', value: '“Só”' }, { kind: 'tab' }, { kind: 'text', value: ' a' }, { kind: 'break' }, { kind: 'text', value: 'b' }] }] },
    { runs: [] }, { runs: [{ tokens: [{ kind: 'text', value: 'Volgende' }] }] },
  ] });
});

it('flags material tables and retains supported text', async () => {
  const result = await extractOfflineDocx(article('<w:p><w:r><w:t>Opening</w:t></w:r></w:p><w:tbl/>'));
  expect(result).toMatchObject({ outcome: 'incomplete', text: 'Opening', diagnostics: [{ code: 'unsupported_word_structure' }] });
});

const MiB = 1024 * 1024;
const mainPart = 'word/document.xml';
const valid = () => files(p('Article'));
const read = (parts: Zippable) => extractOfflineDocx(zipSync(parts));

async function failed(bytes: Uint8Array, code: string) {
  const result = await extractOfflineDocx(bytes);
  expect(result).toMatchObject({ outcome: 'failed', diagnostics: [{ code }] });
  expect(result).not.toHaveProperty('text');
  expect(result).not.toHaveProperty('contentSha256');
}

const sizeXml = (xml: Uint8Array, size: number) =>
  strToU8(new TextDecoder().decode(xml) + '<!--' + 'x'.repeat(size - xml.length - 7) + '-->');

it('accepts the archive ceiling and rejects one additional input byte', async () => {
  const overhead = zipSync({ ...valid(), unused: [new Uint8Array(0), { level: 0 }] }).length;
  const archive = zipSync({ ...valid(), unused: [new Uint8Array(4 * MiB - overhead), { level: 0 }] });
  expect(archive.length).toBe(4 * MiB);
  expect((await extractOfflineDocx(archive)).outcome).toBe('complete');
  await failed(new Uint8Array(4 * MiB + 1), 'docx_archive_limit');
});

it('enforces the entry-count boundary', async () => {
  const parts = valid();
  for (let i = 0; i < 125; i++) parts['unused-' + i] = new Uint8Array(0);
  expect((await read(parts)).outcome).toBe('complete');
  parts.extra = new Uint8Array(0);
  await failed(zipSync(parts), 'docx_entry_count');
});

function entryOffsets(archive: Uint8Array, name: string) {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const eocd = archive.length - 22;
  for (let offset = view.getUint32(eocd + 16, true); offset < eocd;) {
    const length = view.getUint16(offset + 28, true);
    if (new TextDecoder().decode(archive.subarray(offset + 46, offset + 46 + length)) === name) {
      return { view, central: offset, local: view.getUint32(offset + 42, true), eocd };
    }
    offset += 46 + length + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
  throw new Error('Missing test entry');
}

function forgeExpanded(bytes: Uint8Array, key: string, size: number) {
  const { view, central, local } = entryOffsets(bytes, key);
  view.setUint32(central + 24, size, true);
  view.setUint32(local + 22, size, true);
  return bytes;
}

it('uses actual inflation output for the per-entry byte ceiling', async () => {
  expect((await read({ ...valid(), large: new Uint8Array(8 * MiB) })).outcome).toBe('complete');
  const over = zipSync({ ...valid(), large: new Uint8Array(8 * MiB + 1) });
  await failed(over, 'docx_expansion_limit');
  await failed(forgeExpanded(over, 'large', 1), 'docx_expansion_limit');
});

it('uses actual inflation output for the remaining archive budget', async () => {
  const parts = valid();
  const xmlBytes = Object.values(parts).reduce((total, bytes) => total + bytes.length, 0);
  const padding = new Uint8Array(8 * MiB);
  const last = 8 * MiB - xmlBytes;
  const full = { ...parts, a: padding, b: padding, c: padding };
  expect((await read({ ...full, d: new Uint8Array(last), empty: new Uint8Array(0) })).outcome).toBe('complete');
  const over = zipSync({ ...full, d: new Uint8Array(last + 1) });
  await failed(over, 'docx_expansion_limit');
  await failed(forgeExpanded(over, 'd', last), 'docx_expansion_limit');
});

it.each([
  ['CRC', (bytes: Uint8Array) => {
    const { view, central, local } = entryOffsets(bytes, mainPart);
    view.setUint32(central + 16, 0, true);
    view.setUint32(local + 14, 0, true);
  }, 'docx_zip_integrity'],
  ['size', (bytes: Uint8Array) => forgeExpanded(bytes, mainPart, 5), 'docx_zip_integrity'],
  ['compressed input overrun', (bytes: Uint8Array) => {
    const { view, central, local } = entryOffsets(bytes, mainPart);
    view.setUint32(central + 20, 0x100000, true);
    view.setUint32(local + 18, 0x100000, true);
  }, 'docx_expansion_limit'],
  ['method', (bytes: Uint8Array) => {
    const { view, central } = entryOffsets(bytes, mainPart);
    view.setUint16(central + 10, 99, true);
  }, 'docx_unsupported_zip'],
  ['encryption', (bytes: Uint8Array) => {
    const { view, central } = entryOffsets(bytes, mainPart);
    view.setUint16(central + 8, 1, true);
  }, 'docx_unsupported_zip'],
  ['ZIP64 records', (bytes: Uint8Array) => {
    const { view, eocd } = entryOffsets(bytes, mainPart);
    view.setUint16(eocd + 10, 0xffff, true);
  }, 'docx_invalid_zip'],
  ['hidden central entry', (bytes: Uint8Array) => {
    const { view, eocd } = entryOffsets(bytes, mainPart);
    view.setUint16(eocd + 8, 2, true);
    view.setUint16(eocd + 10, 2, true);
  }, 'docx_zip_integrity'],
] as const)('rejects forged %s', async (_case, mutation, code) => {
  const bytes = article(p('Article'));
  mutation(bytes);
  await failed(bytes, code);
});

it('rejects unconsumed bytes after a valid raw DEFLATE stream', async () => {
  const bytes = article(p('Article'));
  const { view, central, local, eocd } = entryOffsets(bytes, mainPart);
  const directoryStart = view.getUint32(eocd + 16, true);
  const expanded = new Uint8Array(bytes.length + 1);
  expanded.set(bytes.subarray(0, directoryStart));
  expanded.set(bytes.subarray(directoryStart), directoryStart + 1);
  const changed = new DataView(expanded.buffer);
  const length = view.getUint32(central + 20, true) + 1;
  changed.setUint32(central + 21, length, true);
  changed.setUint32(local + 18, length, true);
  changed.setUint32(eocd + 17, directoryStart + 1, true);
  await failed(expanded, 'docx_zip_integrity');
});

it('rejects traversals, duplicate normalized names and truncated ZIP files', async () => {
  await failed(zipSync({ ...valid(), '../article': new Uint8Array(0) }), 'docx_invalid_zip');
  await failed(zipSync({ ...valid(), 'WORD/DOCUMENT.XML': new Uint8Array(0) }), 'docx_invalid_zip_path');
  await failed(article(p('Article')).subarray(0, -1), 'docx_invalid_zip');
});

it('enforces the XML part size boundary', async () => {
  const parts = valid();
  expect((await read({ ...parts, [mainPart]: sizeXml(parts[mainPart], 2 * MiB) })).outcome).toBe('complete');
  await failed(zipSync({ ...parts, [mainPart]: sizeXml(parts[mainPart], 2 * MiB + 1) }), 'docx_xml_bytes');
});

const related = (type: string, target: string) => strToU8(
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' + type +
  '" Target="' + target + '"/></Relationships>',
);
const mainRels = 'word/_rels/document.xml.rels';

it('enforces aggregate parsed XML rather than ZIP metadata', async () => {
  const parts = { ...valid(), [mainRels]: related('styles', 'styles.xml') };
  for (const name of Object.keys(parts)) parts[name] = sizeXml(parts[name], 2 * MiB);
  const root = strToU8('<w:styles xmlns:w="' + word + '"/>');
  const archive = { ...parts, 'word/styles.xml': new Uint8Array(0) };
  // Leave room in the aggregate for the fifth parsed part.
  archive[mainPart] = sizeXml(valid()[mainPart], 2 * MiB - root.length);
  archive['word/styles.xml'] = root;
  expect((await read(archive)).outcome).toBe('complete');
  archive['word/styles.xml'] = strToU8(new TextDecoder().decode(root) + ' ');
  await failed(zipSync(archive), 'docx_xml_bytes');
});

it.each([
  ['depth', (extra: number) => '<w:unknown>'.repeat(62 + extra) + '</w:unknown>'.repeat(62 + extra), 'incomplete'],
  ['elements', (extra: number) => '<w:p/>'.repeat(149_991 + extra), 'complete'],
  ['attributes', (extra: number) => '<w:p ' + Array.from({ length: 64 + extra }, (_, i) => 'a' + i + '="x"').join(' ') + '/>', 'complete'],
] as const)('enforces the XML %s boundary', async (_limit, extraBody, outcome) => {
  expect((await extractOfflineDocx(article(p('Article') + extraBody(0)))).outcome).toBe(outcome);
  await failed(article(p('Article') + extraBody(1)), 'docx_xml_structure_limit');
});

it('enforces extracted bytes independently of character count', async () => {
  const text = 'é'.repeat(200_000);
  expect((await extractOfflineDocx(article(p(text)))).outcome).toBe('complete');
  await failed(article(p(text + 'x')), 'docx_text_limit');
});

it('rejects XML DTDs, custom entities, invalid encodings, and invalid package links', async () => {
  const parts = valid();
  const xml = new TextDecoder().decode(parts[mainPart]);
  for (const [source, code] of [
    ['<!DOCTYPE x SYSTEM "https://example.org/x">' + xml, 'docx_xml_doctype'],
    [xml.replace('Article', '&custom;'), 'docx_invalid_xml'],
    ['<?xml version="1.0" encoding="iso-8859-1"?>' + xml, 'docx_xml_encoding'],
    [xml.slice(0, -2), 'docx_invalid_xml'],
  ]) await failed(zipSync({ ...parts, [mainPart]: strToU8(source) }), code);
  await failed(zipSync({ ...parts, [mainPart]: Uint8Array.of(0xff) }), 'docx_invalid_xml');
  await failed(zipSync({ ...parts, '_rels/.rels': related('officeDocument', '../word/document.xml') }), 'docx_relationships');
  await failed(zipSync({ ...parts, '_rels/.rels': related('officeDocument', 'word/missing.xml') }), 'docx_relationships');
  await failed(article('<w:p/>'), 'docx_empty_body');
});

it('resolves heading and quotation style roles without rewriting text', async () => {
  const parts = files('<w:p><w:pPr><w:pStyle w:val="Intro"/></w:pPr><w:r><w:t>Head</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r><w:t>“Speech”</w:t></w:r></w:p>');
  parts[mainRels] = related('styles', 'styles.xml');
  parts['word/styles.xml'] = strToU8(`<w:styles xmlns:w="${word}">
    <w:style w:type="paragraph" w:styleId="Intro"><w:basedOn w:val="Heading1"/></w:style>
    <w:style w:type="paragraph" w:styleId="Heading1"><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/></w:style></w:styles>`);
  expect(await read(parts)).toMatchObject({ outcome: 'complete', text: 'Head\n“Speech”',
    paragraphs: [{ styleId: 'Intro', role: 'heading' }, { styleId: 'Quote', role: 'quotation' }],
  });
});

it.each(['tbl', 'hyperlink', 'numPr', 'fldSimple', 'txbxContent', 'footnoteReference', 'headerReference', 'footerReference',
  'object', 'altChunk', 'ins', 'del', 'moveFrom', 'moveTo'])('explicitly flags unsupported %s', async name => {
  const result = await extractOfflineDocx(article(p('Before') + `<w:${name}/>` + p('After')));
  expect(result).toMatchObject({ outcome: 'incomplete', text: 'Before\nAfter',
    diagnostics: [{ code: 'unsupported_word_structure', part: mainPart, line: 1 }] });
});

const canonicalLines = [
  '1 – Opskrif', 'Herstel jou fiets', '', '2 - Samevatting van artikel',
  'Leer hoe om jou bande reg te maak.', '', '3 - Subopskrif 1', 'Bring jou fiets',
  'Die reëls is eenvoudig: “Bring 2 bande.”', 'Keep the receipt for R250.', '',
  '4 - Oproep tot aksie', 'CTA Opskrif: Fietswerkswinkel', 'CTA Teks: Lees wat jy moet saambring.',
  'CTA Bestemming: https://example.org/fiets?taal=af&groep=2', 'CTA Knoppie: Lees meer',
  'CTA Slot: Sien jou daar.', 'CTA Beeld: none',
];
const expectedRaw = canonicalLines.join('\n');
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const submission = (body: string, plannedPublishAt?: string) => ({
  jobId: 'docx-job', companyId: 'advertiser', media: [],
  featured: { waiver: 'Editor approved no image' }, plannedPublishAt,
  article: { id: 'original', name: 'Word article.DOCX', bytes: article(body) },
});
const now = Date.parse('2026-11-21T12:00:00Z');

it('retains a complete unstructured artifact and original across guarded corrections', async () => {
  const jobs = new EditorialPreparation(['advertiser']);
  const source = submission(p('Original free-form copy'));
  const original = source.article.bytes.slice();
  const received = jobs.receive(source);
  source.article.bytes.fill(0);
  const inFlight = jobs.prepareDocx(source.jobId, now);
  await expect(jobs.prepareDocx(source.jobId, now)).rejects.toThrow();
  expect(() => jobs.cancel(source.jobId, received.revision, 'Competing action')).toThrow();
  const prior = await inFlight;
  expect(prior).toMatchObject({ status: 'needs_attention', extraction: {
    extractor: 'offline-docx@1', outcome: 'complete', text: 'Original free-form copy',
    sourceId: source.article.id, sourceName: source.article.name,
    contentSha256: sha('Original free-form copy'), sourceSha256: sha(original), diagnostics: [],
  }, original: { article: { bytes: original } } });
  expect(prior).not.toHaveProperty('canonical');
  expect(() => jobs.retry(source.jobId, prior.revision, 'Same input')).toThrow();
  const corrected = submission(canonicalLines.map(p).join(''));
  expect(() => jobs.correct(corrected, 'stale', 'Templated copy')).toThrow();
  expect(() => jobs.correct({ ...corrected, companyId: 'different' }, prior.revision, 'Wrong company')).toThrow();
  jobs.correct(corrected, prior.revision, 'Templated copy');
  expect(jobs.get(source.jobId, prior.revision)).toEqual(prior);
  const ready = await jobs.prepareDocx(source.jobId, now);
  const expectedCanonical = expectedRaw.replace('1 – Opskrif', '1 - Opskrif') + '\n';
  expect(ready).toMatchObject({ status: 'ready', canonical: { text: expectedCanonical },
    report: { article: { sourceSha256: sha(corrected.article.bytes), extractedSha256: sha(expectedRaw),
      outputSha256: sha(expectedCanonical) } },
    ingestion: { state: 'not_started' }, publication: { state: 'awaiting_editorial_authorization', exception: 'date_missing' },
  });
  expect(jobs.receive(corrected)).toEqual(ready);
});

it.each([
  ['unsupported structure', canonicalLines.map(p).join('') + '<w:tbl/>', 'unsupported_word_structure', 'incomplete'],
  ['bad CTA', canonicalLines.map(line => p(line.replace('https:', 'http:'))).join(''), 'invalid_cta', 'complete'],
  ['missing CTA image', canonicalLines.map(line => p(line.replace('Beeld: none', 'Beeld: featured'))).join(''), 'cta_media_required', 'complete'],
] as const)('keeps %s out of ready with extraction evidence', async (_label, body, code, outcome) => {
  const jobs = new EditorialPreparation(['advertiser']);
  jobs.receive(submission(body));
  const result = await jobs.prepareDocx('docx-job', now);
  expect(result).toMatchObject({ status: 'needs_attention', reason: { code }, extraction: { outcome } });
  expect(result).not.toHaveProperty('canonical');
});

it.each([
  ['2026-11-21T12:00:00Z', 'late_submission'],
  ['2026-02-30T12:00:00Z', 'invalid_date'],
  ['2026-11-22T12:00:00Z', null],
])('preserves publication safeguards for %s', async (date, exception) => {
  const jobs = new EditorialPreparation(['advertiser']);
  jobs.receive(submission(canonicalLines.map(p).join(''), date));
  expect(await jobs.prepareDocx('docx-job', now)).toMatchObject({
    status: 'ready', ingestion: { state: 'not_started' },
    publication: { state: 'awaiting_editorial_authorization', exception },
  });
});

it('retains diagnostics and source provenance for corrupt DOCX without a text digest', async () => {
  const jobs = new EditorialPreparation(['advertiser']);
  const source = submission(p('Article'));
  source.article.bytes = Uint8Array.of(1, 2, 3);
  jobs.receive(source);
  const result = await jobs.prepareDocx(source.jobId, now);
  expect(result).toMatchObject({ status: 'needs_attention', extraction: {
    outcome: 'failed', sourceSha256: sha(source.article.bytes), diagnostics: [{ code: 'docx_invalid_zip' }],
  } });
  expect(result.extraction).not.toHaveProperty('contentSha256');
});

it('accepts a package-relative ancillary part without allowing a target to escape the package', async () => {
  const parts = {
    ...valid(), [mainRels]: related('customXml', '../customXml/item.xml'),
    'customXml/item.xml': strToU8('<metadata/>'),
  };
  expect((await read(parts)).outcome).toBe('complete');
  await failed(zipSync({ ...parts, [mainRels]: related('customXml', '../../customXml/item.xml') }), 'docx_relationships');
});

it('flags numbering applied through the default paragraph style', async () => {
  const parts = { ...valid(), [mainRels]: related('styles', 'styles.xml'),
    'word/styles.xml': strToU8(`<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:pPr><w:numPr/></w:pPr></w:style></w:styles>`) };
  expect(await read(parts)).toMatchObject({ outcome: 'incomplete', text: 'Article',
    diagnostics: [{ code: 'unsupported_word_structure', detail: expect.stringContaining('style numbering') }] });
});

it('reports unsupported-only material without inventing an extracted content digest', async () => {
  const result = await extractOfflineDocx(article('<w:tbl/>'));
  expect(result).toMatchObject({ outcome: 'incomplete', diagnostics: [{ code: 'unsupported_word_structure' }] });
  expect(result).not.toHaveProperty('contentSha256');
});

it('retries an unexpected offline extraction error only on the same revision', async () => {
  const jobs = new EditorialPreparation(['advertiser']);
  const source = submission(p('Original free-form copy'));
  const before = jobs.receive(source);
  const extractor = vi.spyOn(docxModule, 'extractOfflineDocx').mockRejectedValueOnce(new Error('Local I/O fault'));
  try {
    expect(await jobs.prepareDocx(source.jobId, now)).toMatchObject({
      status: 'failed', revision: before.revision, original: source,
    });
    expect(() => jobs.retry(source.jobId, 'stale', 'Recovered runtime')).toThrow();
    expect(() => jobs.retry(source.jobId, before.revision, '')).toThrow();
    jobs.retry(source.jobId, before.revision, 'Recovered runtime');
    expect(await jobs.prepareDocx(source.jobId, now)).toMatchObject({
      status: 'needs_attention', revision: before.revision, original: source,
      extraction: { outcome: 'complete', contentSha256: sha('Original free-form copy') },
      history: expect.arrayContaining([expect.objectContaining({ state: 'failed' })]),
    });
  } finally {
    extractor.mockRestore();
  }
});

it('retains complete raw content when a line break would split a Word paragraph in the canonical parser', async () => {
  const jobs = new EditorialPreparation(['advertiser']);
  const body = canonicalLines.map(line => line === 'Bring jou fiets'
    ? '<w:p><w:r><w:t>Bring jou fiets</w:t><w:br/><w:t>Bring die kwitansie</w:t></w:r></w:p>' : p(line)).join('');
  jobs.receive(submission(body));
  expect(await jobs.prepareDocx('docx-job', now)).toMatchObject({
    status: 'needs_attention', reason: { code: 'docx_editorial_reconstruction' },
    extraction: { outcome: 'complete', text: expect.stringContaining('Bring jou fiets\nBring die kwitansie') },
  });
});

function withStyles(body: string, styles: string) {
  return zipSync({
    ...files(body), [mainRels]: related('styles', 'styles.xml'),
    'word/styles.xml': strToU8(`<w:styles xmlns:w="${word}">${styles}</w:styles>`),
  });
}

it.each([
  '<w:strike/>', '<w:dstrike/>', '<w:vertAlign w:val="superscript"/>',
  '<w:vertAlign w:val="subscript"/>', '<w:position w:val="-2"/>',
])('blocks canonical readiness for direct, inherited, and default formatting %s', async property => {
  const body = (replacement: string) => canonicalLines.map(line => line === 'Bring jou fiets' ? replacement : p(line)).join('');
  const text = '<w:t>Bring jou fiets</w:t>';
  const cases = [
    article(body(`<w:p><w:r><w:rPr>${property}</w:rPr>${text}</w:r></w:p>`)),
    withStyles(body(`<w:p><w:r><w:rPr><w:rStyle w:val="Derived"/></w:rPr>${text}</w:r></w:p>`),
      `<w:style w:type="character" w:styleId="Derived"><w:basedOn w:val="Parent"/></w:style>
       <w:style w:type="character" w:styleId="Parent"><w:rPr>${property}</w:rPr></w:style>`),
    withStyles(body(p('Bring jou fiets')),
      `<w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:rPr>${property}</w:rPr></w:style>`),
    withStyles(body(p('Bring jou fiets')),
      `<w:style w:type="character" w:styleId="Default" w:default="1"><w:rPr>${property}</w:rPr></w:style>`),
    withStyles(body(p('Bring jou fiets')), `<w:docDefaults><w:rPrDefault><w:rPr>${property}</w:rPr></w:rPrDefault></w:docDefaults>`),
  ];
  for (const bytes of cases) {
    const jobs = new EditorialPreparation(['advertiser']);
    const source = submission('');
    source.article.bytes = bytes;
    jobs.receive(source);
    const result = await jobs.prepareDocx(source.jobId, now);
    expect(result).toMatchObject({ status: 'needs_attention', extraction: {
      outcome: 'incomplete', text: expectedRaw, diagnostics: [{ code: 'unsupported_word_structure' }],
    } });
    expect(result).not.toHaveProperty('canonical');
  }
});

it('preserves separate runs, declared character styles and inherited roles', async () => {
  const body = '<w:p><w:r><w:t>One</w:t></w:r><w:r><w:rPr><w:rStyle w:val="Cited"/>' +
    '<w:strike w:val="0"/><w:dstrike w:val="false"/><w:vertAlign w:val="baseline"/><w:position w:val="0"/>' +
    '</w:rPr><w:t>Two</w:t></w:r><w:r/></w:p>';
  const styles = '<w:style w:type="character" w:styleId="Cited"><w:basedOn w:val="Quote"/></w:style>' +
    '<w:style w:type="character" w:styleId="Quote"><w:name w:val="Quote"/></w:style>';
  expect(await extractOfflineDocx(withStyles(body, styles))).toMatchObject({
    outcome: 'complete', text: 'OneTwo', diagnostics: [],
    paragraphs: [{ runs: [
      { tokens: [{ kind: 'text', value: 'One' }] },
      { styleId: 'Cited', role: 'quotation', tokens: [{ kind: 'text', value: 'Two' }] },
      { tokens: [] },
    ] }],
  });
});

it('exposes extracting while awaiting the extractor and guards competing transitions', async () => {
  const jobs = new EditorialPreparation(['advertiser']);
  const source = submission(p('Original free-form copy'));
  const { revision } = jobs.receive(source);
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof extractOfflineDocx>>>();
  const extractor = vi.spyOn(docxModule, 'extractOfflineDocx').mockReturnValueOnce(pending.promise);
  try {
    const processing = jobs.prepareDocx(source.jobId, now);
    const current = jobs.get(source.jobId);
    expect(current).toMatchObject({ status: 'extracting', revision, history: [
      { state: 'raw_received', revision }, { state: 'raw_validating', revision }, { state: 'extracting', revision },
    ] });
    expect(jobs.receive(source)).toEqual(current);
    expect(() => jobs.cancel(source.jobId, revision, 'Competing cancel')).toThrow();
    expect(() => jobs.retry(source.jobId, revision, 'Competing retry')).toThrow();
    expect(() => jobs.correct(submission(p('Replacement')), revision, 'Competing revision')).toThrow();
    await expect(jobs.prepareDocx(source.jobId, now)).rejects.toThrow();
    pending.resolve(await extractOfflineDocx(source.article.bytes));
    expect(await processing).toMatchObject({ status: 'needs_attention', revision, extraction: { outcome: 'complete' } });
  } finally {
    extractor.mockRestore();
  }
});

it('offers complete unstructured DOCX to the opt-in editor with native run spans', async () => {
  const paragraphs = ['Werkswinkel', 'Leer iets nuuts.', 'Besonderhede', 'Die span help.'];
  const xml = paragraphs.slice(0, 3).map(p).join('') +
    '<w:p><w:r><w:t xml:space="preserve">Die span </w:t></w:r><w:r><w:t>help.</w:t></w:r></w:p>';
  const propose = vi.fn(async () => JSON.stringify({
    version: 1, kind: 'proposal', diagnostics: [],
    blocks: paragraphs.map((text, index) => ({
      role: ['headline', 'summary', 'heading', 'body'][index],
      text,
      refs: index === 3 ? [
        { paragraph: index, run: 0, start: 0, end: 9 },
        { paragraph: index, run: 1, start: 0, end: 5 },
      ] : [{ paragraph: index, run: 0, start: 0, end: text.length }],
    })),
  }));
  const preparation = new EditorialPreparation(['fixture'], {
    profiles: { fixture: 'af' }, propose, authorize: () => false,
  });
  const submission = {
    jobId: 'docx-fixture', companyId: 'fixture', media: [], featured: { waiver: 'Fixture' },
    article: { id: 'source', name: 'article.docx', bytes: article(xml) },
  };
  preparation.receive(submission);
  const fields = [
    'CTA opskrif: Winkel', 'CTA teks: Besoek die winkel.', 'CTA bestemming: https://example.com/winkel',
    'CTA knoppie: Besoek', 'CTA slot: Koop aanlyn.',
  ];
  const pending = preparation.transform(submission.jobId, 0, { cta: { authority: 'Fixture', lines: fields } });
  expect(preparation.get(submission.jobId).status).toBe('extracting');
  const result = await pending;
  expect(result).toMatchObject({
    status: 'needs_attention', extraction: { outcome: 'complete' },
    editorial: { review: { canonical: { text: [
      '1 - Opskrif', paragraphs[0], '2 - Samevatting van artikel', paragraphs[1],
      '3 - Subopskrif 1', ...paragraphs.slice(2), '4 - Oproep tot aksie', ...fields, '',
    ].join('\n') } } },
  });
  expect(result.editorial?.review?.transformation.changes[3].refs).toEqual([
    { paragraph: 3, run: 0, start: 0, end: 9 },
    { paragraph: 3, run: 1, start: 0, end: 5 },
  ]);
  const incomplete = {
    ...submission, jobId: 'incomplete',
    article: { ...submission.article, bytes: article(xml + '<w:tbl/>') },
  };
  preparation.receive(incomplete);
  expect(await preparation.transform(incomplete.jobId, 0)).toMatchObject({
    status: 'needs_attention', extraction: { outcome: 'incomplete' },
  });
  expect(propose).toHaveBeenCalledTimes(1);
});

it('holds a quotation-styled template marker before it can be removed from model coverage', async () => {
  const marker = '<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r><w:t>3 - Subopskrif 1</w:t></w:r></w:p>';
  const lines = ['1 - Opskrif', 'Workshop news', '2 - Samevatting van artikel', 'Meet the team.', '', 'Details', 'Join the workshop.'];
  const body = lines.map((text, index) => index === 4 ? marker : p(text)).join('');
  const styles = '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/></w:style>';
  const propose = vi.fn(async () => JSON.stringify({
    version: 1, kind: 'proposal', diagnostics: [],
    blocks: [1, 3, 5, 6].map((paragraph, i) => ({
      role: ['headline', 'summary', 'heading', 'body'][i],
      text: lines[paragraph],
      refs: [{ paragraph, run: 0, start: 0, end: lines[paragraph].length }],
    })),
  }));
  const service = new EditorialPreparation(['fixture'], {
    profiles: { fixture: 'en' }, propose, authorize: () => true,
  });
  service.receive({
    jobId: 'styled-marker', companyId: 'fixture', media: [], featured: { waiver: 'Fixture' },
    article: { id: 'article', name: 'article.docx', bytes: withStyles(body, styles) },
  });
  const result = await service.transform('styled-marker', 0, { cta: { authority: 'Fixture', lines: [
    'CTA opskrif: Shop', 'CTA teks: See the range.', 'CTA bestemming: https://example.com/sale',
    'CTA knoppie: Browse', 'CTA slot: Visit the shop.',
  ] } });
  expect(result).toMatchObject({ status: 'needs_attention', extraction: { outcome: 'complete' },
    reason: { code: 'unrepresentable_source' } });
  expect(result).not.toHaveProperty('canonical');
  expect(result.editorial?.review).toBeUndefined();
  expect(propose).not.toHaveBeenCalled();
});
