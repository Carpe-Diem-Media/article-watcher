import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { parseAdvertorial } from '../src/article-content';
import { historicalMetadataValidationRevision, legacyMachineEditorialValidationRevision, machineEditorialValidationRevision } from '../src/folder-editorial';
import type { Manifest } from '../src/local-article-journey';
import { runProtectedMachineDraft, type ProtectedMachineDraftBinding } from '../src/protected-machine-draft';
import { canonicalJson, sha256 } from '../src/routing/canonical';
import { machineDraftTestMode, standingMode, type StandingApproval } from '../src/standing-approval';
import { createWorkersAiEditorial, workersAiEditorialModel } from '../src/workers-ai-editorial';
import { readMachineDraftCheckpoint } from '../src/trusted-ready-provider';
import { fixtureWebhook, harness } from './support/dispatch-transport-fixture';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';
import { createRoutedStagingFixture } from './support/routed-staging-fixture';
import rejectedVaw59 from './fixtures/vaw-60-rejected-editorial.json';
import heldV3 from './fixtures/vaw-59-v3-held-response.json';

const account = 'a'.repeat(32);
const token = 'synthetic-fixture-value';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const paragraphs = ['A practical sewing workshop',
  'Bring a garment with a loose seam. The workshop covers hand stitching and how to inspect a seam.'];
const body = paragraphs.join('\n\n') + '\n';
const output = { version: 4, headline: paragraphs[0], summary: paragraphs[1],
  sections: [{ heading: 'hand stitching', paragraphIndices: [0, 1], refs: [0, 1] }],
  cta: heldV3.cta,
  seo: { title: paragraphs[0], description: 'The workshop covers hand stitching and how to inspect a seam.',
    focusKeyword: 'sewing workshop' },
  refs: [0, 1], uncertainties: [] };

const unsafeSources = {
  'embedded control': 'Bring one item.\u0007',
  'directional control': 'Bring one \u202Eitem.',
  'unsafe markup': 'Bring <strong>one</strong> item.',
  'oversized paragraph': 'x'.repeat(6_001),
} as const;
const unsupportedMetadata = {
  'scarcity in headline': { headline: 'Only a few seats remain.' },
  'booking in summary': { summary: 'Registration is open.' },
  'phone in SEO': { seo: { ...output.seo, description: 'Call our office for details.' } },
  'Afrikaans registration in heading': { sections: [{ ...output.sections[0], heading: 'Skryf nou in.' }] },
  'Afrikaans scarcity in summary': { summary: 'Daar is min sitplekke oor.' },
  'bare generated domain': { summary: 'Find out more at workshop.example.com.' },
} as const;

const invalidResponses = {
  'recorded v3 uncertainty': { ...heldV3, version: 4 },
  'invented seam repair': { summary: heldV3.summary },
  'genuine material uncertainty': { uncertainties: ['The source contradicts itself about what participants may bring.'] },
  ...unsupportedMetadata,
  'missing index': { sections: [{ ...output.sections[0], paragraphIndices: [0] }] },
  'duplicate index': { sections: [{ ...output.sections[0], paragraphIndices: [0, 0] }] },
  'invalid index': { sections: [{ ...output.sections[0], paragraphIndices: [0, 2] }] },
  'out of order': { sections: [{ ...output.sections[0], paragraphIndices: [1, 0] }] },
  'historical rejected response': rejectedVaw59,
  'body citation': { sections: [{ ...output.sections[0], paragraphs: rejectedVaw59.sections[0].paragraphs }] },
  'invalid reference': { refs: [2] },
  'unsupported CTA': { cta: rejectedVaw59.cta },
  'CTA outside neutral wording': { cta: { ...output.cta, buttonLabel: 'Apply today' } },
  'unresolved uncertainty': { uncertainties: ['The registration process is unknown.'] },
} as const;
const expectedFailures: Record<keyof typeof invalidResponses, string> = {
  'recorded v3 uncertainty': 'unresolved_material_uncertainty',
  'invented seam repair': 'unsupported_metadata_span',
  'genuine material uncertainty': 'unresolved_material_uncertainty',
  'missing index': 'invalid_paragraph_coverage',
  'duplicate index': 'invalid_paragraph_coverage',
  'invalid index': 'invalid_paragraph_coverage',
  'out of order': 'invalid_paragraph_coverage',
  'historical rejected response': 'invalid_model_response',
  'body citation': 'invalid_source_reference',
  'invalid reference': 'invalid_source_reference',
  'unsupported CTA': 'machine_cta_not_neutral',
  'CTA outside neutral wording': 'machine_cta_not_neutral',
  'scarcity in headline': 'unsupported_protected_claim',
  'booking in summary': 'unsupported_protected_claim',
  'phone in SEO': 'unsupported_protected_claim',
  'Afrikaans registration in heading': 'unsupported_protected_claim',
  'Afrikaans scarcity in summary': 'unsupported_protected_claim',
  'bare generated domain': 'unsupported_protected_claim',
  'unresolved uncertainty': 'unresolved_material_uncertainty',
};

it.each(['complete', 'uncertain', 'provider-uncertain', 'final withdrawal', 'historical protocol', 'historical metadata protocol', 'complete Afrikaans', ...Object.keys(unsafeSources), ...Object.keys(invalidResponses)])(
  'uses the protected machine draft entry with mocked Workers AI (%s)', async scenario => {
    const staging = createRoutedStagingFixture();
    await staging.withPassStore(async directory => {
      const af = scenario.includes('Afrikaans');
      const originalParagraphs = af
        ? ["’n Werkswinkel oor alledaagse herstelwerk.", 'Bring een item wat herstelwerk nodig het.']
        : paragraphs;
      const selectedOutput = af ? { ...output, headline: originalParagraphs[0], summary: originalParagraphs[1],
        sections: [{ ...output.sections[0], heading: 'alledaagse herstelwerk' }],
        seo: { title: originalParagraphs[0], description: originalParagraphs[1], focusKeyword: 'herstelwerk' },
        cta: { heading: 'Meer inligting', body: 'Lees meer op die gekoppelde bladsy.',
          buttonLabel: 'Lees meer', closingText: 'Sien die bladsy vir besonderhede.' } } : output;
      const unsafeSource = unsafeSources[scenario as keyof typeof unsafeSources];
      const original = new TextEncoder().encode(unsafeSource ? paragraphs[0] + '\n' + unsafeSource
        : af ? originalParagraphs.join('\n\n') + '\n' : body);
      const fixture = await createPinnedRouteFixture({ slot: 'first', staging: true, localJob: 'vaw-58-test-fixture',
        articleInput: { name: 'Article.txt', bytes: original, cta: [] } });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-02T16:00:00Z'));
      try {
        staging.state.fixtures = [fixture];
        const { setup } = fixture;
        const { company, job, destination } = setup;
        const graphScope = staging.graphNamespace(setup);
        const transportGraph = staging.graphTransport(fixture);
        const graph = { ...transportGraph, async request(input: string | URL | Request, init?: RequestInit) {
          const path = new URL(String(input)).pathname;
          expect(path).not.toContain('/items/sibling-test-folder/');
          const response = await transportGraph.request(input, init);
          if (!path.endsWith('/items/' + setup.raw.parent + '/children')) return response;
          const result = await response.json() as { value: Record<string, unknown>[] };
          return Response.json({ value: [...result.value, { ...result.value[0], id: 'sibling-test-folder', name: 'another-job' }] });
        } };
        const namespace = { tenant: destination.tenant, site: destination.site, drive: destination.drive,
          rootId: graphScope.rootId, companyId: graphScope.companyId, rawParentId: setup.raw.parent,
          readyParentId: setup.ready.parent, archiveParentId: destination.archiveParent };
        const now = Date.now();
        const validFrom = now - 120_000;
        const validUntil = now + 600_000;
        const ownerActor = 'fixture-owner';
        const payload = { issuer: ownerActor, reference: 'campaign-grant', revision: 'fixture-v1', company, namespace,
          validFrom, validUntil, stages: ['admission', 'qualification', 'preparation'] as const, media: { singleImage: true },
          destinations: { wordpress: destination.wpOrigin, team: destination.team, channel: destination.channel } };
        const digest = await sha256(canonicalJson(payload));
        const lane = { ...namespace, company, enabled: true, downloadOrigins: [...graphScope.downloadOrigins],
          standingGrant: { payload, digest }, handoff: { reference: 'fixture-handoff', validFrom, validUntil } };
        const peerNamespace = { ...namespace, companyId: 'peer-company', rawParentId: 'peer-raw', readyParentId: 'peer-ready',
          archiveParentId: 'peer-archive' };
        const peerPayload = { ...payload, reference: 'peer-intake', company: 'peer-test', namespace: peerNamespace };
        const peer = { ...lane, ...peerNamespace, company: 'peer-test', handoff: undefined,
          standingGrant: { payload: peerPayload, digest: await sha256(canonicalJson(peerPayload)) } };
        // The standing record requires two registered lanes. The machine mode selects exactly one job.
        const model = createWorkersAiEditorial({ account, token, model: workersAiEditorialModel,
          async reserve() { throw Error('Revision inspection cannot reserve'); } });
        const policy = { reference: payload.reference, ownerActor, machineActor: 'fixture-machine', parentGrantDigest: digest,
          company, rootId: namespace.rootId, companyId: namespace.companyId, rawParentId: namespace.rawParentId,
          destination, promotionDestination: 'https://example.com/range',
          editorial: { language: af ? 'af' as const : 'en' as const, houseStyle: 'Clear English', configurationRevision: 'fixture-v1',
            campaign: { status: 'verified' as const, facts: [], protectedLiterals: [] } },
          modelRevision: model.revision, validationRevision: scenario === 'historical protocol'
            ? legacyMachineEditorialValidationRevision : scenario === 'historical metadata protocol'
              ? historicalMetadataValidationRevision : machineEditorialValidationRevision, validFrom, validUntil,
          effects: ['prepare', 'draft', 'media', 'promotion', 'teams', 'archive'] as const };
        const active = (await fixture.policies.readActive())!;
        const authority: StandingApproval = { mode: standingMode, sourceSha: setup.sourceSha, bindingDigest: hash('fixture-binding'),
          databaseId: setup.databaseId, operator: setup.operator,
          owner: { kind: 'direct', actor: ownerActor, reference: 'fixture-decision', approvedAt: new Date(validFrom).toISOString() },
          validFrom, validUntil, target: { tenant: namespace.tenant, site: namespace.site, drive: namespace.drive },
          rootId: namespace.rootId, team: destination.team, channel: destination.channel, companies: [lane, peer],
          evidence: { passDirectory: directory, producerDirectory: directory, dispatchDirectory: directory },
          policy: { commit: setup.sourceSha, path: 'routing.yml', sourceDigest: hash(fixture.yamlSource),
            digest: active.version.digest, revision: active.version.revision, site: active.policy.site },
          teams: { credentialReference: 'fixture-teams-credential-ref', webhookSha256: hash(fixtureWebhook) },
          machineDraftTest: { mode: machineDraftTestMode, company, job, machineActor: policy.machineActor,
            policyDigest: await sha256(canonicalJson(policy)), sourceDigest: await sha256(canonicalJson({
              folder: setup.raw.id, originals: setup.originals.map(({ id, name, sha256 }) => ({ id, name, sha256 }))
                .sort((a, b) => a.id.localeCompare(b.id)),
            })), account, model: workersAiEditorialModel,
            budgetDirectory: directory, utcDay: new Date(now).toISOString().slice(0, 10), dailyNeurons: 1_500, reserveForOtherUsage: 0 } };
        const path = join(directory, 'standing.json');
        const bytes = JSON.stringify(authority);
        await writeFile(path, bytes, { mode: 0o600 });
        const pin = { path, sourceSha: setup.sourceSha, databaseId: setup.databaseId, digest: hash(bytes) };
        const checkpoint = () => readMachineDraftCheckpoint(directory, setup);
        let approvalBytes = '';
        let usage: Awaited<ReturnType<ProtectedMachineDraftBinding['workersAi']['readAccountUsage']>> | undefined;
        let wp: ReturnType<typeof harness> | undefined;
        const writeReady = vi.spyOn(fixture.producer.storage, 'createReadyFile');
        const transport = vi.fn<typeof fetch>(async (_input, init) => {
          const request = JSON.parse(String(init?.body));
          expect(request.messages[0].content).toContain('Do not return or modify article body text');
          expect(request.response_format.json_schema.name).toBe('editorial_proposal_v4');
          expect(request.messages[0].content).toContain('Omit absent dates, times, prices, locations and registration information');
          expect(request.messages[0].content).toContain('Only report material uncertainty');
          expect(request.messages[0].content).toContain('exact contiguous phrases or sentences');
          expect(request.response_format.json_schema.schema.properties.sections.items.properties).not.toHaveProperty('paragraphs');
          expect(await readdir(directory)).toContainEqual(expect.stringMatching(/editorialClaim\.json$/));
          if (scenario === 'uncertain') throw Error('Fixture lost the Cloudflare response');
          const content = { ...selectedOutput, ...invalidResponses[scenario as keyof typeof invalidResponses] };
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
            usage: { prompt_tokens: 600, completion_tokens: 300 } });
        });
        const binding: ProtectedMachineDraftBinding = {
          authenticatedMachineActor: policy.machineActor,
          async readPolicy() {
            if (scenario === 'final withdrawal' && (await readdir(directory)).some(name => name.endsWith('.inferenceRequest.json')))
              await writeFile(join(directory, 'WITHDRAWN'), '', { mode: 0o600 });
            return policy;
          },
          policies: fixture.policies,
          async verifyStaging() {},
          editorial: { discover: { target: destination, rootId: namespace.rootId, companies: [lane], graph },
            download: graph.download, downloadOrigins: graphScope.downloadOrigins },
          async readCandidate(candidate, scope, check) {
            expect(candidate.key).toBe(`package:${company}:${job}`);
            expect(scope).toEqual(namespace);
            await check();
            return { observed: await fixture.readObservedSource(), setup: { ...setup, evaluatedAt: Date.now() }, namespace: graphScope };
          },
          producer: fixture.producer,
          workersAi: { token, transport, async readAccountUsage() {
            if (!usage) throw Error('Unavailable fixture meter');
            return usage;
          } },
          async authorizeDispatch(entry, approval) {
            approvalBytes = approval;
            return { id: hash(JSON.stringify([pin.digest, lane.handoff.reference, entry.setup])), operator: setup.operator, sourceSha: setup.sourceSha,
              approvalDigest: hash(approval), keys: [`package:${entry.setup.company}:${entry.setup.job}`],
              validFrom, expiresAt: validUntil, effects: ['draft', 'media', 'promotion', 'teams', 'archive'] };
          },
          dispatch: { db: fixture.db, databaseId: setup.databaseId, sourceSha: setup.sourceSha,
            async verifyAuthority(approval, attempt) {
              expect(approval).toBe(approvalBytes);
              expect(attempt.approvalDigest).toBe(hash(approval));
            },
            async bind(entry, guard, site) {
              const manifest = JSON.parse((await checkpoint())!.manifest) as Manifest;
              const featured = manifest.featured;
              if (!('sourceId' in featured)) throw new Error('Fixture image missing');
              wp ??= harness(entry, { canonical: new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name)),
                webhookSha256: hash(fixtureWebhook), image: { ...featured, bytes: fixture.readyBytes.get(featured.name)! } },
              { routeSite: site, loseTeamsResponse: scenario === 'provider-uncertain' });
              return { ...fixture.provider, ...wp.factory(guard, guard) };
            } },
        };
        if (scenario === 'complete') {
          const wrongSource = JSON.stringify({ ...authority, machineDraftTest: { ...authority.machineDraftTest,
            sourceDigest: 'f'.repeat(64) } });
          await writeFile(path, wrongSource);
          await expect(runProtectedMachineDraft({ ...pin, digest: hash(wrongSource) }, binding))
            .rejects.toThrow('synthetic_source_mismatch');
          expect((await readdir(directory)).some(name => name.endsWith('.inferenceReservation.json'))).toBe(false);
          expect(await checkpoint()).toBeNull();
          await writeFile(path, bytes);
          await expect(runProtectedMachineDraft(pin, { ...binding, authenticatedMachineActor: 'another-machine' }))
            .rejects.toThrow('MACHINE_DRAFT_TEST_SCOPE_DENIED');
          for (const evidence of [undefined,
            { account: 'b'.repeat(32), plan: 'free' as const, observedAt: Date.now(), neurons: 0 },
            { account, plan: 'free' as const, observedAt: Date.now() - 61_000, neurons: 0 }]) {
            usage = evidence;
            await expect(runProtectedMachineDraft(pin, binding)).rejects.toMatchObject({
              state: 'deferred', code: 'budget_account_usage_unavailable',
            });
          }
          usage = { account, plan: 'paid', observedAt: Date.now(), neurons: 0 };
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toMatchObject({ state: 'deferred', code: 'budget_paid_plan_unverified' });
          usage = { account, plan: 'free', observedAt: Date.now(), neurons: 10_000 };
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toMatchObject({ state: 'deferred', code: 'budget_exhausted' });
          expect((await readdir(directory)).some(name => name.endsWith('.editorialClaim.json'))).toBe(false);
          expect(transport).not.toHaveBeenCalled();
        }
        usage = { account, plan: 'free', observedAt: Date.now(), neurons: 0 };
        const assertNoEffects = async () => {
          expect(await checkpoint()).toBeNull();
          expect(writeReady).not.toHaveBeenCalled();
          expect(fixture.readyBytes.size).toBe(0);
          expect(fixture.readyBytes.has('READY')).toBe(false);
          expect(await fixture.db.prepare('SELECT COUNT(*) AS count FROM local_article_journeys').first('count')).toBe(0);
          expect(wp).toBeUndefined();
          expect(fixture.effects().archive).toBe(0);
        };
        if (unsafeSource) {
          for (let i = 0; i < 2; i++)
            await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('unsafe_machine_source_paragraph');
          expect(transport).not.toHaveBeenCalled();
          expect((await readdir(directory)).some(name => name.endsWith('.inferenceReservation.json'))).toBe(false);
          await assertNoEffects();
          return;
        }
        if (scenario === 'historical protocol' || scenario === 'historical metadata protocol') {
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('legacy_machine_protocol_read_only');
          expect(transport).not.toHaveBeenCalled();
          expect(await checkpoint()).toBeNull();
          return;
        }
        if (scenario === 'final withdrawal') {
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('model_unsubmitted_authority_denied');
          expect(transport).not.toHaveBeenCalled();
          expect(await checkpoint()).toBeNull();
          return;
        }
        const error = scenario === 'uncertain' ? 'model_outcome_uncertain' : expectedFailures[scenario as keyof typeof expectedFailures];
        if (error) {
          for (let i = 0; i < 2; i++) await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow(error);
          expect(transport).toHaveBeenCalledOnce();
          await assertNoEffects();
          return;
        }
        if (scenario === 'provider-uncertain') {
          await runProtectedMachineDraft(pin, binding);
          const writes = wp!.writes();
          expect(wp!.calls.filter(call => call.url === fixtureWebhook)).toHaveLength(1);
          expect(fixture.effects().archive).toBe(0);
          await expect(runProtectedMachineDraft(pin, binding))
            .resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
          expect(wp!.writes()).toBe(writes);
          expect(transport).toHaveBeenCalledOnce();
          return;
        }
        await expect(runProtectedMachineDraft(pin, binding)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
        const first = await checkpoint();
        const inventory = await readdir(directory);
        const setupFile = inventory.find(name => name.endsWith('.machineSetup.json'))!;
        const originalPin = await readFile(join(directory, setupFile), 'utf8');
        expect(inventory.filter(name => name.endsWith('.inferenceUsage.json'))).toHaveLength(1);
        const inference = inventory.find(name => name.endsWith('.inferenceRequest.json'))!;
        const receipt = JSON.parse(await readFile(join(directory, inference), 'utf8'));
        expect(receipt).toMatchObject({ company, job, model: workersAiEditorialModel,
          requestHash: hash(String(transport.mock.calls[0][1]?.body)) });
        expect(inference).toBe(receipt.claim + '.inferenceRequest.json');
        expect(inventory).toContain(receipt.reservation + '.inferenceUsage.json');
        expect(inventory).toContain(receipt.claim + '.editorialProposal.json');

        expect(parseAdvertorial(new TextDecoder().decode(fixture.readyBytes.get(job + '.txt'))).sections[0].paragraphs).toEqual(originalParagraphs);
        expect(wp!.submittedSeo()).toEqual({ seoTitle: selectedOutput.seo.title, description: selectedOutput.seo.description,
          focusKeyword: selectedOutput.seo.focusKeyword });
        expect(await fixture.db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('awaiting_editor');
        const writes = wp!.writes();
        clock.mockReturnValue(now + 5_000);
        await expect(runProtectedMachineDraft(pin, binding)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
        expect(await checkpoint()).toEqual(first);
        expect(await readFile(join(directory, setupFile), 'utf8')).toBe(originalPin);
        expect(wp!.writes()).toBe(writes);
        expect(wp!.calls.filter(call => call.url === fixtureWebhook)).toHaveLength(1);
        expect(fixture.effects().archive).toBe(1);
        expect(transport).toHaveBeenCalledOnce();
        original[0] ^= 1;
        await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow(/synthetic_source_mismatch|historical setup changed/);
        expect(transport).toHaveBeenCalledOnce();
        expect(wp!.writes()).toBe(writes);
        await writeFile(join(directory, 'WITHDRAWN'), '', { mode: 0o600 });
        await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
        expect(wp!.writes()).toBe(writes);
      } finally { clock.mockRestore(); await fixture.close(); }
    });
  }, 60_000);
