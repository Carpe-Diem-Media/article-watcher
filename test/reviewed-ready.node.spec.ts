import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createFolderEditorialPreparation } from '../src/folder-editorial';
import { createRoutedTrustedReadyGraphStorage } from '../src/trusted-ready-graph';
import { parseAdvertorial } from '../src/article-content';
import { type Manifest } from '../src/local-article-journey';
import { type Entry } from '../src/ready-dispatch';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';
import { createRoutedStagingFixture } from './support/routed-staging-fixture';
import { fixtureWebhook, harness } from './support/dispatch-transport-fixture';

const encode = (s: string) => new TextEncoder().encode(s);
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const rewrite = {
  version: 2, headline: 'Find the right workshop', summary: 'Learn what to bring along.',
  sections: [{ heading: 'Prepare for your visit', paragraphs: ['Bring the items you want to repair.'], refs: [0] }],
  cta: { heading: 'Shop', body: 'See the range.', buttonLabel: 'Browse', closingText: 'Visit the shop.' },
  seo: { title: 'Workshop guide | Fixture', description: 'What to bring when you visit the workshop.',
    focusKeyword: 'workshop guide' },
  refs: [0], uncertainties: [],
};

async function withReviewedFixture(options: { decision?: 'none' | 'reject'; mutateSeo?: boolean },
  work: (context: Awaited<ReturnType<typeof setUp>>) => Promise<void>) {
  const staging = createRoutedStagingFixture();
  await staging.withPassStore(async directory => {
    const instructions = encode('Use the approved campaign link.');
    const fixture = await createPinnedRouteFixture({ slot: 'first', instructions, plannedPublishAt: '2026-11-24T23:00:00Z',
      articleInput: { name: 'Article.txt', bytes: encode('Bring your items to the repair workshop.'),
        cta: ['CTA opskrif: Shop', 'CTA teks: See the range.', 'CTA bestemming: https://example.com/range',
          'CTA knoppie: Browse', 'CTA slot: Visit the shop.', 'CTA beeld: featured'] } });
    try { await work(await setUp(fixture, staging, directory, instructions, options)); }
    finally { await fixture.close(); }
  });
}

async function setUp(fixture: Awaited<ReturnType<typeof createPinnedRouteFixture>>,
  staging: ReturnType<typeof createRoutedStagingFixture>, directory: string, instructions: Uint8Array,
  options: { decision?: 'none' | 'reject'; mutateSeo?: boolean }) {
  staging.state.fixtures = [fixture];
  const { setup } = fixture;
  const namespace = staging.graphNamespace(setup);
  const graph = staging.graphTransport(fixture);
  const propose = vi.fn(async () => JSON.stringify(rewrite));
  const editorial = createFolderEditorialPreparation({
    directory, discover: { target: setup.destination, rootId: namespace.rootId, graph,
      companies: [{ company: setup.company, companyId: namespace.companyId, rawParentId: setup.raw.parent }] },
    downloadOrigins: namespace.downloadOrigins, download: graph.download,
    assertCurrent: async () => {},
    authority: async () => ({ language: 'en', houseStyle: 'Clear English', configurationRevision: 'fixture-v1',
      destination: 'https://example.com/range', requestedPublication: setup.plannedPublishAt, campaign: { status: 'verified', facts: [], protectedLiterals: [] } }),
    propose, authorizeReview: async input => input.actor === setup.editor,
  });
  const [job] = (await editorial.discover()).candidates;
  const proposal = await editorial.prepare(job, { now: setup.evaluatedAt - 86_400_000 });
  if (proposal.state !== 'review_required') throw new Error(proposal.code);
  const approved = options.decision === 'none' ? undefined : await editorial.review(job, proposal.binding, setup.editor,
    options.decision === 'reject' ? 'reject' : 'approve');
  fixture.pinReviewedEditorial({ binding: proposal.binding, seo: proposal.candidate.seo,
    articleSourceId: setup.originals.find(item => item.name === 'Article.txt')!.id }, async () => {
    const loaded = await editorial.loadApproved(job, proposal.binding, setup.editor);
    if (options.mutateSeo) loaded.candidate.seo.title += ' changed';
    return loaded;
  });
  const created: string[] = [];
  fixture.producer.storage = createRoutedTrustedReadyGraphStorage(setup, staging.preparationTransport(fixture, created),
    fixture.producer.verifySetup, async () => {});
  return { fixture, approved, proposal, propose, instructions, created };
}

function dispatchReviewed(fixture: Awaited<ReturnType<typeof createPinnedRouteFixture>>,
  result: Awaited<ReturnType<Awaited<ReturnType<typeof createPinnedRouteFixture>>['prepare']>>,
  manifest: Manifest, canonical: string, options: { failEffect?: string; wrongReviewedSeo?: boolean }) {
  const featured = manifest.featured;
  if (!('sourceId' in featured)) throw new Error('Expected featured image');
  const entry: Entry = { setup: fixture.setup, manifestDigest: result.manifestDigest, rowDigest: result.rowDigest,
    ctaDigest: hash(JSON.stringify(['Shop', 'See the range.', 'https://example.com/range', 'Browse', 'featured', 'Visit the shop.'])),
    teamsCredentialReference: 'fixture-teams-credential-ref' };
  const provider = harness(entry, { canonical: canonical, webhookSha256: hash(fixtureWebhook),
    image: { ...featured, bytes: fixture.readyBytes.get(featured.name)! } },
  { routeSite: manifest.version === 2 ? manifest.route.decision.site : undefined, ...options });
  const deps = { routedHandoff: true as const, bind: async (_entry: Entry, guard: Parameters<typeof provider.factory>[0]) => ({
    ...fixture.provider, ...provider.factory(guard, guard),
  }) };
  return { provider, deps };
}

it('releases the exact human-reviewed proposal and reconciles a lost Novamira response', () =>
  withReviewedFixture({}, async ({ fixture, approved, proposal, propose, instructions, created }) => {
    const result = await fixture.prepare();
    const manifest = JSON.parse(result.manifest) as Manifest;
    expect(manifest.approval.reviewedEditorial?.human).toEqual(approved?.decision);
    expect(manifest.approval.binding.candidateHash).toBe(hash(proposal.candidate.article));
    expect(manifest.approval.binding.candidateHash).not.toBe(proposal.binding.candidateHash);
    expect(manifest.report.sha256).toBe(proposal.binding.reportHash);
    expect(proposal.candidate.publication.exception).toBeNull();
    expect(manifest.publication).toEqual({ requested: fixture.setup.plannedPublishAt, exception: 'late_submission' });
    expect(manifest.originals.find(original => original.name === 'Client instructions.txt')?.sha256).toBe(hash(instructions));
    expect(created.at(-1)).toBe('READY');
    expect(manifest.featured).toMatchObject({ sourceId: fixture.setup.originals[1].id });
    const { provider, deps } = dispatchReviewed(fixture, result, manifest, proposal.candidate.article, { failEffect: 'draft' });
    await expect(fixture.dispatch(deps)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
    expect(provider.submittedSeo()).toEqual({ seoTitle: rewrite.seo.title, focusKeyword: rewrite.seo.focusKeyword,
      description: rewrite.seo.description });
    expect(fixture.effects().archive).toBe(1);
    const writes = provider.writes();
    await expect(fixture.dispatch(deps)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
    expect(provider.writes()).toBe(writes);
    expect(fixture.effects().archive).toBe(1);
    expect(propose).toHaveBeenCalledTimes(1);
  }), 30_000);

it.each([{ decision: 'none' }, { decision: 'reject' }, { mutateSeo: true }] as const)(
  'rejects missing, rejected or altered editorial evidence %j', options =>
    withReviewedFixture(options, async ({ fixture, created, propose }) => {
      await expect(fixture.prepare()).rejects.toThrow(/editorial/i);
      expect(created).toEqual([]);
      expect(propose).toHaveBeenCalledTimes(1);
    }));

it('rejects changed instructions before release', () =>
  withReviewedFixture({}, async ({ fixture, instructions, created, propose }) => {
    instructions[0] ^= 1;
    await expect(fixture.prepare()).rejects.toThrow();
    expect(created).toEqual([]);
    expect(propose).toHaveBeenCalledTimes(1);
  }));

it('rejects an altered destination against the existing release authority', () =>
  withReviewedFixture({}, async ({ fixture, created }) => {
    fixture.setup.destination.wpOrigin = 'https://different.example';
    await expect(fixture.prepare()).rejects.toThrow('Fixture setup authority denied');
    expect(created).toEqual([]);
  }));

it('holds conflicting SEO readback before media, Teams or archive effects', () =>
  withReviewedFixture({}, async ({ fixture, proposal, propose }) => {
    const result = await fixture.prepare();
    const { provider, deps } = dispatchReviewed(fixture, result, JSON.parse(result.manifest),
      proposal.candidate.article, { wrongReviewedSeo: true });
    const [first] = await fixture.dispatch(deps);
    expect(first).toMatchObject({ status: 'rejected' });
    expect(provider.writes()).toBe(1);
    expect(fixture.effects().archive).toBe(0);
    expect(provider.calls.every(call => call.url === fixture.setup.destination.wpEndpoint)).toBe(true);
    const [replay] = await fixture.dispatch(deps);
    expect(replay).toMatchObject({ status: 'fulfilled', value: { outcome: 'held' } });
    expect(provider.writes()).toBe(1);
    expect(propose).toHaveBeenCalledTimes(1);
  }));

it('derives a draft release from standing policy and dispatches without a human decision', async () => {
  const { bindMachineDraftCopy, createStandingMachineEditorial, deriveMachineDraftRelease } = await import('../src/machine-draft-authority');
  const { previewRoute } = await import('../src/routing/preview');
  const staging = createRoutedStagingFixture();
  await staging.withPassStore(async directory => {
    const body = 'Bring the items you want to repair.';
    const fixture = await createPinnedRouteFixture({ slot: 'first',
      articleInput: { name: 'Article.txt', bytes: encode(body), cta: [] } });
    try {
      staging.state.fixtures = [fixture];
      const { setup } = fixture;
      const namespace = staging.graphNamespace(setup);
      const graph = staging.graphTransport(fixture);
      const propose = vi.fn(async () => JSON.stringify(rewrite));
      const standing = { reference: 'standing-campaign', ownerActor: 'fixture-owner', machineActor: 'fixture-machine',
        company: setup.company, rootId: namespace.rootId, companyId: namespace.companyId,
        rawParentId: setup.raw.parent, destination: setup.destination,
        promotionDestination: 'https://example.com/range', editorial: { language: 'en' as const, houseStyle: 'Clear English',
          configurationRevision: 'standing-campaign-v1', campaign: { status: 'verified' as const, facts: [], protectedLiterals: [] } },
        modelRevision: 'injected-model',
        validationRevision: 'body-preserved-v1', validFrom: 0, validUntil: Number.MAX_SAFE_INTEGER,
        effects: ['prepare', 'draft', 'media', 'promotion', 'teams', 'archive'] as const };
      let withdrawn = false;
      const current = async () => withdrawn ? null : standing;
      const editorial = createStandingMachineEditorial(standing, current, () => setup.evaluatedAt, {
        directory, discover: { target: setup.destination, rootId: namespace.rootId, graph,
          companies: [{ company: standing.company, companyId: namespace.companyId, rawParentId: standing.rawParentId }] },
        downloadOrigins: namespace.downloadOrigins, download: graph.download, propose,
      });
      const [job] = (await editorial.discover()).candidates;
      withdrawn = true;
      await expect(editorial.prepare(job, { now: setup.evaluatedAt })).rejects.toThrow('AI_DRAFT_AUTHORITY_DENIED');
      expect(propose).not.toHaveBeenCalled();
      withdrawn = false;
      const proposal = await editorial.prepare(job, { now: setup.evaluatedAt });
      if (proposal.state !== 'review_required') throw Error(proposal.code);
      const validated = await editorial.loadMachineDraft(job, proposal.binding);
      const { inputs, seo } = bindMachineDraftCopy(validated, { reference: standing.reference, destination: standing.promotionDestination });
      const pin = { binding: proposal.binding, seo, articleSourceId: setup.originals[0].id, machineDraft: true as const };
      const preview = await previewRoute({ company: setup.company, job: setup.job,
        sourceRevision: setup.editorialRevision }, fixture.policies, fixture.intake);
      if (preview.kind !== 'resolved') throw Error(preview.code);
      const { kind: _kind, categoryIds: _categories, ...route } = preview;
      const releaseSetup = { ...setup, inputs, reviewedEditorial: pin };
      await expect(deriveMachineDraftRelease(standing, releaseSetup, route, validated, current,
        () => standing.validUntil)).rejects.toThrow('AI_DRAFT_AUTHORITY_DENIED');
      await expect(deriveMachineDraftRelease(standing, { ...releaseSetup, reviewedEditorial: { ...pin,
        seo: { ...seo, title: 'Changed SEO' } } }, route, validated, current,
        () => setup.evaluatedAt)).rejects.toThrow('AI_DRAFT_COPY_INVALID');
      const release = await deriveMachineDraftRelease(standing, releaseSetup, route,
        validated, current, () => setup.evaluatedAt);
      fixture.pinMachineEditorial(pin, inputs, release.provenance,
        async () => editorial.loadMachineDraft(job, proposal.binding), release.assertCurrent);
      const created: string[] = [];
      fixture.producer.storage = createRoutedTrustedReadyGraphStorage(setup, staging.preparationTransport(fixture, created),
        fixture.producer.verifySetup, async () => release.assertCurrent());
      const result = await fixture.prepare();
      expect(created.at(-1)).toBe('READY');
      const manifest = JSON.parse(result.manifest) as Manifest;
      expect(manifest.approval.reviewedEditorial).toMatchObject({ version: 2,
        machine: { actor: standing.machineActor, grantDigest: release.provenance.approvalDigest } });
      expect(manifest.approval.reviewedEditorial).not.toHaveProperty('human');
      expect(manifest.originals.find(original => original.name === 'Article.txt')?.sha256).toBe(hash(body));
      expect(manifest.featured).toMatchObject({ sourceId: fixture.setup.originals[1].id });
      expect(parseAdvertorial(proposal.candidate.article).sections[0].paragraphs).toEqual([body]);
      const { provider, deps } = dispatchReviewed(fixture, result, manifest, proposal.candidate.article, { failEffect: 'draft' });
      const guarded = { ...deps, supervisedRelease: release.provenance,
        assertMachineDraftCurrent: release.assertDispatchCurrent };
      await expect(fixture.dispatch(guarded)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
      expect(provider.submittedSeo()).toEqual({ seoTitle: seo.title, description: seo.description, focusKeyword: seo.focusKeyword });
      const state = await fixture.db.prepare('SELECT state FROM local_article_journeys').first('state');
      expect(state).toBe('awaiting_editor');
      const writes = provider.writes();
      withdrawn = true;
      await expect(fixture.dispatch(guarded)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
      expect(provider.writes()).toBe(writes);
      expect(fixture.effects().archive).toBe(1);
      expect(propose).toHaveBeenCalledOnce();
    } finally { await fixture.close(); }
  });
}, 30_000);
