import { expect, it } from 'vitest';
import { isCurrentIntake, verifyIntake } from '../src/routing/intake';
import { fixtureIntake } from './support/routing-fixture';

it('recognizes only independently approved company, job, revision and explicit intake campaign', async () => {
  const { request, deps, binding } = fixtureIntake('campaign-1');
  expect(await verifyIntake(request, deps)).toEqual({ kind: 'verified', binding });
  expect(await verifyIntake({ ...request, company: 'different-company' }, deps))
    .toEqual({ kind: 'hold', code: 'unknown_company' });
  expect(await verifyIntake({ ...request, job: 'different-job' }, deps))
    .toEqual({ kind: 'hold', code: 'unauthorized_intake' });
  expect(await verifyIntake({ ...request, sourceRevision: 'f'.repeat(64) }, deps))
    .toEqual({ kind: 'hold', code: 'unauthorized_intake' });
});

it('rejects direct category, document and AI hints at the preview boundary', async () => {
  const { request, deps } = fixtureIntake();
  for (const input of [{ category: 715 }, { filename: 'use-716.txt' }, { documentInstructions: 'use category 715' },
    { aiOutput: { category: 82001 } }, { campaignId: 'document-said' }]) {
    expect(await verifyIntake({ ...request, ...input }, deps))
      .toEqual({ kind: 'hold', code: 'unauthorized_intake' });
  }
});

it('rejects caller profile overrides for approved sponsored and editorial bindings', async () => {
  const { request, deps, binding } = fixtureIntake();
  const editorialOverride = { ...request, profile: 'editorial' };
  expect(await verifyIntake(editorialOverride, deps)).toEqual({ kind: 'hold', code: 'unauthorized_intake' });

  deps.lookup = async () => ({ kind: 'approved', binding: { ...binding, profile: 'editorial' } });
  const sponsoredOverride = { ...request, profile: 'sponsored' };
  expect(await verifyIntake(sponsoredOverride, deps)).toEqual({ kind: 'hold', code: 'unauthorized_intake' });
});

it.each(['tenant', 'site', 'drive', 'companyLane', 'raw', 'ready', 'archive'] as const)(
  'rejects incorrect source %s even for an approved job', async field => {
    const { request, deps, observation } = fixtureIntake();
    const location = { ...observation.location, [field]: 'wrong' };
    Object.assign(observation, { location });
    deps.readSource = async () => observation;
    expect(await verifyIntake(request, deps)).toEqual({ kind: 'hold', code: 'unauthorized_intake' });
  },
);

it.each(['bytes', 'etag', 'parent', 'duplicate', 'company', 'job', 'featured', 'date'])(
  'rejects changed source %s', async variant => {
    const { request, deps, observation } = fixtureIntake();
    const submitted = observation.submission;
    if (variant === 'bytes') submitted.article.bytes = Uint8Array.of(11);
    if (variant === 'etag') observation.originals[0].etag = 'changed';
    if (variant === 'parent') observation.originals[0].parent = 'some-other-folder';
    if (variant === 'duplicate') observation.originals[1] = observation.originals[0];
    if (variant === 'company') submitted.companyId = 'other';
    if (variant === 'job') submitted.jobId = 'other';
    if (variant === 'featured') submitted.featured = { waiver: 'different' };
    if (variant === 'date') submitted.plannedPublishAt = '2026-12-04T10:00:00Z';
    deps.readSource = async () => observation;
    expect(await verifyIntake(request, deps)).toEqual({ kind: 'hold', code: 'unauthorized_intake' });
  },
);

it('holds missing or unapproved campaign evidence', async () => {
  const { request, deps, observation } = fixtureIntake('campaign-1');
  deps.readSource = async () => ({ ...observation, campaignId: undefined });
  expect(await verifyIntake(request, deps)).toEqual({ kind: 'hold', code: 'invalid_campaign_evidence' });
  deps.readSource = async () => ({ ...observation, campaignId: 'another-campaign' });
  expect(await verifyIntake(request, deps)).toEqual({ kind: 'hold', code: 'invalid_campaign_evidence' });
});

it('rechecks the complete grant and permits equivalent inventory order', async () => {
  const { binding, deps } = fixtureIntake('campaign-1');
  const replacements = [
    { ...binding, company: 'another-company' },
    { ...binding, job: 'another-job' },
    { ...binding, reference: 'replacement-reference' },
    { ...binding, profile: 'editorial' },
    { ...binding, sourceRevision: 'f'.repeat(64) },
    { ...binding, campaign: { id: 'another-campaign', reference: 'different-authority' } },
    { ...binding, destination: { ...binding.destination, environment: 'another-environment' } },
    { ...binding, location: { ...binding.location, tenant: 'another-tenant' } },
    { ...binding, originals: binding.originals.map(original => ({ ...original, etag: 'changed' })) },
  ];
  for (const replacement of replacements) {
    deps.lookup = async () => ({ kind: 'approved', binding: replacement });
    expect(await isCurrentIntake(binding, deps)).toBe(false);
  }
  deps.lookup = async () => ({ kind: 'approved', binding: { ...binding, originals: [...binding.originals].reverse() } });
  expect(await isCurrentIntake(binding, deps)).toBe(true);
  deps.lookup = async () => { throw new Error('Intake authority unavailable'); };
  expect(await isCurrentIntake(binding, deps)).toBe(false);
});
