import { sign, verify } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { fixtureWebhook, harness, providerKey } from './support/dispatch-transport-fixture';
import type { Manifest } from '../src/local-article-journey';
import { dispatchReadyPair, dispatchRecoverySnapshotDigest, readDispatchRecoverySnapshot, type Attempt, type Entry } from '../src/ready-dispatch';
import { createDispatchWordPressTeams } from '../src/dispatch-wordpress-teams';
import { canonicalJson } from '../src/routing/canonical';
import { createRoutedPreparationStage } from '../src/routed-preparation-operator';
import { readStagingReadyRow } from '../src/staging-preflight';
import { routedStagingReceiptDigest as digest, type RoutedTrust } from '../src/routed-staging-authority';
import { createRoutedEditorialHandoff, routedPassScope, type RoutedSingletonRenewal, type RoutedReadyPreflight } from '../src/routed-staging-preflight';
import { createRoutedStagingFixture, type Fixture, type GraphFault } from './support/routed-staging-fixture';

// The fixture clock is controlled by each scenario. Provider backoff must not
// consume the test's real-time budget or let a timed-out scenario overlap the next.
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: async () => undefined,
}));

const { state, hash, time, roles, pairs, acceptanceKeys, keys, receipt, binding, timedJob, timedQualification, journals, graphTransport, preparationTransport, withPassStore, compose, setUpPair } = createRoutedStagingFixture();
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
beforeAll(() => setUpPair(true));
afterAll(async () => { await state.fixtures?.[0].close(); });

const handoffScenarios = ['fresh', 'continuation', 'wrong category', 'uncertain Teams', 'wrong effect grant', 'replaced artifact', 'replaced artifact after draft', 'stale observation', 'moved preparation lane', 'editor rejects'] as const;
// The fresh case includes first-run qualification, preparation and handoff for both packages.
it('checks both exact durable packages and the selected singleton (fresh)', () => checkHandoff('fresh'), 60_000);
it.each(handoffScenarios.slice(1))('checks both exact durable packages and the selected singleton (%s)', checkHandoff);

async function checkHandoff(scenario: typeof handoffScenarios[number]) {
  const originalFixtures = state.fixtures;
  const originalQualification = state.qualification;
  const originalReady = state.ready;
  if (scenario !== 'fresh') await setUpPair();
  try {
    await withPassStore(directory => withPassStore(lateDirectory => withPassStore(journalRoot =>
      verifyDurableHandoff(scenario, directory, lateDirectory, journalRoot))));
  } finally {
    journals.clear();
    if (scenario !== 'fresh') {
      await state.fixtures[0].close();
      state.fixtures = originalFixtures;
      state.qualification = originalQualification;
      state.ready = originalReady;
    }
  }
}

async function verifyDurableHandoff(scenario: typeof handoffScenarios[number], directory: string, lateDirectory: string, journalRoot: string) {
  const { host, preflight, graph, signPass } = compose(false, directory);
  const initial = timedQualification();
  const scope = routedPassScope(initial.jobs);
  const delaySigner = async (payload: string) => {
    state.now = time + 1;
    return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
  };
  signPass.mockImplementationOnce(delaySigner);
  const initialPass = await preflight.recordQualification(initial);
  expect(initialPass).toMatchObject({ status: 'PASS' });
  if (initialPass.status !== 'PASS') throw new Error(initialPass.code);
  const initialPassDigest = initialPass.evidenceDigest;
  state.now = time;
  const late = compose(false, lateDirectory);
  late.signPass.mockImplementationOnce(delaySigner);
  expect(await late.preflight.recordQualification(initial)).toMatchObject({ status: 'PASS', evidenceDigest: initialPassDigest });
  state.now = time;
  const rawSnapshot = async (fixture: Fixture) => {
    const folder = await fixture.provider.folder(fixture.setup.raw.id);
    const files = await fixture.provider.files(folder.id);
    const originals = await Promise.all(files.map(async file => ({
      ...file, sha256: hash(await fixture.provider.read(file.id, file.size)),
    })));
    return { folder, originals };
  };
  const rawBefore = await Promise.all(state.fixtures.map(rawSnapshot));
  const completion = new Map<number, Pick<RoutedReadyPreflight['packages'][number], 'editor' | 'producer' | 'preparationStartedAt'>>();
  const stopped = scenario === 'moved preparation lane' || scenario === 'editor rejects';
  const useOperator = scenario === 'fresh' || stopped;
  if (useOperator) state.now = time + 75;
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
          receipt(kind, subject, role, state.now + 30_000, 1, state.now);
        const journalDirectory = await mkdtemp(join(journalRoot, 'producer-'));
        const subject = { ...binding(initial.jobs[index]), scope, initialPassDigest };
        const signProducer = vi.fn(async (subject: unknown) => {
          expect(created.at(-1)).toBe('READY');
          return signAction('preparedProducer', 'producer')(subject);
        });
        const operator: Parameters<typeof createRoutedPreparationStage>[0] = {
          admission: initial.jobs[index], scope, host, directory: journalDirectory,
          preparationGrant: receipt('preparationExecution', subject, 'owner', state.now + 30_000, 2, state.now),
          transport: preparationTransport(fixture, created, scenario === 'moved preparation lane' ? () => {
            state.fault = { path: '/v1.0/drives/' + setup.destination.drive + '/items/' + setup.ready.parent,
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
              'owner', state.now + 30_000, 2, state.now),
          })()).rejects.toThrow('ROUTED_RECEIPT_BINDING_INVALID');
          await expect(createRoutedPreparationStage({ ...operator,
            preparationGrant: receipt('preparationExecution', subject, 'owner', state.now, 2, state.now - 1),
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
          if (scenario === 'moved preparation lane') expect(state.fault).toBeDefined();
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
    const subject = { ...binding(state.qualification.jobs[index]), manifestDigest: prepared.manifestDigest, contractDigest,
      rowDigest: prepared.rowDigest, ctaDigest };
    const editor = receipt('editor', { ...binding(state.qualification.jobs[index]), human: true, decision: checkpoint.decision });
    const producer = receipt('producer', { ...subject, checkpointDigest: digest(checkpoint), editorDigest: hash(editor.payload) });
    const folder = await fixture.provider.folder(fixture.setup.ready.id);
    const rawFolder = await fixture.provider.folder(fixture.setup.raw.id);
    const artifacts = await Promise.all((await fixture.provider.files(folder.id)).map(async ({ id, name, parent, etag, size }) =>
      ({ id, name, parent, etag, size, sha256: hash(await fixture.provider.read(id, size)) })));
    return { evidence: { ...subject, checkpoint, editor, producer, inventory: { rawFolder, folder, artifacts } }, subject };
  }
  if (stopped) {
    try { await prepareFixture(state.fixtures[0], 0); }
    finally { state.fault = undefined; state.now = time; }
    return;
  }
  const packages = await Promise.all(state.fixtures.map(async (fixture, index) => {
    const prepared = await prepareFixture(fixture, index);
    if (!prepared) throw new Error('Expected a prepared fixture');
    return prepared;
  }));
  const signReady = (observed: RoutedReadyPreflight['packages']) => ({
    qualification: state.qualification, packages: observed,
    approval: receipt('ready', { qualificationDigest: hash(state.qualification.approval.payload),
      packages: packages.map(item => item.subject), inventories: observed.map(item => item.inventory) }),
  });
  state.ready = signReady([packages[0].evidence, packages[1].evidence]);
  expect(await preflight.preflight(state.ready)).toMatchObject({ status: 'PASS', writes: 'WRITES_DISABLED' });
  const selected = state.qualification.jobs[1];
  const selectedKey = binding(selected).key;
  const peer = state.qualification.jobs[0];
  for (const id of [state.ready.packages[0].inventory.artifacts[0].id, peer.namespace.rootId,
    peer.namespace.companyId, peer.setup.destination.archiveParent]) {
    const changed = structuredClone(state.ready.packages);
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
  const artifact = state.ready.packages[1].inventory.artifacts[0];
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
    state.fault = changedObservation;
    try {
      expect(await preflight.preflight(state.ready)).toMatchObject({ status: 'BLOCKED' });
      expect(await preflight.recheckSingleton(state.ready, selectedKey)).toMatchObject({ status: 'BLOCKED' });
    } finally { state.fault = undefined; }
  }
  // A stable provider revision change is admitted only through a fresh reviewer receipt.
  const revised = structuredClone(state.ready.packages);
  revised[1].inventory.artifacts[0].etag = changedArtifactRevision;
  const refreshed = signReady(revised);
  state.fault = revisionChange;
  try {
    expect(await preflight.preflight(refreshed)).toMatchObject({ status: 'PASS' });
    expect(await preflight.recheckSingleton(refreshed, selectedKey)).toMatchObject({ status: 'PASS' });
  } finally { state.fault = undefined; }
  const changed = structuredClone(state.ready);
  changed.packages[1].manifestDigest = 'f'.repeat(64);
  expect(await preflight.preflight(changed)).toMatchObject({ status: 'BLOCKED' });
  changed.packages[1] = { ...state.ready.packages[1], producer: state.ready.packages[0].producer };
  expect(await preflight.preflight(changed)).toMatchObject({ status: 'BLOCKED' });
  const readyMarker = state.fixtures[1].readyBytes.get('READY')!;
  state.fixtures[1].readyBytes.delete('READY');
  expect(await preflight.preflight(state.ready)).toMatchObject({ status: 'BLOCKED' });
  state.fixtures[1].readyBytes.set('READY', readyMarker);
  if (scenario !== 'fresh') {
    state.fixtures[1].setCheckpoint(null);
    expect(await preflight.preflight(state.ready)).toMatchObject({ status: 'BLOCKED' });
    state.fixtures[1].setCheckpoint(state.ready.packages[1].checkpoint);
  }
  state.now = time + 100;
  function readyFor(renewed: RoutedQualification): RoutedReadyPreflight {
    return {
      ...state.ready, qualification: renewed, approval: receipt('ready', {
        qualificationDigest: hash(renewed.approval.payload), packages: packages.map(item => item.subject),
        inventories: state.ready.packages.map(item => item.inventory),
      }, 'reviewer', time + 30_000, 2, state.now),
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
  const saved = state.fixtures[1].readyBytes.get('READY')!;
  state.fixtures[1].readyBytes.delete('READY');
  expect(await preflight.recordReady(durableReady)).toMatchObject({ status: 'BLOCKED' });
  expect((await readdir(directory)).sort()).toEqual([`${scope}.initialPass.json`, `${scope}.initialPass.json.accepted`]);
  state.fixtures[1].readyBytes.set('READY', saved);
  const selectedRow = (await readStagingReadyRow(state.fixtures[0].db, selectedKey))!;
  const updateRow = (key: string, evidence: string) => state.fixtures[0].db.prepare(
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
      if (armed) state.withdrawn = initialPassDigest;
    });
    oldSignature.signPass.mockImplementationOnce(async payload => {
      armed = true;
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    try {
      expect(await oldSignature.preflight.recordReady(durableReady))
        .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
      expect(await readdir(fresh)).not.toContain(`${scope}.finalPass.json.accepted`);
      expect(await readStagingReadyRow(state.fixtures[0].db, selectedKey)).toEqual(selectedRow);
    } finally { state.withdrawn = ''; }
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
  state.now = time;

  const first = state.fixtures[0];
  const channel: NonNullable<Parameters<typeof harness>[2]>['channel'] = [];
  const drafts: NonNullable<Parameters<typeof harness>[2]>['drafts'] = new Map();
  async function handoffFixture(index: number, renewal: RoutedSingletonRenewal) {
    const fixture = state.fixtures[index];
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
      approvalDigest: hash(JSON.stringify([entry])), keys: [binding(renewal.job).key], validFrom: state.now, expiresAt: state.now + 10_000,
      effects: ['draft', 'media', 'promotion', 'teams', 'archive'] };
    const issue = (kind: string, subject: unknown, role: keyof RoutedTrust) => receipt(kind, subject, role, state.now + 10_000, 2, state.now);
    let continuation: Parameters<typeof execute>[0]['continuation'];
    if (branch === 'continuation') {
      const approval = JSON.stringify([entry]);
      const original = { ...attempt, id: 'wordpress-only-attempt', effects: ['draft', 'media'] as Attempt['effects'] };
      const completed = await dispatchReadyPair(approval, original, {
        db: fixture.db, databaseId: fixture.setup.databaseId, sourceSha: fixture.setup.sourceSha, now: () => state.now,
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
          state.replacementArtifact = { folderId: folder.id, name: manifest.article.name };
        if (branch === 'stale observation' && atDraftWrite) state.now = attempt.validFrom + 2_000;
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
    } finally { move.mockRestore(); state.replacementArtifact = undefined; }
  }

  state.now = accepted.acceptedAt + 1;
  const firstSelected = timedJob(peer);
  const firstPeer = await readStagingReadyRow(first.db, binding(selected).key);
  const peerReady = { state: 'ready' } as const;
  await handoffFixture(0, { scope, job: firstSelected, peer: peerReady,
    peerReceipt: receipt('peerDisposition', { scope, finalPassDigest, key: binding(selected).key,
      manifestDigest: state.ready.packages[1].manifestDigest, folderId: selected.setup.ready.id,
      parent: selected.setup.ready.parent, rowDigest: digest(firstPeer), disposition: peerReady },
    'reviewer', state.now + 30_000, 1, state.now) });
  expect(await Promise.all(state.fixtures.map(rawSnapshot))).toEqual(rawBefore);
  expect(await preflight.preflight(state.ready)).toMatchObject({ status: 'BLOCKED' });
  graph.mockClear();
  expect(await preflight.recheckSingleton(state.ready, binding(state.qualification.jobs[1]).key)).toMatchObject({ status: 'PASS' });
  expect(graph).toHaveBeenCalledTimes(1);
  const secondKey = binding(state.qualification.jobs[1]).key;
  expect(await compose(true).preflight.recheckSingleton(state.ready, secondKey)).toMatchObject({ status: 'BLOCKED' });

  // Ordinary supersession keeps an already-pinned selected route eligible.
  await state.fixtures[1].supersede();
  // The recorded pair observations and original current setup receipts have expired.
  state.now = time + 120_000;
  try {
    const job = scenario === 'stale observation' ? timedJob(selected, state.now - 59_000) : timedJob(selected);
    for (const kind of ['setup', 'policyApproval', 'policyActivation'] as const) {
      const subject = JSON.parse(job.receipts[kind].payload).subject;
      if (kind === 'policyActivation') subject.approvalDigest = hash(job.receipts.policyApproval.payload);
      job.receipts[kind] = receipt(kind, subject, roles[kind], state.now + 30_000, 2, state.now);
    }
    const row = await readStagingReadyRow(first.db, binding(peer).key);
    const disposition = { state: 'archived', terminalReadbackDigest: 'e'.repeat(64) } as const;
    const renewal: RoutedSingletonRenewal = {
      scope, job, peer: disposition,
      peerReceipt: receipt('peerDisposition', { scope, finalPassDigest, key: binding(peer).key,
        manifestDigest: state.ready.packages[0].manifestDigest, folderId: peer.setup.ready.id,
        parent: peer.setup.destination.archiveParent, rowDigest: digest(row), disposition },
      'reviewer', state.now + 30_000, 1, state.now),
    };
    const restarted = compose(false, directory);
    const initialEffects = state.fixtures.map(fixture => fixture.effects());
    expect(await restarted.preflight.renewSingleton(renewal)).toMatchObject({ status: 'PASS', kind: 'freshRenewal', writes: 'WRITES_DISABLED' });
    expect(restarted.graph.mock.calls.map(([job]) => job.setup.company)).toEqual([selected.setup.company]);
    expect(restarted.signPass).not.toHaveBeenCalled();
    expect(await restarted.preflight.renewSingleton({ ...renewal, peer: { state: 'ready' } }))
      .toMatchObject({ status: 'BLOCKED' });
    expect(await restarted.preflight.renewSingleton({ ...renewal, peerReceipt: state.ready.approval }))
      .toMatchObject({ status: 'BLOCKED' });
    const changedJob = structuredClone(job);
    changedJob.namespace.downloadOrigins = ['https://other-approved-transfer.test'];
    changedJob.receipts.setup = receipt('setup', binding(changedJob), 'owner', state.now + 30_000, 2, state.now);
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
        if (++journalReads === 3) state.withdrawn = proof;
      });
      try {
        expect(await lateJournal.preflight.renewSingleton(renewal))
          .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
        expect(journalReads).toBe(3);
        expect(await readStagingReadyRow(state.fixtures[0].db, selectedKey)).toEqual(selectedRow);
      } finally { state.withdrawn = ''; }
    }
    peerChecks = 0;
    const lateWithdrawal = compose(false, directory, async proof => {
      if (proof === peerProof && ++peerChecks === 2) state.withdrawn = initialPassDigest;
    });
    expect(await lateWithdrawal.preflight.renewSingleton(renewal)).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN',
    });
    state.withdrawn = '';
    expect(await restarted.preflight.recordReady(durableReady)).toMatchObject({ status: 'PASS', evidenceDigest: finalPassDigest });
    state.fault = revisionChange;
    expect(await restarted.preflight.renewSingleton(renewal)).toMatchObject({ status: 'BLOCKED' });
    state.fault = { path: '', change: value => { state.withdrawn = finalPassDigest; return value; } };
    expect(await restarted.preflight.renewSingleton(renewal)).toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
    expect(state.fixtures.map(fixture => fixture.effects())).toEqual(initialEffects);
    expect(() => restarted.preflight.execute()).toThrow('ROUTED_PROVIDER_WRITES_DISABLED');
    state.fault = undefined;
    state.withdrawn = '';
    await handoffFixture(1, renewal);
    if (scenario === 'fresh') {
      expect(new Set([...drafts!.values()].map(draft => draft.category)).size).toBe(2);
      expect(new Set(channel!.map(message => message.id)).size).toBe(2);
    }
    expect(await Promise.all(state.fixtures.map(rawSnapshot))).toEqual(rawBefore);
  } finally { state.now = time; state.fault = undefined; state.withdrawn = ''; }
}
