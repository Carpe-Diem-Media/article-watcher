import { createHash, sign } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createWorkersAiEditorial } from '../src/workers-ai-editorial';
import { createFolderEditorialPreparation } from '../src/folder-editorial';
import { createRoutedPreparationStage } from '../src/routed-preparation-operator';
import { routedPassScope } from '../src/routed-staging-preflight';
import { createRoutedTrustedReadyGraphStorage } from '../src/trusted-ready-graph';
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
  const propose = vi.fn<typeof fetch>(async () => Response.json({
    choices: [{ message: { content: JSON.stringify(rewrite) }, finish_reason: 'stop' }],
  }));
  const adapter = createWorkersAiEditorial({ account: 'a'.repeat(32), token: 'fixture',
    model: '@cf/openai/gpt-oss-20b', transport: propose, async reserve() {} });
  const editorial = createFolderEditorialPreparation({
    directory, discover: { target: setup.destination, rootId: namespace.rootId, graph,
      companies: [{ company: setup.company, companyId: namespace.companyId, rawParentId: setup.raw.parent }] },
    downloadOrigins: namespace.downloadOrigins, download: graph.download,
    assertCurrent: async () => {},
    authority: async () => ({ language: 'en', houseStyle: 'Clear English', configurationRevision: 'fixture-v1',
      destination: 'https://example.com/range', requestedPublication: setup.plannedPublishAt, campaign: { status: 'verified', facts: [], protectedLiterals: [] } }),
    ...adapter, authorizeReview: async input => input.actor === setup.editor,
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
  return { fixture, approved, proposal, propose, instructions, created, editorial };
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

it('loads an approved Workers AI proposal through the signed routed preparation stage', async () => {
  const staging = createRoutedStagingFixture();
  const instructions = encode('Use the approved campaign link.');
  await staging.setUpPair(false, { instructions, plannedPublishAt: '2026-11-24T23:00:00Z',
    articleInput: { name: 'Article.txt', bytes: encode('Bring your items to the repair workshop.'),
      cta: ['CTA opskrif: Shop', 'CTA teks: See the range.', 'CTA bestemming: https://example.com/range',
        'CTA knoppie: Browse', 'CTA slot: Visit the shop.', 'CTA beeld: featured'] } });
  const fixtures = staging.state.fixtures;
  const [fixture] = fixtures;
  try {
    await staging.withPassStore(directory => staging.withPassStore(async journalDirectory => {
      const { propose, approved, editorial } = await setUp(fixture, staging, directory, instructions, {});
      staging.state.fixtures = fixtures;
      const prior = staging.state.qualification.jobs[0];
      prior.setup = fixture.setup;
      staging.signNamespace(prior);
      const initial = staging.timedQualification();
      const scope = routedPassScope(initial.jobs);
      const { host, preflight } = staging.compose(false, directory);
      const pass = await preflight.recordQualification(initial);
      if (pass.status !== 'PASS') throw new Error(pass.code);
      staging.state.now = staging.time + 75;
      const admission = initial.jobs[0];
      const subject = { ...staging.binding(admission), scope, initialPassDigest: pass.evidenceDigest };
      const created: string[] = [];
      const signAction = (kind: string, role: 'editor' | 'producer') => async (value: unknown) =>
        staging.receipt(kind, value, role, staging.state.now + 30_000, 1, staging.state.now);
      const run = createRoutedPreparationStage({
        admission, scope, host, directory: journalDirectory, folderEditorial: editorial,
        preparationGrant: staging.receipt('preparationExecution', subject, 'owner',
          staging.state.now + 30_000, 2, staging.state.now),
        transport: staging.preparationTransport(fixture, created),
        requestDecision: async () => { throw new Error('Unexpected second decision'); },
        signEditor: signAction('preparedEditor', 'editor'), signProducer: signAction('preparedProducer', 'producer'),
        signJournal: async record => {
          const payload = JSON.stringify(record);
          return { payload, signature: sign(null, Buffer.from(payload), staging.pairs.get('producer')!.privateKey).toString('base64') };
        },
        producerKey: staging.keys.producer,
      });
      const result = await run();
      const manifest = JSON.parse(result.manifest) as Manifest;
      expect(manifest.approval.reviewedEditorial?.human).toEqual(approved?.decision);
      expect(manifest.originals.some(file => file.sha256 === hash(instructions))).toBe(true);
      expect(created.at(-1)).toBe('READY');
      expect(propose).toHaveBeenCalledOnce();
    }));
  } finally { await fixture.close(); }
}, 30_000);
