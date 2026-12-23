import { applyArticleJobsMetadata } from '../../src/article-jobs-metadata';
import { staffInventoryDigest } from '../../src/staff-intake';
import { jobFields, jobPin } from './article-jobs-fixture';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openApprovedSupervisedBinding, reportSupervisedResult, runSupervisedDiscovery, summarizeSupervisedQualifications } from '../../scripts/supervised-operator.mjs';
import { preparedArticleKey } from '../../src/article-pipeline';
import { fixtureWebhook, harness } from './dispatch-transport-fixture';
import type { Manifest } from '../../src/local-article-journey';
import { type Entry } from '../../src/ready-dispatch';
import { canonicalJson, policyIdentity, sha256 } from '../../src/routing/canonical';
import { createSupervisedOperator, runOfflineStandingOperator, runStandingStagingOperator, type SupervisedOperatorBinding } from '../../src/supervised-operator';
import { readSupervisedApproval, supervisedMode, supervisedBatchMode, type SupervisedApproval } from '../../src/supervised-approval';
import { RoutingPolicies } from '../../src/routing/lifecycle';
import { PolicyStore } from '../../src/routing/store';
import { parsePolicy } from '../../src/routing/policy';
import { parseAdvertorial } from '../../src/article-content';
import type { ReadySetup } from '../../src/trusted-ready';
import { createRoutedTrustedReadyGraphStorage } from '../../src/trusted-ready-graph';
import { openFreshRoutedDatabase, openLocalDatabase } from '../../src/external-e2e-database';
import { readStagingReadyRow } from '../../src/staging-preflight';
import { routedStagingReceiptDigest as digest } from '../../src/routed-staging-authority';
import { standingFormats, standingFormatHolds } from './standing-format-fixtures';
import { createPinnedRouteFixture } from './pinned-route-fixture';
import { site as fixtureSite } from './routing-fixture';
import { createRoutedStagingFixture, type Fixture } from './routed-staging-fixture';

export function registerSupervisedScenarios(scenarios: readonly (readonly [string, number])[]) {
  const { state, hash, time: fixtureTime, binding, graphNamespace, download, graphTransport, preparationTransport, withPassStore } = createRoutedStagingFixture();
  vi.setConfig({ hookTimeout: 30_000, testTimeout: scenarios.some(([scenario]) => scenario.startsWith('standing')) ? 240_000 : 30_000 });
  it.each(scenarios)('composes supervised owner approval for %s (%i jobs)', async (scenario, count) => {
    const archiveRecovery = scenario === 'standing authenticated archive recovery';
    const continuation = archiveRecovery || scenario === 'standing authenticated continuation';
    const markerEffects = scenario === 'standing authenticated marker effects';
    const nativeMetadata = scenario.startsWith('standing native metadata');
    const positiveFormats = scenario === 'standing formats';
    const heldFormats = scenario === 'standing format holds';
    const authenticated = scenario.startsWith('standing authenticated');
    const previous = state.fixtures;
    const restartDirectory = scenario.startsWith('standing') ? process.env.VAW55_REPLAY_FIXTURE : undefined;
    const withDirectory = restartDirectory ? async (run: (path: string) => Promise<void>) => run(restartDirectory) : withPassStore;
    await withDirectory(async directory => {
      type ReplayState = { time: number; dbDirectory: string; packages: { ready: [string, string][]; archived: boolean }[]; channel: typeof channel };
      const restart: ReplayState | undefined = restartDirectory
        ? JSON.parse(await readFile(join(directory, 'standing-replay.json'), 'utf8')) : undefined;
      const time = restart?.time ?? fixtureTime;
      const dbDirectory = restart?.dbDirectory ?? await mkdtemp(join(directory, 'd1-'));
      let allocation = restart ? await openLocalDatabase(dbDirectory, true) : await openFreshRoutedDatabase(dbDirectory);
      let restoreClock: (() => void) | undefined;
      try {
        state.fixtures = [];
        for (let index = 0; index < count; index++) {
          state.fixtures.push(await createPinnedRouteFixture({ slot: 'first', batchIndex: index, batchSize: authenticated ? 2 : scenario === 'discovery' ? 4 : count,
            repeatCompany: (authenticated && index === 2) || scenario === 'repeated company' || (scenario === 'discovery' && index === 2),
            localJob: (scenario.startsWith('standing') && (!authenticated || index < 2)) || scenario === 'same local job' || (scenario === 'discovery' && index < 2) ? 'advert-001' : undefined, db: allocation.db,
            articleInput: positiveFormats ? standingFormats[index] : heldFormats ? standingFormatHolds[index] : undefined,
            discoveryMediaCount: heldFormats && index === 3 ? 2 : scenario === 'discovery' ? ([0, 2] as const)[index] :
              scenario === 'discovery waiver with featured CTA' ? 0 : undefined,
            featuredCtaWithoutMedia: scenario === 'discovery waiver with featured CTA',
            invalidContent: scenario === 'invalid content' ? (['article', 'image'] as const)[index] : undefined }));
        }
        const first = state.fixtures[0];
        const last = state.fixtures.at(-1)!;
        const standing = scenario.startsWith('standing');
        const jobs = standing ? [] : await Promise.all(state.fixtures.map(async ({ setup, intake }) => {
          const result = await intake.lookup(setup.company, setup.job);
          if (result.kind !== 'approved') throw new Error('Fixture intake missing');
          return { setup, namespace: graphNamespace(setup), intake: result.binding };
        }));
        if (scenario === 'invalid content') jobs[2].setup.inputs.cta!.lines = ['Invalid CTA'];
        let yaml = scenario === 'missing mapping' ? first.yamlSource.replace(
          /  - key: batch-rule-1\n    company: batch-company-1\n    categoryKey: batch-feature-1\n/, '') : first.yamlSource;
        if (authenticated) yaml = yaml.replace('environment: isolated-test', 'environment: staging');
        const site = authenticated ? { ...fixtureSite, environment: 'staging' as const } : standing ? fixtureSite : jobs[0].intake.destination;
        const policy = parsePolicy(yaml, site);
        const mode = scenario === 'legacy pair' ? supervisedMode : supervisedBatchMode;
        const record: SupervisedApproval = {
          mode, sourceSha: first.setup.sourceSha, bindingDigest: 'f'.repeat(64), databaseId: first.setup.databaseId,
          operator: first.setup.operator, owner: { kind: 'direct', actor: 'fixture-owner', reference: 'fixture-direct-decision',
            approvedAt: new Date(time).toISOString() },
          policy: { commit: '4'.repeat(40), path: 'test-policy.yaml', sourceDigest: hash(yaml),
            digest: (await policyIdentity(policy)).digest, revision: policy.revision, site },
          jobs, teams: { credentialReference: 'fixture-teams-ref', webhookSha256: hash(fixtureWebhook) },
        };
        const bytes = JSON.stringify(record);
        const file = join(directory, 'approval.json');
        const approval = { mode, path: file, digest: hash(bytes), sourceSha: record.sourceSha, databaseId: record.databaseId };
        const keyOf = ({ company, job }: Pick<ReadySetup, 'company' | 'job'>) => preparedArticleKey(company, job);
        const find = (identity: Pick<ReadySetup, 'company' | 'job'>) =>
          state.fixtures.find(fixture => keyOf(fixture.setup) === keyOf(identity))!;
        const channel: NonNullable<Parameters<typeof harness>[2]>['channel'] = [];
        const deferredCards: typeof channel = [];
        const drafts: NonNullable<Parameters<typeof harness>[2]>['drafts'] = new Map();
        if (restart) {
          channel.push(...restart.channel);
          for (const [index, saved] of restart.packages.entries()) {
            const { setup, provider, readyBytes } = state.fixtures[index];
            for (const [name, bytes] of saved.ready) readyBytes.set(name, Buffer.from(bytes, 'base64'));
            if (saved.archived) await provider.move(await provider.folder(setup.ready.id), setup.destination.archiveParent);
          }
        }
        const providers = new Map<string, ReturnType<typeof harness>>();
        const created = new Map(state.fixtures.map(({ setup }) => [keyOf(setup), [] as string[]]));
        const concurrent = scenario === 'same local job' || scenario === 'repeated company';
        let sourceFailure: Error | undefined;
        let d1Failure: Error | undefined;
        let confirmMissing = false;
        const db = new Proxy(allocation.db, {
          get(target, field) {
            if (field === 'prepare') return (sql: string) => {
              if (d1Failure && sql.includes('SELECT job_key, intake_digest, state, manifest, manifest_digest, evidence'))
                throw d1Failure;
              return target.prepare(sql);
            };
            const value = Reflect.get(target, field, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        let taxonomyFailure: Error | undefined;
        let blockStaging = false;
        let withdrawFirstHandoff = false;
        let gate: { phase: string; entered(): void; release: Promise<void>; triggered: boolean } | undefined;
        async function concurrently<T>(phase: string, firstCall: () => Promise<T>, secondCall: () => Promise<T>,
          competingCall: () => Promise<T>) {
          const entered = Promise.withResolvers<void>();
          const released = Promise.withResolvers<void>();
          gate = { phase, entered: entered.resolve, release: released.promise, triggered: false };
          const pending = firstCall();
          try {
            await Promise.race([entered.promise, pending.then(() => { throw new Error('Ownership gate was not reached'); })]);
            await expect(competingCall()).rejects.toThrow();
            if (phase === 'preparation-mutation') {
              expect((await operator.qualifyReady()).find(outcome => outcome.key === keyOf(first.setup)))
                .toMatchObject({ state: 'pending', reason: 'PRODUCER_NOT_RELEASED' });
            }
            const second = await secondCall();
            released.resolve();
            return new Map([[keyOf(first.setup), await pending], [keyOf(last.setup), second]]);
          } finally {
            released.resolve();
            gate = undefined;
            await pending.catch(() => undefined);
          }
        }
        let clock = time;
        const losesStaging = scenario === 'lost scanner exclusion' || scenario === 'lost staging containment';
        let uploadSessions = 0;
        let stagingLost = false;
        let recoveringArchive = false;
        const host: SupervisedOperatorBinding = {
          approval, db, passDirectory: directory, producerDirectory: directory, dispatchDirectory: directory,
          readPolicySource: async () => yaml,
          async readSource(request) {
            if (sourceFailure) throw sourceFailure;
            const fixture = find(request);
            if (scenario === 'missing source' && fixture === last) {
              const setup = fixture.setup;
              const missing = setup.originals[0];
              const transport = graphTransport(fixture);
              const storage = createRoutedTrustedReadyGraphStorage(setup, {
                transferOrigins: graphNamespace(setup).downloadOrigins,
                transfer: transport.download,
                async graph(url, opts) {
                  const path = new URL(url).pathname;
                  if (path.endsWith('/items/' + missing.id)) return new Response(null, { status: 404 });
                  const result = await transport.request(url, { ...opts, method: 'GET' });
                  if (!confirmMissing || !path.endsWith('/items/' + setup.raw.id + '/children')) return result;
                  const inventory = await result.json() as { value: { id: string }[] };
                  return Response.json({ ...inventory, value: inventory.value.filter(item => item.id !== missing.id) });
                },
              }, async () => undefined, async () => undefined);
              await storage.readOriginal(setup, missing.id, missing.size);
            }
            return fixture.intake.readSource();
          },
          readTaxonomy: { async read(request) {
            if (taxonomyFailure) throw taxonomyFailure;
            return { site, readId: request.readId, observedAt: request.startedAt,
              readAuthority: 'fixture-taxonomy', terms: structuredClone(first.observedTaxonomy) };
          } },
          authorizeTaxonomyRead: async request => request.readAuthority === 'fixture-taxonomy',
          graph: job => graphTransport(find(job.setup)),
          preparationGraph: job => preparationTransport(find(job.setup), created.get(keyOf(job.setup))!, () => {
            uploadSessions++;
            stagingLost = losesStaging;
          }),
          async verifyStaging(phase, setups) {
            if (stagingLost || blockStaging) throw new Error(scenario);
            if (scenario === 'standing guard isolation' && phase === 'draft' &&
                keyOf(setups[0]) === keyOf(first.setup)) withdrawFirstHandoff = true;
            if (gate?.phase === phase && !gate.triggered && keyOf(setups[0]) === keyOf(first.setup)) {
              gate.triggered = true;
              gate.entered();
              await gate.release;
            }
          },
          wordpress: job => ({ inspectDraft: async () => ({ ...(recoveringArchive ? await providers.get(keyOf(job.setup))!.factory().inspectRoute!() : { site: job.route.decision.site, matches: [] }), complete: true,
            observedAt: new Date(time).toISOString(), readId: 'fixture-read', readAuthority: 'fixture-reader' }) }),
          dispatchWordPressTeams: job => providers.get(keyOf(job.setup))!.transport,
          dispatchGraph: job => {
            const fixture = find(job.setup);
            const read = graphTransport(fixture).request;
            return { transferOrigins: job.namespace.downloadOrigins,
              async graph(url, opts) {
                if (opts.method === 'PATCH') {
                  const folder = await fixture.provider.folder(fixture.setup.ready.id);
                  expect(new Headers(opts.headers).get('If-Match')).toBe(folder.etag);
                  await fixture.provider.move(folder, JSON.parse(String(opts.body)).parentReference.id);
                }
                if (url.endsWith('/content')) return new Response(null, { status: 302,
                  headers: { location: job.namespace.downloadOrigins[0] + new URL(url).pathname } });
                return read(url, { method: 'GET' });
              },
              async transfer(url) { return read('https://graph.microsoft.com' + new URL(url).pathname, { method: 'GET' }); },
            };
          },
          now: () => clock,
        };
        if (standing) {
          const packageFixtures = [...state.fixtures];
          const { jobs: _jobs, mode: _mode, ...authority } = record;
          const rootId = graphNamespace(first.setup).rootId;
          const { tenant, site: spSite, drive, wpOrigin, team, channel: channelId } = first.setup.destination;
          const companies = await Promise.all(state.fixtures.map(async ({ setup }) => {
            const namespace = { tenant, site: spSite, drive, rootId, companyId: graphNamespace(setup).companyId,
              rawParentId: setup.raw.parent, readyParentId: setup.ready.parent, archiveParentId: setup.destination.archiveParent };
            const payload = { issuer: 'article-watcher-offline-fixture', reference: 'fixture-standing-' + setup.company,
              company: setup.company, revision: '1', namespace, validFrom: time - 1, validUntil: time + 100_000,
              destinations: { wordpress: wpOrigin, team, channel: channelId },
              stages: ['admission', 'qualification', 'preparation'] as const, media: { singleImage: true } };
            return { ...namespace, company: setup.company, enabled: true,
              standingGrant: { payload, digest: await sha256(canonicalJson(payload)), withdrawn: false } };
          }));
          let malformed: Fixture | undefined;
          let brokenInventory = true;
          let changedInventory = false;
          let withdrawalDuringRead = false;
          let handoffDenied = false;
          let candidateReads = 0;
          if (count === 2) {
            malformed = await createPinnedRouteFixture({ slot: 'first', batchIndex: 2, batchSize: count,
              repeatCompany: true, db: allocation.db });
            state.fixtures.push(malformed);
          }
          const malformedKey = malformed && keyOf(malformed.setup);
          const deniedCompanies = ['missing-grant', 'expired-grant', 'withdrawn-grant', 'disabled-company'];
          const denied = await Promise.all(deniedCompanies.map(async company => {
            const namespace = { ...companies[0].standingGrant.payload.namespace,
              companyId: company + '-id', rawParentId: company + '-raw' };
            const payload = { ...companies[0].standingGrant.payload, company, namespace,
              validUntil: company === 'expired-grant' ? time : time + 100_000 };
            return { ...namespace, company, enabled: company !== 'disabled-company',
              ...(company === 'missing-grant' ? {} : { standingGrant: {
                payload, digest: await sha256(canonicalJson(payload)), withdrawn: company === 'withdrawn-grant',
              } }) };
          }));
          const makeBinding = () => ({
            ...host, db: allocation.db, authority, target: { tenant, site: spSite, drive }, rootId,
            discoveryGraph: { tenant, companies: [...companies, ...denied], async request(url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
              const path = new URL(String(url)).pathname.split('/');
              if (denied.some(company => path.includes(company.rawParentId) || path.includes(company.companyId)))
                throw new Error('Denied namespace was read');
              const fixture = state.fixtures.find(({ setup }) =>
                [setup.raw.id, setup.raw.parent, graphNamespace(setup).companyId].some(id => path.includes(id)));
              const response = await graphTransport(fixture ?? first).request(url, init);
              if (path.at(-1) !== 'children') return response;
              const responseItems = await response.json() as { value: Array<Record<string, unknown>> };
              if (path.includes(rootId)) {
                for (const company of [...deniedCompanies, 'unknown-company']) {
                  responseItems.value.push({ id: company + '-id', name: company, eTag: 'etag', folder: {},
                    parentReference: { id: rootId, driveId: drive } });
                }
              }
              if (malformed && brokenInventory && path.includes(malformed.setup.raw.id))
                responseItems.value[0].name = 'unsupported.bin';
              const changing = markerEffects ? state.fixtures[1].setup : first.setup;
              if (changedInventory && path.includes(changing.raw.id)) {
                const article = responseItems.value.find(item => item.id === changing.originals[0].id)!;
                article.eTag = 'changed';
              }
              return Response.json(responseItems);
            } },
            async readCandidate(candidate: Pick<ReadySetup, 'company' | 'job'>) {
              candidateReads++;
              if (withdrawalDuringRead) companies[0].standingGrant.withdrawn = true;
              const fixture = find(candidate);
              const { company, job, raw, ready, originals, editorialRevision, ...setup } = fixture.setup;
              const observed = await fixture.intake.readSource();
              const { featured: _priorSelection, ...submission } = observed.submission;
              if (changedInventory && keyOf(candidate) === keyOf(markerEffects ? state.fixtures[1].setup : first.setup)) observed.originals.find(item => item.id === submission.article.id)!.etag = 'changed';
              return { setup, namespace: graphNamespace(fixture.setup), observed: { ...observed, submission } };
            },
            async handoffGrant(setup: ReadySetup, attempt?: unknown) {
              if (handoffDenied || (withdrawFirstHandoff && attempt && keyOf(setup) === keyOf(first.setup))) return null;
              if (!providers.has(keyOf(setup))) {
                const fixture = find(setup);
                const row = (await readStagingReadyRow(db, keyOf(setup)))!;
                const manifest = JSON.parse(row.manifest) as Manifest;
                const canonical = new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name)!);
                const promotion = parseAdvertorial(canonical).promotion;
                if (promotion.kind !== 'structured' || !manifest.featured.name) throw new Error('Invalid fixture package');
                const { heading, body, url, buttonLabel, image, closingText } = promotion.value;
                const entry: Entry = { setup, manifestDigest: row.manifest_digest, rowDigest: hash(JSON.stringify(row)),
                  ctaDigest: hash(JSON.stringify([heading, body, url, buttonLabel, image, closingText])),
                  teamsCredentialReference: record.teams.credentialReference };
                const index = state.fixtures.indexOf(fixture);
                const existing = restart ? { existingDraft: true, existingMedia: true, existingPromo: true } : { drafts };
                providers.set(keyOf(setup), harness(entry, { canonical,
                  image: { ...manifest.featured, name: manifest.featured.name, bytes: fixture.readyBytes.get(manifest.featured.name)! },
                  webhookSha256: record.teams.webhookSha256 }, { routeSite: site, channel, ...existing,
                  loseTeamsResponse: markerEffects && index === 2,
                  deferredCards: archiveRecovery && index !== 1 ? deferredCards : undefined,
                  identities: { postId: 101 + index, attachmentId: 201 + index, messageId: archiveRecovery ? String(800 + index) : 'standing-fixture-' + index } }));
              }
              return { id: 'standing-attempt-' + setup.company, validFrom: clock - 10, expiresAt: clock + 30_000 };
            },
          });
          const run = () => runOfflineStandingOperator(makeBinding());
          if (nativeMetadata) {
            const { setup, readyBytes } = first;
            const key = keyOf(setup);
            const { submission, originals } = await first.intake.readSource();
            const files = [submission.article, ...submission.media].map(file => ({
              ...file, etag: originals.find(item => item.id === file.id)!.etag,
            }));
            const originalBytes = files.map(file => Uint8Array.from(file.bytes));
            const expectedInventoryDigest = staffInventoryDigest(files);
            const host = makeBinding();
            const forbidden = () => { throw new Error('Dispatch is prohibited'); };
            const metadataGraph = {
              tenant,
              request: vi.fn<typeof fetch>(async (url, init) => {
                expect(String(url)).toContain('/lists/fixture-list/items/7?$expand=fields');
                expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
                return Response.json({ id: jobPin.item,
                  eTag: scenario.endsWith('stale release') && created.get(key)!.includes('manifest.json')
                    ? '"metadata-v2"' : jobPin.etag,
                  fields: { ...jobFields, Company: setup.company, JobReference: setup.job, RequestedLocal: 'invalid' },
                });
              }),
            };
            const execute = () => runOfflineStandingOperator({
              ...host, handoffGrant: async () => null, dispatchGraph: forbidden, dispatchWordPressTeams: forbidden,
              async readCandidate(candidate, namespace, assertCurrent) {
                const result = await host.readCandidate(candidate);
                expect(namespace.site).toBe(jobPin.site);
                return applyArticleJobsMetadata(result, metadataGraph, jobPin, {
                  company: setup.company, job: setup.job, profiles: { [setup.company]: 'en' },
                  expectedInventoryDigest, ctaAuthority: setup.inputs.cta!.authority, now: time,
                }, assertCurrent);
              },
            });
            const outcome = (await execute()).find(item => item.key === key);
            if (scenario.endsWith('stale release')) {
              expect(outcome).toMatchObject({ key, state: 'held', reason: expect.stringContaining('ARTICLE_JOBS_CORRECTION') });
              expect(readyBytes.has('READY')).toBe(false);
              expect((await execute()).find(item => item.key === key)).toMatchObject({ key, state: 'held' });
              return;
            }
            expect(outcome).toMatchObject({ key, state: 'pending', reason: 'HANDOFF_GRANT_DENIED' });
            const row = (await readStagingReadyRow(db, key))!;
            const manifest = JSON.parse(row.manifest) as Manifest;
            const articleText = new TextDecoder().decode(readyBytes.get(manifest.article.name)!);
            expect(articleText).toBe(new TextDecoder().decode(originalBytes[0]).trimEnd() + '\n');
            expect(manifest).toMatchObject({ publication: { exception: 'invalid_date' },
              route: { decision: { child: { termId: setup.destination.category } } },
              approval: { binding: { candidateHash: hash(articleText),
                reportHash: hash(readyBytes.get(manifest.report.name)!) } },
              featured: { sourceId: files[1].id, sha256: hash(originalBytes[1]) } });
            expect(new TextDecoder().decode(readyBytes.get('READY'))).toBe(row.manifest_digest);
            expect(created.get(key)!.at(-1)).toBe('READY');
            const writes = [...created.get(key)!];
            expect(await execute()).toContainEqual(outcome);
            expect(created.get(key)).toEqual(writes);
            expect(files.map(file => Uint8Array.from(file.bytes))).toEqual(originalBytes);
            expect(metadataGraph.request.mock.calls.length).toBeGreaterThan(2);
            return;
          }
          if (positiveFormats || heldFormats) {
            const forbiddenDispatch = () => { throw new Error('Preparation qualification must not open dispatch'); };
            const qualifyFormats = () => runOfflineStandingOperator({
              ...makeBinding(), handoffGrant: async () => null,
              dispatchWordPressTeams: forbiddenDispatch, dispatchGraph: forbiddenDispatch,
            });
            const readOriginals = async () => Promise.all(packageFixtures.map(async fixture => {
              const { submission } = await fixture.intake.readSource();
              return structuredClone([submission.article, ...submission.media]);
            }));
            const originals = await readOriginals();
            const outcomes = await qualifyFormats();
            for (const [index, fixture] of packageFixtures.entries()) {
              const { setup, readyBytes } = fixture;
              const key = keyOf(setup);
              const row = await readStagingReadyRow(db, key);
              const outcome = outcomes.find(item => item.key === key);
              const pin = await db.prepare('SELECT decision_digest, manifest_digest, route FROM routing_job_pins WHERE job_key = ?')
                .bind(key).first<{ decision_digest: string; manifest_digest: string; route: string }>();
              if (heldFormats) {
                const diagnostic = standingFormatHolds[index].diagnostic;
                if (diagnostic) {
                  expect(outcome).toMatchObject({ state: 'held', reason: 'PREPARATION_CONTENT_INVALID' });
                  expect(row?.state).toBe('needs_attention');
                  expect(row?.evidence).toContain(diagnostic);
                } else {
                  expect(outcome).toMatchObject({ state: 'held', reason: 'STANDING_INTAKE_DENIED' });
                  expect(row).toBeNull();
                }
                expect(pin).toBeNull();
                expect(readyBytes.size).toBe(0);
                expect(created.get(key)).toEqual([]);
                continue;
              }
              const sample = standingFormats[index];
              expect(outcome).toMatchObject({ state: 'pending', reason: 'HANDOFF_GRANT_DENIED' });
              expect(row?.state).toBe('ready');
              const manifest = JSON.parse(row!.manifest) as Manifest;
              expect(manifest).toMatchObject({ version: 2, company: setup.company, job: setup.job,
                route: { decision: { child: { termId: setup.destination.category } } },
                featured: { sourceId: originals[index][1].id, sha256: hash(originals[index][1].bytes) } });
              expect(pin).toMatchObject({ decision_digest: manifest.routeDecisionDigest,
                manifest_digest: hash(row!.manifest) });
              expect(JSON.parse(pin!.route)).toEqual(manifest.route);
              expect(manifest.originals).toEqual(originals[index].map(file => expect.objectContaining({
                id: file.id, name: file.name, sha256: hash(file.bytes),
              })));
              const article = readyBytes.get(manifest.article.name)!;
              const report = readyBytes.get(manifest.report.name)!;
              expect(new TextDecoder().decode(article)).toBe(sample.canonical);
              expect(manifest.article.sha256).toBe(hash(article));
              expect(manifest.report.sha256).toBe(hash(report));
              expect(manifest.approval).toMatchObject({ actor: 'fixture-owner', binding: {
                candidateHash: hash(article), reportHash: hash(report), routeDecisionDigest: manifest.routeDecisionDigest,
              } });
              expect(JSON.parse(new TextDecoder().decode(report)).preparation.article).toMatchObject({
                sourceId: originals[index][0].id, sourceName: sample.name, sourceSha256: hash(sample.bytes),
                extractedSha256: hash(sample.extracted), outputSha256: hash(sample.canonical),
              });
              expect(new TextDecoder().decode(readyBytes.get('READY'))).toBe(row!.manifest_digest);
              expect(readyBytes.get('manifest.json')).toEqual(new TextEncoder().encode(row!.manifest));
              expect(created.get(key)).toEqual([manifest.article.name,
                expect.stringMatching(/\.featured\.png$/), manifest.report.name, 'manifest.json', 'READY']);
            }
            expect(await readOriginals()).toEqual(originals);
            const writes = structuredClone(created);
            expect(await qualifyFormats()).toEqual(outcomes);
            expect(created).toEqual(writes);
            expect(await readOriginals()).toEqual(originals);
            expect(providers.size).toBe(0);
            expect(channel).toEqual([]);
            expect(drafts.size).toBe(0);
            return;
          }
          if (authenticated) {
            let fixtureNow = Date.now();
            if (continuation) {
              const mockedClock = vi.spyOn(Date, 'now').mockImplementation(() => fixtureNow);
              restoreClock = () => mockedClock.mockRestore();
            }
            const validFrom = Date.now() - 1000;
            const validUntil = Date.now() + 300_000;
            const registered = await Promise.all(companies.slice(0, 2).map(async item => {
              const payload = { ...item.standingGrant.payload, issuer: authority.owner.actor, validFrom, validUntil };
              return { ...item, standingGrant: { payload, digest: await sha256(canonicalJson(payload)) },
                downloadOrigins: graphNamespace(first.setup).downloadOrigins,
                handoff: { reference: 'handoff-' + item.company, validFrom, validUntil } };
            }));
            const approved = { ...authority, mode: 'standing-staging-v1', validFrom, validUntil,
              evidence: { passDirectory: directory, producerDirectory: directory, dispatchDirectory: directory },
              target: { tenant, site: spSite, drive }, rootId, team, channel: channelId, companies: registered };
            const raw = JSON.stringify(approved);
            await writeFile(file, raw, { mode: 0o600 });
            const pin = { ...approval, digest: hash(raw) };
            const reserved: string[][] = [];
            let discoveryMarker: string | undefined;
            const peer = state.fixtures[1].setup;
            const handoffMarker = join(directory, 'HANDOFF-' + hash(peer.company));
            const taxonomyReads: { termId: number; slug: string; taxonomy: string; parentId: number }[][] = [];
            let requests: string[] = [];
            let interrupt = false;
            let evaluatedAt = validFrom;
            const invoke = async (stopAtReservation = false) => {
              const provider = makeBinding();
              return runStandingStagingOperator(pin, { ...provider,
                async readCandidate(candidate) {
                  const result = await provider.readCandidate(candidate);
                  if (!continuation) return result;
                  return { ...result, setup: { ...result.setup, evaluatedAt, editor: approved.operator,
                    decision: approved.owner.reference, inputs: { ...result.setup.inputs,
                      cta: { ...result.setup.inputs.cta!, authority: approved.owner.reference } } } };
                },
                dispatchGraph(job) {
                  if (interrupt) throw new Error('FIXTURE_BEFORE_DISPATCH_CLAIM');
                  return provider.dispatchGraph(job);
                },
                discoveryGraph: { ...provider.discoveryGraph, async request(input, init) {
                  const path = new URL(String(input)).pathname;
                  requests.push(path);
                  const response = await provider.discoveryGraph.request(input, init);
                  if (discoveryMarker === 'STOP' && requests.length === 1 ||
                      discoveryMarker && discoveryMarker !== 'STOP' && path.endsWith('/items/' + registered[0].companyId))
                    await writeFile(join(directory, discoveryMarker), '');
                  return response;
                } },
                readTaxonomy: { async read(request) {
                  const snapshot = await provider.readTaxonomy.read(request);
                  taxonomyReads.push([...snapshot.terms]);
                  return snapshot;
                } },
                async verifyStaging(phase, setups) {
                  await provider.verifyStaging(phase, setups);
                  if (markerEffects && phase === 'draft' && setups[0].company === peer.company)
                    await writeFile(handoffMarker, '');
                  if (phase === 'handoff') await provider.handoffGrant(setups[0]);
                },
              }, async keys => {
                if (stopAtReservation) throw new Error(JSON.stringify(keys));
                reserved.push(keys);
              });
            };
            if (!markerEffects && !continuation) {
              discoveryMarker = 'STOP';
              await expect(invoke()).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
              expect(requests).toHaveLength(1);
              await rm(join(directory, discoveryMarker));
              requests = [];
              discoveryMarker = 'INTAKE-' + hash(first.setup.company);
              await expect(invoke(true)).rejects.toThrow(JSON.stringify([keyOf(state.fixtures[1].setup)]));
              expect(requests.some(path => path.includes(first.setup.raw.parent))).toBe(false);
              await rm(join(directory, discoveryMarker));
              discoveryMarker = undefined;
              const overflow = await createPinnedRouteFixture({ slot: 'first', batchIndex: 3,
                repeatCompany: true, db: allocation.db });
              state.fixtures.push(overflow);
              await expect(invoke()).rejects.toThrow('STANDING_TRIAL_JOB_LIMIT_EXCEEDED');
              expect(reserved).toHaveLength(0);
              expect(candidateReads).toBe(0);
              state.fixtures.pop();
            }
            async function policyEvidence() {
              return {
                active: (await allocation.db.prepare('SELECT * FROM routing_active_policy').all()).results,
                versions: (await allocation.db.prepare('SELECT * FROM routing_policy_versions ORDER BY revision').all()).results,
                audit: (await allocation.db.prepare('SELECT * FROM routing_policy_audit ORDER BY operation_id').all()).results,
              };
            }
            let previousPolicy: Awaited<ReturnType<typeof policyEvidence>> | undefined;
            if (!markerEffects && !continuation) {
              const intakeMarkers = registered.map(item => join(directory, 'INTAKE-' + hash(item.company)));
              for (const marker of intakeMarkers) await writeFile(marker, '');
              await invoke();
              expect(candidateReads).toBe(0);
              previousPolicy = await policyEvidence();
              expect(previousPolicy.active).toHaveLength(1);
              reserved.length = 0;
              for (const marker of intakeMarkers) await rm(marker);
              const activationAuthority = { approvalDigest: pin.digest, sourceSha: pin.sourceSha,
                reference: approved.owner.reference, operator: approved.operator };
              const renewed = { ...approved, sourceSha: 'e'.repeat(40),
                owner: { ...approved.owner, reference: 'fixture-cross-version-retry' }, activationAuthority };
              expect(renewed.sourceSha).not.toBe(pin.sourceSha);
              pin.sourceSha = renewed.sourceSha;
              async function repin(value: object) {
                const bytes = JSON.stringify(value);
                await writeFile(file, bytes, { mode: 0o600 });
                pin.digest = hash(bytes);
              }
              await repin({ ...renewed, activationAuthority: { ...activationAuthority, sourceSha: 'b'.repeat(40) } });
              await expect(invoke()).rejects.toThrow();
              await repin({ ...renewed, validUntil: Date.now() - 1 });
              await expect(invoke()).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
              await repin(renewed);
              expect(pin.digest).not.toBe(activationAuthority.approvalDigest);
              for (const name of ['STOP', 'WITHDRAWN']) {
                const marker = join(directory, name);
                await writeFile(marker, '');
                await expect(invoke()).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
                await rm(marker);
              }
              expect(await policyEvidence()).toEqual(previousPolicy);
              expect(candidateReads).toBe(0);
              reserved.length = 0;
            }
            if (continuation) {
              const intakeMarkers = registered.map(item => join(directory, 'INTAKE-' + hash(item.company)));
              for (const marker of intakeMarkers) await writeFile(marker, '');
              await invoke();
              for (const marker of intakeMarkers) await rm(marker);
              const activationAuthority = { approvalDigest: pin.digest, sourceSha: pin.sourceSha,
                reference: approved.owner.reference, operator: approved.operator };
              const preparationRecord = { ...approved, activationAuthority };
              const preparationBytes = JSON.stringify(preparationRecord);
              await writeFile(file, preparationBytes, { mode: 0o600 });
              pin.digest = hash(preparationBytes);
              interrupt = true;
              await expect(invoke()).rejects.toThrow('FIXTURE_BEFORE_DISPATCH_CLAIM');
              interrupt = false;
              const beforeUploads = uploadSessions;
              const policyBefore = await policyEvidence();
              const journals = (await readdir(directory)).filter(name => name.endsWith('.journal'));
              expect(journals).toHaveLength(3);
              const journalBytes = () => Promise.all(journals.map(name => readFile(join(directory, name), 'utf8')));
              const beforeJournals = await journalBytes();
              const readyBytes = () => packageFixtures.map(fixture => [...fixture.readyBytes.entries()]
                .map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')]));
              const beforeReady = readyBytes();
              const routePins = async () => (await allocation.db.prepare('SELECT * FROM routing_job_pins ORDER BY job_key').all()).results;
              const beforePins = await routePins();
              const keys = packageFixtures.map(fixture => keyOf(fixture.setup));
              for (const key of keys) expect(await readStagingReadyRow(allocation.db, key)).toMatchObject({ state: 'ready' });
              const claimCount = () => allocation.db.prepare("SELECT count(*) AS count FROM local_article_events WHERE stage = 'dispatch:claimed'").first('count');
              expect(await claimCount()).toBe(0);
              expect(drafts.size).toBe(0);
              const lockName = (await readdir(directory)).find(name => name.startsWith('dispatch-') && name.endsWith('.lock'))!;
              const lockPath = join(directory, lockName);
              const liveBytes = await readFile(lockPath, 'utf8');
              const historicalPath = join(directory, 'historical.json');
              await writeFile(historicalPath, preparationBytes, { mode: 0o600 });
              const preparation = { path: historicalPath, digest: pin.digest, sourceSha: pin.sourceSha };
              fixtureNow = validUntil + 60_000;
              evaluatedAt = fixtureNow - 1;
              const renewedUntil = evaluatedAt + 3_600_000;
              const renewedCompanies = await Promise.all(registered.map(async company => {
                const payload = { ...company.standingGrant.payload, validFrom: evaluatedAt, validUntil: renewedUntil };
                return { ...company, standingGrant: { payload, digest: await sha256(canonicalJson(payload)) },
                  handoff: { ...company.handoff, validFrom: evaluatedAt, validUntil: renewedUntil } };
              }));
              const renewed = { ...preparationRecord, sourceSha: 'e'.repeat(40), validFrom: evaluatedAt,
                validUntil: renewedUntil, companies: renewedCompanies };
              expect(Date.now()).toBeGreaterThan(preparationRecord.validUntil);
              expect(renewed.owner.reference).toBe(preparationRecord.owner.reference);
              pin.sourceSha = renewed.sourceSha;
              const repin = async (lock: string, predecessor = preparation, overrides = {}) => {
                const bytes = JSON.stringify({ ...renewed, ...overrides,
                  continuation: { preparation: predecessor, keys, stoppedWriter: { key: keys[0], digest: lock } } });
                await writeFile(file, bytes, { mode: 0o600 });
                pin.digest = hash(bytes);
              };
              await repin(hash(liveBytes), { ...preparation, digest: 'f'.repeat(64) });
              await expect(invoke()).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
              await repin('f'.repeat(64));
              await expect(invoke()).rejects.toThrow('CONTINUATION_LOCK_MISMATCH');
              await repin(hash(liveBytes));
              await expect(invoke()).rejects.toThrow('PREVIOUS_WRITER_STILL_RUNNING');
              expect(await readFile(lockPath, 'utf8')).toBe(liveBytes);
              // Use a real exited subprocess identity for the stopped-writer side of this fixture.
              await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
                import { readFileSync, writeFileSync } from 'node:fs';
                const path = process.argv[1];
                const old = JSON.parse(readFileSync(path, 'utf8'));
                const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
                const stat = readFileSync('/proc/self/stat', 'utf8');
                const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
                writeFileSync(path, JSON.stringify({ ...old, pid: process.pid, processIdentity: boot + ':' + started }));
              `, lockPath]);
              const stoppedBytes = await readFile(lockPath, 'utf8');
              await repin(hash(stoppedBytes));
              await repin(hash(stoppedBytes), preparation, { validUntil: Date.now() - 1 });
              await expect(invoke()).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
              await repin(hash(stoppedBytes));
              await writeFile(join(directory, 'WITHDRAWN'), '');
              await expect(invoke()).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
              await rm(join(directory, 'WITHDRAWN'));
              const marker = first.readyBytes.get('READY')!;
              first.readyBytes.set('READY', Buffer.from('changed READY'));
              await expect(invoke()).rejects.toThrow();
              first.readyBytes.set('READY', marker);
              changedInventory = true;
              await expect(invoke()).rejects.toThrow('CONTINUATION_SOURCE_CHANGED');
              changedInventory = false;
              expect(await readFile(lockPath, 'utf8')).toBe(stoppedBytes);
              expect(await claimCount()).toBe(0);
              await allocation.db.prepare("INSERT INTO local_article_events (job_key, stage, evidence) VALUES (?, 'dispatch:claimed', '{}')")
                .bind(keys[0]).run();
              await expect(invoke()).rejects.toThrow('CONTINUATION_EFFECTS_NOT_ABSENT');
              expect(await readFile(lockPath, 'utf8')).toBe(stoppedBytes);
              await allocation.db.prepare("DELETE FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:claimed'")
                .bind(keys[0]).run();
              drafts.set(keys[0], { postId: 101, category: first.setup.destination.category, attachmentId: null });
              await expect(invoke()).rejects.toThrow('RECOVERY_OUTCOME_UNVERIFIED');
              expect(await readFile(lockPath, 'utf8')).toBe(stoppedBytes);
              expect(await claimCount()).toBe(0);
              drafts.delete(keys[0]);
              await expect(readFile(lockPath + '.recovery')).rejects.toMatchObject({ code: 'ENOENT' });
              await allocation.db.prepare("INSERT INTO local_article_events (job_key, stage, evidence) VALUES (?, 'dispatch:claimed', '{}')")
                .bind(keys[2]).run();
              await expect(invoke()).rejects.toThrow('CONTINUATION_EFFECTS_NOT_ABSENT');
              expect(drafts.size).toBe(0);
              expect(channel).toHaveLength(0);
              expect(await claimCount()).toBe(1);
              expect(await readFile(lockPath, 'utf8')).toBe(stoppedBytes);
              await allocation.db.prepare("DELETE FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:claimed'")
                .bind(keys[2]).run();
              const continued = await invoke();
              if (archiveRecovery) {
                recoveringArchive = true;
                channel.push(...deferredCards);
                const heldKeys = packageFixtures.filter((_, index) => index !== 1).map(fixture => keyOf(fixture.setup));
                const beforeWrites = [...providers.values()].map(provider => provider.writes());
                expect(channel).toHaveLength(3);
                expect(continued.filter(job => job.state === 'awaiting_editor')).toHaveLength(1);
                const recoverable = [];
                const stoppedLocks = new Map<string,string>();
                for (const key of heldKeys) {
                  const fixture = packageFixtures.find(item => keyOf(item.setup) === key)!;
                  const index = packageFixtures.indexOf(fixture);
                  const claim = await allocation.db.prepare("SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:claimed'")
                    .bind(key).first<string>('evidence');
                  expect(claim).toBeTruthy();
                  const scope = hash(JSON.stringify({ namespace: 'article-watcher-dispatch-v1',
                    databaseId: approved.databaseId, company: fixture.setup.company, job: fixture.setup.job }));
                  const path = join(directory, 'dispatch-' + scope + '.lock');
                  const stopped = JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), processIdentity: 'exited-fixture' });
                  await writeFile(path, stopped, { mode: 0o600 });
                  stoppedLocks.set(path, stopped);
                  recoverable.push({ key, claimDigest: hash(claim!), lockDigest: hash(stopped),
                    postId: 101 + index, attachmentId: 201 + index, messageId: String(800 + index),
                    readyId: fixture.setup.ready.id, child: fixture.setup.destination.category, parent: 82001 });
                }
                const pinRecovery = async (recoveries = recoverable) => {
                  const bytes = JSON.stringify({ ...renewed, owner: { ...renewed.owner, reference: 'archive-only-owner' },
                    continuation: { preparation, keys: heldKeys, archiveRecovery: recoveries } });
                  await writeFile(file, bytes, { mode: 0o600 });
                  pin.digest = hash(bytes);
                };
                await pinRecovery([recoverable[0], { ...recoverable[1], messageId: '999999' }]);
                await expect(invoke()).rejects.toThrow('Recovery Teams card identity changed');
                for (const key of heldKeys) expect(await readStagingReadyRow(allocation.db, key)).toMatchObject({ state: 'ready' });
                for (const [path, bytes] of stoppedLocks) expect(await readFile(path, 'utf8')).toBe(bytes);
                expect([...providers.values()].map(provider => provider.writes())).toEqual(beforeWrites);
                await pinRecovery();
                const recovered = await invoke();
                for (const key of heldKeys) expect(recovered).toContainEqual(expect.objectContaining({ key, state: 'awaiting_editor' }));
                expect(await claimCount()).toBe(3);
                for (const job of recoverable) {
                  const claim = await allocation.db.prepare("SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:claimed'")
                    .bind(job.key).first<string>('evidence');
                  expect(hash(claim!)).toBe(job.claimDigest);
                }
                for (const [path, bytes] of stoppedLocks)
                  expect(await readFile(path + '.recovered-' + hash(bytes), 'utf8')).toBe(bytes);
                expect(await journalBytes()).toEqual(beforeJournals);
                expect(await policyEvidence()).toEqual(policyBefore);
                expect([...providers.values()].map(provider => provider.writes())).toEqual(beforeWrites);
                expect(channel).toHaveLength(3);
                await invoke();
                expect([...providers.values()].map(provider => provider.writes())).toEqual(beforeWrites);
                return;
              }
              for (const key of keys) expect(continued).toContainEqual(expect.objectContaining({ key, state: 'awaiting_editor' }));
              expect(await readFile(lockPath + '.recovered-' + hash(stoppedBytes), 'utf8')).toBe(stoppedBytes);
              expect(await claimCount()).toBe(3);
              const claims = await allocation.db.prepare("SELECT evidence FROM local_article_events WHERE stage = 'dispatch:claimed'").all<{ evidence: string }>();
              for (const { evidence } of claims.results) {
                const { attempt, approval } = JSON.parse(evidence);
                expect(attempt.sourceSha).toBe(renewed.sourceSha);
                const { setup } = JSON.parse(approval)[0];
                expect(setup.sourceSha).toBe(preparation.sourceSha);
                expect(setup.evaluatedAt).toBe(validFrom);
                const journal = beforeJournals.map(bytes => JSON.parse(bytes)).find(j => j.checkpoint.key === keyOf(setup));
                expect(hash(JSON.stringify(setup))).toBe(journal.checkpoint.setupDigest);
              }
              expect(channel).toHaveLength(3);
              expect(uploadSessions).toBe(beforeUploads);
              expect(await journalBytes()).toEqual(beforeJournals);
              expect(readyBytes()).toEqual(beforeReady);
              expect(await routePins()).toEqual(beforePins);
              expect(await policyEvidence()).toEqual(policyBefore);
              const writes = [...providers.values()].map(provider => provider.writes());
              await allocation.close();
              allocation = await openLocalDatabase(dbDirectory, true);
              await invoke();
              expect([...providers.values()].map(provider => provider.writes())).toEqual(writes);
              expect(channel).toHaveLength(3);
              await repin(hash(stoppedBytes), preparation, { validUntil: renewedUntil + 1 });
              await expect(invoke()).rejects.toThrow('CONTINUATION_EFFECTS_NOT_ABSENT');
              expect([...providers.values()].map(provider => provider.writes())).toEqual(writes);
              return;
            }
            const result = await invoke();
            const expectedTaxonomy = policy.categories.map(({ termId, slug, taxonomy, parentId }) =>
              ({ termId, slug, taxonomy, parentId }));
            expect(taxonomyReads).toContainEqual(expectedTaxonomy);
            if (markerEffects) {
              const firstKey = keyOf(first.setup);
              const deniedKey = keyOf(peer);
              const uncertainKey = keyOf(last.setup);
              expect(result).toEqual(expect.arrayContaining([
                expect.objectContaining({ key: deniedKey, state: 'held', reason: 'HANDOFF_GRANT_DENIED' }),
                expect.objectContaining({ key: firstKey, state: 'awaiting_editor' }),
                expect.objectContaining({ key: uncertainKey, state: 'held' }),
              ]));
              expect(providers.get(deniedKey)?.writes()).toBe(0);
              const readClaim = () => allocation.db.prepare(
                "SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:claimed'",
              ).bind(uncertainKey).first<string>('evidence');
              const claim = await readClaim();
              expect(claim).toEqual(expect.any(String));
              const writes = providers.get(uncertainKey)?.writes();
              const readDrift = () => readStagingReadyRow(allocation.db, deniedKey);
              changedInventory = true;
              await expect(invoke()).rejects.toMatchObject({ code: 'EEXIST' });
              expect(await readDrift()).toMatchObject({ state: 'ready' });
              changedInventory = false;
              await allocation.close();
              allocation = await openLocalDatabase(dbDirectory, true);
              await expect(invoke()).rejects.toMatchObject({ code: 'EEXIST' });
              // Withdraw dispatch authority for the locked company so the scan can report the peer's durable hold.
              await writeFile(join(directory, 'HANDOFF-' + hash(last.setup.company)), '');
              expect(await invoke()).toContainEqual(expect.objectContaining({
                key: deniedKey, state: 'held', reason: 'STANDING_ADMISSION_CHANGED',
              }));
              expect(await readClaim()).toBe(claim);
              expect(providers.get(uncertainKey)?.writes()).toBe(writes);
              expect(providers.get(deniedKey)?.writes()).toBe(0);
              return;
            }
            const keys = packageFixtures.map(({ setup }) => keyOf(setup));
            expect(reserved[0].sort()).toEqual(keys.sort());
            for (const { setup } of packageFixtures) {
              expect(result).toContainEqual(expect.objectContaining({ key: keyOf(setup), state: 'awaiting_editor' }));
              expect(await readStagingReadyRow(db, keyOf(setup))).toMatchObject({ state: 'awaiting_editor',
                evidence: expect.stringContaining(`"categoryIds":[${setup.destination.category}]`) });
            }
            if (previousPolicy) {
              expect(await policyEvidence()).toEqual(previousPolicy);
              const journals = (await readdir(directory)).filter(name => name.endsWith('.journal'));
              const prepared = (await Promise.all(journals.map(async name =>
                JSON.parse(await readFile(join(directory, name), 'utf8')))))
                .filter(journal => journal.kind === 'article-watcher-producer-v1');
              expect(prepared).toHaveLength(3);
              for (const { setup } of packageFixtures) {
                expect(prepared.find(journal => journal.checkpoint?.key === keyOf(setup))).toMatchObject({
                  sourceSha: pin.sourceSha,
                  provenance: { approvalDigest: pin.digest, approvalReference: 'fixture-cross-version-retry' },
                });
              }
            }
            const writes = [...providers.values()].map(provider => provider.writes());
            await allocation.close();
            allocation = await openLocalDatabase(dbDirectory, true);
            await invoke();
            expect([...providers.values()].map(provider => provider.writes())).toEqual(writes);
            expect(channel).toHaveLength(3);
            if (previousPolicy) expect(await policyEvidence()).toEqual(previousPolicy);
            return;
          }
          async function replayInNewProcess() {
            const packages = await Promise.all(packageFixtures.map(async ({ setup, readyBytes, provider }) => ({
              ready: [...readyBytes].map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')]),
              archived: (await provider.folder(setup.ready.id)).parent === setup.destination.archiveParent,
            })));
            await allocation.close();
            try {
              await writeFile(join(directory, 'standing-replay.json'),
                JSON.stringify({ time, dbDirectory, channel, packages }), { mode: 0o600 });
              await promisify(execFile)(process.execPath, ['node_modules/vitest/vitest.mjs', 'run',
                '--config', 'vitest.node.config.mts', 'test/standing-operator.node.spec.ts', '-t', scenario],
              { env: { ...process.env, VAW55_REPLAY_FIXTURE: directory }, timeout: 45_000 });
            } finally {
              allocation = await openLocalDatabase(dbDirectory, true);
            }
          }
          if (restart && scenario === 'standing guard isolation') {
            const result = await run();
            expect(result).toEqual(expect.arrayContaining([
              expect.objectContaining({ key: keyOf(first.setup), state: 'held', reason: 'STANDING_ADMISSION_CHANGED' }),
              expect.objectContaining({ key: keyOf(last.setup), state: 'awaiting_editor' }),
            ]));
            expect(providers.has(keyOf(first.setup))).toBe(false);
            expect(first.effects().archive).toBe(0);
            expect(providers.get(keyOf(last.setup))?.writes()).toBe(0);
            expect([...created.values()].flat()).toEqual([]);
            expect(channel).toEqual(restart.channel);
            return;
          }
          if (restart) {
            expect(await run()).toContainEqual(expect.objectContaining({ key: keyOf(first.setup), state: 'awaiting_editor' }));
            expect(providers.get(keyOf(first.setup))?.writes()).toBe(0);
            expect(created.get(keyOf(first.setup))).toEqual([]);
            // The fixture restores the archive location once. Replay must not move it again.
            expect(first.effects().archive).toBe(1);
            expect(channel).toEqual(restart.channel);
            return;
          }
          if (count === 1) {
            withdrawalDuringRead = true;
            expect(await run()).toContainEqual(expect.objectContaining({ key: keyOf(first.setup), reason: 'STANDING_GRANT_DENIED' }));
            expect(first.readyBytes.size).toBe(0);
            expect(await readStagingReadyRow(db, keyOf(first.setup))).toBeNull();
            withdrawalDuringRead = false;
            companies[0].standingGrant.withdrawn = false;
            handoffDenied = true;
            expect(await run()).toContainEqual(expect.objectContaining({ key: keyOf(first.setup), reason: 'HANDOFF_GRANT_DENIED' }));
            expect(await readStagingReadyRow(db, keyOf(first.setup))).toMatchObject({ state: 'ready' });
            expect(providers.size).toBe(0);
            handoffDenied = false;
          }
          if (scenario === 'standing guard isolation') {
            const firstKey = keyOf(first.setup);
            const peerKey = keyOf(last.setup);
            expect(await run()).toEqual(expect.arrayContaining([
              expect.objectContaining({ key: firstKey, state: 'held', reason: 'HANDOFF_GRANT_DENIED' }),
              expect.objectContaining({ key: peerKey, state: 'awaiting_editor' }),
            ]));
            expect(await readStagingReadyRow(allocation.db, firstKey)).toMatchObject({ state: 'ready' });
            expect(providers.get(firstKey)?.writes()).toBe(0);
            expect(first.effects().archive).toBe(0);
            expect(withdrawFirstHandoff).toBe(true);
            const readClaim = () => allocation.db.prepare(
              "SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = 'dispatch:claimed'",
            ).bind(firstKey).first<string>('evidence');
            const claim = await readClaim();
            expect(claim).toEqual(expect.any(String));
            withdrawFirstHandoff = false;
            const held = expect.objectContaining({ key: firstKey, state: 'held', reason: 'STANDING_ADMISSION_CHANGED' });
            changedInventory = true;
            expect(await run()).toContainEqual(held);
            changedInventory = false;
            await replayInNewProcess();
            expect(await run()).toContainEqual(held);
            expect(await readStagingReadyRow(allocation.db, firstKey)).toMatchObject({ state: 'ready' });
            expect(providers.get(firstKey)?.writes()).toBe(0);
            expect(first.effects().archive).toBe(0);
            expect(channel).toHaveLength(1);
            expect(await readClaim()).toBe(claim);
            return;
          }
          const result = await run();
          for (const company of deniedCompanies) expect(result).toContainEqual(expect.objectContaining({
            company, state: 'pending', reason: 'STANDING_GRANT_DENIED',
          }));
          expect(result).toContainEqual(expect.objectContaining({
            company: 'unknown-company', state: 'held', reason: 'DISCOVERY_UNKNOWN_COMPANY',
          }));
          if (malformedKey) expect(result).toContainEqual(expect.objectContaining({
            key: malformedKey, state: 'held', reason: 'DISCOVERY_RAW_INVENTORY_INVALID',
          }));
          for (const { setup } of packageFixtures) {
            expect(result).toContainEqual(expect.objectContaining({ key: keyOf(setup), state: 'awaiting_editor' }));
            expect(await readStagingReadyRow(db, keyOf(setup))).toMatchObject({ state: 'awaiting_editor',
              evidence: expect.stringContaining(`"categoryIds":[${setup.destination.category}]`) });
          }
          const writes = [...providers.values()].map(provider => provider.writes());
          const previousReads = candidateReads;
          brokenInventory = false;
          if (count === 1) await replayInNewProcess();
          else {
            await allocation.close();
            allocation = await openLocalDatabase(dbDirectory, true);
          }
          const replay = await run();
          expect(candidateReads - previousReads).toBe(count);
          for (const { setup } of packageFixtures) expect(replay).toContainEqual(expect.objectContaining({
            key: keyOf(setup), state: 'awaiting_editor',
          }));
          if (malformedKey) expect(replay).toContainEqual(expect.objectContaining({
            key: malformedKey, state: 'held', reason: 'DISCOVERY_RAW_INVENTORY_INVALID',
          }));
          if (count === 1) {
            changedInventory = true;
            expect(await run()).toContainEqual(expect.objectContaining({ key: keyOf(first.setup), state: 'held',
              reason: 'STANDING_ADMISSION_CHANGED' }));
          }
          expect([...providers.values()].map(provider => provider.writes())).toEqual(writes);
          expect(channel).toHaveLength(count);
          return;
        }
        await expect(createSupervisedOperator(host)).rejects.toThrow('SUPERVISED_OWNER_APPROVAL_DENIED');
        const drifted = structuredClone(record);
        if (count === 1) drifted.jobs[0].intake.location.drive = 'different-drive';
        else drifted.jobs[0].setup.destination.channel = 'different-channel';
        const driftedBytes = JSON.stringify(drifted);
        await writeFile(file, driftedBytes, { mode: 0o600 });
        await expect(createSupervisedOperator({ ...host, approval: { ...approval, digest: hash(driftedBytes) } }))
          .rejects.toThrow('SUPERVISED_OWNER_APPROVAL_DENIED');
        if (count > 1 && scenario !== 'repeated company') {
          const collision = structuredClone(record);
          collision.jobs[1].setup.destination.category = collision.jobs[0].setup.destination.category;
          const collisionBytes = JSON.stringify(collision);
          await writeFile(file, collisionBytes);
          await expect(createSupervisedOperator({ ...host, approval: { ...approval, digest: hash(collisionBytes) } }))
            .rejects.toThrow('SUPERVISED_OWNER_APPROVAL_DENIED');
        }
        if (scenario === 'shared admission failure') {
          const modulePath = join(directory, 'binding.mjs');
          const marker = join(directory, 'binding-open');
          const moduleBytes = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'opened');`;
          await writeFile(modulePath, moduleBytes, { mode: 0o600 });
          const boundary = structuredClone(record);
          boundary.bindingDigest = hash(moduleBytes);
          const template = boundary.jobs[0];
          const thirteen = Array.from({ length: 13 }, (_, index) => {
            const entry = structuredClone(template);
            const { setup, intake } = entry;
            setup.job = intake.job = 'boundary-job-' + index;
            setup.raw.id += '-' + index;
            setup.ready.id += '-' + index;
            intake.location.raw.id = setup.raw.id;
            intake.location.ready.id = setup.ready.id;
            setup.originals = setup.originals.map(file => ({ ...file, id: file.id + '-' + index, parent: setup.raw.id }));
            intake.originals = setup.originals.map(({ id, parent, etag, sha256 }) => ({ id, parent, etag, sha256 }));
            return entry;
          });
          boundary.jobs = thirteen.slice(0, 12);
          async function writeBoundary(candidate: SupervisedApproval) {
            const serialized = JSON.stringify(candidate);
            await writeFile(file, serialized);
            return { ...approval, mode: candidate.mode, digest: hash(serialized) };
          }
          expect((await readSupervisedApproval(await writeBoundary(boundary))).jobs).toHaveLength(12);
          for (const candidate of [
            { ...boundary, jobs: [] },
            { ...boundary, jobs: thirteen },
            { ...boundary, mode: supervisedMode },
            { ...boundary, jobs: boundary.jobs.map((entry, i) => i ? entry :
              { ...entry, setup: { ...entry.setup, job: '../invalid' } }) },
            { ...boundary, jobs: [{ ...thirteen[0], setup: { ...thirteen[0].setup, company: '../invalid' },
              intake: { ...thirteen[0].intake, company: '../invalid' } }] },
            { ...boundary, jobs: boundary.jobs.map((entry, i) => i ? entry :
              { ...entry, namespace: { ...entry.namespace, rootId: '' } }) },
          ]) {
            await expect(openApprovedSupervisedBinding(await writeBoundary(candidate), modulePath))
              .rejects.toThrow('SUPERVISED_OWNER_APPROVAL_DENIED');
          }
          expect(await readdir(directory)).not.toContain('binding-open');
        }
        await writeFile(file, bytes);
        const operator = await createSupervisedOperator(host);
        await writeFile(file, bytes + ' ');
        await expect(operator.installPolicy()).rejects.toThrow('SUPERVISED_OWNER_APPROVAL_DENIED');
        await writeFile(file, bytes);
        const stop = join(directory, 'STOP');
        await writeFile(stop, '');
        await expect(operator.installPolicy()).rejects.toThrow('SUPERVISED_OWNER_APPROVAL_DENIED');
        await rm(stop);
        await operator.installPolicy();
        if (scenario === 'shared admission failure') {
          for (const status of [401, 403, 429, 500, 503, undefined]) {
            sourceFailure = Object.assign(new Error(status ? 'Graph HTTP ' + status : 'network failure'), { status });
            await expect(operator.qualifyInitial()).rejects.toBe(sourceFailure);
          }
          sourceFailure = undefined;
          taxonomyFailure = new Error('WordPress provider outage');
          await expect(operator.qualifyInitial()).rejects.toBe(taxonomyFailure);
          taxonomyFailure = undefined;
          blockStaging = true;
          await expect(operator.qualifyInitial()).rejects.toThrow(scenario);
          expect((await readdir(directory)).some(name => name.endsWith('.initialPass.json'))).toBe(false);
          return;
        }
        const finalFiles = async () => (await readdir(directory)).filter(name => name.endsWith('.finalPass.json'));
        if (scenario === 'single company') {
          expect(await operator.qualifyReady()).toEqual([{ key: keyOf(first.setup), state: 'pending',
            reason: 'INITIAL_QUALIFICATION_REQUIRED' }]);
          expect(await finalFiles()).toEqual([]);
        }
        if (scenario === 'missing source') {
          await expect(operator.qualifyInitial()).rejects.toThrow('Graph metadata failed with HTTP 404');
          confirmMissing = true;
        }
        if (scenario === 'terminal replay') {
          d1Failure = new Error('Injected D1 journey read failure');
          await expect(operator.qualifyInitial()).rejects.toBe(d1Failure);
          expect((await readdir(directory)).filter(name => name.endsWith('.initialPass.json'))).toEqual([]);
          expect(await finalFiles()).toEqual([]);
          expect(providers.size).toBe(0);
          expect(uploadSessions).toBe(0);
          d1Failure = undefined;
        }
        if (scenario === 'legacy pair') {
          const request = vi.fn<typeof fetch>();
          const legacy = await createSupervisedOperator({ ...host, discoveryGraph: {
            tenant: first.setup.destination.tenant, request,
          } });
          await expect(legacy.discoverAndQualify())
            .rejects.toThrow('SUPERVISED_OPERATOR_SCOPE_INVALID');
          expect(request).not.toHaveBeenCalled();
        }
        if (scenario === 'discovery waiver with featured CTA') {
          const discoveryOperator = await createSupervisedOperator({ ...host, discoveryGraph: graphTransport(first) });
          const result = await discoveryOperator.discoverAndQualify();
          expect(result.jobs).toEqual([expect.objectContaining({
            key: keyOf(first.setup), state: 'held', reason: 'CTA_FEATURED_MEDIA_REQUIRED',
          })]);
          await expect(discoveryOperator.prepare(first.setup.company, first.setup.job)).rejects.toThrow();
          expect(uploadSessions).toBe(0);
          return;
        }
        if (scenario === 'discovery') {
          const additional = await createPinnedRouteFixture({
            slot: 'first', batchIndex: 3, batchSize: 4, discoveryMediaCount: 2, db: allocation.db,
          });
          state.fixtures.push(additional);
          const extra = graphNamespace(additional.setup);
          const siteGraph = graphTransport(first);
          const rootListing = '/items/' + graphNamespace(first.setup).rootId + '/children';
          const firstLaneListing = '/items/' + first.setup.raw.parent + '/children';
          const peerLaneListing = '/items/' + jobs[1].setup.raw.parent + '/children';
          const invalidJobListing = '/items/' + last.setup.raw.id + '/children';
          let failure: 'auth' | 'network' | 'pagination' | 'namespace' | undefined;
          let invalidInventory = true;
          let changedRevision = false;
          let followedPage = false;
          let hideApproved = false;
          let hideUnknown = false;
          const source: NonNullable<SupervisedOperatorBinding['discoveryGraph']> = {
            tenant: siteGraph.tenant,
            async request(url, init) {
              expect(init?.method).toBe('GET');
              const parsed = new URL(String(url));
              const path = parsed.pathname;
              expect(parsed.origin).toBe('https://graph.microsoft.com');
              if (path.endsWith(peerLaneListing)) {
                if (failure === 'auth') return new Response(null, { status: 401 });
                if (failure === 'network') throw new Error('injected discovery network failure');
                if (failure === 'pagination') return Response.json({ value: [],
                  '@odata.nextLink': 'https://unapproved.example/v1.0/drives/fixture-drive/items/other/children' });
              }
              const candidate = state.fixtures.find(({ setup }) =>
                [setup.raw.id, graphNamespace(setup).companyId, setup.raw.parent]
                  .some(id => path.split('/').includes(id)));
              const response = await (candidate ? graphTransport(candidate) : siteGraph).request(url, init);
              if (!path.endsWith('/children')) return response;
              const { value } = await response.json() as { value: Array<Record<string, unknown>> };
              if (path.endsWith(rootListing)) {
                if (!hideUnknown) value.push({ id: 'unknown-company-folder', name: 'unknown-company', eTag: 'unknown-company-etag',
                  folder: {}, parentReference: { id: graphNamespace(first.setup).rootId, driveId: first.setup.destination.drive } });
                if (failure === 'namespace') value[0].parentReference = { id: 'wrong-parent', driveId: 'wrong-drive' };
              }
              if (path.endsWith(invalidJobListing) && invalidInventory) value[1].name = 'unsupported-image.bin';
              if (path.endsWith('/items/' + first.setup.raw.id + '/children') && changedRevision) value[0].eTag = 'changed';
              if (hideApproved && (path.endsWith(firstLaneListing) || path.endsWith(peerLaneListing)))
                return Response.json({ value: [] });
              if (path.endsWith(firstLaneListing)) {
                if (parsed.search) {
                  followedPage = true;
                  return Response.json({ value: value.slice(1) });
                }
                return Response.json({ value: value.slice(0, 1), '@odata.nextLink': parsed.href + '?$skiptoken=second' });
              }
              return Response.json({ value });
            },
          };
          const discover = async (discoveryGraph: typeof source) =>
            (await createSupervisedOperator({ ...host, discoveryGraph })).discoverAndQualify();
          const runDiscovery = async (discoveryGraph: typeof source) =>
            runSupervisedDiscovery(await createSupervisedOperator({ ...host, discoveryGraph }));
          for (const [kind, reason] of [
            ['auth', 'GRAPH_READ_PERMISSION_MISSING'], ['network', 'injected discovery network failure'],
            ['pagination', 'GRAPH_PAGINATION_INCOMPLETE'], ['namespace', 'DISCOVERY_NAMESPACE_MISMATCH'],
          ] as const) {
            failure = kind;
            await expect(discover(source)).rejects.toThrow(reason);
            expect((await readdir(directory)).filter(name => name.endsWith('.initialPass.json'))).toEqual([]);
          }
          failure = undefined;
          for (const withdrawal of ['stop_before_metadata', 'replace_before_next_page'] as const) {
            const requests: string[] = [];
            let revoked = false;
            try {
              const result = await runDiscovery({
                ...source,
                async request(url, init) {
                  const parsed = new URL(String(url));
                  requests.push(parsed.pathname + parsed.search);
                  const response = await source.request(url, init);
                  if (!revoked && (withdrawal === 'stop_before_metadata'
                    ? requests.length === 1 : parsed.pathname.endsWith(firstLaneListing) && !parsed.search)) {
                    expect(response.ok).toBe(true);
                    if (withdrawal === 'stop_before_metadata') await writeFile(stop, '');
                    else await writeFile(file, bytes + ' ');
                    revoked = true;
                  }
                  return response;
                },
              });
              expect(result).toEqual({ status: 'BLOCKED', stage: 'discover', reason: 'SHARED_DISCOVERY_FAILURE' });
              expect(revoked).toBe(true);
              if (withdrawal === 'stop_before_metadata') {
                expect(requests).toEqual(['/v1.0/sites/' + first.setup.destination.site + '/drive']);
              } else {
                expect(requests.at(-1)).toBe('/v1.0/drives/' + first.setup.destination.drive + firstLaneListing);
              }
              expect((await readdir(directory)).filter(name => name.endsWith('.initialPass.json'))).toEqual([]);
            } finally {
              await rm(stop, { force: true });
              await writeFile(file, bytes);
            }
          }
          await expect(discover({ ...source, tenant: 'wrong-tenant' }))
            .rejects.toThrow('DISCOVERY_NAMESPACE_MISMATCH');
          const firstScan = await discover(source);
          expect(followedPage).toBe(true);
          expect(firstScan.unboundCompanies).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'unknown-company', reason: 'DISCOVERY_UNKNOWN_COMPANY' }),
            expect.objectContaining({ name: additional.setup.company, reason: 'DISCOVERY_COMPANY_NAMESPACE_UNBOUND' }),
          ]));
          expect(firstScan.jobs).toHaveLength(3);
          expect(jobs[0].setup.inputs.cta?.lines).toContain('CTA beeld: none');
          expect(jobs[1].setup.inputs.cta?.lines).toContain('CTA beeld: featured');
          for (const { setup } of jobs.slice(0, 2)) expect(firstScan.jobs).toContainEqual(expect.objectContaining({
            key: keyOf(setup), state: 'qualified', category: setup.destination.category, parent: 82001,
            approvedSourceRevision: setup.editorialRevision, approvedArticleId: setup.originals[0].id,
            approvedFeatured: setup.featured,
          }));
          expect(firstScan.jobs).toContainEqual(expect.objectContaining({
            key: keyOf(last.setup), state: 'held', reason: 'DISCOVERY_RAW_INVENTORY_INVALID',
          }));
          const expanded = { ...source, companies: [{
            company: additional.setup.company, companyId: extra.companyId, rawParentId: additional.setup.raw.parent,
          }] };
          invalidInventory = false;
          const run = await runDiscovery(expanded);
          expect(run.status).toBe('PARTIAL');
          expect(reportSupervisedResult(run, vi.fn())).toBe(0);
          if (!('jobs' in run)) throw new Error('Discovery results missing');
          const next = run;
          const revived = next.jobs.find(item => item.key === keyOf(last.setup));
          expect(revived).toMatchObject({ state: 'held', reason: 'DISCOVERY_RAW_INVENTORY_INVALID' });
          await expect(operator.prepare(last.setup.company, last.setup.job)).rejects.toThrow();
          expect(next.jobs).toContainEqual(expect.objectContaining({ key: keyOf(last.setup), state: 'held' }));
          expect(next.jobs).toContainEqual(expect.objectContaining({
            key: keyOf(additional.setup), state: 'awaiting_approval', mediaSelection: 'ambiguous',
          }));
          expect(next.unboundCompanies.map(item => item.name)).toEqual(['unknown-company']);
          const replay = await discover(expanded);
          expect(replay.jobs).toHaveLength(4);
          expect(replay.jobs.filter(item => item.state === 'approved_match')).toHaveLength(2);
          expect(replay.jobs.map(item => item.key)).toEqual(next.jobs.map(item => item.key));
          expect(new Set(replay.jobs.map(item => item.key)).size).toBe(4);
          const before = replay.jobs.find(item => item.key === keyOf(first.setup));
          changedRevision = true;
          const stale = (await discover(expanded)).jobs.find(item => item.key === keyOf(first.setup));
          expect(stale).toMatchObject({ state: 'held', reason: 'DISCOVERY_APPROVED_SOURCE_MISMATCH' });
          expect(stale && 'inventoryRevision' in stale && stale.inventoryRevision)
            .not.toBe(before && 'inventoryRevision' in before && before.inventoryRevision);
          expect((await readdir(directory)).filter(name => name.endsWith('.initialPass.json'))).toHaveLength(3);
          changedRevision = false;
          expect((await discover(expanded)).jobs.find(item => item.key === keyOf(first.setup)))
            .toMatchObject({ state: 'held', reason: 'DISCOVERY_APPROVED_SOURCE_MISMATCH' });
          await expect(operator.prepare(first.setup.company, first.setup.job)).rejects.toThrow();
          expect(uploadSessions).toBe(0);
          expect(drafts.size).toBe(0);
          expect(channel).toEqual([]);
          expect(await readFile(file, 'utf8')).toBe(bytes);
          const marker = join(directory, 'unexpected-discovery-call');
          const modulePath = join(directory, 'discovery-binding.mjs');
          async function openDiscoveryModule(capability: string, suffix: number) {
            const moduleBytes = `import { writeFileSync } from 'node:fs';
              export function openSupervisedBinding() { return { discoveryGraph: ${capability} }; }`;
            const path = modulePath + suffix + '.mjs';
            await writeFile(path, moduleBytes, { mode: 0o600 });
            const candidate = JSON.stringify({ ...record, bindingDigest: hash(moduleBytes) });
            await writeFile(file, candidate);
            const pin = { ...approval, digest: hash(candidate) };
            try { return await openApprovedSupervisedBinding(pin, path, 'discover'); }
            finally { await writeFile(file, bytes); }
          }
          const graphCapability = `{ tenant: ${JSON.stringify(source.tenant)}, request: () => {
            writeFileSync(${JSON.stringify(marker)}, 'unexpected'); throw new Error('unexpected request');
          }`;
          await expect(openDiscoveryModule('undefined', 0)).rejects.toThrow('DISCOVERY_NAMESPACE_MISMATCH');
          await expect(openDiscoveryModule('{ tenant: "wrong", request: null }', 1)).rejects.toThrow('DISCOVERY_NAMESPACE_MISMATCH');
          await expect(openDiscoveryModule(graphCapability + ', companies: "malformed" }', 2))
            .rejects.toThrow('DISCOVERY_NAMESPACE_MISMATCH');
          await expect(openDiscoveryModule(graphCapability + ', companies: ' + JSON.stringify([{
            company: first.setup.company, companyId: graphNamespace(first.setup).companyId, rawParentId: 'wrong-lane',
          }]) + ' }', 3)).rejects.toThrow('DISCOVERY_NAMESPACE_MISMATCH');
          expect(await readdir(directory)).not.toContain('unexpected-discovery-call');
          const fixtureTransport = vi.fn(source.request);
          vi.stubGlobal('__vaw54DiscoveryFixtureTransport', fixtureTransport);
          try {
            const connection = await openDiscoveryModule(`{ tenant: ${JSON.stringify(source.tenant)},
              request: (...args) => globalThis.__vaw54DiscoveryFixtureTransport(...args) }`, 4);
            const fromPinnedBinding = await runDiscovery(connection.discoveryGraph);
            expect(fromPinnedBinding.status).toBe('PARTIAL');
            expect(fixtureTransport).toHaveBeenCalled();
          } finally { vi.unstubAllGlobals(); }
          const heldReplay = await runDiscovery(expanded);
          expect(heldReplay.status).toBe('PARTIAL');
          expect(reportSupervisedResult(heldReplay, vi.fn())).toBe(0);
          hideApproved = true;
          hideUnknown = true;
          const awaiting = await runDiscovery(expanded);
          expect(awaiting.status).toBe('PARTIAL');
          expect('jobs' in awaiting && awaiting.jobs.filter(item => item.state === 'awaiting_approval'))
            .toEqual([expect.objectContaining({ key: keyOf(additional.setup), mediaSelection: 'ambiguous' })]);
          expect(reportSupervisedResult(awaiting, vi.fn())).toBe(0);
          const noWork = await runDiscovery(source);
          // The additional policy company is still visible but has no reviewed discovery namespace.
          expect(noWork.status).toBe('PARTIAL');
          const empty = await runDiscovery({
            ...source,
            async request(url, init) {
              const response = await source.request(url, init);
              if (!new URL(String(url)).pathname.endsWith(rootListing)) return response;
              const listing = await response.json() as { value: { id: string }[] };
              return Response.json({ value: listing.value.filter(item => item.id !== extra.companyId) });
            },
          });
          expect(empty.status).toBe('NO_WORK');
          expect(reportSupervisedResult(empty, vi.fn())).toBe(0);
          hideApproved = false;
          expect((await discover(expanded)).jobs.find(item => item.key === keyOf(jobs[1].setup)))
            .toMatchObject({ state: 'held', reason: 'DISCOVERY_APPROVED_JOB_NOT_FOUND' });
          await expect(operator.handoff(jobs[1].setup.company, jobs[1].setup.job, {
            id: 'held-replay', validFrom: clock, expiresAt: clock + 30_000,
          })).rejects.toThrow();
          failure = 'auth';
          const blocked = await runDiscovery(expanded);
          expect(blocked).toMatchObject({ status: 'BLOCKED', reason: 'SHARED_DISCOVERY_FAILURE' });
          expect(reportSupervisedResult(blocked, vi.fn())).toBe(1);
          return;
        }
        const initial = await operator.qualifyInitial();
        if (scenario === 'single company') {
          const pending = await operator.qualifyReady();
          expect(pending).toEqual([{ key: keyOf(first.setup), state: 'pending', reason: 'JOB_NOT_READY' }]);
          expect(await finalFiles()).toEqual([]);
          await expect(operator.handoff(first.setup.company, first.setup.job, {
            id: 'premature', validFrom: clock - 10, expiresAt: clock + 30_000,
          })).rejects.toThrow();
        }
        if (scenario === 'missing source') expect(initial[1]).toMatchObject({ state: 'held', reason: 'RAW_SOURCE_INVALID' });
        if (scenario === 'invalid content') expect(initial[2]).toMatchObject({ state: 'held', reason: 'SETUP_CTA_INVALID' });
        if (scenario === 'missing mapping') expect(initial[1]).toMatchObject({ key: keyOf(last.setup),
          state: 'held', reason: 'MISSING_MATCHING_RULE' });
        await expect(operator.prepare(jobs[0].setup.company, 'unapproved-job')).rejects.toThrow('SUPERVISED_UNAUTHORIZED_INTAKE');
        if (mode === supervisedBatchMode)
          await expect(operator.prepare('unregistered-company', 'unapproved-job')).rejects.toThrow('SUPERVISED_UNKNOWN_COMPANY');
        if (losesStaging) {
          await expect(operator.prepare(first.setup.company, first.setup.job))
            .rejects.toThrow('Active producer session rejected content upload');
          expect(uploadSessions).toBe(1);
          expect(created.get(keyOf(first.setup))).toEqual([]);
          expect(first.readyBytes.size).toBe(0);
          return;
        }
        const prepare = ({ setup }: Fixture) => operator.prepare(setup.company, setup.job);
        const prepared = concurrent
          ? await concurrently('preparation-mutation', () => prepare(first), () => prepare(last), () => prepare(first)) : null;
        for (const [index, fixture] of state.fixtures.entries()) {
          if (initial[index]?.state === 'held') continue;
          if (scenario === 'invalid content' && index < 2) {
            await expect(prepare(fixture)).rejects.toThrow();
            continue;
          }
          const result = prepared?.get(keyOf(fixture.setup)) ?? await prepare(fixture);
          expect(created.get(keyOf(fixture.setup))!.at(-1)).toBe('READY');
          expect(result.decision).toMatchObject({ actor: 'fixture-owner', provenance: {
            kind: 'owner-authorized-machine-release', approvalDigest: approval.digest } });
          const manifest = JSON.parse(result.manifest) as Manifest;
          const promo = parseAdvertorial(new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name)!)).promotion;
          if (promo.kind !== 'structured') throw new Error('Fixture has no CTA');
          const { heading, body, url, buttonLabel, image, closingText } = promo.value;
          const entry: Entry = { setup: fixture.setup, manifestDigest: result.manifestDigest, rowDigest: result.rowDigest,
            ctaDigest: hash(JSON.stringify([heading, body, url, buttonLabel, image, closingText])),
            teamsCredentialReference: record.teams.credentialReference };
          if (!('name' in manifest.featured)) throw new Error('Fixture has no featured image');
          providers.set(keyOf(fixture.setup), harness(entry, { canonical: new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name)!),
            image: { ...manifest.featured, bytes: fixture.readyBytes.get(manifest.featured.name)! },
            webhookSha256: record.teams.webhookSha256 }, { routeSite: site, channel, drafts,
            wrongDraftCategory: (index === 1 && scenario === 'wrong category') || (index === 0 && scenario === 'independent failure'),
            loseTeamsResponse: index === 1 && scenario === 'uncertain Teams',
            identities: { postId: 101 + index, attachmentId: 201 + index, messageId: 'supervised-fixture-' + index } }));
        }
        if (scenario === 'invalid READY') last.readyBytes.delete('READY');
        const ready = await operator.qualifyReady();
        if (scenario === 'invalid READY' || scenario === 'missing mapping' || scenario === 'missing source')
          expect(ready[1]).toMatchObject({ key: keyOf(last.setup), state: 'held' });
        if (scenario === 'invalid content') {
          expect(ready.map(({ state }) => state)).toEqual(['held', 'held', 'held', 'qualified']);
          expect(ready.slice(0, 2)).toMatchObject([
            { reason: 'PREPARATION_CONTENT_INVALID' }, { reason: 'PREPARATION_CONTENT_INVALID' },
          ]);
          expect(summarizeSupervisedQualifications('ready', ready)).toMatchObject({ status: 'PARTIAL' });
          await expect(prepare(first)).rejects.toThrow('PREPARATION_CONTENT_INVALID');
        }
        if (scenario === 'single company') {
          expect(ready[0]).toMatchObject({ state: 'qualified', key: keyOf(first.setup) });
          expect(await finalFiles()).toHaveLength(1);
        }
        const eligible = scenario === 'invalid content' ? last : first;
        if (mode === supervisedBatchMode) {
          const readyMarker = eligible.readyBytes.get('READY')!;
          eligible.readyBytes.delete('READY');
          const history = await operator.qualifyReady();
          expect(history.find(outcome => outcome.key === keyOf(eligible.setup))).toMatchObject({ key: keyOf(eligible.setup), state: 'historical', qualifiedAt: expect.any(String) });
          await expect(operator.handoff(eligible.setup.company, eligible.setup.job, {
            id: 'stale-ready', validFrom: clock - 10, expiresAt: clock + 30_000,
          })).rejects.toThrow('GRAPH_INVENTORY_MISMATCH');
          expect(providers.get(keyOf(eligible.setup))!.writes()).toBe(0);
          eligible.readyBytes.set('READY', readyMarker);
        }
        clock += 120_000;
        const handoff = async (fixture: Fixture, suffix: string) => operator.handoff(fixture.setup.company, fixture.setup.job,
          { id: 'supervised-fixture-' + suffix, validFrom: clock - 10, expiresAt: clock + 30_000 });
        if (mode === supervisedMode) await expect(handoff(last, 'premature-peer')).rejects.toThrow();
        const concurrentHandoffs = concurrent
          ? await concurrently('draft', () => handoff(first, 'first'), () => handoff(last, 'last'),
            () => handoff(first, 'competing')) : null;
        for (const [index, fixture] of state.fixtures.entries()) {
          if (ready[index]?.state === 'held') {
            await expect(handoff(fixture, 'qualification-hold')).rejects.toThrow();
            continue;
          }
          const result = concurrentHandoffs?.get(keyOf(fixture.setup)) ?? await handoff(fixture, String(index));
          const wrongCategory = (index === 1 && scenario === 'wrong category') || (index === 0 && scenario === 'independent failure');
          if (wrongCategory || (index === 1 && scenario === 'uncertain Teams')) {
            if (wrongCategory) {
              expect(result).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({
                message: 'WordPress draft differs from the approved package; manual review required',
              }) }]);
            } else expect(result).toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
            expect((await fixture.provider.folder(fixture.setup.ready.id)).parent).toBe(fixture.setup.ready.parent);
            const heldWrites = providers.get(keyOf(fixture.setup))!.writes();
            expect(heldWrites).toBe(wrongCategory ? 1 : 5);
            await expect(handoff(fixture, 'held-replay')).rejects.toThrow();
            expect(providers.get(keyOf(fixture.setup))!.writes()).toBe(heldWrites);
            if (scenario !== 'independent failure') return;
            continue;
          }
          if (result[0].status === 'rejected') throw result[0].reason;
          expect(result).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
          expect(await readStagingReadyRow(allocation.db, preparedArticleKey(fixture.setup.company, fixture.setup.job)))
            .toMatchObject({ state: 'awaiting_editor', evidence: expect.stringContaining(`"categoryIds":[${fixture.setup.destination.category}]`) });
          expect((await fixture.provider.folder(fixture.setup.ready.id)).parent).toBe(fixture.setup.destination.archiveParent);
        }
        const writes = [...providers.values()].map(provider => provider.writes());
        const completed = ready.at(-1)?.state === 'held' ? first : last;
        expect(await handoff(completed, 'replay')).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
        expect([...providers.values()].map(provider => provider.writes())).toEqual(writes);
        expect(channel).toHaveLength(count - ready.filter(result => result.state === 'held').length - (scenario === 'independent failure' ? 1 : 0));
        const scope = { siteKey: site.siteKey, environment: site.environment };
        const revokeGrant = { action: 'revoke' as const, operationId: 'fixture-supervised-revoke', actor: 'fixture-owner',
          reference: 'fixture-owner-revocation', scope, revision: record.policy.revision, digest: record.policy.digest };
        const revocation = new RoutingPolicies(new PolicyStore(allocation.db, scope), site, {
          readTaxonomy: host.readTaxonomy, authorizeTaxonomyRead: host.authorizeTaxonomyRead,
          authorizeActivation: async () => false,
          authorize: async ({ grant }) => canonicalJson(grant) === canonicalJson(revokeGrant),
        });
        await revocation.revoke(revokeGrant, 'Fixture owner revoked TEST policy');
        await expect(handoff(last, 'revoked')).rejects.toThrow();
        expect([...providers.values()].map(provider => provider.writes())).toEqual(writes);
      } finally {
        restoreClock?.();
        state.fixtures = previous;
        await allocation.close();
      }
    });
  }, 240_000);
}
