import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { preparedArticleKey } from '../src/article-pipeline';
import { canonicalJson } from '../src/routing/canonical';
import { previewRoute } from '../src/routing/preview';
import { bindRoutedGraphRead } from '../src/staging-preflight';
import { createRoutedStagingAuthority, routedStagingReceiptDigest as digest, type RoutedTrust } from '../src/routed-staging-authority';
import { createRoutedStagingPreflight, type RoutedQualificationJob, type RoutedReadyPreflight } from '../src/routed-staging-preflight';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';

vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
type Fixture = Awaited<ReturnType<typeof createPinnedRouteFixture>>;
let fixtures: [Fixture, Fixture];
let qualification: RoutedReadyPreflight['qualification'];
let ready: RoutedReadyPreflight;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const time = Date.now();
let now = time;
let withdrawn = '';
const roles: Record<string, keyof RoutedTrust> = {
  setup: 'owner', campaign: 'source', policyApproval: 'policyReviewer', policyActivation: 'policyOperator',
  observation: 'observer', qualification: 'reviewer', editor: 'editor', producer: 'producer', ready: 'reviewer',
};
const pairs = new Map(Object.values(roles).map(role => [role, generateKeyPairSync('ed25519')]));
const keys = Object.fromEntries([...pairs].map(([role, pair]) => [role, pair.publicKey])) as RoutedTrust;
function receipt(kind: string, subject: unknown, role = roles[kind], expiresAt = time + 30_000) {
  const payload = canonicalJson({ kind: `article-watcher-routed-${kind}-v1`, sourceSha: fixtures[0].setup.sourceSha,
    databaseId: fixtures[0].setup.databaseId, issuedAt: time - 10, expiresAt, subject });
  return { payload, signature: sign(null, Buffer.from(payload), pairs.get(role)!.privateKey).toString('base64') };
}

function binding(job: Pick<RoutedQualificationJob, 'setup' | 'route'>) {
  return { key: preparedArticleKey(job.setup.company, job.setup.job), setupDigest: digest(job.setup), routeDigest: digest(job.route),
    profile: 'sponsored', mode: 'route-aware-v2' };
}

function compose(hidePin = false) {
  const [first] = fixtures;
  const authority = createRoutedStagingAuthority({ keys, sourceSha: first.setup.sourceSha, databaseId: first.setup.databaseId,
    now: () => now, isCurrent: async (_, proof) => proof !== withdrawn });
  const find = (company: string) => fixtures.find(fixture => fixture.setup.company === company)!;
  const graph = vi.fn((job: RoutedQualificationJob) => find(job.setup.company).provider);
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
    const subject = binding({ setup, route });
    const { site, policy } = route.decision;
    const observation = { provider: 'fixture-provider', permissions: 'fixture-permissions',
      isolation: 'fixture-isolation', scannerExclusion: 'fixture-scanner' };
    const policyApproval = receipt('policyApproval', { site, policy });
    return { setup, route, observation, observationReceipt: receipt('observation', { ...subject, observation }),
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
  expect(graph).not.toHaveBeenCalled();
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
  ['unknown receipt', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup-v9', binding(job), 'owner'); }],
  ['wrong key', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup', binding(job), 'editor'); }],
  ['expired receipt', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup', binding(job), 'owner', time - 1); }],
  ['cross-job receipt', (job: RoutedQualificationJob) => { job.receipts.setup = qualification.jobs[0].receipts.setup; }],
  ['unexpected campaign receipt', (job: RoutedQualificationJob) => { job.receipts.campaign = job.receipts.setup; }],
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
    const artifactIds = (await fixture.provider.files(fixture.setup.ready.id)).map(file => file.id).sort();
    return { evidence: { ...subject, checkpoint, editor, producer, artifactIds }, subject };
  }));
  ready = { qualification, packages: [packages[0].evidence, packages[1].evidence],
    approval: receipt('ready', { qualificationDigest: hash(qualification.approval.payload), packages: packages.map(item => item.subject),
      inventories: packages.map(item => item.evidence.artifactIds) }) };
  expect(await preflight.preflight(ready)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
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

it('binds scoped Graph reads to GET and refuses out-of-scope folder and transfer requests', async () => {
  const { setup } = qualification.jobs[0];
  const { raw, destination } = setup;
  const file = setup.originals[0];
  const drivePath = '/v1.0/drives/' + destination.drive;
  const itemPath = drivePath + '/items/' + file.id;
  const stored = { id: file.id, name: file.name, size: file.size, eTag: file.etag,
    file: {}, parentReference: { id: raw.id, driveId: destination.drive } };
  const req = vi.fn(async (url: string | Request | URL, opts?: RequestInit) => {
    expect(opts?.method).toBe('GET');
    expect(new URL(String(url)).origin).toBe('https://graph.microsoft.com');
    const rel = new URL(String(url)).pathname;
    if (rel === '/v1.0/sites/' + destination.site + '/drive') return Response.json({ id: destination.drive });
    if (rel === drivePath + '/items/' + raw.id) return Response.json({ id: raw.id, name: setup.job, eTag: 'folder-rev',
      parentReference: { id: raw.parent, driveId: destination.drive }, folder: {} });
    if (rel.endsWith('/children')) return Response.json({ value: [stored] });
    if (rel === itemPath) return Response.json(stored);
    if (rel === itemPath + '/content') return new Response(null, { status: 302, headers: { location: 'https://foreign.test/item' } });
    throw new Error('unexpected Graph request');
  });
  const download = vi.fn();
  const graph = bindRoutedGraphRead(setup, { tenant: destination.tenant, request: req, download,
    downloadOrigins: ['https://approved-transfer.test'] });
  await expect(graph.folder('foreign-folder')).rejects.toThrow('ROUTED_GRAPH_FOLDER_OUTSIDE_SCOPE');
  await expect(graph.read(file.id, file.size)).rejects.toThrow('ROUTED_GRAPH_FILE_OUTSIDE_SCOPE');
  expect(req).not.toHaveBeenCalled();
  await expect(graph.folder(raw.id)).resolves.toMatchObject({ id: raw.id });
  await expect(graph.files(raw.id)).resolves.toMatchObject([{ id: file.id }]);
  await expect(graph.read(file.id, file.size)).rejects.toThrow('GRAPH_DOWNLOAD_ORIGIN_UNAPPROVED');
  expect(download).not.toHaveBeenCalled();
  expect(Object.keys(graph).sort()).toEqual(['files', 'folder', 'read']);
});
