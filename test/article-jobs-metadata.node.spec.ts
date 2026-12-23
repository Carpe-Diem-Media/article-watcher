import { expect, it, vi } from 'vitest';
import { readArticleJobsProposal } from '../src/article-jobs-metadata';
import { staffInventoryDigest, type StaffIntakeContext } from '../src/staff-intake';
import { rawImage } from '../src/synthetic-e2e-fixture';
import { jobFields, jobPin } from './support/article-jobs-fixture';

const inventory = [
  { id: 'article', name: jobFields.ArticleFilename, etag: '"file-v1"', bytes: Uint8Array.of(65) },
  { id: 'image', name: jobFields.FeaturedImageFilename, etag: '"file-v1"', bytes: Uint8Array.from(rawImage) },
];
const context: StaffIntakeContext = {
  company: jobFields.Company, job: jobFields.JobReference, profiles: { [jobFields.Company]: 'en' },
  inventory, expectedInventoryDigest: staffInventoryDigest(inventory), ctaAuthority: 'fixture-owner',
  now: Date.parse('2026-12-01T10:00:00Z'),
};
const row = { id: jobPin.item, eTag: jobPin.etag, fields: jobFields };
const request = (raw: string, options?: ResponseInit) =>
  ({ tenant: jobPin.tenant, request: vi.fn<typeof fetch>(async () => new Response(raw, options)) });
const allowed = async () => {};
const read = (raw: string, trusted = context) =>
  readArticleJobsProposal(request(raw), jobPin.site, jobPin, trusted, allowed);

it.each(['"Company"', '"\\u0043ompany"'])('rejects the raw duplicate field %s', duplicate => {
  const raw = JSON.stringify(row).replace('"Company":', duplicate + ':"other","Company":');
  return expect(read(raw)).rejects.toMatchObject({ field: 'row', message: expect.stringContaining('duplicate') });
});

it.each([
  ['{', 'row'], [JSON.stringify({ ...row, fields: [] }), 'row'],
  [JSON.stringify({ ...row, id: '8' }), 'row'],
  [JSON.stringify({ ...row, eTag: undefined }), 'row'], [JSON.stringify({ ...row, eTag: 'bad' }), 'row'],
  [JSON.stringify({ ...row, eTag: '"metadata-v2"' }), 'row'],
  [JSON.stringify({ ...row, fields: { ...jobFields, Company: 'other' } }), 'company'],
  [JSON.stringify({ ...row, fields: { ...jobFields, JobReference: 'other' } }), 'job'],
  [JSON.stringify({ ...row, fields: { ...jobFields, CtaUrl: { Url: jobFields.CtaUrl } } }), 'cta.url'],
  [JSON.stringify({ ...row, fields: { ...jobFields, CtaUrl: undefined } }), 'cta.url'],
  [JSON.stringify({ ...row, fields: { ...jobFields, CtaUrl: 'https:example.org' } }), 'cta.url'],
])('reports a correction on %s', (raw, field) => expect(read(raw)).rejects.toMatchObject({ field }));

it('projects only configured fields and detects changed metadata with the same eTag', async () => {
  const graph = request('');
  graph.request.mockResolvedValueOnce(Response.json({ ...row, '@odata.context': 'inert',
    fields: { ...jobFields, categoryId: 999, authority: 'untrusted' } }))
    .mockResolvedValueOnce(Response.json({ ...row, fields: { ...jobFields, CtaButtonLabel: 'Changed' } }));
  const result = await readArticleJobsProposal(graph, jobPin.site, jobPin, context, allowed);
  expect(result.inputs.cta?.authority).toBe(context.ctaAuthority);
  expect(result.submission.featured).toEqual({ sourceId: 'image' });
  await expect(result.assertMetadataCurrent()).rejects.toMatchObject({ field: 'row' });
  await expect(read(JSON.stringify({ ...row, fields: { ...jobFields, CtaButtonLabel: 'Changed' } }),
    { ...context, reviewedProposalDigest: result.proposalDigest })).rejects.toMatchObject({ field: 'proposal' });
});

it('rejects stale files and ambiguous mappings', async () => {
  await expect(read(JSON.stringify(row), { ...context,
    inventory: [{ ...inventory[0], etag: '"file-v2"' }, inventory[1]],
  })).rejects.toMatchObject({ field: 'inventory' });
  const graph = request(JSON.stringify(row));
  await expect(readArticleJobsProposal(graph, jobPin.site, { ...jobPin,
    columns: { ...jobPin.columns, language: 'company' },
  }, context, allowed)).rejects.toThrow('ARTICLE_JOBS_CONFIGURATION_INVALID');
  expect(graph.request).not.toHaveBeenCalled();
});

it.each([
  [undefined, 'date_missing'], ['invalid', 'invalid_date'], ['2026-11-30T12:00', 'late_submission'],
])('retains publication exception %s', async (RequestedLocal, publication) => {
  expect(await read(JSON.stringify({ ...row, fields: { ...jobFields, RequestedLocal } })))
    .toMatchObject({ status: 'proposal_valid', publication });
});

it('checks authority before transport and preserves provider failures', async () => {
  const graph = request('', { status: 503 });
  await expect(readArticleJobsProposal(graph, jobPin.site, jobPin, context, async () => {
    throw new Error('DENIED');
  })).rejects.toThrow('DENIED');
  expect(graph.request).not.toHaveBeenCalled();
  await expect(readArticleJobsProposal(graph, jobPin.site, jobPin, context, allowed))
    .rejects.toThrow('ARTICLE_JOBS_HTTP_503');
  expect(graph.request.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  await expect(read(' '.repeat(65_537))).rejects.toThrow('byte limit');
});
