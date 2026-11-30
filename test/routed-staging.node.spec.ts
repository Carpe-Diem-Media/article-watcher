import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { openApprovedSupervisedBinding, reportSupervisedResult, runSupervisedDiscovery, summarizeSupervisedQualifications } from '../scripts/supervised-operator.mjs';
import { preparedArticleKey } from '../src/article-pipeline';
import { fixtureWebhook, harness, providerKey } from './support/dispatch-transport-fixture';
import type { Manifest } from '../src/local-article-journey';
import { dispatchReadyPair, dispatchRecoverySnapshotDigest, readDispatchRecoverySnapshot,
  type Attempt, type Entry } from '../src/ready-dispatch';
import { createDispatchWordPressTeams } from '../src/dispatch-wordpress-teams';
import { canonicalJson, policyIdentity } from '../src/routing/canonical';
import { previewRoute } from '../src/routing/preview';
import { createSupervisedOperator, type SupervisedOperatorBinding } from '../src/supervised-operator';
import { readSupervisedApproval, supervisedMode, supervisedBatchMode, type SupervisedApproval } from '../src/supervised-approval';
import { RoutingPolicies } from '../src/routing/lifecycle';
import { PolicyStore } from '../src/routing/store';
import { parsePolicy } from '../src/routing/policy';
import { parseAdvertorial } from '../src/article-content';
import type { ReadySetup } from '../src/trusted-ready';
import { createRoutedTrustedReadyGraphStorage, type TrustedReadyGraphTransport } from '../src/trusted-ready-graph';
import { readFileProducerRecord } from '../src/trusted-ready-provider';
import { openFreshRoutedDatabase } from '../src/external-e2e-database';
import { createRoutedPreparationStage } from '../src/routed-preparation-operator';
import { readStagingReadyRow, type RoutedGraphNamespace } from '../src/staging-preflight';
import { createRoutedStagingAuthority, routedStagingReceiptDigest as digest, type RoutedTrust } from '../src/routed-staging-authority';
import { createRoutedEditorialHandoff, createRoutedStagingPreflight, routedPassScope, type RoutedSingletonRenewal, type RoutedQualificationJob, type RoutedReadyPreflight } from '../src/routed-staging-preflight';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';

vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
type Fixture = Awaited<ReturnType<typeof createPinnedRouteFixture>>;
let fixtures: [Fixture, Fixture];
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

type GraphFault = { path: string; change(value: unknown): unknown };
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

async function setUpPair(freshState = false) {
  const directory = freshState ? await mkdtemp(join(tmpdir(), 'routed-operator-test-')) : undefined;
  const allocation = directory ? await openFreshRoutedDatabase(directory) : undefined;
  const first = await createPinnedRouteFixture({ slot: 'first', testPair: true, db: allocation?.db, initializePolicy: freshState });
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

beforeAll(() => setUpPair(true));

afterAll(async () => { await fixtures?.[0].close(); });

it('qualifies both proposed jobs before preparation and denies all execution, including a sponsored waiver', async () => {
  const { authority, preflight, graph } = compose();
  expect(await preflight.qualify(qualification)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  expect(graph).toHaveBeenCalledTimes(2);
  const job = structuredClone(qualification.jobs[0]);
  job.setup.featured = { waiver: 'Independently approved fixture waiver' };
  job.receipts.setup = receipt('setup', binding(job));
  await expect(authority.admit(job)).resolves.toMatchObject({ key: binding(job).key });
  const routeAuthority = authority.routeAuthority(job);
  for (const phase of ['intake', 'stage', 'draft', 'media', 'promotion', 'teams', 'archive', 'reconcile'] as const) {
    expect(await routeAuthority.authorize({ phase, setup: job.setup, route: job.route })).toBe(false);
  }
  expect(() => preflight.execute()).toThrow('ROUTED_PROVIDER_WRITES_DISABLED');
  expect((await fixtures[0].db.prepare("SELECT name FROM sqlite_schema WHERE name = 'clients'").all()).results).toEqual([]);
  expect(fixtures.map(fixture => fixture.effects())).toEqual(Array(2).fill({ draft: 0, media: 0, promotion: 0, teams: 0, archive: 0 }));
});

it.each([
  ['wrong company', (job: RoutedQualificationJob) => { job.setup.company = 'other-company'; }],
  ['wrong job', (job: RoutedQualificationJob) => { job.setup.job = 'other-job'; }],
  ['changed revision', (job: RoutedQualificationJob) => { job.setup.editorialRevision = 'f'.repeat(64); }],
  ['v1 downgrade', (job: RoutedQualificationJob) => { delete job.setup.admissionMode; }],
  ['wrong profile', (job: RoutedQualificationJob) => { Object.assign(job.route.decision, { profile: 'editorial' }); }],
  ['missing profile', (job: RoutedQualificationJob) => { Reflect.deleteProperty(job.route.decision, 'profile'); }],
  ['stale route digest', (job: RoutedQualificationJob) => { job.route.decisionDigest = 'f'.repeat(64); }],
  ['malformed signed JSON', (job: RoutedQualificationJob) => {
    const payload = job.receipts.setup.payload.replace('{', '{"kind":"ambiguous",');
    job.receipts.setup = { payload, signature: sign(null, Buffer.from(payload), pairs.get('owner')!.privateKey).toString('base64') };
  }],
  ['old stage-first receipt version', (job: RoutedQualificationJob) => {
    const { namespaceDigest: _namespace, ...oldSubject } = binding(job);
    job.receipts.setup = receipt('setup', oldSubject, 'owner', time + 30_000, 1);
  }],
  ['cross-company swapped stage', (job: RoutedQualificationJob) => {
    job.namespace.lanes['01-ready-for-wp'] = qualification.jobs[0].namespace.lanes['01-ready-for-wp'];
  }],
  ['unknown receipt', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup-v9', binding(job), 'owner'); }],
  ['wrong key', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup', binding(job), 'editor'); }],
  ['expired receipt', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup', binding(job), 'owner', time - 1); }],
  ['cross-job receipt', (job: RoutedQualificationJob) => { job.receipts.setup = qualification.jobs[0].receipts.setup; }],
  ['unexpected campaign receipt', (job: RoutedQualificationJob) => { job.receipts.campaign = job.receipts.setup; }],
  ['unsigned transfer origin', (job: RoutedQualificationJob) => {
    job.namespace.downloadOrigins = ['https://different-transfer.test'];
  }],
  ['unsigned namespace', (job: RoutedQualificationJob) => { job.namespace.rootId = 'different-root'; }],
  ['peer namespace substitution', (job: RoutedQualificationJob) => {
    job.namespace = structuredClone(qualification.jobs[0].namespace);
  }],
  ['shared folder', (job: RoutedQualificationJob) => { job.setup.ready.id = qualification.jobs[0].setup.ready.id; }],
  ['shared category', (job: RoutedQualificationJob) => { job.setup.destination.category = qualification.jobs[0].setup.destination.category; }],
] as const)('blocks common qualification on %s', async (_, change) => {
  const input = structuredClone(qualification);
  change(input.jobs[1]);
  expect(await compose().preflight.qualify(input)).toMatchObject({ status: 'BLOCKED' });
});

it.each([
  ['company root', (job: RoutedQualificationJob) => { job.namespace.companyId = 'different-company-id'; }],
  ['RAW stage', (job: RoutedQualificationJob) => {
    job.setup.raw.parent = job.namespace.lanes['00-raw-unedited'] = 'different-raw-stage';
  }],
] as const)('rejects a changed %s under the original owner signature', async (_, change) => {
  const job = structuredClone(qualification.jobs[1]);
  change(job);
  await expect(compose().authority.admit(job)).rejects.toThrow('ROUTED_RECEIPT_BINDING_INVALID');
});

it('rejects an owner-signed unknown namespace version', async () => {
  const job = structuredClone(qualification.jobs[1]);
  Object.assign(job.namespace, { layout: 'company-first-v9' });
  signNamespace(job);
  await expect(compose().authority.admit(job)).rejects.toThrow('ROUTED_SETUP_INVALID');
});

it('requires independent observation of the exact owner-approved namespace', async () => {
  const jobs = structuredClone(qualification.jobs);
  const job = jobs[1];
  job.namespace.downloadOrigins = ['https://other-approved-transfer.test'];
  job.receipts.setup = receipt('setup', binding(job));
  const { preflight, graph } = compose();
  expect(await preflight.qualify(qualifySigned(jobs))).toMatchObject({
    status: 'BLOCKED', code: 'ROUTED_RECEIPT_BINDING_INVALID',
  });
  expect(graph).not.toHaveBeenCalled();
});

it.each([
  ['company root', (job: RoutedQualificationJob, peer: RoutedQualificationJob) => {
    job.namespace.companyId = peer.namespace.companyId;
  }],
  ['RAW stage', (job: RoutedQualificationJob, peer: RoutedQualificationJob) => {
    job.setup.raw.parent = job.namespace.lanes['00-raw-unedited'] = peer.setup.raw.parent;
  }],
  ['READY stage', (job: RoutedQualificationJob, peer: RoutedQualificationJob) => {
    job.setup.ready.parent = job.namespace.lanes['01-ready-for-wp'] = peer.setup.ready.parent;
  }],
  ['archive stage', (job: RoutedQualificationJob, peer: RoutedQualificationJob) => {
    job.setup.destination.archiveParent = job.namespace.lanes['02-drafts-created'] = peer.setup.destination.archiveParent;
  }],
  ['original item', (job: RoutedQualificationJob, peer: RoutedQualificationJob) => {
    job.setup.originals[0].id = peer.setup.originals[0].id;
  }],
  ['workflow root reused as a job', (job: RoutedQualificationJob) => {
    job.setup.ready.id = job.namespace.rootId;
  }],
] as const)('rejects a signed identity collision for %s before Graph reads', async (_, change) => {
  const jobs = structuredClone(qualification.jobs);
  change(jobs[1], jobs[0]);
  signNamespace(jobs[1]);
  const { preflight, graph } = compose();
  expect(await preflight.qualify(qualifySigned(jobs))).toMatchObject({
    status: 'BLOCKED', code: 'ROUTED_GRAPH_IDENTITY_COLLISION',
  });
  expect(graph).not.toHaveBeenCalled();
});

it.each([
  ['RAW job', 'raw', 'id'],
  ['READY job', 'ready', 'id'],
  ['RAW stage', 'raw', 'parent'],
  ['READY stage', 'ready', 'parent'],
  ['archive stage', 'archive', 'parent'],
] as const)('rejects signed %s swaps against independent intake', async (_, field, property) => {
  const jobs = structuredClone(qualification.jobs);
  const [first, second] = jobs;
  if (field === 'archive') {
    const firstArchive = first.setup.destination.archiveParent;
    first.setup.destination.archiveParent = first.namespace.lanes['02-drafts-created'] = second.setup.destination.archiveParent;
    second.setup.destination.archiveParent = second.namespace.lanes['02-drafts-created'] = firstArchive;
  } else {
    [first.setup[field][property], second.setup[field][property]] = [second.setup[field][property], first.setup[field][property]];
    if (property === 'parent') {
      const stage = field === 'raw' ? '00-raw-unedited' : '01-ready-for-wp';
      for (const job of jobs) job.namespace.lanes[stage] = job.setup[field].parent;
    } else if (field === 'raw') {
      for (const job of jobs) {
        for (const original of job.setup.originals) original.parent = job.setup.raw.id;
      }
    }
  }
  for (const job of jobs) signNamespace(job);
  const { preflight, graph } = compose();
  expect(await preflight.qualify(qualifySigned(jobs))).toMatchObject({
    status: 'BLOCKED', code: 'ROUTED_NAMESPACE_QUALIFICATION_BLOCKED',
  });
  expect(graph).not.toHaveBeenCalled();
});

it('blocks withdrawn and stale observation authority', async () => {
  const { preflight } = compose();
  withdrawn = hash(qualification.jobs[1].receipts.policyApproval.payload);
  try { expect(await preflight.qualify(qualification)).toMatchObject({ status: 'BLOCKED' }); }
  finally { withdrawn = ''; }
  now = time + 60_001;
  try { expect(await preflight.qualify(qualification)).toMatchObject({ status: 'BLOCKED' }); }
  finally { now = time; }
});

it('blocks initial qualification on hierarchy, aliases, pagination and occupied READY', async () => {
  const { setup, namespace } = qualification.jobs[1];
  const itemPath = '/v1.0/drives/' + setup.destination.drive + '/items/';
  const alias = (name: string, parent: string, id = 'foreign-child') => ({
    id, name, folder: {}, eTag: 'other-revision', parentReference: { id: parent, driveId: setup.destination.drive },
  });
  const append = (directory: string, name: string, id?: string): GraphFault => ({
    path: itemPath + directory + '/children',
    change: value => ({ value: [...(value as { value: unknown[] }).value, alias(name, directory, id)] }),
  });
  const checks: GraphFault[] = [
    { path: '/v1.0/drives/' + setup.destination.drive + '/root:/automated-workflow/promosie-artikels',
      change: value => ({ ...(value as object), id: 'unapproved-root' }) },
    { path: itemPath + namespace.lanes['00-raw-unedited'],
      change: value => ({ ...(value as object), name: 'unapproved-lane' }) },
    { path: itemPath + namespace.companyId,
      change: value => ({ ...(value as object), id: 'unapproved-company' }) },
    { path: itemPath + setup.destination.archiveParent, change: value => ({ ...(value as object),
      parentReference: { id: qualification.jobs[0].namespace.companyId, driveId: setup.destination.drive } }) },
    append(namespace.rootId, setup.company),
    append(namespace.rootId, setup.company.toUpperCase()),
    append(namespace.companyId, '01-ready-for-wp'),
    append(namespace.companyId, '01-READY-FOR-WP'),
    append(setup.raw.parent, setup.job),
    append(setup.destination.archiveParent, 'different-name', setup.ready.id),
    { path: itemPath + setup.ready.parent, change: value => ({ ...(value as object),
      parentReference: { id: qualification.jobs[0].namespace.companyId, driveId: setup.destination.drive } }) },
    { path: itemPath + setup.ready.id, change: value => ({ ...(value as object),
      parentReference: { id: setup.ready.parent, driveId: 'foreign-drive' } }) },
    { path: itemPath + setup.raw.parent + '/children', change: value => ({
      value: [...(value as { value: unknown[] }).value, alias(setup.job.toUpperCase(), setup.raw.parent)] }) },
    { path: itemPath + setup.destination.archiveParent + '/children', change: () => ({ value: [alias(setup.job, setup.destination.archiveParent)] }) },
    { path: itemPath + setup.ready.id + '/children', change: () => ({ value: [alias('occupied', setup.ready.id)] }) },
    { path: itemPath + setup.ready.parent + '/children', change: value => ({ ...(value as object),
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/drives/foreign/items/another/children' }) },
    { path: itemPath + setup.ready.parent + '/children', change: value => ({ ...(value as object),
      '@odata.nextLink': 'https://graph.microsoft.com' + itemPath + setup.ready.parent + '/children' }) },
  ];
  checks.push({ path: itemPath + namespace.companyId, change: value => ({ ...(value as object),
    parentReference: { id: 'other-root', driveId: setup.destination.drive } }) });
  checks.push({ path: itemPath + namespace.rootId + '/children', change: () => ({
    value: [alias('00-raw-unedited', namespace.rootId, setup.raw.parent)],
  }) });
  for (const bad of checks) {
    fault = bad;
    try { expect(await compose().preflight.qualify(qualification)).toMatchObject({ status: 'BLOCKED' }); }
    finally { fault = undefined; }
  }
  expect(await compose().preflight.qualify(qualification)).toMatchObject({ status: 'PASS' });
});

it('blocks owner and reviewer namespace evidence that disagrees with independent company intake', async () => {
  const input = structuredClone(qualification);
  const job = input.jobs[1];
  job.namespace.companyId = 'signed-but-different-company';
  signNamespace(job);
  const { preflight, graph } = compose();
  expect(await preflight.qualify(qualifySigned(input.jobs))).toMatchObject({ status: 'BLOCKED' });
  expect(graph.mock.calls.some(([candidate]) => candidate.setup.company === job.setup.company)).toBe(false);
});

it('blocks an out-of-scope signed transfer without forwarding Graph credentials', async () => {
  const setup = qualification.jobs[0].setup;
  const source = setup.originals[0];
  const path = '/v1.0/drives/' + setup.destination.drive + '/items/' + source.id + '/content';
  fault = { path, change: () => new Response(null, { status: 302, headers: { location: 'https://foreign.test/file' } }) };
  download.mockClear();
  try {
    expect(await compose().preflight.qualify(qualification)).toMatchObject({ status: 'BLOCKED' });
    expect(download).not.toHaveBeenCalled();
  } finally { fault = undefined; }
});

it('records one exclusive initial PASS and reuses exact evidence after restart', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const scope = routedPassScope(input.jobs);
    const one = compose(false, directory);
    const two = compose(false, directory);
    const attempts = await Promise.all([one.preflight.recordQualification(input), two.preflight.recordQualification(input)]);
    expect(attempts.some(result => result.status === 'PASS')).toBe(true);
    expect((await readdir(directory)).sort()).toEqual([`${scope}.initialPass.json`, `${scope}.initialPass.json.accepted`]);
    const file = join(directory, `${scope}.initialPass.json`);
    const original = await readFile(file, 'utf8');
    const seal = JSON.parse(await readFile(file + '.accepted', 'utf8'));
    const acceptedIdentity = hash(seal.payload);
    expect(attempts.find(result => result.status === 'PASS')).toMatchObject({
      acceptedIdentity, kind: 'newAcceptance',
    });
    expect(acceptedIdentity).not.toBe(hash(JSON.parse(original).receipt.payload));
    now += 120_000;
    const reopened = compose(false, directory);
    try {
      expect(await reopened.preflight.recordQualification(input)).toMatchObject({
        status: 'PASS', kind: 'historicalReuse', evidenceDigest: acceptedIdentity,
      });
      expect(reopened.graph).not.toHaveBeenCalled();
      expect(reopened.signPass).not.toHaveBeenCalled();
      expect(await reopened.preflight.recordQualification(timedQualification())).toMatchObject({
        status: 'BLOCKED', code: 'ROUTED_PASS_CONFLICT',
      });
      expect(await readFile(file, 'utf8')).toBe(original);
    } finally { now = time; }
  });
});

it.each([
  ['expired at 60,001 ms', -60_001, 0, 'BLOCKED'],
  ['at the 60,000 ms limit', -60_000, 0, 'PASS'],
  ['provider time after signing', 0, -1, 'BLOCKED'],
  ['future signature and provider time', 1, 1, 'BLOCKED'],
] as const)('uses provider chronology with observations %s', async (_, observed, signed, status) => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    expect(await preflight.recordQualification(timedQualification(time + observed, time + signed))).toMatchObject({ status });
    expect(signPass).toHaveBeenCalledTimes(status === 'PASS' ? 1 : 0);
  });
});

it('blocks an observation expiring in asynchronous verification and never signs PASS', async () => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    const input = timedQualification(time - 60_000);
    fault = { path: '', change: value => { now = time + 1; return value; } };
    try {
      expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(signPass).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([]);
    } finally { fault = undefined; now = time; }
  });
});

it('blocks signing delay beyond evidence freshness before any durable write', async () => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    signPass.mockImplementationOnce(async payload => {
      now++;
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    try {
      expect(await preflight.recordQualification(timedQualification(time - 60_000))).toMatchObject({ status: 'BLOCKED' });
      expect(await readdir(directory)).toEqual([]);
    } finally { now = time; }
  });
});

it.each(['truncated', 'unsigned', 'noncanonical', 'tampered evidence', 'wrong role', 'replaced key', 'wrong phase', 'wrong source', 'wrong database'] as const)(
  'preserves and rejects %s PASS files on restart', async damage => {
    await withPassStore(async directory => {
      const input = timedQualification();
      const file = join(directory, `${routedPassScope(input.jobs)}.initialPass.json`);
      const recorded = compose(false, directory);
      expect(await recorded.preflight.recordQualification(input)).toMatchObject({ status: 'PASS' });
      const original = await readFile(file, 'utf8');
      const envelope = JSON.parse(original);
      const signed = JSON.parse(envelope.receipt.payload);
      if (damage === 'wrong phase') signed.kind = 'article-watcher-routed-finalPass-v1';
      if (damage === 'wrong source') signed.sourceSha = 'f'.repeat(40);
      if (damage === 'wrong database') signed.databaseId = 'other-db';
      const payload = canonicalJson(signed);
      const key = damage === 'replaced key' ? generateKeyPairSync('ed25519').privateKey :
        pairs.get(damage === 'wrong role' ? 'owner' : 'reviewer')!.privateKey;
      envelope.receipt = { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
      if (damage === 'tampered evidence') envelope.evidence = envelope.evidence.replace('fixture-provider', 'tampered');
      const corrupted = damage === 'truncated' ? original.slice(0, 50) : damage === 'unsigned' ?
        canonicalJson({ status: 'PASS' }) : damage === 'noncanonical' ? original + '\n' : canonicalJson(envelope);
      await writeFile(file, corrupted);
      if (!['truncated', 'noncanonical'].includes(damage)) {
        const signedSeal = JSON.parse(await readFile(file + '.accepted', 'utf8'));
        const sealPayload = JSON.parse(signedSeal.payload);
        sealPayload.subject.pendingRecordDigest = digest(JSON.parse(corrupted));
        const payload = canonicalJson(sealPayload);
        await writeFile(file + '.accepted', canonicalJson({
          payload, signature: sign(null, Buffer.from(payload), acceptanceKeys.privateKey).toString('base64'),
        }));
      }
      const restarted = compose(false, directory);
      expect(await restarted.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(restarted.signPass).not.toHaveBeenCalled();
      expect(restarted.graph).not.toHaveBeenCalled();
      expect(await readFile(file, 'utf8')).toBe(corrupted);
    });
  });

it('holds a competing interrupted exclusive write without repairing the slot', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const file = join(directory, `${routedPassScope(input.jobs)}.initialPass.json`);
    const { preflight, signPass } = compose(false, directory);
    signPass.mockImplementationOnce(async payload => {
      await writeFile(file, '{"evidence":', { flag: 'wx', mode: 0o600 });
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
    const restarted = compose(false, directory);
    expect(await restarted.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
    expect(restarted.signPass).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('{"evidence":');
  });
});

it('requires authentic qualification execution before final recording or singleton renewal', async () => {
  await withPassStore(async directory => {
    const { preflight, graph } = compose(false, directory);
    const input = timedQualification();
    expect(await preflight.renewSingleton({ scope: routedPassScope(input.jobs), job: input.jobs[0],
      peer: { state: 'ready' }, peerReceipt: input.approval })).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_INITIAL_PASS_REQUIRED',
    });
    expect(graph).not.toHaveBeenCalled();
    expect(await preflight.recordQualification(input)).toMatchObject({ status: 'PASS' });
    graph.mockClear();
    expect(await preflight.renewSingleton({ scope: routedPassScope(input.jobs), job: input.jobs[0],
      peer: { state: 'ready' }, peerReceipt: input.approval })).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_FINAL_PASS_REQUIRED',
    });
    expect(graph).not.toHaveBeenCalled();
  });
});

it.each(['expiry', 'withdrawal'] as const)('preserves an unaccepted record on %s during staged read-back', async failure => {
  await withPassStore(async directory => {
    const input = timedQualification(time - 60_000);
    const scope = routedPassScope(input.jobs);
    const pending = `${scope}.initialPass.json`;
    const { preflight } = compose(false, directory, async proof => {
      if ((await readdir(directory)).includes(pending)) {
        if (failure === 'expiry') now = time + 1;
        else withdrawn = proof;
      }
    });
    try {
      expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(await readdir(directory)).toEqual([pending]);
    } finally { now = time; withdrawn = ''; }
    expect(await compose(false, directory).preflight.recordQualification(input))
      .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_PASS_UNSETTLED' });
  });
});

it.each(['supersession', 'revocation', 'intake row'] as const)('holds initial PASS on real pre-pin %s during signing', async change => {
  const originalFixtures = fixtures;
  const originalQualification = qualification;
  try {
    await setUpPair();
    await withPassStore(async directory => {
      const { preflight, signPass } = compose(false, directory);
      const input = timedQualification();
      signPass.mockImplementationOnce(async payload => {
        if (change === 'supersession') await fixtures[1].supersede();
        else if (change === 'revocation') await fixtures[1].revoke();
        else await fixtures[0].db.prepare("INSERT INTO local_article_journeys VALUES (?, ?, 'received', NULL, NULL, '{}')")
          .bind(binding(input.jobs[1]).key, '8'.repeat(64)).run();
        return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
      });
      expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(await readdir(directory)).toEqual([`${routedPassScope(input.jobs)}.initialPass.json`]);
      expect(await compose(false, directory).preflight.recordQualification(input))
        .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_PASS_UNSETTLED' });
    });
  } finally {
    if (fixtures !== originalFixtures) await fixtures[0].close();
    fixtures = originalFixtures;
    qualification = originalQualification;
  }
});


it('rejects a fabricated seal over a genuinely signed pending record after failed local verification', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const file = join(directory, `${routedPassScope(input.jobs)}.initialPass.json`);
    const guard = vi.spyOn(fixtures[1].policies, 'matchesRouteFence');
    const candidate = compose(false, directory);
    candidate.signPass.mockImplementationOnce(async payload => {
      guard.mockResolvedValue(false);
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    try { expect(await candidate.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' }); }
    finally { guard.mockRestore(); }
    const envelope = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file + '.accepted', canonicalJson({ recordDigest: digest(envelope), acceptedAt: time }), { mode: 0o600 });
    expect(await compose(false, directory).preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
  });
});

it.each(['wrong role', 'missing', 'tampered time', 'copied record', 'other phase', 'other scope', 'wrong candidate',
  'wrong D1', 'interrupted'] as const)('rejects %s acceptance after restart', async attack => {
  await withPassStore(async directory => withPassStore(async other => {
    const input = timedQualification();
    const scope = routedPassScope(input.jobs);
    const path = join(directory, `${scope}.initialPass.json.accepted`);
    const first = await compose(false, directory).preflight.recordQualification(input);
    expect(first).toMatchObject({ status: 'PASS', kind: 'newAcceptance' });
    if (first.status !== 'PASS') throw new Error(first.code);
    expect(first.resultDigest).not.toBe(first.approvalDigest);
    expect(first.verifiedEvidenceDigest).not.toBe(first.inputDigest);
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    const parsed = JSON.parse(receipt.payload);
    if (attack === 'missing') await rm(path);
    else if (attack === 'interrupted') await writeFile(path, '{"payload":');
    else if (attack === 'copied record') {
      expect(await compose(false, other).preflight.recordQualification(timedQualification(time - 1)))
        .toMatchObject({ status: 'PASS' });
      await writeFile(path, await readFile(join(other, `${scope}.initialPass.json.accepted`)));
    } else {
      if (attack === 'tampered time') { parsed.issuedAt++; parsed.expiresAt++; }
      if (attack === 'other phase') parsed.subject.phase = 'finalPass';
      if (attack === 'other scope') parsed.subject.scope = 'a'.repeat(64);
      if (attack === 'wrong candidate') parsed.sourceSha = 'b'.repeat(40);
      if (attack === 'wrong D1') parsed.databaseId = 'wrong-db';
      const payload = canonicalJson(parsed);
      const key = attack === 'wrong role' ? pairs.get('reviewer')!.privateKey : acceptanceKeys.privateKey;
      await writeFile(path, canonicalJson({ payload, signature: attack === 'tampered time' ? receipt.signature :
        sign(null, Buffer.from(payload), key).toString('base64') }));
    }
    const restarted = compose(false, directory);
    now = time + 10;
    try {
      expect(await restarted.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(restarted.signPass).not.toHaveBeenCalled();
      expect(restarted.graph).not.toHaveBeenCalled();
    } finally { now = time; }
  }));
});

it('rejects a withdrawn authenticated acceptance on exact historical reuse', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const accepted = await compose(false, directory).preflight.recordQualification(input);
    if (accepted.status !== 'PASS') throw new Error(accepted.code);
    withdrawn = accepted.acceptedIdentity;
    try {
      expect(await compose(false, directory).preflight.recordQualification(input))
        .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
    } finally { withdrawn = ''; }
  });
});

it('rechecks setup withdrawal after the last initial journal callback', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const candidate = compose(false, directory, undefined, async () => { withdrawn = hash(input.jobs[1].receipts.setup.payload); });
    try { expect(await candidate.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' }); }
    finally { withdrawn = ''; }
  });
});

const handoffScenarios = ['fresh', 'continuation', 'wrong category', 'uncertain Teams', 'wrong effect grant', 'replaced artifact', 'replaced artifact after draft', 'stale observation', 'moved preparation lane', 'editor rejects'] as const;
it.each(handoffScenarios)('checks both exact durable packages and the selected singleton (%s)', async scenario => {
  const originalFixtures = fixtures;
  const originalQualification = qualification;
  const originalReady = ready;
  if (scenario !== 'fresh') await setUpPair();
  try {
    await withPassStore(directory => withPassStore(lateDirectory => withPassStore(journalRoot =>
      verifyDurableHandoff(scenario, directory, lateDirectory, journalRoot))));
  } finally {
    journals.clear();
    if (scenario !== 'fresh') {
      await fixtures[0].close();
      fixtures = originalFixtures;
      qualification = originalQualification;
      ready = originalReady;
    }
  }
});

async function verifyDurableHandoff(scenario: typeof handoffScenarios[number], directory: string, lateDirectory: string, journalRoot: string) {
  const { host, preflight, graph, signPass } = compose(false, directory);
  const initial = timedQualification();
  const scope = routedPassScope(initial.jobs);
  const delaySigner = async (payload: string) => {
    now = time + 1;
    return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
  };
  signPass.mockImplementationOnce(delaySigner);
  const initialPass = await preflight.recordQualification(initial);
  expect(initialPass).toMatchObject({ status: 'PASS' });
  if (initialPass.status !== 'PASS') throw new Error(initialPass.code);
  const initialPassDigest = initialPass.evidenceDigest;
  now = time;
  const late = compose(false, lateDirectory);
  late.signPass.mockImplementationOnce(delaySigner);
  expect(await late.preflight.recordQualification(initial)).toMatchObject({ status: 'PASS', evidenceDigest: initialPassDigest });
  now = time;
  const rawSnapshot = async (fixture: Fixture) => {
    const folder = await fixture.provider.folder(fixture.setup.raw.id);
    const files = await fixture.provider.files(folder.id);
    const originals = await Promise.all(files.map(async file => ({
      ...file, sha256: hash(await fixture.provider.read(file.id, file.size)),
    })));
    return { folder, originals };
  };
  const rawBefore = await Promise.all(fixtures.map(rawSnapshot));
  const completion = new Map<number, Pick<RoutedReadyPreflight['packages'][number], 'editor' | 'producer' | 'preparationStartedAt'>>();
  const stopped = scenario === 'moved preparation lane' || scenario === 'editor rejects';
  const useOperator = scenario === 'fresh' || stopped;
  if (useOperator) now = time + 75;
  async function prepareFixture(fixture: Fixture, index: number) {
    const { setup, producer: { storage } } = fixture;
    const folders = vi.spyOn(storage, 'folder');
    const readOriginal = vi.spyOn(storage, 'readOriginal');
    const createReady = vi.spyOn(storage, 'createReadyFile');
    let prepared: Awaited<ReturnType<Fixture['prepare']>>;
    try {
      if (useOperator) {
        const created: string[] = [];
        const signAction = (kind: string, role: keyof RoutedTrust) => async (subject: unknown) =>
          receipt(kind, subject, role, now + 30_000, 1, now);
        const journalDirectory = await mkdtemp(join(journalRoot, 'producer-'));
        const subject = { ...binding(initial.jobs[index]), scope, initialPassDigest };
        const signProducer = vi.fn(async (subject: unknown) => {
          expect(created.at(-1)).toBe('READY');
          return signAction('preparedProducer', 'producer')(subject);
        });
        const operator: Parameters<typeof createRoutedPreparationStage>[0] = {
          admission: initial.jobs[index], scope, host, directory: journalDirectory,
          preparationGrant: receipt('preparationExecution', subject, 'owner', now + 30_000, 2, now),
          transport: preparationTransport(fixture, created, scenario === 'moved preparation lane' ? () => {
            fault = { path: '/v1.0/drives/' + setup.destination.drive + '/items/' + setup.ready.parent,
              change: value => ({ ...(value as object), parentReference: {
                id: 'other-company', driveId: setup.destination.drive,
              } }) };
          } : undefined),
          requestDecision: async candidate => {
            const decision = await fixture.producer.review(candidate);
            return scenario === 'editor rejects' ? { ...decision, action: 'reject' } : decision;
          },
          signEditor: signAction('preparedEditor', 'editor'),
          signProducer,
          signJournal: async record => {
            const payload = JSON.stringify(record);
            return { payload, signature: sign(null, Buffer.from(payload), pairs.get('producer')!.privateKey).toString('base64') };
          },
          producerKey: keys.producer,
        };
        if (index === 0 && !stopped) {
          await expect(createRoutedPreparationStage({ ...operator, scope: 'f'.repeat(64) })())
            .rejects.toThrow('ROUTED_INITIAL_PASS_REQUIRED');
          await expect(createRoutedPreparationStage({ ...operator,
            preparationGrant: receipt('preparationExecution', { ...subject, initialPassDigest: 'f'.repeat(64) },
              'owner', now + 30_000, 2, now),
          })()).rejects.toThrow('ROUTED_RECEIPT_BINDING_INVALID');
          await expect(createRoutedPreparationStage({ ...operator,
            preparationGrant: receipt('preparationExecution', subject, 'owner', now, 2, now - 1),
          })()).rejects.toThrow('ROUTED_AUTHORITY_STALE');
          await expect(createRoutedPreparationStage({ ...operator, preparationGrant: initial.approval })())
            .rejects.toThrow('ROUTED_SIGNATURE_INVALID');
          expect(created).toEqual([]);
        }
        if (stopped) {
          const run = createRoutedPreparationStage(operator);
          await expect(run()).rejects.toThrow(scenario === 'editor rejects' ? 'rejected' : 'rejected content upload');
          expect(created).toEqual([]);
          expect(fixture.readyBytes.size).toBe(0);
          expect(signProducer).not.toHaveBeenCalled();
          if (scenario === 'moved preparation lane') expect(fault).toBeDefined();
          if (scenario === 'editor rejects') {
            expect(await readStagingReadyRow(host.db, subject.key)).toMatchObject({ state: 'rejected' });
            expect((await readdir(journalDirectory)).some(file => file.endsWith('.journal'))).toBe(false);
          }
          return;
        }
        const result = await createRoutedPreparationStage(operator)();
        const entries = await readdir(journalDirectory);
        expect(entries).toHaveLength(1);
        const journal = JSON.parse(await readFile(join(journalDirectory, entries[0]), 'utf8'));
        expect(verify(null, Buffer.from(journal.payload), keys.producer, Buffer.from(journal.signature, 'base64'))).toBe(true);
        expect(JSON.parse(journal.payload)).toMatchObject({ checkpoint: result.evidence.checkpoint, proof: result.evidence.editor });
        prepared = result;
        journals.set(subject.key, { directory: journalDirectory, setup });
        completion.set(index, result.evidence);
        expect(created).toHaveLength(5);
        expect(created.at(-1)).toBe('READY');
        expect(createReady).not.toHaveBeenCalled();
      } else {
        prepared = await fixture.prepare();
        expect(folders.mock.calls).toContainEqual([setup, setup.raw.id]);
        expect(folders.mock.calls).toContainEqual([setup, setup.ready.id]);
        for (const [approved, id] of folders.mock.calls) {
          expect(approved).toEqual(setup);
          expect([setup.raw.id, setup.ready.id]).toContain(id);
        }
        for (const source of setup.originals) {
          expect(readOriginal.mock.calls).toContainEqual([setup, source.id, source.size]);
        }
        expect(createReady.mock.calls).toHaveLength(5);
        for (const [approved] of createReady.mock.calls) expect(approved).toEqual(setup);
      }
      expect(prepared.readyFolderId).toBe(setup.ready.id);
    } finally {
      folders.mockRestore();
      readOriginal.mockRestore();
      createReady.mockRestore();
    }
    const checkpoint = (await host.journal(prepared.key))!;
    const { contractDigest } = JSON.parse(checkpoint.manifest);
    const ctaDigest = hash(JSON.stringify(['Shop', 'See the range.', 'https://example.com/range', 'Browse', 'featured', 'Visit the shop.']));
    const subject = { ...binding(qualification.jobs[index]), manifestDigest: prepared.manifestDigest, contractDigest,
      rowDigest: prepared.rowDigest, ctaDigest };
    const editor = receipt('editor', { ...binding(qualification.jobs[index]), human: true, decision: checkpoint.decision });
    const producer = receipt('producer', { ...subject, checkpointDigest: digest(checkpoint), editorDigest: hash(editor.payload) });
    const folder = await fixture.provider.folder(fixture.setup.ready.id);
    const rawFolder = await fixture.provider.folder(fixture.setup.raw.id);
    const artifacts = await Promise.all((await fixture.provider.files(folder.id)).map(async ({ id, name, parent, etag, size }) =>
      ({ id, name, parent, etag, size, sha256: hash(await fixture.provider.read(id, size)) })));
    return { evidence: { ...subject, checkpoint, editor, producer, inventory: { rawFolder, folder, artifacts } }, subject };
  }
  if (stopped) {
    try { await prepareFixture(fixtures[0], 0); }
    finally { fault = undefined; now = time; }
    return;
  }
  const packages = await Promise.all(fixtures.map(async (fixture, index) => {
    const prepared = await prepareFixture(fixture, index);
    if (!prepared) throw new Error('Expected a prepared fixture');
    return prepared;
  }));
  const signReady = (observed: RoutedReadyPreflight['packages']) => ({
    qualification, packages: observed,
    approval: receipt('ready', { qualificationDigest: hash(qualification.approval.payload),
      packages: packages.map(item => item.subject), inventories: observed.map(item => item.inventory) }),
  });
  ready = signReady([packages[0].evidence, packages[1].evidence]);
  expect(await preflight.preflight(ready)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  const selected = qualification.jobs[1];
  const selectedKey = binding(selected).key;
  const peer = qualification.jobs[0];
  for (const id of [ready.packages[0].inventory.artifacts[0].id, peer.namespace.rootId,
    peer.namespace.companyId, peer.setup.destination.archiveParent]) {
    const changed = structuredClone(ready.packages);
    changed[1].inventory.artifacts[0].id = id;
    const signed = signReady(changed);
    graph.mockClear();
    expect(await preflight.preflight(signed)).toMatchObject({ status: 'BLOCKED', code: 'ROUTED_READY_IDENTITY_COLLISION' });
    expect(await preflight.recheckSingleton(signed, selectedKey)).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_READY_IDENTITY_COLLISION',
    });
    expect(graph).not.toHaveBeenCalled();
  }
  const graphPath = '/v1.0/drives/' + selected.setup.destination.drive + '/items/';
  const artifact = ready.packages[1].inventory.artifacts[0];
  type ListedItem = { id: string; eTag: string };
  const replaceListing = (change: (records: ListedItem[]) => unknown) => (value: unknown) =>
    ({ ...(value as object), value: change((value as { value: ListedItem[] }).value) });
  const changedArtifactRevision = 'new-authorized-artifact-revision';
  const itemPath = graphPath + selected.setup.ready.id;
  const revisionFault = (id: string, eTag: string): GraphFault => ({ path: '', change: value => {
    const record = value as { id?: string; value?: ListedItem[] };
    if (Array.isArray(record.value)) return replaceListing(items => items.map(item =>
      item.id === id ? { ...item, eTag } : item))(value);
    return record.id === id ? { ...record, eTag } : value;
  } });
  const revisionChange = revisionFault(artifact.id, changedArtifactRevision);
  const cases: GraphFault[] = [
    revisionChange,
    revisionFault(selected.setup.ready.id, 'unexpected-folder-revision'),
    revisionFault(selected.setup.raw.id, 'unexpected-raw-revision'),
    { path: graphPath + artifact.id, change: value => ({ ...(value as object),
      parentReference: { id: selected.setup.raw.id, driveId: selected.setup.destination.drive } }) },
    { path: itemPath + '/children', change: replaceListing(items => [...items.slice(0, -1), items[0]]) },
    { path: itemPath + '/children', change: replaceListing(items => items.map(item =>
      item.id === artifact.id ? { ...item, name: artifact.name.toLowerCase() === artifact.name ?
        artifact.name.toUpperCase() : artifact.name.toLowerCase() } : item)) },
    { path: itemPath + '/children', change: replaceListing(items => items.map(item =>
      item.id === artifact.id ? { ...item, id: 'replacement-id' } : item)) },
    { path: graphPath + artifact.id + '/content', change: value => (value as Uint8Array).map((byte, i) => i ? byte : byte ^ 1) },
    { path: itemPath + '/children', change: replaceListing(items => items.filter(item => item.id !== artifact.id)) },
    { path: itemPath + '/children', change: replaceListing(items => [...items, { ...items[0], id: 'extra-artifact' }]) },
    { path: graphPath + selected.setup.destination.archiveParent + '/children',
      change: replaceListing(() => [{ id: 'case-alias-archive', name: selected.setup.job.toUpperCase(),
        eTag: 'conflicting-revision', folder: {}, parentReference: {
          id: selected.setup.destination.archiveParent, driveId: selected.setup.destination.drive,
        } }]) },
  ];
  for (const changedObservation of cases) {
    fault = changedObservation;
    try {
      expect(await preflight.preflight(ready)).toMatchObject({ status: 'BLOCKED' });
      expect(await preflight.recheckSingleton(ready, selectedKey)).toMatchObject({ status: 'BLOCKED' });
    } finally { fault = undefined; }
  }
  // A stable provider revision change is admitted only through a fresh reviewer receipt.
  const revised = structuredClone(ready.packages);
  revised[1].inventory.artifacts[0].etag = changedArtifactRevision;
  const refreshed = signReady(revised);
  fault = revisionChange;
  try {
    expect(await preflight.preflight(refreshed)).toMatchObject({ status: 'PASS' });
    expect(await preflight.recheckSingleton(refreshed, selectedKey)).toMatchObject({ status: 'PASS' });
  } finally { fault = undefined; }
  const changed = structuredClone(ready);
  changed.packages[1].manifestDigest = 'f'.repeat(64);
  expect(await preflight.preflight(changed)).toMatchObject({ status: 'BLOCKED' });
  changed.packages[1] = { ...ready.packages[1], producer: ready.packages[0].producer };
  expect(await preflight.preflight(changed)).toMatchObject({ status: 'BLOCKED' });
  const readyMarker = fixtures[1].readyBytes.get('READY')!;
  fixtures[1].readyBytes.delete('READY');
  expect(await preflight.preflight(ready)).toMatchObject({ status: 'BLOCKED' });
  fixtures[1].readyBytes.set('READY', readyMarker);
  if (scenario !== 'fresh') {
    fixtures[1].setCheckpoint(null);
    expect(await preflight.preflight(ready)).toMatchObject({ status: 'BLOCKED' });
    fixtures[1].setCheckpoint(ready.packages[1].checkpoint);
  }
  now = time + 100;
  function readyFor(renewed: RoutedQualification): RoutedReadyPreflight {
    return {
      ...ready, qualification: renewed, approval: receipt('ready', {
        qualificationDigest: hash(renewed.approval.payload), packages: packages.map(item => item.subject),
        inventories: ready.packages.map(item => item.inventory),
      }, 'reviewer', time + 30_000, 2, now),
    };
  }
  const renewed = timedQualification();
  const unbound = readyFor(renewed);
  function bindPreparation(digest = initialPassDigest, preparationStartedAt = time + 1, editorAt = time + 1, producerAt = time + 50) {
    const boundPackages = packages.map(({ evidence, subject }, i) => {
      const preparation = { initialPassDigest: digest, preparationStartedAt };
      const editor = receipt('preparedEditor', {
        ...binding(renewed.jobs[i]), ...preparation, human: true, decision: evidence.checkpoint.decision,
      }, 'editor', time + 30_000, 1, editorAt);
      const producer = receipt('preparedProducer', {
        ...subject, ...preparation, checkpointDigest: hash(canonicalJson(evidence.checkpoint)), editorDigest: hash(editor.payload),
      }, 'producer', time + 30_000, 1, producerAt + i * 25);
      return { ...evidence, preparationStartedAt, editor, producer };
    }) as unknown as RoutedReadyPreflight['packages'];
    return { ...unbound, packages: boundPackages };
  }
  const durableReady = scenario === 'fresh' ? {
    ...unbound, packages: [
      { ...unbound.packages[0], ...completion.get(0)! },
      { ...unbound.packages[1], ...completion.get(1)! },
    ] as const,
  } : bindPreparation();
  if (scenario === 'fresh') {
    const { directory } = journals.get(selectedKey)!;
    const path = join(directory, (await readdir(directory))[0]);
    await rename(path, path + '.saved');
    try {
      expect(await preflight.recordReady(durableReady)).toMatchObject({ status: 'BLOCKED' });
      const signed = JSON.parse(await readFile(path + '.saved', 'utf8'));
      await writeFile(path, JSON.stringify({ ...signed, payload: signed.payload + ' ' }), { mode: 0o600 });
      expect(await preflight.recordReady(durableReady)).toMatchObject({ status: 'BLOCKED' });
    } finally { await rename(path + '.saved', path); }
  }
  const earlyReady = { ...readyFor(timedQualification(time + 60)), packages: durableReady.packages };
  expect(await preflight.recordReady(earlyReady)).toMatchObject({
    status: 'BLOCKED', code: 'ROUTED_READY_OBSERVATION_BEFORE_COMPLETION',
  });
  for (const invalid of [unbound, bindPreparation('a'.repeat(64)), bindPreparation(initialPassDigest, time),
    bindPreparation(initialPassDigest, time + 1, time), bindPreparation(initialPassDigest, time + 1, time + 1, time),
    { ...durableReady, qualification: timedQualification(time) }]) {
    expect(await preflight.recordReady(invalid)).toMatchObject({ status: 'BLOCKED' });
  }
  await withPassStore(async empty => {
    const missing = compose(false, empty);
    expect(await missing.preflight.recordReady(durableReady)).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_INITIAL_PASS_REQUIRED',
    });
    expect(missing.signPass).not.toHaveBeenCalled();
  });
  const saved = fixtures[1].readyBytes.get('READY')!;
  fixtures[1].readyBytes.delete('READY');
  expect(await preflight.recordReady(durableReady)).toMatchObject({ status: 'BLOCKED' });
  expect((await readdir(directory)).sort()).toEqual([`${scope}.initialPass.json`, `${scope}.initialPass.json.accepted`]);
  fixtures[1].readyBytes.set('READY', saved);
  const selectedRow = (await readStagingReadyRow(fixtures[0].db, selectedKey))!;
  const updateRow = (key: string, evidence: string) => fixtures[0].db.prepare(
    'UPDATE local_article_journeys SET evidence = ? WHERE job_key = ?').bind(evidence, key).run();
  late.signPass.mockImplementationOnce(async payload => {
    await updateRow(selectedKey, '{}');
    return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
  });
  try {
    expect(await late.preflight.recordReady(durableReady)).toMatchObject({ status: 'BLOCKED' });
    expect((await readdir(lateDirectory)).sort()).toEqual([`${scope}.finalPass.json`,
      `${scope}.initialPass.json`, `${scope}.initialPass.json.accepted`]);
  } finally { await updateRow(selectedKey, selectedRow.evidence); }
  expect(await late.preflight.recordReady(durableReady)).toMatchObject({ status: 'BLOCKED', code: 'ROUTED_PASS_UNSETTLED' });
  await withPassStore(async fresh => {
    for (const suffix of ['', '.accepted']) {
      const name = `${scope}.initialPass.json${suffix}`;
      await writeFile(join(fresh, name), await readFile(join(directory, name)), { mode: 0o600 });
    }
    let armed = false;
    const oldSignature = compose(false, fresh, undefined, async () => {
      if (armed) withdrawn = initialPassDigest;
    });
    oldSignature.signPass.mockImplementationOnce(async payload => {
      armed = true;
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    try {
      expect(await oldSignature.preflight.recordReady(durableReady))
        .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
      expect(await readdir(fresh)).not.toContain(`${scope}.finalPass.json.accepted`);
      expect(await readStagingReadyRow(fixtures[0].db, selectedKey)).toEqual(selectedRow);
    } finally { withdrawn = ''; }
  });
  const accepted = await preflight.recordReady(durableReady);
  expect(accepted).toMatchObject({ status: 'PASS' });
  if (accepted.status !== 'PASS') throw new Error(accepted.code);
  const finalPassDigest = accepted.evidenceDigest;
  const finalSealFile = join(directory, `${scope}.finalPass.json.accepted`);
  const finalSeal = await readFile(finalSealFile, 'utf8');
  const finalFile = join(directory, `${scope}.finalPass.json`);
  const finalEnvelope = await readFile(finalFile, 'utf8');
  const earlyEnvelope = JSON.parse(finalEnvelope);
  earlyEnvelope.evidence = JSON.stringify({ ...JSON.parse(earlyEnvelope.evidence), input: earlyReady });
  earlyEnvelope.approvalDigest = hash(earlyReady.approval.payload);
  const earlyClaims = JSON.parse(earlyEnvelope.receipt.payload);
  earlyClaims.subject.approvalDigest = earlyEnvelope.approvalDigest;
  earlyClaims.subject.inputDigest = hash(earlyEnvelope.evidence);
  const signedEarly = canonicalJson(earlyClaims);
  earlyEnvelope.receipt = { payload: signedEarly,
    signature: sign(null, Buffer.from(signedEarly), pairs.get('reviewer')!.privateKey).toString('base64') };
  const earlySealClaims = JSON.parse(JSON.parse(finalSeal).payload);
  earlySealClaims.subject.pendingRecordDigest = digest(earlyEnvelope);
  const earlySeal = canonicalJson(earlySealClaims);
  try {
    await writeFile(finalFile, canonicalJson(earlyEnvelope));
    await writeFile(finalSealFile, canonicalJson({ payload: earlySeal,
      signature: sign(null, Buffer.from(earlySeal), acceptanceKeys.privateKey).toString('base64') }));
    expect(await compose(false, directory).preflight.recordReady(earlyReady)).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_READY_OBSERVATION_BEFORE_COMPLETION',
    });
  } finally {
    await writeFile(finalFile, finalEnvelope);
    await writeFile(finalSealFile, finalSeal);
  }
  const finalClaims = JSON.parse(JSON.parse(finalSeal).payload);
  expect(finalClaims.subject.precedingAcceptance).toBe(initialPassDigest);
  finalClaims.subject.precedingAcceptance = '0'.repeat(64);
  const wrongPredecessor = canonicalJson(finalClaims);
  await writeFile(finalSealFile, canonicalJson({
    payload: wrongPredecessor,
    signature: sign(null, Buffer.from(wrongPredecessor), acceptanceKeys.privateKey).toString('base64'),
  }));
  try {
    expect(await compose(false, directory).preflight.recordReady(durableReady))
      .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_RECEIPT_BINDING_INVALID' });
  } finally {
    await writeFile(finalSealFile, finalSeal);
  }
  now = time;

  const first = fixtures[0];
  const channel: NonNullable<Parameters<typeof harness>[2]>['channel'] = [];
  const drafts: NonNullable<Parameters<typeof harness>[2]>['drafts'] = new Map();
  async function handoffFixture(index: number, renewal: RoutedSingletonRenewal) {
    const fixture = fixtures[index];
    const evidence = durableReady.packages[index];
    const manifest = JSON.parse(evidence.checkpoint.manifest) as Manifest;
    const teamsCredentialReference = 'fixture-teams-credential-ref';
    const entry: Entry = { setup: renewal.job.setup, manifestDigest: evidence.manifestDigest,
      rowDigest: evidence.rowDigest, ctaDigest: evidence.ctaDigest, teamsCredentialReference };
    const canonical = new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name)!);
    const image = 'name' in manifest.featured ? { ...manifest.featured, bytes: fixture.readyBytes.get(manifest.featured.name)! } : undefined;
    const webhookSha256 = hash(fixtureWebhook);
    const inputs = { canonical, image, webhookSha256 };
    const routeSite = renewal.job.route.decision.site;
    const branch = index === 1 ? scenario : 'fresh';
    const identities = { postId: 101 + index, attachmentId: 201 + index, messageId: 'sent-message-' + index };
    const wp = harness(entry, inputs, { routeSite, identities, channel, drafts, wrongDraftCategory: branch === 'wrong category',
      loseTeamsResponse: branch === 'uncertain Teams' });
    const readOnlyWp = createDispatchWordPressTeams(entry, inputs, wp.transport, async () => {
      throw new Error('Diagnostic may not mutate');
    }, routeSite);
    const read = graphTransport(fixture).request;
    const move = vi.spyOn(fixture.provider, 'move');
    const host = compose(false, directory).host;
    const execute = createRoutedEditorialHandoff({ ...host, directory,
      wordpress: job => ({ async inspectDraft(expected) {
        const observed = await readOnlyWp.inspectRoute!();
        const empty = await host.wordpress(job).inspectDraft(expected);
        return { ...empty, matches: observed.matches.map(match => ({ ...match,
          title: expected.title, excerpt: expected.excerpt, content: expected.content, focusKeyword: expected.focusKeyword,
          description: expected.description, categoryVerified: match.categoryIds[0] === expected.categoryIds[0],
        })) };
      } }),
      dispatchWordPressTeams: () => wp.transport,
      dispatchGraph: () => ({
        transferOrigins: [...renewal.job.namespace.downloadOrigins],
        async graph(url, opts) {
          if (opts.method === 'PATCH') {
            const folder = await fixture.provider.folder(fixture.setup.ready.id);
            expect(new Headers(opts.headers).get('If-Match')).toBe(folder.etag);
            const parent = JSON.parse(String(opts.body)).parentReference.id;
            await fixture.provider.move(folder, parent);
          }
          if (url.endsWith('/content')) return new Response(null, { status: 302,
            headers: { location: renewal.job.namespace.downloadOrigins[0] + new URL(url).pathname } });
          return read(url, { method: 'GET' });
        },
        async transfer(url) { return read('https://graph.microsoft.com' + new URL(url).pathname, { method: 'GET' }); },
      }),
    });
    const attempt: Attempt = { id: 'routed-attempt-' + index, operator: 'operator', sourceSha: fixture.setup.sourceSha,
      approvalDigest: hash(JSON.stringify([entry])), keys: [binding(renewal.job).key], validFrom: now, expiresAt: now + 10_000,
      effects: ['draft', 'media', 'promotion', 'teams', 'archive'] };
    const issue = (kind: string, subject: unknown, role: keyof RoutedTrust) => receipt(kind, subject, role, now + 10_000, 2, now);
    let continuation: Parameters<typeof execute>[0]['continuation'];
    if (branch === 'continuation') {
      const approval = JSON.stringify([entry]);
      const original = { ...attempt, id: 'wordpress-only-attempt', effects: ['draft', 'media'] as Attempt['effects'] };
      const completed = await dispatchReadyPair(approval, original, {
        db: fixture.db, databaseId: fixture.setup.databaseId, sourceSha: fixture.setup.sourceSha, now: () => now,
        routing: fixture.routing, assertRouteOwner: async () => {},
        verifyAuthority: async () => {},
        producer: async () => fixture.getCheckpoint(),
        bind: async (_entry, guard) => ({ ...fixture.provider, ...createDispatchWordPressTeams(entry, inputs, wp.transport, guard, routeSite) }),
      });
      expect(completed).toMatchObject([{ status: 'fulfilled', value: { outcome: 'wordpress_ready' } }]);
      expect(wp.writes()).toBe(3);
      const snapshot = await readDispatchRecoverySnapshot(fixture.db, attempt.keys[0]);
      const snapshotDigest = dispatchRecoverySnapshotDigest(snapshot);
      const postId = snapshot.job!.wp_post_id!;
      const attachmentId = snapshot.job!.wp_attachment_id;
      attempt.effects = ['promotion', 'teams', 'archive'];
      continuation = { snapshotDigest, postId, attachmentId, receipt: issue('handoffContinuation', {
        scope, key: attempt.keys[0], manifestDigest: entry.manifestDigest, attemptId: attempt.id,
        checkpointDigest: snapshotDigest, postId, attachmentId, remainingEffects: attempt.effects,
        previousOwnerStopped: true, wordpressOperationsSettled: true,
      }, 'reviewer') };
    }
    const execution = issue('handoffExecution', { scope, finalAcceptedIdentity: finalPassDigest,
      observationDigest: hash(renewal.job.observationReceipt.payload), peerDigest: hash(renewal.peerReceipt.payload),
      route: renewal.job.route.decisionDigest, namespace: digest(renewal.job.namespace), attempt, webhookSha256, continuation: continuation ? hash(continuation.receipt.payload) : null }, 'owner');
    const request = { renewal, attempt, execution, teamsCredentialReference, webhookSha256, continuation };
    const effect = async (subject: { executionDigest: string; effect: Attempt['effects'][number] }) => issue('handoffEffect', subject, 'reviewer');
    const folder = await fixture.provider.folder(fixture.setup.ready.id);
    try {
      await expect(execute({ ...request, execution: renewal.peerReceipt }, effect)).rejects.toThrow(/ROUTED_/);
      if (branch === 'wrong effect grant') {
        const result = await execute(request, subject => effect({ ...subject, effect: 'archive' }));
        expect(result).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({
          message: expect.stringMatching(/ROUTED_RECEIPT_BINDING_INVALID|admission failed/),
        }) }]);
        expect(wp.writes()).toBe(0);
        expect(move).not.toHaveBeenCalled();
        return;
      }
      let draftAdmissionChecks = 0;
      const result = await execute(request, async subject => {
        const atDraftWrite = subject.effect === 'draft' && ++draftAdmissionChecks === 2;
        const grant = await effect(subject);
        if (branch === 'replaced artifact' && atDraftWrite ||
            branch === 'replaced artifact after draft' && subject.effect === 'media')
          replacementArtifact = { folderId: folder.id, name: manifest.article.name };
        if (branch === 'stale observation' && atDraftWrite) now = attempt.validFrom + 2_000;
        return grant;
      });
      if (branch === 'replaced artifact after draft') {
        expect(wp.writes()).toBe(1);
        expect(move).not.toHaveBeenCalled();
        expect(result).toMatchObject([{ status: 'rejected' }]);
        const checkpoint = await readDispatchRecoverySnapshot(fixture.db, attempt.keys[0]);
        expect(checkpoint.job).toMatchObject({ wp_post_id: identities.postId, media_status: 'needs_attention',
          wp_attachment_id: null });
        return;
      }
      if (branch === 'replaced artifact' || branch === 'stale observation') {
        expect(wp.writes()).toBe(0);
        expect(result).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({
          message: 'WordPress operation admission failed; manual review required',
          cause: expect.objectContaining({
            message: branch === 'replaced artifact' ? 'GRAPH_INVENTORY_MISMATCH' : 'ROUTED_EXECUTION_STALE',
          }),
        }) }]);
        expect(move).not.toHaveBeenCalled();
        return;
      }
      if (branch === 'wrong category' || branch === 'uncertain Teams') {
        if (branch === 'wrong category') expect(result).toMatchObject([{ status: 'rejected', reason: expect.objectContaining({
          message: 'WordPress draft differs from the approved package; manual review required',
        }) }]);
        else expect(result).toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
        const expectedWrites = branch === 'wrong category' ? 1 : 5;
        expect(wp.writes()).toBe(expectedWrites);
        expect(move).not.toHaveBeenCalled();
        expect((await readdir(directory)).filter(name => name.endsWith('.lock'))).toHaveLength(1);
        await expect(execute(request, effect)).rejects.toThrow(/ROUTED_EXISTING_OR_UNCERTAIN_DRAFT/);
        expect(wp.writes()).toBe(expectedWrites);
        return;
      }
      if (result[0]?.status === 'rejected') throw result[0].reason;
      expect(result).toMatchObject([{ status: 'fulfilled', value: { outcome: 'archived' } }]);
      expect(wp.writes()).toBe(5);
      expect((await readdir(directory)).filter(name => name.endsWith('.lock'))).toEqual([]);
      expect(drafts!.get(providerKey(entry))).toEqual({ postId: identities.postId,
        category: renewal.job.route.decision.child.termId, attachmentId: identities.attachmentId });
      const card = channel!.find(message => message.id === identities.messageId);
      expect(JSON.stringify(card)).toContain('/wp-admin/post.php?post=' + identities.postId + '&action=edit');
      expect(channel).toHaveLength(index + 1);
      expect(move).toHaveBeenCalledExactlyOnceWith(folder, fixture.setup.destination.archiveParent);
      expect(await fixture.provider.folder(folder.id)).toMatchObject({ id: folder.id, parent: fixture.setup.destination.archiveParent });
      expect(await readStagingReadyRow(fixture.db, binding(renewal.job).key)).toMatchObject({ state: 'awaiting_editor' });
      const key = attempt.keys[0];
      const checkpoint = await readDispatchRecoverySnapshot(fixture.db, key);
      await expect(execute(request, effect)).rejects.toThrow(/ROUTED_/);
      expect(await readDispatchRecoverySnapshot(fixture.db, key)).toEqual(checkpoint);
      expect(wp.writes()).toBe(5);
      expect(move).toHaveBeenCalledTimes(1);
    } finally { move.mockRestore(); replacementArtifact = undefined; }
  }

  now = accepted.acceptedAt + 1;
  const firstSelected = timedJob(peer);
  const firstPeer = await readStagingReadyRow(first.db, binding(selected).key);
  const peerReady = { state: 'ready' } as const;
  await handoffFixture(0, { scope, job: firstSelected, peer: peerReady,
    peerReceipt: receipt('peerDisposition', { scope, finalPassDigest, key: binding(selected).key,
      manifestDigest: ready.packages[1].manifestDigest, folderId: selected.setup.ready.id,
      parent: selected.setup.ready.parent, rowDigest: digest(firstPeer), disposition: peerReady },
    'reviewer', now + 30_000, 1, now) });
  expect(await Promise.all(fixtures.map(rawSnapshot))).toEqual(rawBefore);
  expect(await preflight.preflight(ready)).toMatchObject({ status: 'BLOCKED' });
  graph.mockClear();
  expect(await preflight.recheckSingleton(ready, binding(qualification.jobs[1]).key)).toMatchObject({ status: 'PASS' });
  expect(graph).toHaveBeenCalledTimes(1);
  const secondKey = binding(qualification.jobs[1]).key;
  expect(await compose(true).preflight.recheckSingleton(ready, secondKey)).toMatchObject({ status: 'BLOCKED' });

  // Ordinary supersession keeps an already-pinned selected route eligible.
  await fixtures[1].supersede();
  // The recorded pair observations and original current setup receipts have expired.
  now = time + 120_000;
  try {
    const job = scenario === 'stale observation' ? timedJob(selected, now - 59_000) : timedJob(selected);
    for (const kind of ['setup', 'policyApproval', 'policyActivation'] as const) {
      const subject = JSON.parse(job.receipts[kind].payload).subject;
      if (kind === 'policyActivation') subject.approvalDigest = hash(job.receipts.policyApproval.payload);
      job.receipts[kind] = receipt(kind, subject, roles[kind], now + 30_000, 2, now);
    }
    const row = await readStagingReadyRow(first.db, binding(peer).key);
    const disposition = { state: 'archived', terminalReadbackDigest: 'e'.repeat(64) } as const;
    const renewal: RoutedSingletonRenewal = {
      scope, job, peer: disposition,
      peerReceipt: receipt('peerDisposition', { scope, finalPassDigest, key: binding(peer).key,
        manifestDigest: ready.packages[0].manifestDigest, folderId: peer.setup.ready.id,
        parent: peer.setup.destination.archiveParent, rowDigest: digest(row), disposition },
      'reviewer', now + 30_000, 1, now),
    };
    const restarted = compose(false, directory);
    const initialEffects = fixtures.map(fixture => fixture.effects());
    expect(await restarted.preflight.renewSingleton(renewal)).toMatchObject({ status: 'PASS', kind: 'freshRenewal', writes: 'WRITES_DISABLED' });
    expect(restarted.graph.mock.calls.map(([job]) => job.setup.company)).toEqual([selected.setup.company]);
    expect(restarted.signPass).not.toHaveBeenCalled();
    expect(await restarted.preflight.renewSingleton({ ...renewal, peer: { state: 'ready' } }))
      .toMatchObject({ status: 'BLOCKED' });
    expect(await restarted.preflight.renewSingleton({ ...renewal, peerReceipt: ready.approval }))
      .toMatchObject({ status: 'BLOCKED' });
    const changedJob = structuredClone(job);
    changedJob.namespace.downloadOrigins = ['https://other-approved-transfer.test'];
    changedJob.receipts.setup = receipt('setup', binding(changedJob), 'owner', now + 30_000, 2, now);
    expect(await restarted.preflight.renewSingleton({ ...renewal, job: timedJob(changedJob) }))
      .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_SELECTED_SUBJECT_CHANGED' });
    let peerChecks = 0;
    const peerProof = hash(renewal.peerReceipt.payload);
    for (const changed of [row!, selectedRow]) {
      peerChecks = 0;
      const lateCurrent = compose(false, directory, async proof => {
        if (proof === peerProof && ++peerChecks === 2) await updateRow(changed.job_key, '{}');
      });
      try { expect(await lateCurrent.preflight.renewSingleton(renewal)).toMatchObject({ status: 'BLOCKED' }); }
      finally { await updateRow(changed.job_key, changed.evidence); }
    }
    for (const proof of [finalPassDigest, hash(job.observationReceipt.payload), peerProof,
      hash(job.receipts.setup.payload), hash(job.receipts.policyApproval.payload)]) {
      let journalReads = 0;
      const lateJournal = compose(false, directory, undefined, async () => {
        if (++journalReads === 3) withdrawn = proof;
      });
      try {
        expect(await lateJournal.preflight.renewSingleton(renewal))
          .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
        expect(journalReads).toBe(3);
        expect(await readStagingReadyRow(fixtures[0].db, selectedKey)).toEqual(selectedRow);
      } finally { withdrawn = ''; }
    }
    peerChecks = 0;
    const lateWithdrawal = compose(false, directory, async proof => {
      if (proof === peerProof && ++peerChecks === 2) withdrawn = initialPassDigest;
    });
    expect(await lateWithdrawal.preflight.renewSingleton(renewal)).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN',
    });
    withdrawn = '';
    expect(await restarted.preflight.recordReady(durableReady)).toMatchObject({ status: 'PASS', evidenceDigest: finalPassDigest });
    fault = revisionChange;
    expect(await restarted.preflight.renewSingleton(renewal)).toMatchObject({ status: 'BLOCKED' });
    fault = { path: '', change: value => { withdrawn = finalPassDigest; return value; } };
    expect(await restarted.preflight.renewSingleton(renewal)).toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
    expect(fixtures.map(fixture => fixture.effects())).toEqual(initialEffects);
    expect(() => restarted.preflight.execute()).toThrow('ROUTED_PROVIDER_WRITES_DISABLED');
    fault = undefined;
    withdrawn = '';
    await handoffFixture(1, renewal);
    if (scenario === 'fresh') {
      expect(new Set([...drafts!.values()].map(draft => draft.category)).size).toBe(2);
      expect(new Set(channel!.map(message => message.id)).size).toBe(2);
    }
    expect(await Promise.all(fixtures.map(rawSnapshot))).toEqual(rawBefore);
  } finally { now = time; fault = undefined; withdrawn = ''; }
}

it('rejects campaign routes without the separate source authority key', async () => {
  const job = structuredClone(qualification.jobs[0]);
  job.route.decision.campaignId = 'fixture-campaign';
  job.route.decisionDigest = digest(job.route.decision);
  job.route.decisionId = digest([job.setup.company, job.setup.job, job.route.decisionDigest]);
  job.receipts.setup = receipt('setup', binding(job));
  job.receipts.campaign = receipt('campaign', { ...binding(job), campaignId: 'fixture-campaign' }, 'owner');
  await expect(compose().authority.admit(job)).rejects.toThrow('ROUTED_SIGNATURE_INVALID');
  delete job.receipts.campaign;
  await expect(compose().authority.admit(job)).rejects.toThrow('ROUTED_RECEIPT_INVALID');
});

it('authenticates a separate historical read receipt without entering any provider transport', async () => {
  const { preflight, graph } = compose();
  const subject = { key: binding(qualification.jobs[0]).key, qualificationDigest: 'a'.repeat(64),
    readyDigest: 'b'.repeat(64), terminalReadbackDigest: 'c'.repeat(64) };
  const accepted = receipt('historical', subject, 'reviewer');
  expect(await preflight.verifyHistorical(accepted, subject)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  expect(await preflight.verifyHistorical(accepted, { ...subject, key: binding(qualification.jobs[1]).key }))
    .toMatchObject({ status: 'BLOCKED' });
  expect(graph).not.toHaveBeenCalled();
});

it('cannot turn an A1 observation without provider time into durable qualification PASS', async () => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    expect(await preflight.recordQualification(qualification)).toMatchObject({ status: 'BLOCKED' });
    expect(signPass).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });
});

it('keeps PARTIAL visible and successful at the shell result boundary', () => {
  const record = { status: 'PARTIAL', stage: 'initial', jobs: [
    { key: 'package:company-a:job-a', state: 'qualified' },
    { key: 'package:company-b:job-b', state: 'held', reason: 'MISSING_MATCHING_RULE' },
  ] };
  const output = vi.fn();
  expect(reportSupervisedResult(record, output)).toBe(0);
  expect(JSON.parse(output.mock.calls[0][0])).toEqual(record);
  expect(reportSupervisedResult({ ...record, status: 'BLOCKED' }, output)).toBe(1);
});

it.each([
  ['legacy pair', 2], ['terminal replay', 2], ['wrong category', 2], ['uncertain Teams', 2],
  ['lost scanner exclusion', 2], ['lost staging containment', 2],
  ['single company', 1], ['three companies', 3], ['six companies', 6], ['repeated company', 3],
  ['independent failure', 3], ['same local job', 2], ['missing mapping', 2], ['invalid READY', 2], ['shared admission failure', 2],
  ['invalid content', 4], ['missing source', 2], ['discovery', 3], ['discovery waiver with featured CTA', 1],
] as const)('composes supervised owner approval for %s (%i jobs)', async (scenario, count) => {
  const previous = fixtures;
  await withPassStore(async directory => {
    const dbDirectory = await mkdtemp(join(directory, 'd1-'));
    const allocation = await openFreshRoutedDatabase(dbDirectory);
    try {
      fixtures = [];
      for (let index = 0; index < count; index++) {
        fixtures.push(await createPinnedRouteFixture({ slot: 'first', batchIndex: index, batchSize: scenario === 'discovery' ? 4 : count,
          repeatCompany: scenario === 'repeated company' || (scenario === 'discovery' && index === 2),
          localJob: scenario === 'same local job' || (scenario === 'discovery' && index < 2) ? 'advert-001' : undefined, db: allocation.db,
          discoveryMediaCount: scenario === 'discovery' ? ([0, 2] as const)[index] :
            scenario === 'discovery waiver with featured CTA' ? 0 : undefined,
          featuredCtaWithoutMedia: scenario === 'discovery waiver with featured CTA',
          invalidContent: scenario === 'invalid content' ? (['article', 'image'] as const)[index] : undefined }));
      }
      const first = fixtures[0];
      const last = fixtures.at(-1)!;
      const jobs = await Promise.all(fixtures.map(async ({ setup, intake }) => {
        const result = await intake.lookup(setup.company, setup.job);
        if (result.kind !== 'approved') throw new Error('Fixture intake missing');
        return { setup, namespace: graphNamespace(setup), intake: result.binding };
      }));
      if (scenario === 'invalid content') jobs[2].setup.inputs.cta!.lines = ['Invalid CTA'];
      const yaml = scenario === 'missing mapping' ? first.yamlSource.replace(
        /  - key: batch-rule-1\n    company: batch-company-1\n    categoryKey: batch-feature-1\n/, '') : first.yamlSource;
      const site = jobs[0].intake.destination;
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
        fixtures.find(fixture => keyOf(fixture.setup) === keyOf(identity))!;
      const channel: NonNullable<Parameters<typeof harness>[2]>['channel'] = [];
      const drafts: NonNullable<Parameters<typeof harness>[2]>['drafts'] = new Map();
      const providers = new Map<string, ReturnType<typeof harness>>();
      const created = new Map(jobs.map(({ setup }) => [keyOf(setup), [] as string[]]));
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
          if (gate?.phase === phase && !gate.triggered && keyOf(setups[0]) === keyOf(first.setup)) {
            gate.triggered = true;
            gate.entered();
            await gate.release;
          }
        },
        wordpress: job => ({ inspectDraft: async () => ({ site: job.route.decision.site, complete: true,
          observedAt: new Date(time).toISOString(), readId: 'fixture-read', readAuthority: 'fixture-reader', matches: [] }) }),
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
        fixtures.push(additional);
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
            const candidate = fixtures.find(({ setup }) =>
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
      for (const [index, fixture] of fixtures.entries()) {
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
      for (const [index, fixture] of fixtures.entries()) {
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
      fixtures = previous;
      await allocation.close();
    }
  });
}, 240_000);
