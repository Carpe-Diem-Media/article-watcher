/** Owner-only admission for the existing VAW-47 local staging pilot. */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { AUTOMATIC_PILOT_ACTOR, AUTOMATIC_PILOT_POLICY, assertAutomaticPilotPair,
  runAutomaticStagingPilot } from './automatic-staging-pilot';
import { localDatabaseObject, openLocalDatabase } from './external-e2e-database';
import type { ReadySetup } from './trusted-ready';

const repo = fileURLToPath(new URL('../', import.meta.url));
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

function requireBinding(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function privatePath(path: string, directory: boolean, repository: string) {
  requireBinding(isAbsolute(path) && await realpath(path) === path, 'Automatic pilot requires a canonical private path');
  const offset = relative(repository, path);
  requireBinding(offset.startsWith('..' + sep) || isAbsolute(offset), 'Automatic pilot paths must be outside the repository');
  const stat = await lstat(path);
  requireBinding(stat.uid === process.getuid?.() &&
    (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    (stat.mode & 0o777) === (directory ? 0o700 : 0o600), 'Automatic pilot path must be owner-only');
  return stat;
}

async function privateBytes(path: string, repository: string) {
  await privatePath(dirname(path), true, repository);
  const stat = await privatePath(path, false, repository);
  requireBinding(stat.size <= 1024 * 1024, 'Automatic pilot file exceeds its size limit');
  return readFile(path);
}

async function assertPrivateDatabaseTree(path: string, repository: string) {
  await privatePath(path, true, repository);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await assertPrivateDatabaseTree(child, repository);
    else await privatePath(child, false, repository);
  }
}

type Options = Omit<Parameters<typeof runAutomaticStagingPilot>[0], 'db' | 'assertScannerExcluded'>;
type Runtime = {
  checkScanner(): void | Promise<void>;
  withPilot(run: (options: Options) => Promise<void>): Promise<void>;
};

export async function runAutomaticPilotModule(modulePath: string, {
  home = homedir(),
  importRuntime = (path: string) => import(pathToFileURL(path).href) as Promise<Runtime>,
  openDatabase = openLocalDatabase,
} = {}) {
  const base = join(home, '.config/article-watcher/vaw-47');
  requireBinding(modulePath === join(base, 'automatic-pilot/automatic-runtime.mjs'),
    'Use the approved private module for the automatic staging pilot');
  const repository = await realpath(repo);
  const read = async (path: string) => JSON.parse((await privateBytes(path, repository)).toString('utf8'));
  const runtime = await read(join(base, 'runtime-binding.json'));
  const config = await read(join(base, 'operator-config.json'));
  const approved = runtime.automaticPilot;
  const setupPath = join(base, 'ready-setups.json');
  const wrapper = join(base, 'operator-wrapper.mjs');

  requireBinding(config.setups === setupPath && runtime.setupPath === setupPath && config.wrapper === wrapper &&
    config.stateDirectory === runtime.stateDirectory && config.databaseId === runtime.databaseId &&
    config.sourceSha === runtime.sourceSha && config.wordpressEndpoint === runtime.wordpressEndpoint && approved,
  'Standing automatic pilot configuration conflicts');
  const setupBytes = await privateBytes(setupPath, repository);
  requireBinding(hash(setupBytes) === approved.setupSha256, 'Standing automatic pilot pair changed');
  const setups = (JSON.parse(setupBytes.toString('utf8')) as ReadySetup[]).map(setup => ({
    ...setup, editor: AUTOMATIC_PILOT_ACTOR, decision: AUTOMATIC_PILOT_POLICY,
  }));
  assertAutomaticPilotPair(setups, runtime.databaseId);
  const workflow = runtime.dispatch.destinations['company-1'];
  requireBinding(typeof workflow.workflowReference === 'string' && workflow.workflowReference &&
    /^[a-f0-9]{64}$/.test(workflow.workflowSha256) && setups.every(setup => {
      const target = runtime.dispatch.destinations[setup.company];
      return setup.sourceSha === runtime.sourceSha && setup.destination.wpEndpoint === runtime.wordpressEndpoint &&
        target.workflowReference === workflow.workflowReference && target.workflowSha256 === workflow.workflowSha256;
    }), 'Standing automatic pilot source or Teams binding conflicts');

  const directory = runtime.stateDirectory;
  const d1 = join(directory, 'd1');
  const databasePath = join(d1, ...localDatabaseObject);
  requireBinding(approved.databaseFile === localDatabaseObject[2], 'Standing automatic pilot database file is invalid');
  const assertDatabase = async () => {
    await privatePath(directory, true, repository);
    await assertPrivateDatabaseTree(d1, repository);
    const db = await privatePath(databasePath, false, repository);
    requireBinding(db.size > 0 && db.dev === approved.databaseDevice && db.ino === approved.databaseInode,
      'Standing automatic pilot physical database changed');
    const objects = (await readdir(dirname(databasePath))).filter(name => /^[a-f0-9]{64}\.sqlite$/.test(name));
    requireBinding(isDeepStrictEqual(objects, [approved.databaseFile]), 'Standing automatic pilot D1 store has conflicting objects');
  };

  await assertDatabase();
  requireBinding(hash(await privateBytes(wrapper, repository)) === approved.wrapperSha256 &&
    hash(await privateBytes(modulePath, repository)) === approved.moduleSha256, 'Standing automatic pilot executable changed');
  const pilot = await importRuntime(modulePath);
  requireBinding(typeof pilot.withPilot === 'function' && typeof pilot.checkScanner === 'function',
    'Private automatic pilot module lacks required admission checks');
  const checkScanner = pilot.checkScanner;
  await checkScanner();
  let result: Awaited<ReturnType<typeof runAutomaticStagingPilot>> | undefined;
  let started = false;
  await pilot.withPilot(async options => {
    requireBinding(!started, 'Automatic pilot stage can only execute once');
    started = true;
    requireBinding(options.directory === directory && options.databaseId === runtime.databaseId &&
      options.teamsCredentialReference === workflow.workflowReference && isDeepStrictEqual(options.setups, setups) &&
      setups.every(setup => options.workflowSha256({ setup, manifestDigest: '', rowDigest: '', ctaDigest: '',
        teamsCredentialReference: workflow.workflowReference }) === workflow.workflowSha256),
    'Automatic runtime conflicts with standing pilot bindings');
    await checkScanner();
    await assertDatabase();
    const { db, close } = await openDatabase(d1, true);
    try {
      result = await runAutomaticStagingPilot({ ...options, db, setups, directory, databaseId: runtime.databaseId,
        teamsCredentialReference: workflow.workflowReference, workflowSha256: () => workflow.workflowSha256,
        assertScannerExcluded: async () => { await checkScanner(); },
      });
    } finally { await close(); }
  });
  requireBinding(result, 'Private automatic pilot module did not execute');
  return result;
}
