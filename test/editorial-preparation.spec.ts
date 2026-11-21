/// <reference types="vite/client" />
/// <reference types="node" />
import af from './fixtures/editorial/Kliënt se kopie.md?raw';
import en from './fixtures/editorial/submission 9.txt?raw';
import rtf from './fixtures/editorial/strict-source.rtf?raw';
import expectedRtfText from './fixtures/editorial/strict-expected.txt?raw';
import { createHash } from 'node:crypto';
import { extractOfflineRtf } from '../src/offline-rtf';
import { describe, expect, it, vi } from 'vitest';
import { parseAdvertorial } from '../src/article-content';
import { EditorialPreparation, type Submission } from '../src/editorial-preparation';

const fixtures = ['Kliënt se kopie.md', 'submission 9.txt'];
const now = Date.parse('2026-11-21T10:00:00Z');
const bytes = (text: string) => new TextEncoder().encode(text);
const image = {
  id: 'photo-91', name: 'Camera 042.png',
  bytes: Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPuoAAAAASUVORK5CYII='), char => char.charCodeAt(0)),
};

function submission(english = false): Submission {
  const name = fixtures[Number(english)];
  return {
    jobId: english ? 'job-2' : 'job-1',
    companyId: english ? 'english-client' : 'afrikaans-client',
    article: { id: 'article', name, bytes: bytes(english ? en : af) },
    media: english ? [image] : [],
    featured: english ? { sourceId: image.id } : { waiver: 'Client approved text only' },
  };
}

function preparation() {
  return new EditorialPreparation(['english-client', 'afrikaans-client']);
}

function edit(source: Submission, replace: (value: string) => string) {
  return { ...source, article: { ...source.article, bytes: bytes(replace(new TextDecoder().decode(source.article.bytes))) } };
}

describe('offline editorial preparation', () => {
  it.each([false, true])('validates the actual Afrikaans template for English prose=%s', english => {
    const source = submission(english);
    const jobs = preparation();
    const received = jobs.receive(source);
    const result = jobs.prepare(source.jobId, now);
    expect(received.status).toBe('raw_received');
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('Expected a candidate');
    expect(result.history.map(event => event.state)).toEqual([
      'raw_received', 'raw_validating', 'extracting', 'editing', 'canonical_validating', 'ready',
    ]);
    expect(result.canonical.name).toBe(source.jobId + '.txt');
    const parsed = parseAdvertorial(result.canonical.text);
    expect(parsed.promotion).toMatchObject({ kind: 'structured', value: {
      url: english ? 'https://example.org/bicycles?lang=en' : 'https://example.org/fiets?taal=af',
    } });
    expect(result.original.article).toEqual(source.article);
    expect(result.original.media).toEqual(source.media);
    expect(result.report.article.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.report.article.extractedSha256).toBe(result.report.article.sourceSha256);
    expect(result.report.article.outputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.report.article.lineChanges.length).toBe(english ? 0 : 4);
    expect(result.canonical.featured?.name).toBe(english ? 'job-2.featured.png' : undefined);
    expect(result.publication.exception).toBe('date_missing');
    expect(result.ingestion.state).toBe('not_started');
    expect(result.publication.state).toBe('awaiting_editorial_authorization');
  });

  it('reports BOM, line ending and final newline changes without losing source bytes', () => {
    const jobs = preparation();
    const source = edit(submission(), text => '\uFEFF' + text.trimEnd().replace(/\n/g, '\r\n'));
    jobs.receive(source);
    const result = jobs.prepare(source.jobId, now);
    expect(result).toMatchObject({ status: 'ready', report: { article: {
      removedUtf8Bom: true, normalizedLineEndings: true, addedFinalNewline: true,
    } } });
    expect(result.original.article.bytes).toEqual(source.article.bytes);
  });

  it.each([
    ['malformed_article', (s: string) => s.replace('2 - Samevatting', '3 - Samevatting')],
    ['missing_structured_cta', (s: string) => s.replace(/CTA Opskrif:[\s\S]*/, 'Kontak ons.')],
    ['malformed_article', (s: string) => s.split('## 4 - Oproep')[0]],
    ['invalid_cta', (s: string) => s.replace('https://example.org', 'http://example.org')],
    ['invalid_cta', (s: string) => s.replace('https://example.org', 'https:example.org')],
    ['invalid_cta', (s: string) => s.replace('https://example.org', 'https://client.internal.')],
    ['invalid_cta', (s: string) => s.replace(/^CTA Knoppie:.*\n/m, '')],
    ['ambiguous_text', (s: string) => 'A note from the client\n' + s],
    ['ambiguous_text', (s: string) => s.replace('Leer om jou fiets te herstel', 'Leer om jou fiets te herstel\nAn alternate title')],
    ['ambiguous_text', (s: string) => s.replace('Jy kan met jou eie fiets oefen.', 'Jy kan met jou eie fiets oefen.\nTeks 2')],
    ['invalid_text', () => '  '],
    ['unsafe_text', (s: string) => s.replace('Bring jou fiets', '<img src="https://example.org/x">')],
  ])('routes %s to needs_attention without a candidate', (code, replace) => {
    const jobs = preparation();
    jobs.receive(edit(submission(), replace));
    expect(jobs.prepare('job-1', now)).toMatchObject({ status: 'needs_attention', reason: { code } });
    expect(jobs.get('job-1')).not.toHaveProperty('canonical');
  });

  it('preserves explicit Google keyword phrases and empty optional placeholders', () => {
    const jobs = preparation();
    const tail = '## 5 - Google sleutelwoorde\n#Fiets Herstel\n#Werkswinkel\n6 - Hashtags\n7 - Teikenmark\n';
    const source = edit(submission(), text => text + tail);
    jobs.receive(source);
    const result = jobs.prepare(source.jobId, now);
    if (result.status !== 'ready') throw new Error('Expected a candidate');
    expect(result.canonical.text).toContain(tail.replace('## 5', '5'));
    expect(parseAdvertorial(result.canonical.text).seoKeywords).toEqual(['Fiets Herstel', 'Werkswinkel']);
  });

  it.each([
    ['5 - Google sleutelwoorde\nBelangrike sleutelwoord', 'invalid_keyword', 'Google sleutelwoorde'],
    ['5 - Google sleutelwoorde\n#Fiets\nBelangrike sleutelwoord', 'invalid_keyword', 'Google sleutelwoorde'],
    ['5 - Google sleutelwoorde\n# Fiets Herstel', 'ambiguous_keyword', 'Markdown'],
    ['5 - Google sleutelwoorde\n### Fiets Herstel', 'ambiguous_keyword', 'Markdown'],
    ['5 - Google sleutelwoorde\n**#Fiets**', 'invalid_keyword', 'Google sleutelwoorde'],
    ['5 - Google sleutelwoorde\n#', 'invalid_keyword', 'Google sleutelwoorde'],
    ['5 - Google sleutelwoorde\n##Fiets', 'invalid_keyword', 'Google sleutelwoorde'],
    ['5 - Google sleutelwoorde\n#Fiets\n6 - Google sleutelwoorde\n#Herstel', 'duplicate_metadata_section', 'Google sleutelwoorde'],
    ['5 - Google sleutelwoorde (Gewysig)\n#Fiets', 'unsupported_metadata_heading', 'Gewysig'],
    ['5 - Hashtags\n#Fiets', 'unsupported_campaign_metadata', 'Hashtags'],
    ['5 - Hashtags: #Fiets', 'unsupported_metadata_heading', '#Fiets'],
    ['5 - Teikenmark\nGauteng', 'unsupported_campaign_metadata', 'Teikenmark'],
    ['5 - Teikenmark\nTeks 2', 'unsupported_campaign_metadata', 'Teikenmark'],
    ['5 - Veldtognotas\nKontak die kliënt', 'malformed_article', 'unrecognised numbered heading'],
  ])('routes unrepresentable trailing data to needs_attention (%s)', (tail, code, detail) => {
    const jobs = preparation();
    const source = edit(submission(), text => text + tail);
    jobs.receive(source);
    const result = jobs.prepare(source.jobId, now);
    expect(result).toMatchObject({
      status: 'needs_attention', original: { article: { bytes: source.article.bytes } },
      reason: { code, detail: expect.stringContaining(detail) },
    });
    expect(result).not.toHaveProperty('canonical');
  });

  it.each([
    ['2026-11-21T11:59:59+02:00', 'late_submission'],
    ['2026-11-21T12:00:00+02:00', 'late_submission'],
    ['2026-11-21T12:00:01+02:00', null],
    ['2026-02-30T12:00:00+02:00', 'invalid_date'],
    ['2026-11-22T12:00:00', 'invalid_date'],
  ])('reports date %s independently of draft readiness', (plannedPublishAt, exception) => {
    const jobs = preparation();
    jobs.receive({ ...submission(), plannedPublishAt });
    expect(jobs.prepare('job-1', now)).toMatchObject({ status: 'ready', publication: { plannedPublishAt, exception } });
  });

  it('requires an explicit image association, accepts an explicit selection, and checks the bytes', () => {
    const jobs = preparation();
    const source = submission(true);
    const media = [image, { ...image, id: 'other' }];
    jobs.receive({ ...source, media, featured: undefined });
    const blocked = jobs.prepare(source.jobId, now);
    expect(blocked).toMatchObject({ status: 'needs_attention', reason: { code: 'media_selection_required' } });
    jobs.correct({ ...source, media }, blocked.revision, 'Company selected the first asset');
    expect(jobs.prepare(source.jobId, now)).toMatchObject({
      status: 'ready',
      report: { featured: { sourceId: image.id, outputName: 'job-2.featured.png' } },
    });

    const invalid = preparation();
    invalid.receive({ ...source, media: [{ ...image, bytes: bytes('spoofed') }] });
    expect(invalid.prepare(source.jobId, now)).toMatchObject({ status: 'needs_attention', reason: { code: 'invalid_media' } });

    const waived = preparation();
    waived.receive({ ...source, featured: { waiver: 'No featured media approved' } });
    expect(waived.prepare(source.jobId, now)).toMatchObject({ status: 'needs_attention', reason: { code: 'cta_media_required' } });
  });

  it('blocks unsupported formats and invalid UTF-8 while preserving the originals', () => {
    const source = submission();
    for (const [name, content, code] of [
      ['original.docx', source.article.bytes, 'unsupported_file'],
      ['original.txt', Uint8Array.of(0xff), 'invalid_text'],
    ] as const) {
      const jobs = preparation();
      jobs.receive({ ...source, article: { ...source.article, name, bytes: content } });
      expect(jobs.prepare(source.jobId, now)).toMatchObject({
        status: 'needs_attention', reason: { code }, original: { article: { name, bytes: content } },
      });
    }
  });

  it('deduplicates identical signals, refuses competing revisions and keeps jobs independent', () => {
    const source = submission();
    const jobs = preparation();
    const first = jobs.receive(source);
    source.article.bytes.fill(0);
    first.original.article.bytes.fill(0);
    const fresh = submission();
    expect(jobs.receive(fresh)).toEqual(jobs.get(fresh.jobId));
    for (const conflicting of [source, { ...fresh, companyId: 'english-client' }]) {
      expect(jobs.receive(conflicting)).toMatchObject({ status: 'needs_attention', reason: { code: 'job_conflict' } });
    }
    const ready = jobs.prepare(fresh.jobId, now);
    expect(ready.status).toBe('ready');
    expect(jobs.receive(fresh)).toEqual(ready);
    const other = { ...fresh, jobId: 'job-3', companyId: 'english-client' };
    jobs.receive(other);
    expect(jobs.prepare(other.jobId, now)).toMatchObject({ status: 'ready', original: { companyId: other.companyId } });
  });

  it('takes ownership of bytes even when the caller uses shared memory', () => {
    const jobs = preparation();
    const source = submission();
    const shared = new Uint8Array(new SharedArrayBuffer(source.article.bytes.length));
    shared.set(source.article.bytes);
    jobs.receive({ ...source, article: { ...source.article, bytes: shared } });
    shared.fill(0);
    const result = jobs.prepare(source.jobId, now);
    expect(result.status).toBe('ready');
    expect(result.original.article.bytes).toEqual(source.article.bytes);
  });

  it('guards corrections by status, revision, company, and an explicit reason and retains the old bytes', () => {
    const source = submission();
    const jobs = preparation();
    const broken = edit(source, () => 'Incomplete');
    jobs.receive(broken);
    const blocked = jobs.prepare(source.jobId, now);
    expect(() => jobs.prepare(source.jobId, now)).toThrow();
    expect(() => jobs.correct(source, 'stale', 'Corrected article')).toThrow();
    expect(() => jobs.correct(source, blocked.revision, ' ')).toThrow();
    expect(() => jobs.correct(broken, blocked.revision, 'No change')).toThrow();
    expect(() => jobs.correct({ ...source, companyId: 'english-client' }, blocked.revision, 'Changed company')).toThrow();
    const corrected = jobs.correct(source, blocked.revision, 'Client supplied full article');
    expect(corrected.history.at(-1)).toMatchObject({ state: 'raw_validating', reason: 'Client supplied full article' });
    expect(jobs.get(source.jobId, blocked.revision)).toEqual(blocked);
    expect(jobs.prepare(source.jobId, now).status).toBe('ready');
    expect(() => jobs.correct(broken, corrected.revision, 'Revert')).toThrow();
  });

  it('requires a guarded retry after a local failure and makes cancellation terminal', () => {
    const jobs = preparation();
    const source = submission();
    const received = jobs.receive(source);
    const decoder = vi.spyOn(TextDecoder.prototype, 'decode').mockImplementationOnce(() => { throw new Error('simulated failure'); });
    let failed;
    try {
      failed = jobs.prepare(source.jobId, now);
    } finally {
      decoder.mockRestore();
    }
    expect(failed).toMatchObject({ status: 'failed', reason: { code: 'preparation_failed' } });
    expect(() => jobs.retry(source.jobId, 'stale', 'Retry')).toThrow();
    const retried = jobs.retry(source.jobId, received.revision, 'Decoder was restored');
    expect(retried.history.at(-1)).toMatchObject({ state: 'raw_validating', reason: 'Decoder was restored' });
    expect(jobs.prepare(source.jobId, now).status).toBe('ready');

    const second = submission(true);
    const raw = jobs.receive(second);
    expect(() => jobs.cancel(second.jobId, 'stale', 'Client withdrew')).toThrow();
    const cancelled = jobs.cancel(second.jobId, raw.revision, 'Client withdrew');
    expect(cancelled.status).toBe('cancelled');
    expect(jobs.receive(second)).toEqual(cancelled);
    expect(() => jobs.prepare(second.jobId, now)).toThrow();
    expect(() => jobs.retry(second.jobId, raw.revision, 'Retry')).toThrow();
    expect(() => jobs.correct(second, raw.revision, 'Correct')).toThrow();
  });

  it('reports unknown companies and duplicate asset identifiers', () => {
    const jobs = preparation();
    jobs.receive({ ...submission(), companyId: 'unknown' });
    expect(jobs.prepare('job-1', now)).toMatchObject({ reason: { code: 'unknown_company' } });
    jobs.receive({ ...submission(true), media: [image, image] });
    expect(jobs.prepare('job-2', now)).toMatchObject({ reason: { code: 'invalid_source_identity' } });
  });
});

describe('strict offline RTF', () => {
  function rtfSubmission(content = rtf): Submission {
    const source = submission();
    return { ...source, article: { ...source.article, name: 'Client original.RTF', bytes: bytes(content) } };
  }

  it('matches independently written text and preserves the original identity and digest', () => {
    const jobs = preparation();
    const source = rtfSubmission();
    const original = source.article.bytes.slice();
    jobs.receive(source);
    source.article.bytes.fill(0);
    const result = jobs.prepare(source.jobId, now);
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error(JSON.stringify(result));
    const expectedExtracted = expectedRtfText.replace(/\n$/, '');
    expect(extractOfflineRtf(original)).toBe(expectedExtracted);
    expect(result.canonical.text).toBe(expectedRtfText.replace('1 – Opskrif', '1 - Opskrif'));
    expect(result.original.article).toEqual({ ...source.article, bytes: original });
    const expectedHashes = {
      sourceSha256: createHash('sha256').update(original).digest('hex'),
      extractedSha256: createHash('sha256').update(expectedExtracted, 'utf8').digest('hex'),
      outputSha256: createHash('sha256').update(result.canonical.text, 'utf8').digest('hex'),
    };
    expect(result.report.article).toMatchObject(expectedHashes);
    expect(new Set(Object.values(expectedHashes)).size).toBe(3);
    expect(parseAdvertorial(result.canonical.text).promotion).toMatchObject({
      kind: 'structured', value: { url: 'https://example.org/fiets?taal=af&groep=2' },
    });
    expect(result.publication.exception).toBe('date_missing');
    expect(jobs.receive(rtfSubmission())).toEqual(result);
  });

  it.each([
    ['truncated group', rtf.trimEnd().slice(0, -1), 'rtf_malformed'],
    ['extra group close', rtf + '}', 'rtf_malformed'],
    ['hidden text', rtf.replace('Bring 2', '\\v Bring 2'), 'rtf_unsupported'],
    ['optional destination', rtf.replace('Bring 2', '{\\*\\unknown omitted}Bring 2'), 'rtf_unsupported'],
    ['metadata destination', rtf.replace('Bring 2', '{\\header omitted}Bring 2'), 'rtf_unsupported'],
    ['alternate encoding', rtf.replace('1252', '1251'), 'rtf_unsupported'],
    ['raw non-ASCII', rtf.replace('R250', '€250'), 'rtf_encoding'],
    ['fallback text', rtf.replace('8217?', '8217x'), 'rtf_unsupported'],
    ['surrogate', rtf.replace('8217?', '-10179?'), 'rtf_unsupported'],
    ['lossy spacing', rtf.replace('Bring 2', 'Bring  2'), 'rtf_fidelity'],
    ['lossy blank lines', rtf.replace('\\par\\par', '\\par\\par\\par'), 'rtf_fidelity'],
    ['unsafe CTA', rtf.replace('https:', 'http:'), 'invalid_cta'],
  ])('routes %s to attention and permits a guarded correction', (_label, content, code) => {
    const jobs = preparation();
    const source = rtfSubmission(content);
    jobs.receive(source);
    const blocked = jobs.prepare(source.jobId, now);
    expect(blocked).toMatchObject({ status: 'needs_attention', reason: { code }, original: { article: source.article } });
    expect(blocked).not.toHaveProperty('canonical');
    expect(() => jobs.correct(rtfSubmission(), 'stale', 'Replaced source')).toThrow();
    jobs.correct(rtfSubmission(), blocked.revision, 'Client supplied corrected RTF');
    expect(jobs.prepare(source.jobId, now).status).toBe('ready');
    expect(jobs.get(source.jobId, blocked.revision)).toEqual(blocked);
  });
});
