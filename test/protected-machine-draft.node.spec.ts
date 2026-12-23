import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { parseAdvertorial } from '../src/article-content';
import { historicalExtractiveValidationRevision, historicalMetadataValidationRevision, legacyMachineEditorialValidationRevision, machineEditorialValidationRevision } from '../src/folder-editorial';
import type { Manifest } from '../src/local-article-journey';
import { runProtectedMachineDraft, type ProtectedMachineDraftBinding } from '../src/protected-machine-draft';
import { canonicalJson, sha256 } from '../src/routing/canonical';
import { machineArrivalTestMode, machineDraftTestMode, standingMode, type StandingApproval } from '../src/standing-approval';
import { createWorkersAiEditorial, workersAiEditorialModel } from '../src/workers-ai-editorial';
import { readMachineDraftCheckpoint } from '../src/trusted-ready-provider';
import { fixtureWebhook, harness } from './support/dispatch-transport-fixture';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';
import { createRoutedStagingFixture } from './support/routed-staging-fixture';
import rejectedVaw59 from './fixtures/vaw-60-rejected-editorial.json';
import heldV3 from './fixtures/vaw-59-v3-held-response.json';
import heldV4 from './fixtures/vaw-59-v4-evidence.json';

const account = 'a'.repeat(32);
const token = 'synthetic-fixture-value';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const body = heldV4.source;
const readingLesson = await readFile(new URL('./fixtures/vaw61-reading-lesson.txt', import.meta.url), 'utf8');
const paragraphs = body.split(/\r?\n/).filter(Boolean);
const output = { version: 5, headline: 0, summary: [1, 2], sections: [],
  seo: { title: 0, description: [1, 2], focusKeyword: 0 }, uncertainties: [] };

const unsafeSources = {
  'embedded control': 'Bring one item.\u0007',
  'directional control': 'Bring one \u202Eitem.',
  'unsafe markup': 'Bring <strong>one</strong> item.',
  'oversized paragraph': 'x'.repeat(6_001),
} as const;

const invalidResponses = {
  'invented seam repair': [{ summary: heldV3.summary }, 'invalid_source_reference'],
  'partial-word inversion': [{ headline: 'safe' }, 'invalid_source_reference'],
  'instruction evidence': [{ headline: 3 }, 'invalid_source_reference'],
  'invalid reference': [{ headline: 99 }, 'invalid_source_reference'],
  'empty summary': [{ summary: [] }, 'invalid_source_reference'],
  'duplicate excerpt': [{ summary: [1, 1] }, 'invalid_source_reference'],
  'reordered excerpt': [{ summary: [2, 1] }, 'invalid_source_reference'],
  'out of range boundary': [{ sections: [{ start: 3, heading: 0 }] }, 'invalid_section_boundary'],
  'fractional boundary': [{ sections: [{ start: 1.5, heading: 0 }] }, 'invalid_section_boundary'],
  'duplicate boundary': [{ sections: [{ start: 1, heading: 0 }, { start: 1, heading: 2 }] }, 'invalid_section_boundary'],
  'out of order boundary': [{ sections: [{ start: 2, heading: 0 }, { start: 1, heading: 2 }] }, 'invalid_section_boundary'],
  'historical rejected response': [rejectedVaw59, 'invalid_model_response'],
  'body citation': [{ sections: [{ start: 0, heading: 0, paragraphs: rejectedVaw59.sections[0].paragraphs }] },
    'invalid_section_boundary'],
  'model supplied CTA': [{ cta: rejectedVaw59.cta }, 'invalid_model_response'],
  'genuine material uncertainty': [{ uncertainties: ['The source contradicts itself about what participants may bring.'] },
    'unresolved_material_uncertainty'],
  'booking in selected metadata': [{ headline: 0 }, 'unsupported_protected_claim'],
  'bare domain in selected metadata': [{ headline: 0 }, 'unsupported_protected_claim'],
  'Afrikaans registration in selected metadata': [{ headline: 0 }, 'unsupported_protected_claim'],
} as const;

it.each(['arrival complete', 'arrival ambiguous', 'arrival replaced', 'arrival bytes', 'arrival inventory drift',
  'arrival admission collision', 'arrival metadata collision', 'arrival restart collision', 'complete', 'complete low', 'watch incremental', 'watch wrong tenant', 'watch replaced inventory',
  'watch grant expires', 'watch policy expires',
  'watch stop', 'watch timeout', 'watch slow', 'watch malformed', 'watch provider error', 'watch uncertain', 'watch provider-uncertain', 'uncertain', 'provider-uncertain', 'final withdrawal', 'historical protocol',
  'historical metadata protocol', 'historical extractive protocol', 'complete Afrikaans',
  ...Object.keys(unsafeSources), ...Object.keys(invalidResponses)])(
  'uses the protected machine draft entry with mocked Workers AI (%s)', async scenario => {
    const staging = createRoutedStagingFixture();
    await staging.withPassStore(async directory => {
      const arrival = scenario.startsWith('arrival ');
      const af = scenario.includes('Afrikaans');
      const low = scenario === 'complete low';
      const compareReadingLesson = scenario === 'complete' || low;
      const reasoning = low ? { reasoningEffort: 'low' as const } : {};
      const originalParagraphs = af
        ? ['Sigbare herstelwerk', 'Gebruik net materiaal met dieselfde gewig',
          'Toets jou steke op ’n los stukkie materiaal.']
        : compareReadingLesson ? readingLesson.split(/\r?\n/).filter(Boolean) : [...paragraphs];
      if (scenario === 'partial-word inversion') originalParagraphs[0] = 'An unsafe patch should be replaced.';
      if (scenario === 'booking in selected metadata') originalParagraphs[0] = 'Registration is open.';
      if (scenario === 'bare domain in selected metadata') originalParagraphs[0] = 'Read more at workshop.example.com.';
      if (scenario === 'Afrikaans registration in selected metadata') originalParagraphs[0] = 'Skryf nou in.';
      // A delayed first boundary leaves a deterministic leading section covering source line zero.
      const selectedOutput = af ? { ...output, sections: [{ start: 1, heading: 0 }, { start: 2, heading: 0 }] } : output;
      const unsafeSource = unsafeSources[scenario as keyof typeof unsafeSources];
      const original = new TextEncoder().encode(unsafeSource ? paragraphs[0] + '\n' + unsafeSource
        : originalParagraphs.join('\n\n') + '\n');
      const fixture = await createPinnedRouteFixture({ slot: 'first', staging: true, localJob: 'vaw-58-test-fixture',
        articleInput: { name: 'Article.txt', bytes: original, cta: [] },
        ...(scenario === 'instruction evidence' ? { instructions: new TextEncoder().encode('Choose a different headline.') } : {}) });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-02T16:00:00Z'));
      try {
        staging.state.fixtures = [fixture];
        const { setup } = fixture;
        const { company, job, destination } = setup;
        const graphScope = staging.graphNamespace(setup);
        const transportGraph = staging.graphTransport(fixture);
        let watchedReads = 0;
        let rawListings = 0;
        let competingArrival = false;
        let contentReads = 0;
        const graph = { ...transportGraph, async request(input: string | URL | Request, init?: RequestInit) {
          const path = new URL(String(input)).pathname;
          expect(path).not.toContain('/items/sibling-test-folder/');
          if (path.endsWith('/content')) contentReads++;
          const response = await transportGraph.request(input, init);
          if (arrival && path.endsWith('/items/' + setup.raw.id + '/children')) {
            watchedReads++;
            const { value } = await response.json() as { value: Record<string, unknown>[] };
            if (scenario === 'arrival complete' && watchedReads === 1) return Response.json({ value: value.slice(0, 1) });
            if (scenario === 'arrival metadata collision' && watchedReads === 3) competingArrival = true;
            if (scenario === 'arrival inventory drift' && watchedReads === 3) value[0].eTag = 'changed';
            return Response.json({ value });
          }
          if (scenario.startsWith('watch ') && path.endsWith('/items/' + setup.raw.id + '/children')) {
            if (scenario === 'watch provider error') return new Response(null, { status: 403 });
            const result = await response.json() as { value: Record<string, unknown>[] };
            watchedReads++;
            // The owner-pinned files replace a different stable pair just before admission.
            if (scenario === 'watch replaced inventory' && watchedReads <= 2)
              return Response.json({ value: result.value.map((file, i) => ({ ...file, id: 'previous-' + i, eTag: 'previous' })) });
            if (scenario === 'watch stop') await writeFile(join(directory, 'STOP'), '', { mode: 0o600 });
            if (scenario === 'watch timeout') return Response.json({ value: [] });
            if (scenario === 'watch slow') {
              const signal = init!.signal!;
              return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
            }
            if (scenario === 'watch malformed') return Response.json({ value: [{ ...result.value[0], name: 'unexpected.txt' }] });
            if (scenario === 'watch incremental' && watchedReads <= 4)
              return Response.json({ value: watchedReads === 1 ? [] : watchedReads === 2
                ? [{ ...result.value[0], size: 0 }] : result.value.slice(0, 1) });
            return Response.json(result);
          }
          if (!path.endsWith('/items/' + setup.raw.parent + '/children')) return response;
          const result = await response.json() as { value: Record<string, unknown>[] };
          const sibling = { ...result.value[0], id: 'sibling-test-folder', name: 'vaw-58-test-existing' };
          if (arrival) {
            rawListings++;
            if (rawListings === 1) return Response.json({ value: [sibling] });
            const extra = { ...result.value[0], id: 'second-new-folder', name: 'vaw-58-test-second' };
            if (competingArrival || scenario === 'arrival ambiguous' || scenario === 'arrival admission collision' && rawListings >= 4)
              return Response.json({ value: [sibling, ...result.value, extra] });
            if (scenario === 'arrival replaced' && rawListings === 3) return Response.json({ value: [sibling, extra] });
          }
          return Response.json({ value: [...result.value, sibling] });
        } };
        const namespace = { tenant: destination.tenant, site: destination.site, drive: destination.drive,
          rootId: graphScope.rootId, companyId: graphScope.companyId, rawParentId: setup.raw.parent,
          readyParentId: setup.ready.parent, archiveParentId: destination.archiveParent };
        const now = Date.now();
        const validFrom = now - 120_000;
        const validUntil = now + 600_000;
        const midScan = now + 1_000;
        const ownerActor = 'fixture-owner';
        const payload = { issuer: ownerActor, reference: 'campaign-grant', revision: 'fixture-v1', company, namespace,
          validFrom, validUntil: scenario === 'watch grant expires' ? midScan : validUntil,
          stages: ['admission', 'qualification', 'preparation'] as const, media: { singleImage: true },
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
        const model = createWorkersAiEditorial({ account, token, model: workersAiEditorialModel, ...reasoning,
          async reserve() { throw Error('Revision inspection cannot reserve'); } });
        const policy = { reference: payload.reference, ownerActor, machineActor: 'fixture-machine', parentGrantDigest: digest,
          company, rootId: namespace.rootId, companyId: namespace.companyId, rawParentId: namespace.rawParentId,
          destination, promotionDestination: 'https://example.com/range',
          editorial: { language: af ? 'af' as const : 'en' as const, houseStyle: 'Clear English', configurationRevision: 'fixture-v1',
            campaign: { status: 'verified' as const, facts: [], protectedLiterals: [] } },
          modelRevision: model.revision, validationRevision: scenario === 'historical protocol'
            ? legacyMachineEditorialValidationRevision : scenario === 'historical metadata protocol'
              ? historicalMetadataValidationRevision : scenario === 'historical extractive protocol'
                ? historicalExtractiveValidationRevision : machineEditorialValidationRevision,
          validFrom, validUntil: scenario === 'watch policy expires' ? midScan : validUntil,
          effects: ['prepare', 'draft', 'media', 'promotion', 'teams', 'archive'] as const };
        let currentPolicy = policy;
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
            })), account, model: workersAiEditorialModel, ...reasoning,
            ...(scenario.startsWith('watch ') && { watch: { intervalMs: 1000, maxWaitMs: ['watch timeout', 'watch slow'].includes(scenario) ? 1250 : 10_000,
              filenames: setup.originals.map(file => file.name) } }),
            budgetDirectory: directory, utcDay: new Date(now).toISOString().slice(0, 10), dailyNeurons: 1_500, reserveForOtherUsage: 0 } };
        if (arrival) {
          const exact = authority.machineDraftTest!;
          if (exact.mode !== machineDraftTestMode) throw Error();
          const { job: _job, sourceDigest: _digest, ...common } = exact;
          authority.machineDraftTest = { ...common, mode: machineArrivalTestMode,
            originalHashes: Object.fromEntries(setup.originals.map(file => [file.name, file.sha256])),
            watch: { intervalMs: 1000, maxWaitMs: 15_000, filenames: setup.originals.map(file => file.name) } };
          if (scenario === 'arrival bytes') original[0] ^= 1;
        }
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
          const serialized = String(init?.body);
          const request = JSON.parse(serialized);
          expect(request.reasoning_effort).toBe(low ? 'low' : 'medium');
          if (compareReadingLesson) {
            expect(Buffer.byteLength(serialized)).toBe(low ? 2159 : 2162);
            expect(hash(serialized)).toBe(low ? 'dbfe27306d30ebf06d986eb8f3b10ad690a3510f186eedcc87b81a51849910b6'
              : '6e82a431e65a8388ddaab1954ba9e1cac7e61eaa3ffe9c373ceb73d5584d105f');
          }
          expect(request.messages[0].content).toContain('Software preserves the entire body and supplies the CTA');
          expect(request.response_format.json_schema.name).toBe('editorial_proposal_v5');
          const fields = request.response_format.json_schema.schema.properties;
          expect(fields).not.toHaveProperty('cta');
          expect(fields.sections.items.properties).not.toHaveProperty('paragraphIndices');
          expect(await readdir(directory)).toContainEqual(expect.stringMatching(/editorialClaim\.json$/));
          if (scenario === 'uncertain' || scenario === 'watch uncertain') throw Error('Fixture lost the Cloudflare response');
          const content = { ...selectedOutput, ...invalidResponses[scenario as keyof typeof invalidResponses]?.[0] };
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
            usage: { prompt_tokens: 600, completion_tokens: 300 } });
        });
        const binding: ProtectedMachineDraftBinding = {
          authenticatedMachineActor: policy.machineActor,
          async readPolicy() {
            if (scenario === 'final withdrawal' && (await readdir(directory)).some(name => name.endsWith('.inferenceRequest.json')))
              await writeFile(join(directory, 'WITHDRAWN'), '', { mode: 0o600 });
            return currentPolicy;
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
              { routeSite: site, loseTeamsResponse: scenario === 'provider-uncertain' || scenario === 'watch provider-uncertain' });
              return { ...fixture.provider, ...wp.factory(guard, guard) };
            } },
        };
        // Even a runtime property on the private binding cannot select protected reasoning.
        if (low) Object.assign(binding.workersAi, { reasoningEffort: 'medium' });
        if (scenario === 'complete') {
          for (const watch of [
            { intervalMs: 1000, maxWaitMs: 1000, filenames: setup.originals.map(file => file.name) },
            { intervalMs: 1, maxWaitMs: 10_000, filenames: setup.originals.map(file => file.name) },
            { intervalMs: 1000, maxWaitMs: 300_001, filenames: setup.originals.map(file => file.name) },
            { intervalMs: 1000, maxWaitMs: 10_000, filenames: ['Article.txt'] },
            { intervalMs: 1000, maxWaitMs: 10_000, filenames: ['Article.txt', 'photo.jpg', 'unexpected.txt'] },
          ]) {
            const invalid = JSON.stringify({ ...authority, machineDraftTest: { ...authority.machineDraftTest, watch } });
            await writeFile(path, invalid);
            await expect(runProtectedMachineDraft({ ...pin, digest: hash(invalid) }, binding))
              .rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
          }
          for (const reasoningEffort of [null, 'high', '', 'unknown', 0]) {
            const invalid = JSON.stringify({ ...authority, machineDraftTest: { ...authority.machineDraftTest, reasoningEffort } });
            await writeFile(path, invalid);
            await expect(runProtectedMachineDraft({ ...pin, digest: hash(invalid) }, binding))
              .rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
          }
          expect(await readdir(directory)).not.toContainEqual(expect.stringMatching(/inferenceReservation\.json$/));
          expect(transport).not.toHaveBeenCalled();
          await writeFile(path, bytes);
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
        if (arrival) {
          expect(authority.machineDraftTest).not.toHaveProperty('job');
          expect(authority.machineDraftTest).not.toHaveProperty('sourceDigest');
          const meter = vi.spyOn(binding.workersAi, 'readAccountUsage');
          const candidate = vi.spyOn(binding, 'readCandidate');
          if (scenario !== 'arrival complete') {
            if (scenario === 'arrival restart collision') {
              candidate.mockRejectedValueOnce(Error('interrupted after selection'));
              await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('interrupted after selection');
              candidate.mockClear();
              competingArrival = true;
            }
            const reason = { 'arrival metadata collision': 'MACHINE_ARRIVAL_AMBIGUOUS',
              'arrival admission collision': 'MACHINE_ARRIVAL_AMBIGUOUS',
              'arrival restart collision': 'MACHINE_ARRIVAL_AMBIGUOUS', 'arrival ambiguous': 'MACHINE_ARRIVAL_AMBIGUOUS', 'arrival replaced': 'MACHINE_ARRIVAL_REPLACED',
              'arrival bytes': 'synthetic_source_mismatch', 'arrival inventory drift': 'MACHINE_DRAFT_TEST_INVENTORY_CHANGED' };
            await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow(reason[scenario as keyof typeof reason]);
            if (scenario !== 'arrival bytes') expect(candidate).not.toHaveBeenCalled();
            if (scenario === 'arrival ambiguous') {
              expect(watchedReads).toBe(0);
              await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('MACHINE_ARRIVAL_UNSETTLED');
            }
            expect(contentReads).toBe(0);
            expect(meter).not.toHaveBeenCalled();
            expect(transport).not.toHaveBeenCalled();
            await assertNoEffects();
            return;
          }
          candidate.mockRejectedValueOnce(Error('interrupted after selection'));
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('interrupted after selection');
          expect(watchedReads).toBe(4); // partial, complete twice, admission scan
          expect(meter).not.toHaveBeenCalled();
          await assertNoEffects();
          const baseline = await readFile(join(directory, pin.digest + '.arrivalBaseline.json'), 'utf8');
          expect(JSON.parse(baseline)).toEqual([{ id: 'sibling-test-folder', name: 'vaw-58-test-existing' }]);
          const selection = JSON.parse(await readFile(join(directory, pin.digest + '.arrivalSelection.json'), 'utf8'));
          expect(selection).toMatchObject({ job, folder: setup.raw.id, inventoryRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
            sourceDigest: await sha256(canonicalJson({ folder: setup.raw.id,
              originals: setup.originals.map(({ id, name, sha256 }) => ({ id, name, sha256 })).sort((a, b) => a.id.localeCompare(b.id)) })) });
        }
        const expiresDuringScan = scenario === 'watch grant expires' || scenario === 'watch policy expires';
        if (scenario === 'watch wrong tenant' || scenario === 'watch replaced inventory' || expiresDuringScan) {
          const wrongTenant = scenario === 'watch wrong tenant';
          if (wrongTenant) graph.tenant = 'another-tenant';
          const request = graph.request;
          const requests = vi.spyOn(graph, 'request');
          if (expiresDuringScan) requests.mockImplementationOnce(async (input, init) => {
            const response = await request(input, init);
            clock.mockReturnValue(midScan);
            return response;
          });
          const readCandidate = vi.spyOn(binding, 'readCandidate');
          const meter = vi.spyOn(binding.workersAi, 'readAccountUsage');
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow(
            wrongTenant ? 'DISCOVERY_NAMESPACE_MISMATCH' : expiresDuringScan
              ? 'MACHINE_DRAFT_TEST_PREPARE_DENIED' : 'MACHINE_DRAFT_TEST_INVENTORY_CHANGED');
          if (wrongTenant) expect(requests).not.toHaveBeenCalled();
          else if (expiresDuringScan) expect(requests).toHaveBeenCalledOnce();
          else expect(watchedReads).toBe(3);
          expect(readCandidate).not.toHaveBeenCalled();
          expect(meter).not.toHaveBeenCalled();
          expect(transport).not.toHaveBeenCalled();
          expect((await readdir(directory)).some(name => /\.(editorialClaim|inferenceReservation)\.json$/.test(name))).toBe(false);
          await assertNoEffects();
          return;
        }
        if (scenario === 'watch stop' || scenario === 'watch timeout' || scenario === 'watch slow' || scenario === 'watch malformed' || scenario === 'watch provider error') {
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow(scenario === 'watch stop'
            ? 'STANDING_OWNER_APPROVAL_DENIED' : ['watch timeout', 'watch slow'].includes(scenario) ? 'MACHINE_DRAFT_TEST_WATCH_TIMEOUT'
              : scenario === 'watch malformed' ? 'DISCOVERY_RAW_INVENTORY_INVALID'
              : 'GRAPH_READ_PERMISSION_MISSING');
          if (scenario === 'watch slow') expect(watchedReads).toBe(1);
          expect(transport).not.toHaveBeenCalled();
          await assertNoEffects();
          return;
        }
        if (scenario === 'watch incremental') {
          await expect(runProtectedMachineDraft(pin, binding)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
          expect(watchedReads).toBeGreaterThanOrEqual(4);
          const writes = wp!.writes();
          await expect(runProtectedMachineDraft(pin, binding)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
          expect(transport).toHaveBeenCalledOnce();
          expect(wp!.writes()).toBe(writes);
          return;
        }
        if (scenario === 'watch uncertain') {
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('model_outcome_uncertain');
          await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('model_outcome_uncertain');
          expect(transport).toHaveBeenCalledOnce();
          await assertNoEffects();
          return;
        }
        if (unsafeSource) {
          for (let i = 0; i < 2; i++)
            await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow('unsafe_machine_source_paragraph');
          expect(transport).not.toHaveBeenCalled();
          expect((await readdir(directory)).some(name => name.endsWith('.inferenceReservation.json'))).toBe(false);
          await assertNoEffects();
          return;
        }
        if (scenario.startsWith('historical ') && scenario.endsWith('protocol')) {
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
        const error = scenario === 'uncertain' ? 'model_outcome_uncertain' : invalidResponses[scenario as keyof typeof invalidResponses]?.[1];
        if (error) {
          for (let i = 0; i < 2; i++) await expect(runProtectedMachineDraft(pin, binding)).rejects.toThrow(error);
          expect(transport).toHaveBeenCalledOnce();
          await assertNoEffects();
          return;
        }
        if (scenario === 'provider-uncertain' || scenario === 'watch provider-uncertain') {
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
        if (compareReadingLesson) {
          expect(JSON.parse(await readFile(join(directory, receipt.reservation + '.inferenceReservation.json'), 'utf8')))
            .toMatchObject({ neurons: 381 });
        }
        expect(inventory).toContain(receipt.reservation + '.inferenceUsage.json');
        expect(inventory).toContain(receipt.claim + '.editorialProposal.json');

        const prepared = JSON.parse(await readFile(join(directory, receipt.claim + '.editorialProposal.json'), 'utf8'));
        expect(prepared.report.response).toMatchObject({
          version: 5, assemblyRevision: 'whole-source-lines-v1', selection: selectedOutput,
          cta: { buttonLabel: af ? 'Lees meer' : 'Learn more' },
        });
        const parsed = parseAdvertorial(new TextDecoder().decode(fixture.readyBytes.get(job + '.txt')));
        const composed = originalParagraphs[1] + (af ? '. ' : ' ') + originalParagraphs[2];
        expect(parsed.headline).toBe(originalParagraphs[0]);
        expect(parsed.sections.map(section => section.heading)).toEqual(af
          ? ['Artikelbesonderhede', originalParagraphs[0], originalParagraphs[0]] : ['Article details']);
        expect(parsed.sections.flatMap(section => section.paragraphs)).toEqual(originalParagraphs);
        expect(parsed.summary).toBe(composed);
        expect(parsed.promotion).toMatchObject({ kind: 'structured', value: {
          url: policy.promotionDestination,
          heading: af ? 'Meer inligting' : 'More information',
          buttonLabel: af ? 'Lees meer' : 'Learn more',
        } });
        expect(wp!.submittedSeo()).toEqual({ seoTitle: originalParagraphs[0],
          description: composed, focusKeyword: originalParagraphs[0] });
        expect(await fixture.db.prepare('SELECT state FROM local_article_journeys').first('state')).toBe('awaiting_editor');
        const writes = wp!.writes();
        const readyWrites = writeReady.mock.calls.length;
        clock.mockReturnValue(now + 5_000);
        await expect(runProtectedMachineDraft(pin, binding)).resolves.toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
        expect(await checkpoint()).toEqual(first);
        expect(await readFile(join(directory, setupFile), 'utf8')).toBe(originalPin);
        expect(wp!.writes()).toBe(writes);
        expect(writeReady.mock.calls).toHaveLength(readyWrites);
        expect(wp!.calls.filter(call => call.url === fixtureWebhook)).toHaveLength(1);
        expect(fixture.effects().archive).toBe(1);
        expect(transport).toHaveBeenCalledOnce();
        if (low) {
          const mediumRevision = createWorkersAiEditorial({ account, token, model: workersAiEditorialModel,
            async reserve() { throw Error('Revision inspection cannot reserve'); } }).revision;
          currentPolicy = { ...policy, modelRevision: mediumRevision };
          const changed = JSON.stringify({ ...authority, machineDraftTest: { ...authority.machineDraftTest,
            reasoningEffort: 'medium', policyDigest: await sha256(canonicalJson(currentPolicy)) } });
          await writeFile(path, changed);
          await expect(runProtectedMachineDraft({ ...pin, digest: hash(changed) }, binding))
            .rejects.toThrow('Machine draft historical setup changed');
          expect(transport).toHaveBeenCalledOnce();
          expect(wp!.writes()).toBe(writes);
          expect(writeReady.mock.calls).toHaveLength(readyWrites);
          expect(await checkpoint()).toEqual(first);
          await writeFile(path, bytes);
          currentPolicy = policy;
        }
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
