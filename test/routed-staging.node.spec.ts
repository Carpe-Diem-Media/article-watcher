import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { preparedArticleKey } from '../src/article-pipeline';
import { canonicalJson } from '../src/routing/canonical';
import { previewRoute } from '../src/routing/preview';
import type { ReadySetup } from '../src/trusted-ready';
import type { RoutedGraphNamespace } from '../src/staging-preflight';
import { createRoutedStagingAuthority, routedStagingReceiptDigest as digest, type RoutedTrust } from '../src/routed-staging-authority';
import { createRoutedStagingPreflight, type RoutedQualificationJob, type RoutedReadyPreflight } from '../src/routed-staging-preflight';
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
  observation: 'observer', qualification: 'reviewer', editor: 'editor', producer: 'producer', ready: 'reviewer',
};
const pairs = new Map(Object.values(roles).map(role => [role, generateKeyPairSync('ed25519')]));
const keys = Object.fromEntries([...pairs].map(([role, pair]) => [role, pair.publicKey])) as RoutedTrust;
function receipt(kind: string, subject: unknown, role = roles[kind], expiresAt = time + 30_000, version = 2) {
  const payload = canonicalJson({ kind: `article-watcher-routed-${kind}-v${version}`, sourceSha: fixtures[0].setup.sourceSha,
    databaseId: fixtures[0].setup.databaseId, issuedAt: time - 10, expiresAt, subject });
  return { payload, signature: sign(null, Buffer.from(payload), pairs.get(role)!.privateKey).toString('base64') };
}

function binding(job: Pick<RoutedQualificationJob, 'setup' | 'route' | 'namespace'>) {
  return { key: preparedArticleKey(job.setup.company, job.setup.job), setupDigest: digest(job.setup), routeDigest: digest(job.route),
    profile: 'sponsored', mode: 'route-aware-v2', namespaceDigest: digest(job.namespace) };
}

function graphNamespace(setup: ReadySetup): RoutedGraphNamespace {
  return { layout: 'company-first-v1', rootId: 'fixture-routed-root', companyId: 'fixture-company-folder-' + setup.company,
    lanes: { '00-raw-unedited': setup.raw.parent, '01-ready-for-wp': setup.ready.parent, '02-drafts-created': setup.destination.archiveParent },
    downloadOrigins: ['https://approved-transfer.test'] };
}

type GraphFault = { path: string; change(value: unknown): unknown };
let fault: GraphFault | undefined;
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
    const companyFolders = fixtures.map(({ setup: peer }) => folder(graphNamespace(peer).companyId, peer.company, root.id));
    const jobFolders = await Promise.all([setup.raw.id, setup.ready.id].map(async key => {
      const current = await provider.folder(key);
      return folder(current.id, current.name, current.parent, current.etag);
    }));
    const files = (await Promise.all(jobFolders.map(async ({ id: key }) => (await provider.files(key)).map(file =>
      ({ id: file.id, name: file.name, size: file.size, eTag: file.etag, file: {},
        parentReference: { id: key, driveId: d.drive } }))))).flat();
    if (path.endsWith('/children')) return respond({ value: [...laneFolders, ...companyFolders, ...jobFolders, ...files]
      .filter(item => item.parentReference.id === id) });
    const file = files.find(item => item.id === id);
    if (path.endsWith('/content') && file) {
      const bytes = await provider.read(file.id, file.size);
      const checked = path === fault?.path ? fault.change(bytes) : bytes;
      return checked instanceof Response ? checked : new Response(Uint8Array.from(checked as Uint8Array));
    }
    const item = [...laneFolders, ...companyFolders, ...jobFolders, ...files].find(item => item.id === id);
    if (item) return respond(item);
    throw new Error('Unexpected Graph fixture request ' + path);
  };
  return { tenant: d.tenant, request, download };
}

function compose(hidePin = false) {
  const [first] = fixtures;
  const authority = createRoutedStagingAuthority({ keys, sourceSha: first.setup.sourceSha, databaseId: first.setup.databaseId,
    now: () => now, isCurrent: async (_, proof) => proof !== withdrawn });
  const find = (company: string) => fixtures.find(fixture => fixture.setup.company === company)!;
  const graph = vi.fn((job: RoutedQualificationJob) => graphTransport(find(job.setup.company)));
  const db = hidePin ? {
    prepare(sql: string) {
      return first.db.prepare(sql.startsWith('SELECT route, manifest_digest') ? sql + ' AND 0 = 1' : sql);
    },
  } as D1Database : first.db;
  const preflight = createRoutedStagingPreflight({ authority, db, graph,
    wordpress: job => ({ inspectDraft: async () => ({ site: job.route.decision.site, complete: true,
      observedAt: new Date().toISOString(), readId: 'fixture-draft-read', readAuthority: 'fixture-draft-observation', matches: [],
    }) }),
    policies: job => find(job.setup.company).policies, intake: job => find(job.setup.company).intake,
    journal: async key => fixtures.find(fixture => preparedArticleKey(fixture.setup.company, fixture.setup.job) === key)?.getCheckpoint() ?? null,
  });
  return { authority, preflight, graph };
}

beforeAll(async () => {
  const first = await createPinnedRouteFixture({ slot: 'first' });
  const second = await createPinnedRouteFixture({ slot: 'second', db: first.db });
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
  qualification = { jobs, approval: receipt('qualification', jobs.map(job => ({
    ...binding(job), observationDigest: hash(job.observationReceipt.payload),
  }))) };
});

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
    job.receipts.setup = receipt('setup', binding(job), 'owner', time + 30_000, 1);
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
  ['shared folder', (job: RoutedQualificationJob) => { job.setup.ready.id = qualification.jobs[0].setup.ready.id; }],
  ['shared category', (job: RoutedQualificationJob) => { job.setup.destination.category = qualification.jobs[0].setup.destination.category; }],
] as const)('blocks common qualification on %s', async (_, change) => {
  const input = structuredClone(qualification);
  change(input.jobs[1]);
  expect(await compose().preflight.qualify(input)).toMatchObject({ status: 'BLOCKED' });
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
    append(namespace.rootId, setup.company),
    append(namespace.rootId, setup.company.toUpperCase()),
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
  job.receipts.setup = receipt('setup', binding(job));
  job.observationReceipt = receipt('observation', { ...binding(job), namespace: job.namespace, observation: job.observation });
  input.approval = receipt('qualification', input.jobs.map(item => ({
    ...binding(item), observationDigest: hash(item.observationReceipt.payload),
  })));
  const { preflight, graph } = compose();
  expect(await preflight.qualify(input)).toMatchObject({ status: 'BLOCKED' });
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

it('checks both exact durable packages, then rechecks only the selected singleton after the other moves', async () => {
  const { preflight, graph } = compose();
  const packages = await Promise.all(fixtures.map(async (fixture, index) => {
    const prepared = await fixture.prepare();
    const checkpoint = fixture.getCheckpoint()!;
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
  }));
  ready = { qualification, packages: [packages[0].evidence, packages[1].evidence],
    approval: receipt('ready', { qualificationDigest: hash(qualification.approval.payload), packages: packages.map(item => item.subject),
      inventories: packages.map(item => item.evidence.inventory) }) };
  expect(await preflight.preflight(ready)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  const selected = qualification.jobs[1];
  const selectedKey = binding(selected).key;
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
  const refreshed = structuredClone(ready);
  refreshed.packages[1].inventory.artifacts[0].etag = changedArtifactRevision;
  refreshed.approval = receipt('ready', { qualificationDigest: hash(qualification.approval.payload),
    packages: packages.map(item => item.subject), inventories: refreshed.packages.map(item => item.inventory) });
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
  fixtures[1].setCheckpoint(null);
  expect(await preflight.preflight(ready)).toMatchObject({ status: 'BLOCKED' });
  fixtures[1].setCheckpoint(ready.packages[1].checkpoint);
  const first = fixtures[0];
  const key = binding(qualification.jobs[0]).key;
  await first.db.prepare("UPDATE local_article_journeys SET state = 'awaiting_editor' WHERE job_key = ?").bind(key).run();
  await first.provider.move(await first.provider.folder(first.setup.ready.id), first.setup.destination.archiveParent);
  expect(await preflight.preflight(ready)).toMatchObject({ status: 'BLOCKED' });
  graph.mockClear();
  expect(await preflight.recheckSingleton(ready, binding(qualification.jobs[1]).key)).toMatchObject({ status: 'PASS' });
  expect(graph).toHaveBeenCalledTimes(1);
  const secondKey = binding(qualification.jobs[1]).key;
  expect(await compose(true).preflight.recheckSingleton(ready, secondKey)).toMatchObject({ status: 'BLOCKED' });
});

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
