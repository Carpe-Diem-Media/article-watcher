import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAutomaticPilotModule } from '../src/automatic-pilot-admission';
import { AUTOMATIC_PILOT_ACTOR, AUTOMATIC_PILOT_POLICY, automaticPilotDecision, assertAutomaticPilotPair,
  runAutomaticStagingPilot } from '../src/automatic-staging-pilot';
import { sharePoint, teamsChannel } from '../src/external-e2e-adapters';
import { localDatabaseObject, openLocalDatabase } from '../src/external-e2e-database';
import type { Entry } from '../src/ready-dispatch';
import type { ReadySetup } from '../src/trusted-ready';
import { fixtureWorld, hash, providerTransports, setupFor } from './support/two-company-fixture';

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

async function restrictTree(path: string) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    await chmod(child, entry.isDirectory() ? 0o700 : 0o600);
    if (entry.isDirectory()) await restrictTree(child);
  }
}

async function standingPilot(realDatabase = false) {
  const home = await mkdtemp(join(tmpdir(), 'automatic-pilot-'));
  homes.push(home);
  const base = join(home, '.config/article-watcher/vaw-47');
  const modulePath = join(base, 'automatic-pilot/automatic-runtime.mjs');
  const wrapper = join(base, 'operator-wrapper.mjs');
  const setupsPath = join(base, 'ready-setups.json');
  const directory = join(home, 'state');
  const d1 = join(directory, 'd1');
  const databasePath = join(d1, ...localDatabaseObject);
  for (const path of [dirname(modulePath), directory]) await mkdir(path, { recursive: true, mode: 0o700 });
  if (realDatabase) {
    const database = await openLocalDatabase(d1);
    await database.close();
    await restrictTree(directory);
  } else {
    await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
    await writeFile(databasePath, 'physical fixture', { mode: 0o600 });
  }
  const db = await lstat(databasePath);
  const write = (path: string, value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const moduleSource = 'export const fixture = true;\n';
  const wrapperSource = 'export const fixtureWrapper = true;\n';
  await writeFile(modulePath, moduleSource, { mode: 0o600 });
  await writeFile(wrapper, wrapperSource, { mode: 0o600 });
  const wpOrigin = 'https://localhost:10443';
  const wordpressEndpoint = wpOrigin + '/wp-json/mcp/novamira';
  const workflowReference = 'fixture-workflow';
  const workflowUrl = 'https://prod-12.westus.logic.azure.com/workflows/fixture/triggers/manual/paths/invoke?sig=fixture';
  const workflowSha256 = hash(workflowUrl);
  const source = await Promise.all((['company-1', 'company-2'] as const).map(setupFor));
  const approved = source.map(({ setup }, index) => ({ ...setup, operator: 'JC Schoeman',
    destination: { ...setup.destination, wpOrigin, wpEndpoint: wordpressEndpoint, site: sharePoint.site,
      drive: sharePoint.drive, category: 715 + index, team: teamsChannel.teamId, channel: teamsChannel.channelId },
  }));
  const setupBytes = JSON.stringify(approved);
  await writeFile(setupsPath, setupBytes, { mode: 0o600 });
  const databaseId = approved[0].databaseId;
  const binding = { stateDirectory: directory, databaseId, sourceSha: approved[0].sourceSha, wordpressEndpoint };
  await write(join(base, 'operator-config.json'), { ...binding, setups: setupsPath, wrapper });
  const runtime = { ...binding, setupPath: setupsPath, dispatch: { destinations: Object.fromEntries(approved.map(setup =>
    [setup.company, { workflowReference, workflowSha256 }])) }, automaticPilot: {
    setupSha256: hash(setupBytes), moduleSha256: hash(moduleSource), wrapperSha256: hash(wrapperSource),
    databaseFile: localDatabaseObject[2], databaseDevice: db.dev, databaseInode: db.ino,
  } };
  await write(join(base, 'runtime-binding.json'), runtime);

  const setups = approved.map(setup => ({ ...setup, editor: AUTOMATIC_PILOT_ACTOR, decision: AUTOMATIC_PILOT_POLICY }));
  const worlds = setups.map((setup, i) => fixtureWorld(setup, source[i].source));
  const entries = setups.map(setup => ({ setup, teamsCredentialReference: workflowReference,
    manifestDigest: '', rowDigest: '', ctaDigest: '' }));
  const providers = providerTransports({ entries, worlds }, workflowUrl);
  const graph = vi.fn((entry: Entry) => {
    const world = worlds.find(item => item.setup.company === entry.setup.company)!;
    return { graph: world.graph, transfer: world.transfer, transferOrigins: ['https://files.sharepoint.com'] };
  });
  const preparationRequests: string[] = [];
  const preparationGraph = vi.fn((setup: ReadySetup) => {
    const world = worlds.find(item => item.setup.company === setup.company)!;
    return {
      graph: (url: string, init?: RequestInit) => {
        preparationRequests.push(init?.method ?? 'GET');
        return world.producerGraph(url, init);
      },
      transfer: (url: string, init?: RequestInit) => {
        preparationRequests.push(init?.method ?? 'GET');
        return world.producerTransfer(url, init);
      },
      transferOrigins: ['https://files.sharepoint.com'],
    };
  });
  const wordpressTeams = vi.fn((entry: Entry) => {
    Object.assign(entries.find(item => item.setup.company === entry.setup.company)!, entry);
    return providers.forEntry(entry).transport;
  });
  const options = { setups: structuredClone(setups), databaseId, directory, teamsCredentialReference: workflowReference,
    workflowSha256: () => workflowSha256, graph, preparationGraph, wordpressTeams };
  const checkScanner = vi.fn(async () => {});
  const withPilot = vi.fn(async (run: (value: Omit<Parameters<typeof runAutomaticStagingPilot>[0],
    'db' | 'assertScannerExcluded'>) => Promise<void>) => run(options));
  const importRuntime = vi.fn(async () => ({ checkScanner, withPilot }));
  const openDatabase = vi.fn(openLocalDatabase);
  return { modulePath, databasePath, d1, worlds, providers, options, checkScanner, withPilot, importRuntime, openDatabase,
    preparationRequests,
    run: () => runAutomaticPilotModule(modulePath, { home, importRuntime, openDatabase }),
    assertNoProviderOperations() {
      for (const method of [graph, preparationGraph, wordpressTeams]) expect(method).not.toHaveBeenCalled();
    },
  };
}

function pair() {
  return [1, 2].map(n => ({
    company: 'company-' + n, job: 'e2e-20261123-company-' + n, databaseId: 'pilot',
    sourceSha: 'a'.repeat(40), decision: 'automatic-staging-pilot-v1', editor: 'article-watcher-staging-auto',
    operator: 'JC Schoeman',
    evaluatedAt: 1234,
    raw: { id: 'raw-' + n, parent: 'raw-parent-' + n },
    ready: { id: 'ready-' + n, parent: 'ready-parent-' + n },
    originals: [{ id: 'article-' + n }, { id: 'image-' + n }],
    destination: {
      tenant: 'tenant', site: sharePoint.site, drive: sharePoint.drive, archiveParent: 'archive-parent-' + n,
      wpOrigin: 'https://localhost:10443', wpEndpoint: 'https://localhost:10443/wp-json/mcp/novamira',
      category: 714 + n, databaseFingerprint: 'b'.repeat(64), uploadsFingerprint: 'c'.repeat(64),
      team: teamsChannel.teamId, channel: teamsChannel.channelId, mode: 'workflows-webhook',
    },
  })) as ReadySetup[];
}

describe('automatic staging pilot admission', () => {
  it('rejects a repository module before loading or opening D1', async () => {
    const cli = fileURLToPath(new URL('../scripts/external-e2e.mjs', import.meta.url).href);
    await expect(promisify(execFile)(process.execPath, [cli, '--automatic-staging-pilot', cli]))
      .rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('approved private module') });
  });

  it('rejects aliased paths and a replaced physical database before import or D1 open', async () => {
    const aliased = await standingPilot();
    const aliasTarget = aliased.modulePath + '.old';
    await rename(aliased.modulePath, aliasTarget);
    await symlink(aliasTarget, aliased.modulePath);
    await expect(aliased.run()).rejects.toThrow(/canonical private path/);

    const redirected = await standingPilot();
    await rename(redirected.d1, redirected.d1 + '.old');
    await symlink(redirected.d1 + '.old', redirected.d1);
    await expect(redirected.run()).rejects.toThrow(/canonical private path/);

    const replaced = await standingPilot();
    await rename(replaced.databasePath, replaced.databasePath + '.old');
    await writeFile(replaced.databasePath, 'different inode', { mode: 0o600 });
    await expect(replaced.run()).rejects.toThrow(/physical database changed/);
    for (const fixture of [aliased, redirected, replaced]) {
      expect(fixture.importRuntime).not.toHaveBeenCalled();
      expect(fixture.openDatabase).not.toHaveBeenCalled();
      fixture.assertNoProviderOperations();
    }
  });

  it.each([
    ['database ID', (options: RuntimeOptions) => { options.databaseId = 'different-db'; }],
    ['state directory', (options: RuntimeOptions) => { options.directory += '-another'; }],
    ['RAW folder', (options: RuntimeOptions) => { options.setups[0].raw.id = 'different-raw'; }],
    ['READY folder', (options: RuntimeOptions) => { options.setups[1].ready.id = 'different-ready'; }],
    ['archive parent', (options: RuntimeOptions) => { options.setups[0].destination.archiveParent = 'different-archive'; }],
    ['source revision', (options: RuntimeOptions) => { options.setups[0].sourceSha = 'f'.repeat(40); }],
    ['source bytes', (options: RuntimeOptions) => { options.setups[1].originals[0].sha256 = 'f'.repeat(64); }],
    ['staging fingerprint', (options: RuntimeOptions) => { options.setups[1].destination.uploadsFingerprint = 'f'.repeat(64); }],
    ['Teams workflow', (options: RuntimeOptions) => { options.workflowSha256 = () => 'f'.repeat(64); }],
  ] as const)('rejects a conflicting %s before D1 open or provider operations', async (_field, change) => {
    const fixture = await standingPilot();
    change(fixture.options);
    await expect(fixture.run()).rejects.toThrow(/conflicts with standing pilot bindings/);
    expect(fixture.openDatabase).not.toHaveBeenCalled();
    fixture.assertNoProviderOperations();
  });

  it('blocks before preparing transports when scanner exclusion cannot be established', async () => {
    const fixture = await standingPilot();
    fixture.checkScanner.mockRejectedValueOnce(new Error('SCANNER_NOT_DISARMED'));
    await expect(fixture.run()).rejects.toThrow('SCANNER_NOT_DISARMED');
    expect(fixture.withPilot).not.toHaveBeenCalled();
    expect(fixture.openDatabase).not.toHaveBeenCalled();
    fixture.assertNoProviderOperations();
  });

  it('rechecks scanner exclusion at the first READY mutation', async () => {
    const fixture = await standingPilot(true);
    fixture.checkScanner.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('SCANNER_NOT_DISARMED'));
    await expect(fixture.run()).rejects.toThrow('Graph create-only session did not authorize an upload');
    expect(fixture.checkScanner).toHaveBeenCalledTimes(3);
    expect(new Set(fixture.preparationRequests)).toEqual(new Set(['GET']));
    expect(fixture.worlds.map(world => world.readyItems.size)).toEqual([0, 0]);
    expect(fixture.options.wordpressTeams).not.toHaveBeenCalled();
    expect(fixture.worlds.map(world => world.archiveMoves())).toEqual([0, 0]);
  });

  it('processes both approved fixture jobs and reopens the same D1 for zero-effect replay', async () => {
    const fixture = await standingPilot(true);
    const first = await fixture.run();
    expect(first).toMatchObject({ status: 'verified', replay: false,
      jobs: [{ category: 715, postId: 1001, attachmentId: 2001 }, { category: 716, postId: 1002, attachmentId: 2002 }] });
    const replay = await fixture.run();
    expect(replay).toMatchObject({ status: 'verified', replay: true, jobs: first.jobs, effectAttempts: [] });
    expect(fixture.openDatabase.mock.calls).toEqual([[fixture.d1, true], [fixture.d1, true]]);
    expect(fixture.worlds.map(world => [world.readyItems.size, world.archiveMoves()])).toEqual([[5, 1], [5, 1]]);
    for (const state of fixture.providers.states.values()) {
      expect(state.writes).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1 });
    }
  });

  it('allows the exact ordered pair and rejects changed targets and shared Graph identities', () => {
    expect(() => assertAutomaticPilotPair(pair(), 'pilot')).not.toThrow();
    const wrong = pair();
    wrong[1].destination.wpEndpoint = 'https://production.example/wp-json/mcp/novamira';
    expect(() => assertAutomaticPilotPair(wrong, 'pilot')).toThrow();
    const shared = pair();
    shared[1].ready.id = shared[0].ready.id;
    expect(() => assertAutomaticPilotPair(shared, 'pilot')).toThrow();
  });

  it('records an automatic decision only for a byte-matching candidate', () => {
    const setup = pair()[0];
    const digest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const candidate = { article: '', report: '', binding: {
      companyId: setup.company, jobId: setup.job, revision: setup.editorialRevision,
      attempt: 1, candidateHash: digest, reportHash: digest,
    } };
    expect(automaticPilotDecision(setup, candidate)).toMatchObject({
      actor: 'article-watcher-staging-auto', action: 'approve', binding: candidate.binding,
    });
    expect(() => automaticPilotDecision(setup, { ...candidate, article: 'changed' })).toThrow();
  });
});

type RuntimeOptions = Awaited<ReturnType<typeof standingPilot>>['options'];
