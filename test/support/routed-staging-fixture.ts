import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { preparedArticleKey } from '../../src/article-pipeline';
import { canonicalJson } from '../../src/routing/canonical';
import { previewRoute } from '../../src/routing/preview';
import type { ReadySetup } from '../../src/trusted-ready';
import { type TrustedReadyGraphTransport } from '../../src/trusted-ready-graph';
import { readFileProducerRecord } from '../../src/trusted-ready-provider';
import { openFreshRoutedDatabase } from '../../src/external-e2e-database';
import { type RoutedGraphNamespace } from '../../src/staging-preflight';
import { createRoutedStagingAuthority, routedStagingReceiptDigest as digest, type RoutedTrust } from '../../src/routed-staging-authority';
import { createRoutedStagingPreflight, type RoutedQualificationJob, type RoutedReadyPreflight } from '../../src/routed-staging-preflight';
import { createPinnedRouteFixture } from './pinned-route-fixture';

export type Fixture = Awaited<ReturnType<typeof createPinnedRouteFixture>>;
export type GraphFault = { path: string; change(value: unknown): unknown };

export function createRoutedStagingFixture() {
  let fixtures: Fixture[];
  let qualification: RoutedReadyPreflight['qualification'];
  let ready: RoutedReadyPreflight;
  const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
  const time = Date.now();
  let now = time;
  let withdrawn = '';
  const roles: Record<string, keyof RoutedTrust> = {
    setup: 'owner', campaign: 'source', policyApproval: 'policyReviewer', policyActivation: 'policyOperator',
    observation: 'observer', providerObservation: 'observer', peerDisposition: 'reviewer', qualification: 'reviewer', editor: 'editor', producer: 'producer', ready: 'reviewer',
  };
  const pairs = new Map(Object.values(roles).map(role => [role, generateKeyPairSync('ed25519')]));
  const acceptanceKeys = generateKeyPairSync('ed25519');
  const keys = Object.fromEntries([...pairs].map(([role, pair]) => [role, pair.publicKey])) as RoutedTrust;
  function receipt(kind: string, subject: unknown, role = roles[kind], expiresAt = time + 30_000, version = 2, issuedAt = time - 10) {
    const payload = canonicalJson({ kind: `article-watcher-routed-${kind}-v${version}`, sourceSha: fixtures[0].setup.sourceSha,
      databaseId: fixtures[0].setup.databaseId, issuedAt, expiresAt, subject });
    return { payload, signature: sign(null, Buffer.from(payload), pairs.get(role)!.privateKey).toString('base64') };
  }

  function binding(job: Pick<RoutedQualificationJob, 'setup' | 'route' | 'namespace'>) {
    return { key: preparedArticleKey(job.setup.company, job.setup.job), setupDigest: digest(job.setup), routeDigest: digest(job.route),
      profile: 'sponsored', mode: 'route-aware-v2', namespaceDigest: digest(job.namespace) };
  }

  function qualifySigned(jobs: RoutedReadyPreflight['qualification']['jobs']) {
    return { jobs, approval: receipt('qualification', jobs.map(job => ({
      ...binding(job), observationDigest: hash(job.observationReceipt.payload),
    }))) };
  }

  function timedJob(original: RoutedQualificationJob, observedAt = now, issuedAt = now) {
    const job = structuredClone(original);
    job.observedAt = observedAt;
    job.observationReceipt = receipt('providerObservation',
      { ...binding(job), namespace: job.namespace, observation: job.observation, observedAt }, 'observer', issuedAt + 30_000, 1, issuedAt);
    return job;
  }

  function timedQualification(observedAt = now, issuedAt = now) {
    const jobs = qualification.jobs.map(job => timedJob(job, observedAt, issuedAt)) as [RoutedQualificationJob, RoutedQualificationJob];
    return { jobs, approval: receipt('qualification', jobs.map(job => ({
      ...binding(job), observationDigest: hash(job.observationReceipt.payload),
    })), 'reviewer', issuedAt + 30_000, 2, issuedAt) };
  }

  function signNamespace(job: RoutedQualificationJob) {
    job.receipts.setup = receipt('setup', binding(job));
    job.observationReceipt = receipt('observation', {
      ...binding(job), namespace: job.namespace, observation: job.observation,
    });
  }

  function graphNamespace(setup: ReadySetup): RoutedGraphNamespace {
    return { layout: 'company-first-v1', rootId: 'fixture-routed-root', companyId: 'fixture-company-folder-' + setup.company,
      lanes: { '00-raw-unedited': setup.raw.parent, '01-ready-for-wp': setup.ready.parent, '02-drafts-created': setup.destination.archiveParent },
      downloadOrigins: ['https://fixture.sharepoint.com'] };
  }

  let fault: GraphFault | undefined;
  let replacementArtifact: { folderId: string; name: string } | undefined;
  const journals = new Map<string, { directory: string; setup: ReadySetup }>();
  const download = vi.fn<typeof fetch>(async () => { throw new Error('Unexpected download'); });

  function graphTransport(fixture: Fixture) {
    const { setup, provider } = fixture;
    const d = setup.destination;
    const drive = '/v1.0/drives/' + d.drive;
    const namespace = graphNamespace(setup);
    const lanes = Object.entries(namespace.lanes);
    const root = { id: namespace.rootId, name: 'promosie-artikels', eTag: 'root-etag', folder: {},
      parentReference: { driveId: d.drive } };
    const folder = (id: string, name: string, parent: string, eTag = 'fixture-folder-etag') =>
      ({ id, name, eTag, folder: {}, parentReference: { id: parent, driveId: d.drive } });
    const request: typeof fetch = async (url, opts) => {
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe('https://graph.microsoft.com');
      expect(opts?.method).toBe('GET');
      const path = decodeURIComponent(parsed.pathname);
      const respond = (value: unknown) => Response.json(fault && (path === fault.path || fault.path === '') ? fault.change(value) : value);
      if (path === '/v1.0/sites/' + d.site + '/drive') return respond({ id: d.drive });
      if (path === drive + '/root:/automated-workflow/promosie-artikels' || path === drive + '/items/' + root.id) return respond(root);
      const id = path.slice((drive + '/items/').length).split('/')[0];
      const laneFolders = lanes.map(([name, lane]) => folder(lane, name, namespace.companyId));
      const companies = new Map(fixtures.map(({ setup: peer }) => [peer.company, graphNamespace(peer).companyId]));
      const companyFolders = Array.from(companies, ([name, companyId]) => folder(companyId, name, root.id));
      const jobFolders = await Promise.all([setup.raw.id, setup.ready.id].map(async key => {
        const current = await provider.folder(key);
        return folder(current.id, current.name, current.parent, current.etag);
      }));
      const files = (await Promise.all(jobFolders.map(async ({ id: key }) => (await provider.files(key)).map(file =>
        ({ id: replacementArtifact?.folderId === key && replacementArtifact.name === file.name
            ? file.id + '-replacement' : file.id, originalId: file.id, name: file.name, size: file.size, eTag: file.etag, file: {},
          parentReference: { id: key, driveId: d.drive } }))))).flat();
      if (path.endsWith('/children')) {
        const siblings = [];
        if (lanes.some(([, lane]) => lane === id)) {
          for (const peer of fixtures) {
            if (peer === fixture || peer.setup.company !== setup.company) continue;
            for (const jobFolder of [peer.setup.raw, peer.setup.ready]) {
              const current = await peer.provider.folder(jobFolder.id);
              if (current.parent === id) siblings.push(folder(current.id, current.name, current.parent, current.etag));
            }
          }
        }
        return respond({ value: [...laneFolders, ...companyFolders, ...jobFolders, ...files, ...siblings]
          .filter(item => item.parentReference.id === id) });
      }
      const file = files.find(item => item.id === id);
      if (path.endsWith('/content') && file) {
        const bytes = await provider.read(file.originalId, file.size);
        const checked = path === fault?.path ? fault.change(bytes) : bytes;
        return checked instanceof Response ? checked : new Response(Uint8Array.from(checked as Uint8Array));
      }
      const item = [...laneFolders, ...companyFolders, ...jobFolders, ...files].find(item => item.id === id);
      if (item) return respond(item);
      throw new Error('Unexpected Graph fixture request ' + path);
    };
    return { tenant: d.tenant, request, download };
  }

  function preparationTransport(fixture: Fixture, created: string[], afterSession?: () => void): TrustedReadyGraphTransport {
    const reader = graphTransport(fixture).request;
    const { ready, destination } = fixture.setup;
    const base = 'https://graph.microsoft.com/v1.0/drives/' + destination.drive + '/items/';
    const transfer = 'https://fixture.sharepoint.com';
    let pending: string | undefined;
    return {
      transferOrigins: [transfer],
      async graph(url, init) {
        const namePath = base + ready.id + ':/';
        if (init?.method === 'POST') {
          expect(url.startsWith(namePath)).toBe(true);
          expect(url.endsWith(':/createUploadSession')).toBe(true);
          expect(JSON.parse(String(init.body)).item['@microsoft.graph.conflictBehavior']).toBe('fail');
          pending = decodeURIComponent(url.slice(namePath.length, -':/createUploadSession'.length));
          expect(fixture.readyBytes.has(pending)).toBe(false);
          afterSession?.();
          return Response.json({ uploadUrl: transfer + '/create' });
        }
        expect([undefined, 'GET']).toContain(init?.method);
        if (url.startsWith(namePath)) {
          const name = decodeURIComponent(url.slice(namePath.length));
          const item = (await fixture.provider.files(ready.id)).find(file => file.name === name);
          return item ? reader(base + encodeURIComponent(item.id), { method: 'GET' }) : new Response(null, { status: 404 });
        }
        if (url.endsWith('/content')) {
          expect(init?.redirect).toBe('manual');
          return new Response(null, { status: 302, headers: { location: transfer + new URL(url).pathname } });
        }
        return reader(url, { method: 'GET' });
      },
      async transfer(url, init) {
        expect(new URL(url).origin).toBe(transfer);
        if (init?.method === 'PUT') {
          expect(url).toBe(transfer + '/create');
          expect(pending).toBeDefined();
          expect(fixture.readyBytes.has(pending!)).toBe(false);
          expect(pending === 'READY' || !created.includes('READY')).toBe(true);
          const bytes = Uint8Array.from(init.body as Uint8Array);
          expect(new Headers(init.headers).get('Content-Range')).toBe(`bytes 0-${bytes.length - 1}/${bytes.length}`);
          fixture.readyBytes.set(pending!, bytes);
          created.push(pending!);
          pending = undefined;
          return new Response(null, { status: 201 });
        }
        expect(url.startsWith(transfer + '/v1.0/')).toBe(true);
        return reader('https://graph.microsoft.com' + new URL(url).pathname, { method: 'GET' });
      },
    };
  }

  async function withPassStore(run: (directory: string) => Promise<void>) {
    const directory = await mkdtemp(join(tmpdir(), 'routed-pass-test-'));
    try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
  }

  function compose(hidePin = false, directory?: string, beforeWithdrawalCheck?: (proof: string) => Promise<void>, beforeJournal?: (key: string) => Promise<void>) {
    const [first] = fixtures;
    const authority = createRoutedStagingAuthority({ keys, acceptanceKey: acceptanceKeys.publicKey, sourceSha: first.setup.sourceSha, databaseId: first.setup.databaseId,
      now: () => now, isCurrent: async (_, proof) => {
        await beforeWithdrawalCheck?.(proof);
        return proof !== withdrawn;
      } });
    const find = (company: string) => fixtures.find(fixture => fixture.setup.company === company)!;
    const graph = vi.fn((job: RoutedQualificationJob) => graphTransport(find(job.setup.company)));
    const db = hidePin ? {
      prepare(sql: string) {
        return first.db.prepare(sql.startsWith('SELECT route, manifest_digest') ? sql + ' AND 0 = 1' : sql);
      },
    } as D1Database : first.db;
    const signPass = vi.fn(async (payload: string) =>
      sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64'));
    const host: Parameters<typeof createRoutedStagingPreflight>[0] = { authority, db, graph,
      durablePass: directory ? { directory, sign: signPass, acceptanceKey: acceptanceKeys.privateKey,
        areCurrent: async refs => refs.every(ref => ref.digest !== withdrawn) } : undefined,
      wordpress: job => ({ inspectDraft: async () => ({ site: job.route.decision.site, complete: true,
        observedAt: new Date().toISOString(), readId: 'fixture-draft-read', readAuthority: 'fixture-draft-observation', matches: [],
      }) }),
      policies: job => find(job.setup.company).policies, intake: job => find(job.setup.company).intake,
      journal: async key => {
        await beforeJournal?.(key);
        const journal = journals.get(key);
        if (journal) return (await readFileProducerRecord(journal.directory, journal.setup, keys.producer))?.checkpoint ?? null;
        return fixtures.find(fixture => preparedArticleKey(fixture.setup.company, fixture.setup.job) === key)?.getCheckpoint() ?? null;
      },
    };
    return { authority, host, preflight: createRoutedStagingPreflight(host), graph, signPass };
  }

  async function setUpPair(freshState = false, firstInput?: Pick<NonNullable<Parameters<typeof createPinnedRouteFixture>[0]>,
    'instructions' | 'plannedPublishAt' | 'articleInput'>) {
    const directory = freshState ? await mkdtemp(join(tmpdir(), 'routed-operator-test-')) : undefined;
    const allocation = directory ? await openFreshRoutedDatabase(directory) : undefined;
    const first = await createPinnedRouteFixture({ slot: 'first', testPair: true, db: allocation?.db, initializePolicy: freshState, ...firstInput });
    if (allocation && directory) first.close = async () => {
      try { await allocation.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    };
    const second = await createPinnedRouteFixture({ slot: 'second', db: first.db, testPair: true });
    fixtures = [first, second];
    const jobs = await Promise.all(fixtures.map(async ({ setup, policies, intake }): Promise<RoutedQualificationJob> => {
      const preview = await previewRoute({ company: setup.company, job: setup.job, sourceRevision: setup.editorialRevision }, policies, intake);
      if (preview.kind !== 'resolved') throw new Error(preview.code);
      const { kind: _kind, categoryIds: _ids, ...route } = preview;
      const namespace = graphNamespace(setup);
      const subject = binding({ setup, route, namespace });
      const { site, policy } = route.decision;
      const observation = { provider: 'fixture-provider', permissions: 'fixture-permissions',
        isolation: 'fixture-isolation', scannerExclusion: 'fixture-scanner' };
      const policyApproval = receipt('policyApproval', { site, policy });
      return { setup, route, namespace, observation, observationReceipt: receipt('observation', { ...subject, namespace, observation }),
        receipts: { setup: receipt('setup', subject), policyApproval,
          policyActivation: receipt('policyActivation', { site, policy, fence: route.activeFence, approvalDigest: hash(policyApproval.payload) }) } };
    })) as [RoutedQualificationJob, RoutedQualificationJob];
    qualification = qualifySigned(jobs);
  }


  return {
    state: {
      get fixtures() { return fixtures; },
      set fixtures(value: typeof fixtures) { fixtures = value; },
      get qualification() { return qualification; },
      set qualification(value: typeof qualification) { qualification = value; },
      get ready() { return ready; },
      set ready(value: typeof ready) { ready = value; },
      get now() { return now; },
      set now(value: typeof now) { now = value; },
      get withdrawn() { return withdrawn; },
      set withdrawn(value: typeof withdrawn) { withdrawn = value; },
      get fault() { return fault; },
      set fault(value: typeof fault) { fault = value; },
      get replacementArtifact() { return replacementArtifact; },
      set replacementArtifact(value: typeof replacementArtifact) { replacementArtifact = value; },
    },
    hash, time, roles, pairs, acceptanceKeys, keys, receipt, binding, qualifySigned, timedJob, timedQualification, signNamespace, graphNamespace, journals, download, graphTransport, preparationTransport, withPassStore, compose, setUpPair,
  };
}
