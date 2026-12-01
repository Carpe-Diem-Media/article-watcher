import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { EditorialPreparation } from '../src/editorial-preparation';
import { parseAdvertorial } from '../src/article-content';
import { rawImage } from '../src/synthetic-e2e-fixture';
import { staffInventoryDigest, validateStaffIntake, type StaffIntakeContext } from '../src/staff-intake';

const article = 'submission 9.txt';
const image = 'Bicycle.png';
const cta = {
  heading: 'Bicycle repair workshop', body: 'Read what you need to bring.',
  url: 'https://example.org/bicycles?lang=en', buttonLabel: 'Read more',
  closingText: 'See you at the workshop.', image: 'featured',
};
const proposal = { company: 'fixture', job: 'workshop-01', article, featuredImage: image, cta,
  requestedLocal: '2026-12-05T09:30' };
const inventory = [
  { id: 'article-1', name: article, etag: 'article-v1',
    bytes: readFileSync(new URL('./fixtures/editorial/submission%209.txt', import.meta.url)) },
  { id: 'image-1', name: image, etag: 'image-v1', bytes: Uint8Array.from(rawImage) },
];
const context: StaffIntakeContext = {
  company: 'fixture', job: 'workshop-01', profiles: { fixture: 'en' }, inventory,
  expectedInventoryDigest: staffInventoryDigest(inventory), ctaAuthority: 'trusted-fixture',
  now: Date.parse('2026-12-01T10:00:00Z'),
};

describe('offline staff intake', () => {
  it.each(['af', 'en'] as const)('maps the configured %s profile and keeps the worksheet outside release authority', async language => {
    const original = Uint8Array.from(inventory[0].bytes);
    const result = validateStaffIntake({ ...proposal, language }, { ...context, profiles: { fixture: language } });
    expect(result).toMatchObject({ status: 'proposal_valid', language, publication: null });
    if (result.status !== 'proposal_valid') throw new Error('Expected valid proposal');
    expect(result.submission).toMatchObject({ plannedPublishAt: '2026-12-05T09:30:00+02:00',
      featured: { sourceId: 'image-1' } });
    expect(result.inputs.cta?.authority).toBe(context.ctaAuthority);
    const propose = vi.fn();
    const service = new EditorialPreparation(['fixture'], {
      profiles: { fixture: language }, authorize: () => false, propose,
    });
    service.receive(result.submission);
    const prepared = await service.transform(proposal.job, context.now, result.inputs, true);
    expect(prepared.status).toBe('ready');
    if (prepared.status !== 'ready') throw new Error('Expected canonical candidate');
    expect(prepared.revision).toBe(result.revision);
    expect(prepared.canonical.text).toBe(new TextDecoder().decode(original));
    expect(parseAdvertorial(prepared.canonical.text).promotion).toMatchObject({ kind: 'structured', value: cta });
    expect(prepared.ingestion.state).toBe('not_started');
    expect(prepared.publication.state).toBe('awaiting_editorial_authorization');
    expect(Uint8Array.from(inventory[0].bytes)).toEqual(original);
    expect(propose).not.toHaveBeenCalled();
  });

  it.each([
    [{ company: 'unknown' }, 'company'], [{ company: 'peer' }, 'company'],
    [{ job: '../workshop' }, 'job'], [{ job: 'another' }, 'job'],
    [{ article: 'other.txt' }, 'article'], [{ featuredImage: undefined }, 'featuredImage'],
    [{ featuredImage: 'other.png' }, 'featuredImage'], [{ featuredImage: '' }, 'cta.image'],
    [{ cta: { ...cta, heading: '' } }, 'cta.heading'], [{ cta: { ...cta, body: 'one\ntwo' } }, 'cta.body'],
    [{ cta: { ...cta, heading: ['duplicate', 'duplicate'] } }, 'cta.heading'],
    [{ cta: { ...cta, url: 'http://example.org' } }, 'cta.url'],
    [{ cta: { ...cta, authority: 'fake' } }, 'cta'], [{ categoryId: 12 }, 'proposal'],
    [{ language: 'af' }, 'language'],
  ] as const)('holds bad field %j', (patch, field) => {
    expect(validateStaffIntake({ ...proposal, ...patch }, context)).toMatchObject({
      status: 'needs_correction', corrections: expect.arrayContaining([expect.objectContaining({ field })]),
    });
  });

  it.each([
    [undefined, 'date_missing'], ['2026-02-30T12:00', 'invalid_date'],
    ['2026-12-05', 'invalid_date'], ['2026-12-05T09:30Z', 'invalid_date'],
    ['2026-12-05T09:30+02:00', 'invalid_date'], ['2026-11-30T09:30', 'late_submission'],
  ])('surfaces %s as %s without blocking draft preparation', (requestedLocal, publication) => {
    const result = validateStaffIntake({ ...proposal, requestedLocal }, context);
    expect(result).toMatchObject({ status: 'proposal_valid', publication });
  });

  it('rejects absent or ambiguous inventory and stale identities, bytes or eTags', () => {
    const [source, selected] = inventory;
    for (const files of [[source], [...inventory, { ...selected, id: 'extra' }]]) {
      expect(validateStaffIntake(proposal, { ...context, inventory: files,
        expectedInventoryDigest: staffInventoryDigest(files) })).toMatchObject({ status: 'needs_correction' });
    }
    for (const changed of [{ ...source, etag: 'v2' }, { ...source, bytes: Uint8Array.of(1) }, { ...source, id: 'other' }]) {
      expect(validateStaffIntake(proposal, { ...context, inventory: [changed, selected] })).toMatchObject({
        status: 'needs_correction', corrections: expect.arrayContaining([expect.objectContaining({ field: 'inventory' })]),
      });
    }
  });

  it('requires fresh review after CTA or requested-date metadata changes', async () => {
    const first = validateStaffIntake(proposal, context);
    if (first.status !== 'proposal_valid') throw new Error('Expected valid proposal');
    const revised = { ...proposal, cta: { ...cta, buttonLabel: 'Book now' } };
    for (const change of [revised, { ...proposal, requestedLocal: '2026-12-06T09:30' }]) {
      expect(validateStaffIntake(change, { ...context, reviewedProposalDigest: first.proposalDigest }))
        .toMatchObject({ status: 'needs_correction', corrections: [{ field: 'proposal', message: expect.any(String) }] });
    }
    const corrected = validateStaffIntake(revised, context);
    if (corrected.status !== 'proposal_valid') throw new Error('Expected valid correction');
    expect(corrected.revision).toBe(first.revision);
    expect(corrected.proposalDigest).not.toBe(first.proposalDigest);
    const service = new EditorialPreparation(['fixture'], {
      profiles: { fixture: 'en' }, authorize: () => false, propose: vi.fn(),
    });
    service.receive(corrected.submission);
    expect(await service.transform(proposal.job, context.now, corrected.inputs, true)).toMatchObject({
      status: 'needs_attention', reason: { code: 'cta_conflict' },
    });
    expect(validateStaffIntake(proposal, { ...context, reviewedProposalDigest: first.proposalDigest }))
      .toMatchObject({ status: 'proposal_valid' });
  });
});
