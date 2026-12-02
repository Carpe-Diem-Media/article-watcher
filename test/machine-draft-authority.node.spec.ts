import { describe, expect, it } from 'vitest';
import { assertMachineDraftAuthority, type MachineDraftGrant } from '../src/machine-draft-authority';

const digest = 'a'.repeat(64);
const grant: MachineDraftGrant = {
  kind: 'owner-authorized-ai-draft-only', reference: 'fixture-owner-decision',
  ownerActor: 'fixture-owner', machineActor: 'fixture-draft-worker',
  company: 'sponsor', job: 'article', bindingDigest: digest,
  effects: ['prepare', 'draft', 'media', 'promotion', 'teams', 'archive'], validFrom: 100, validUntil: 200,
};
const usage = { actor: grant.machineActor, bindingDigest: digest, company: grant.company, job: grant.job,
  effect: 'draft', now: 150 };
const current = async () => structuredClone(grant);

describe('proposed machine draft ownership', () => {
  it('allows the exact machine owner under the current grant', async () => {
    await expect(assertMachineDraftAuthority(grant, usage, current)).resolves.toBeUndefined();
  });

  it.each([
    { actor: grant.ownerActor }, { actor: 'human-editor' }, { effect: 'publish' }, { effect: 'schedule' },
    { effect: 'editorial-approve' }, { bindingDigest: 'b'.repeat(64) }, { company: 'other' }, { job: 'other' },
    { now: 99 }, { now: 200 },
  ])('rejects an out-of-scope operation %j', async change => {
    await expect(assertMachineDraftAuthority(grant, { ...usage, ...change }, current)).rejects.toThrow('AI_DRAFT_AUTHORITY_DENIED');
  });

  it('rejects a withdrawn or changed grant', async () => {
    for (const live of [null, { ...grant, reference: 'replacement' }]) {
      await expect(assertMachineDraftAuthority(grant, usage, async () => live)).rejects.toThrow('AI_DRAFT_AUTHORITY_DENIED');
    }
  });
});

it('pins setup, route, validated proposal and enrichment revisions independently', async () => {
  const { machineDraftBindingDigest } = await import('../src/machine-draft-authority');
  const { canonicalJson, sha256 } = await import('../src/routing/canonical');
  const setup = {
    admissionMode: 'route-aware-v2', company: 'sponsor', job: 'article',
    originals: [{ id: 'source', sha256: digest }], featured: { sourceId: 'image' },
    inputs: { cta: { authority: 'campaign', lines: ['CTA Opskrif: Read more'] } },
    destination: { wpOrigin: 'https://staging.example' },
  } as Parameters<typeof machineDraftBindingDigest>[0];
  const route = { decisionDigest: digest } as Parameters<typeof machineDraftBindingDigest>[1];
  const candidate = { article: 'exact content', seo: { title: 'Title', description: 'Summary', focusKeyword: 'article' },
    publication: { plannedPublishAt: undefined, exception: 'missing_date' as const } };
  const report = { response: { uncertainties: [] } };
  const proposal = {
    state: 'review_required', candidate, report,
    binding: { companyId: setup.company, jobId: setup.job, revision: digest, attempt: 1,
      candidateHash: await sha256(canonicalJson(candidate)), reportHash: await sha256(canonicalJson(report)) },
  } as Parameters<typeof machineDraftBindingDigest>[2];
  const binding = await machineDraftBindingDigest(setup, route, proposal, 'model-1', 'validator-1');
  for (const next of [
    { ...setup, originals: [] }, { ...setup, featured: { sourceId: 'other' } },
    { ...setup, destination: { ...setup.destination, wpOrigin: 'https://elsewhere.example' } },
    { ...setup, inputs: { cta: { authority: 'campaign', lines: ['CTA Opskrif: Changed'] } } },
  ] as typeof setup[]) {
    expect(await machineDraftBindingDigest(next, route, proposal, 'model-1', 'validator-1')).not.toBe(binding);
  }
  expect(await machineDraftBindingDigest(setup, { ...route, decisionDigest: 'b'.repeat(64) }, proposal, 'model-1', 'validator-1')).not.toBe(binding);
  expect(await machineDraftBindingDigest(setup, route, proposal, 'model-2', 'validator-1')).not.toBe(binding);
  expect(await machineDraftBindingDigest(setup, route, proposal, 'model-1', 'validator-2')).not.toBe(binding);
  await expect(machineDraftBindingDigest(setup, route, { ...proposal,
    candidate: { ...proposal.candidate, seo: { ...proposal.candidate.seo, title: 'Changed' } },
  }, 'model-1', 'validator-1')).rejects.toThrow('AI_DRAFT_BINDING_INVALID');
});

it('binds exact generated CTA and SEO using the trusted destination', async () => {
  const { bindMachineDraftCopy } = await import('../src/machine-draft-authority');
  const destination = 'https://sponsor.example/details';
  const seo = { title: 'Workshop', description: 'Workshop details', focusKeyword: 'workshop' };
  const cta = { heading: 'Workshop details', body: 'Read about the workshop.',
    buttonLabel: 'Read more', closingText: 'See the details.' };
  const proposal = { candidate: { seo, article: [
    '1 - Opskrif', 'Workshop', '2 - Samevatting van artikel', 'See the workshop details.',
    '3 - Subopskrif 1', 'The workshop', 'The workshop is held indoors.',
    '4 - Oproep tot aksie', 'CTA Opskrif: ' + cta.heading, 'CTA Teks: ' + cta.body,
    'CTA Bestemming: ' + destination, 'CTA Knoppie: ' + cta.buttonLabel, 'CTA Slot: ' + cta.closingText,
    'CTA Beeld: featured',
  ].join('\n') }, report: { response: { cta, seo, uncertainties: [] } } } as Parameters<typeof bindMachineDraftCopy>[0];
  const bound = bindMachineDraftCopy(proposal, { reference: 'campaign', destination });
  expect(bound.inputs.cta?.lines).toContain('CTA Bestemming: ' + destination);
  expect(bound.seo).toEqual(seo);
  expect(() => bindMachineDraftCopy(proposal, { reference: 'campaign', destination: 'https://other.example/' }))
    .toThrow('AI_DRAFT_COPY_INVALID');
});
