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

it.each(['artifact', 'proposal', 'checkpoint', 'outstanding effect'])(
  'runs the machine draft application through authenticated standing intake (%s)', async boundary => {
  const { createOfflineMachineDraft } = await import('../src/offline-machine-draft');
  const { canonicalJson, sha256 } = await import('../src/routing/canonical');
  const staging = createRoutedStagingFixture();
  await staging.withPassStore(async directory => {
    const body = 'Bring the items you want to repair.';
    const instructions = boundary === 'checkpoint' ? encode('Use the approved destination.') : undefined;
    const fixture = await createPinnedRouteFixture({ slot: 'first', instructions,
      ...(boundary === 'checkpoint' ? { plannedPublishAt: '2026-11-26T12:00:00Z' } : {}),
      articleInput: { name: 'Article.txt', bytes: encode(body), cta: [] } });
    try {
      staging.state.fixtures = [fixture];
      const { setup } = fixture;
      const graphScope = staging.graphNamespace(setup);
      const graph = staging.graphTransport(fixture);
      const namespace = { tenant: setup.destination.tenant, site: setup.destination.site, drive: setup.destination.drive,
        rootId: graphScope.rootId, companyId: graphScope.companyId, rawParentId: setup.raw.parent,
        readyParentId: setup.ready.parent, archiveParentId: setup.destination.archiveParent };
      const issuer = 'article-watcher-offline-fixture';
      const payload = { issuer, reference: 'standing-campaign', revision: 'fixture-standing-v1', company: setup.company,
        namespace, validFrom: 0, validUntil: Number.MAX_SAFE_INTEGER,
        stages: ['admission', 'qualification', 'preparation'] as const, media: { singleImage: true },
        destinations: { wordpress: setup.destination.wpOrigin, team: setup.destination.team, channel: setup.destination.channel } };
      const digest = await sha256(canonicalJson(payload));
      const company = { company: setup.company, companyId: namespace.companyId, rawParentId: namespace.rawParentId,
        enabled: true, standingGrant: { payload, digest } };
      const policy = { reference: payload.reference, ownerActor: issuer, machineActor: 'fixture-machine',
        parentGrantDigest: digest, company: setup.company, rootId: namespace.rootId, companyId: namespace.companyId,
        rawParentId: namespace.rawParentId, destination: setup.destination, promotionDestination: 'https://example.com/range',
        editorial: { language: 'en' as const, houseStyle: 'Clear English', configurationRevision: 'fixture-v1', requestedPublication: setup.plannedPublishAt,
          campaign: { status: 'verified' as const, facts: [], protectedLiterals: [] } },
        modelRevision: 'injected-model', validationRevision: 'metadata-only-machine-draft-v3',
        validFrom: 0, validUntil: Number.MAX_SAFE_INTEGER,
        effects: ['prepare', 'draft', 'media', 'promotion', 'teams', 'archive'] as const };
      const machineSeo = { title: body, description: body, focusKeyword: 'repair' };
      const propose = vi.fn(async () => JSON.stringify({ ...rewrite, version: 4, headline: body, summary: body, seo: machineSeo,
        cta: { heading: 'More information', body: 'Read more on the linked page.', buttonLabel: 'Learn more',
          closingText: 'See the page for details.' },
        sections: [{ heading: 'items you want to repair', paragraphIndices: [0], refs: [0] }] }));
      let withdrawn = false;
      let clock = setup.evaluatedAt;
      let currentPolicy = policy;
      let approvedBytes = '';
      let wp: ReturnType<typeof harness> | undefined;
      const { readFile, writeFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const checkpointFile = join(directory, 'machine-producer-checkpoint.json');
      const readCheckpoint = async () => {
        try { return JSON.parse(await readFile(checkpointFile, 'utf8')); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      };
      const options: Parameters<typeof createOfflineMachineDraft>[0] = {
        namespace, issuer, machineActor: policy.machineActor, readCompany: async () => ({ ...company, standingGrant: { ...company.standingGrant, withdrawn } }),
        readPolicy: async () => currentPolicy, now: () => clock, policies: fixture.policies,
        editorial: { directory, discover: { target: setup.destination, rootId: namespace.rootId, graph, companies: [company] },
          downloadOrigins: graphScope.downloadOrigins, download: graph.download, model: { revision: policy.modelRevision, propose } },
        async readCandidate(candidate, scope, assertCurrent) {
          await assertCurrent();
          expect(candidate.folder.id).toBe(setup.raw.id);
          expect(scope).toEqual(namespace);
          return { observed: await fixture.readObservedSource(), setup, namespace: graphScope };
        },
        producer: { ...fixture.producer, exclusive: (key, work) => fixture.producer.exclusive(key, session => work({
          ...session, read: readCheckpoint,
          record: async checkpoint => {
            await session.assertOwner();
            await writeFile(checkpointFile, JSON.stringify(checkpoint), { flag: 'wx', mode: 0o600, flush: true });
          },
        })) },
        teamsCredentialReference: 'fixture-teams-credential-ref',
        withDispatchOwner: fixture.withDispatchOwner,
        async authorizeDispatch(entry, approval) {
          approvedBytes = approval;
          return { id: 'fixture-machine-dispatch', operator: setup.operator, sourceSha: setup.sourceSha,
            approvalDigest: hash(approval), keys: [`package:${entry.setup.company}:${entry.setup.job}`],
            validFrom: 0, expiresAt: Number.MAX_SAFE_INTEGER, effects: ['draft', 'media', 'promotion', 'teams', 'archive'] };
        },
        dispatch: { db: fixture.db, databaseId: setup.databaseId, sourceSha: setup.sourceSha,
          now: () => setup.evaluatedAt, assertRouteOwner: fixture.assertRouteOwner,
          verifyAuthority: async (approval, attempt) => {
            expect(approval).toBe(approvedBytes);
            expect(attempt.approvalDigest).toBe(hash(approval));
          },
          producer: readCheckpoint,
          async bind(entry, guard, site) {
            const manifest = JSON.parse((await readCheckpoint()).manifest) as Manifest;
            const featured = manifest.featured;
            if (!('sourceId' in featured)) throw new Error('Missing fixture image');
            wp ??= harness(entry, { canonical: new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name)),
              webhookSha256: hash(fixtureWebhook), image: { ...featured, bytes: fixture.readyBytes.get(featured.name)! } },
            { routeSite: site, failEffect: 'draft', beforeWrite: effect => {
              if (boundary === 'outstanding effect' && effect === 'draft') withdrawn = true;
            } });
            return { ...fixture.provider, ...wp.factory(guard, guard) };
          },
        },
      };
      const app = await createOfflineMachineDraft(options, setup.job);
      if (boundary === 'proposal') {
        const { readdir } = await import('node:fs/promises');
        const name = (await readdir(directory)).find(file => file.endsWith('.editorialProposal.json'))!;
        const savedPath = join(directory, name);
        const saved = JSON.parse(await readFile(savedPath, 'utf8'));
        saved.report.sources[0].text = 'An invented source paragraph.';
        saved.binding.reportHash = await sha256(canonicalJson(saved.report));
        await writeFile(savedPath, canonicalJson(saved));
        await expect(createOfflineMachineDraft(options, setup.job)).rejects.toThrow('stale_editorial_approval');
        expect(fixture.readyBytes.size).toBe(0);
        expect(propose).toHaveBeenCalledOnce();
        return;
      }
      if (boundary === 'artifact') {
        fixture.hooks.beforeReadyCreate = () => { withdrawn = true; };
        await expect(app.prepare()).rejects.toThrow('AI_DRAFT_AUTHORITY_DENIED');
        expect(fixture.readyBytes.size).toBe(0);
        expect(await readCheckpoint()).toBeNull();
        return;
      }
      fixture.hooks.beforeReadyCreate = name => { if (name === 'READY') clock = policy.validUntil; };
      await expect(app.prepare()).rejects.toThrow('AI_DRAFT_AUTHORITY_DENIED');
      expect(fixture.readyBytes.has('READY')).toBe(false);
      const checkpoint = await readCheckpoint();
      expect(checkpoint?.decision.provenance?.kind).toBe('owner-authorized-ai-draft-only');
      clock = setup.evaluatedAt;
      delete fixture.hooks.beforeReadyCreate;
      currentPolicy = { ...policy, editorial: { ...policy.editorial, houseStyle: 'A changed version' } };
      await expect(createOfflineMachineDraft(options, setup.job)).rejects.toThrow('stale_editorial_approval');
      currentPolicy = policy;
      await expect(createOfflineMachineDraft({ ...options, editorial: { ...options.editorial,
        model: { revision: 'other-adapter', propose } } }, setup.job)).rejects.toThrow('AI_DRAFT_EXECUTION_REVISION_MISMATCH');
      const restarted = await createOfflineMachineDraft(options, setup.job);
      const prepared = await restarted.prepare();
      expect(await readCheckpoint()).toEqual(checkpoint);
      const manifest = JSON.parse(prepared.manifest) as Manifest;
      expect(manifest.approval.reviewedEditorial).toMatchObject({ version: 2, machine: { actor: policy.machineActor } });
      expect(manifest.approval.reviewedEditorial).not.toHaveProperty('human');
      expect(manifest.originals.find(original => original.name === 'Article.txt')?.sha256).toBe(hash(body));
      expect(manifest.featured).toMatchObject({ sourceId: fixture.setup.originals[1].id });
      if (instructions) {
        expect(manifest.originals.find(original => original.name === 'Client instructions.txt')?.sha256)
          .toBe(hash(instructions));
        expect(manifest.publication).toEqual({ requested: setup.plannedPublishAt, exception: null });
      }
      expect(parseAdvertorial(new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name))).sections[0].paragraphs)
        .toEqual([body]);
      withdrawn = true;
      await expect(restarted.dispatch(prepared)).rejects.toThrow('AI_DRAFT_AUTHORITY_DENIED');
      expect(wp?.writes() ?? 0).toBe(0);
      withdrawn = false;
      if (boundary === 'outstanding effect') {
        const outcome = await restarted.dispatch(prepared).catch(() => null);
        expect(outcome).not.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
        expect(wp?.writes()).toBe(1);
        expect(fixture.effects().archive).toBe(0);
        withdrawn = false;
        await expect(restarted.dispatch(prepared)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
        expect(wp?.writes()).toBe(1);
        return;
      }
      await expect(restarted.dispatch(prepared)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
      expect(wp!.submittedSeo()).toEqual({ seoTitle: machineSeo.title, description: machineSeo.description,
        focusKeyword: machineSeo.focusKeyword });
      expect(await fixture.db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('awaiting_editor');
      const writes = wp!.writes();
      withdrawn = true;
      await expect(restarted.dispatch(prepared)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
      expect(wp!.writes()).toBe(writes);
      expect(fixture.effects().archive).toBe(1);
      expect(wp!.calls.filter(call => call.url === fixtureWebhook)).toHaveLength(1);
      expect(propose).toHaveBeenCalledOnce();
    } finally { await fixture.close(); }
  });
}, 60_000);
