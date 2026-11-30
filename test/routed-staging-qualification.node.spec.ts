import { sign } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { routedStagingReceiptDigest as digest } from '../src/routed-staging-authority';
import { type RoutedQualificationJob } from '../src/routed-staging-preflight';
import { createRoutedStagingFixture, type GraphFault } from './support/routed-staging-fixture';

const { state, hash, time, pairs, receipt, binding, qualifySigned, signNamespace, download, withPassStore, compose, setUpPair } = createRoutedStagingFixture();
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
beforeAll(() => setUpPair(true));
afterAll(async () => { await state.fixtures?.[0].close(); });

it('qualifies both proposed jobs before preparation and denies all execution, including a sponsored waiver', async () => {
  const { authority, preflight, graph } = compose();
  expect(await preflight.qualify(state.qualification)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  expect(graph).toHaveBeenCalledTimes(2);
  const job = structuredClone(state.qualification.jobs[0]);
  job.setup.featured = { waiver: 'Independently approved fixture waiver' };
  job.receipts.setup = receipt('setup', binding(job));
  await expect(authority.admit(job)).resolves.toMatchObject({ key: binding(job).key });
  const routeAuthority = authority.routeAuthority(job);
  for (const phase of ['intake', 'stage', 'draft', 'media', 'promotion', 'teams', 'archive', 'reconcile'] as const) {
    expect(await routeAuthority.authorize({ phase, setup: job.setup, route: job.route })).toBe(false);
  }
  expect(() => preflight.execute()).toThrow('ROUTED_PROVIDER_WRITES_DISABLED');
  expect((await state.fixtures[0].db.prepare("SELECT name FROM sqlite_schema WHERE name = 'clients'").all()).results).toEqual([]);
  expect(state.fixtures.map(fixture => fixture.effects())).toEqual(Array(2).fill({ draft: 0, media: 0, promotion: 0, teams: 0, archive: 0 }));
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
    job.namespace.lanes['01-ready-for-wp'] = state.qualification.jobs[0].namespace.lanes['01-ready-for-wp'];
  }],
  ['unknown receipt', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup-v9', binding(job), 'owner'); }],
  ['wrong key', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup', binding(job), 'editor'); }],
  ['expired receipt', (job: RoutedQualificationJob) => { job.receipts.setup = receipt('setup', binding(job), 'owner', time - 1); }],
  ['cross-job receipt', (job: RoutedQualificationJob) => { job.receipts.setup = state.qualification.jobs[0].receipts.setup; }],
  ['unexpected campaign receipt', (job: RoutedQualificationJob) => { job.receipts.campaign = job.receipts.setup; }],
  ['unsigned transfer origin', (job: RoutedQualificationJob) => {
    job.namespace.downloadOrigins = ['https://different-transfer.test'];
  }],
  ['unsigned namespace', (job: RoutedQualificationJob) => { job.namespace.rootId = 'different-root'; }],
  ['peer namespace substitution', (job: RoutedQualificationJob) => {
    job.namespace = structuredClone(state.qualification.jobs[0].namespace);
  }],
  ['shared folder', (job: RoutedQualificationJob) => { job.setup.ready.id = state.qualification.jobs[0].setup.ready.id; }],
  ['shared category', (job: RoutedQualificationJob) => { job.setup.destination.category = state.qualification.jobs[0].setup.destination.category; }],
] as const)('blocks common qualification on %s', async (_, change) => {
  const input = structuredClone(state.qualification);
  change(input.jobs[1]);
  expect(await compose().preflight.qualify(input)).toMatchObject({ status: 'BLOCKED' });
});

it.each([
  ['company root', (job: RoutedQualificationJob) => { job.namespace.companyId = 'different-company-id'; }],
  ['RAW stage', (job: RoutedQualificationJob) => {
    job.setup.raw.parent = job.namespace.lanes['00-raw-unedited'] = 'different-raw-stage';
  }],
] as const)('rejects a changed %s under the original owner signature', async (_, change) => {
  const job = structuredClone(state.qualification.jobs[1]);
  change(job);
  await expect(compose().authority.admit(job)).rejects.toThrow('ROUTED_RECEIPT_BINDING_INVALID');
});

it('rejects an owner-signed unknown namespace version', async () => {
  const job = structuredClone(state.qualification.jobs[1]);
  Object.assign(job.namespace, { layout: 'company-first-v9' });
  signNamespace(job);
  await expect(compose().authority.admit(job)).rejects.toThrow('ROUTED_SETUP_INVALID');
});

it('requires independent observation of the exact owner-approved namespace', async () => {
  const jobs = structuredClone(state.qualification.jobs);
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
  const jobs = structuredClone(state.qualification.jobs);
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
  const jobs = structuredClone(state.qualification.jobs);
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
  state.withdrawn = hash(state.qualification.jobs[1].receipts.policyApproval.payload);
  try { expect(await preflight.qualify(state.qualification)).toMatchObject({ status: 'BLOCKED' }); }
  finally { state.withdrawn = ''; }
  state.now = time + 60_001;
  try { expect(await preflight.qualify(state.qualification)).toMatchObject({ status: 'BLOCKED' }); }
  finally { state.now = time; }
});

it('blocks initial qualification on hierarchy, aliases, pagination and occupied READY', async () => {
  const { setup, namespace } = state.qualification.jobs[1];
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
      parentReference: { id: state.qualification.jobs[0].namespace.companyId, driveId: setup.destination.drive } }) },
    append(namespace.rootId, setup.company),
    append(namespace.rootId, setup.company.toUpperCase()),
    append(namespace.companyId, '01-ready-for-wp'),
    append(namespace.companyId, '01-READY-FOR-WP'),
    append(setup.raw.parent, setup.job),
    append(setup.destination.archiveParent, 'different-name', setup.ready.id),
    { path: itemPath + setup.ready.parent, change: value => ({ ...(value as object),
      parentReference: { id: state.qualification.jobs[0].namespace.companyId, driveId: setup.destination.drive } }) },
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
    state.fault = bad;
    try { expect(await compose().preflight.qualify(state.qualification)).toMatchObject({ status: 'BLOCKED' }); }
    finally { state.fault = undefined; }
  }
  expect(await compose().preflight.qualify(state.qualification)).toMatchObject({ status: 'PASS' });
});

it('blocks owner and reviewer namespace evidence that disagrees with independent company intake', async () => {
  const input = structuredClone(state.qualification);
  const job = input.jobs[1];
  job.namespace.companyId = 'signed-but-different-company';
  signNamespace(job);
  const { preflight, graph } = compose();
  expect(await preflight.qualify(qualifySigned(input.jobs))).toMatchObject({ status: 'BLOCKED' });
  expect(graph.mock.calls.some(([candidate]) => candidate.setup.company === job.setup.company)).toBe(false);
});

it('blocks an out-of-scope signed transfer without forwarding Graph credentials', async () => {
  const setup = state.qualification.jobs[0].setup;
  const source = setup.originals[0];
  const path = '/v1.0/drives/' + setup.destination.drive + '/items/' + source.id + '/content';
  state.fault = { path, change: () => new Response(null, { status: 302, headers: { location: 'https://foreign.test/file' } }) };
  download.mockClear();
  try {
    expect(await compose().preflight.qualify(state.qualification)).toMatchObject({ status: 'BLOCKED' });
    expect(download).not.toHaveBeenCalled();
  } finally { state.fault = undefined; }
});

it('rejects campaign routes without the separate source authority key', async () => {
  const job = structuredClone(state.qualification.jobs[0]);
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
  const subject = { key: binding(state.qualification.jobs[0]).key, qualificationDigest: 'a'.repeat(64),
    readyDigest: 'b'.repeat(64), terminalReadbackDigest: 'c'.repeat(64) };
  const accepted = receipt('historical', subject, 'reviewer');
  expect(await preflight.verifyHistorical(accepted, subject)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  expect(await preflight.verifyHistorical(accepted, { ...subject, key: binding(state.qualification.jobs[1]).key }))
    .toMatchObject({ status: 'BLOCKED' });
  expect(graph).not.toHaveBeenCalled();
});

it('cannot turn an A1 observation without provider time into durable qualification PASS', async () => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    expect(await preflight.recordQualification(state.qualification)).toMatchObject({ status: 'BLOCKED' });
    expect(signPass).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });
});
