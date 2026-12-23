import { registerHooks } from 'node:module';
import { policyIdentity } from '../src/routing/canonical.ts';
import { parsePolicy } from '../src/routing/policy.ts';
import { readStandingApproval, standingEvidenceDirectories, standingMode } from '../src/standing-approval.ts';
import { MachineDraftEditorialHold } from '../src/offline-machine-draft.ts';
import { runProtectedMachineDraft } from '../src/protected-machine-draft.ts';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSupervisedOperator, runStandingStagingOperator, validateSupervisedDiscoveryBinding } from '../src/supervised-operator.ts';
import { ownerDigest, readSupervisedApproval, supervisedBatchMode, supervisedMode } from '../src/supervised-approval.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

export async function openApprovedSupervisedBinding(approval, modulePath, stage) {
  const record = await readSupervisedApproval(approval);
  if (ownerDigest(await readFile(modulePath)) !== record.bindingDigest) throw Error();
  const { openSupervisedBinding } = await import(pathToFileURL(modulePath).href);
  /** @type {import('../src/supervised-operator.ts').SupervisedOperatorBinding & { databaseId: string, close(): Promise<void> }} */
  const connection = await openSupervisedBinding({ approval, record,
    assertCurrent: () => readSupervisedApproval(approval) });
  if (stage === 'discover') {
    try { validateSupervisedDiscoveryBinding(record, connection?.discoveryGraph); }
    catch (error) { await connection?.close?.(); throw error; }
  }
  return connection;
}

export function reportSupervisedResult(result, print = console.log) {
  print(JSON.stringify(result));
  return result.status === 'BLOCKED' ? 1 : 0;
}

export function summarizeSupervisedQualifications(stage, outcomes) {
  const jobs = outcomes.map(({ key, state, ...details }) => ({
    key, state, ...('reason' in details ? { reason: details.reason } : {}),
    ...('qualifiedAt' in details ? { qualifiedAt: details.qualifiedAt } : {}),
  }));
  const status = jobs.every(job => job.state === 'qualified') ? 'PASS' :
    jobs.some(job => job.state === 'qualified') ? 'PARTIAL' :
    jobs.some(job => job.state === 'historical') ? 'HISTORICAL' : 'BLOCKED';
  return { status, stage, jobs };
}

/** @param {Pick<Awaited<ReturnType<typeof createSupervisedOperator>>, 'discoverAndQualify'>} operator */
export async function runSupervisedDiscovery(operator) {
  const stage = 'discover';
  try {
    const result = await operator.discoverAndQualify();
    const observed = result.jobs.filter(job => !('observed' in job && job.observed === false));
    const incomplete = result.unboundCompanies.length > 0 ||
      result.jobs.some(job => job.state !== 'qualified' && job.state !== 'approved_match');
    // Missing approved targets stay visible even when the scan itself found no work.
    const status = !observed.length && !result.unboundCompanies.length ? 'NO_WORK' : incomplete ? 'PARTIAL' :
      observed.some(job => job.state === 'qualified') ? 'PASS' : 'HISTORICAL';
    return { status, stage, ...result };
  } catch {
    return { status: 'BLOCKED', stage, reason: 'SHARED_DISCOVERY_FAILURE' };
  }
}

export async function runSupervisedStage(args, mode = supervisedMode) {
  const [stage, modulePath, approvalPath, digest, databaseId, company, job, id, rawDeadline] = args;
  const widths = { policy: 5, initial: 5, prepare: 7, ready: 5, handoff: 9, ...(mode === supervisedBatchMode ? { discover: 5 } : {}) };
  let connection;
  try {
    if (!Object.hasOwn(widths, stage) || args.length !== widths[stage] ||
        !isAbsolute(modulePath) || await realpath(modulePath) !== modulePath) throw Error();
    const info = await lstat(modulePath);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw Error();
    if (git('status', '--porcelain', '--untracked-files=no').trim() ||
        git('ls-files', '--others', '--', 'src', 'scripts').trim()) throw Error();
    const approval = { mode, path: approvalPath, digest, databaseId,
      sourceSha: git('rev-parse', 'HEAD').trim() };
    connection = await openApprovedSupervisedBinding(approval, modulePath, stage);
    if (connection.databaseId !== databaseId) throw Error();
    const operator = await createSupervisedOperator({ ...connection, approval,
      readPolicySource: async (commit, path) => git('show', commit + ':' + path) });
    if (stage === 'discover') return await runSupervisedDiscovery(operator);
    if (stage === 'policy') await operator.installPolicy();
    if (stage === 'initial' || stage === 'ready') {
      const outcomes = await (stage === 'initial' ? operator.qualifyInitial() : operator.qualifyReady());
      if (mode === supervisedMode) return { status: 'PASS', stage };
      return summarizeSupervisedQualifications(stage, outcomes);
    }
    if (stage === 'prepare') await operator.prepare(company, job);
    if (stage === 'handoff') {
      const disposition = await operator.handoff(company, job, {
        id, validFrom: connection.now(), expiresAt: Number(rawDeadline),
      });
      const item = disposition[0];
      if (item?.status !== 'fulfilled' || item.value.outcome !== 'archived') return { status: 'BLOCKED', stage };
      return { status: 'PASS', stage, company, job, outcome: item.value.outcome };
    }
    return { status: 'PASS', stage };
  } catch {
    return { status: 'BLOCKED', stage: Object.hasOwn(widths, stage) ? stage : 'invalid',
      ...(stage === 'discover' && mode === supervisedBatchMode ? { reason: 'SHARED_DISCOVERY_FAILURE' } : {}) };
  } finally {
    await connection?.close();
  }
}

export async function runStandingStage(args) {
  const [modulePath, path, digest, databaseId] = args;
  let connection;
  let lock;
  let failedPhase = 'source';
  let machineMode;
  try {
    if (args.length !== 4 || !isAbsolute(modulePath) ||
        git('status', '--porcelain', '--untracked-files=no').trim() ||
        git('ls-files', '--others', '--', 'src', 'scripts').trim()) throw Error();
    const pin = { path, digest, databaseId, sourceSha: git('rev-parse', 'HEAD').trim() };
    const assertCurrent = () => readStandingApproval(pin);
    failedPhase = 'authority';
    const record = await assertCurrent();
    failedPhase = 'policy';
    const { policy } = record;
    const policySource = git('show', policy.commit + ':' + policy.path);
    if (ownerDigest(policySource) !== policy.sourceDigest) throw Error();
    const parsed = parsePolicy(policySource, policy.site);
    if (parsed.revision !== policy.revision || (await policyIdentity(parsed)).digest !== policy.digest) throw Error();
    failedPhase = 'binding';
    if (await realpath(modulePath) !== modulePath) throw Error();
    const info = await lstat(modulePath);
    if (!modulePath.endsWith('.mjs') || !info.isFile() || info.nlink !== 1 ||
        info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) throw Error();
    const source = await readFile(modulePath);
    if (ownerDigest(source) !== record.bindingDigest) throw Error();
    const directory = dirname(path);
    const lockPath = join(directory, 'standing.lock');
    failedPhase = 'invocation-lock';
    await mkdir(lockPath, { mode: 0o700 });
    lock = lockPath;
    await assertCurrent();
    failedPhase = 'binding';
    const moduleUrl = pathToFileURL(modulePath);
    moduleUrl.searchParams.set('binding', record.bindingDigest);
    const hook = registerHooks({
      load(url, context, nextLoad) {
        if (url === moduleUrl.href) return { format: 'module', source, shortCircuit: true };
        return nextLoad(url, context);
      },
    });
    let openStandingBinding;
    try { ({ openStandingBinding } = await import(moduleUrl.href)); }
    finally { hook.deregister(); }
    await assertCurrent();
    connection = await openStandingBinding({ record, assertCurrent });
    if (connection.databaseId !== databaseId) throw Error();
    for (const key of standingEvidenceDirectories) {
      const approved = record.evidence[key];
      if (connection[key] !== approved || await realpath(approved) !== approved) throw Error();
      const info = await lstat(approved);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) throw Error();
    }
    if (record.machineDraftTest) {
      failedPhase = 'machine-draft-test';
      machineMode = record.machineDraftTest.mode;
      if (!connection.machineDraftTest) throw Error();
      const jobs = (await runProtectedMachineDraft(pin, connection.machineDraftTest)).map(result =>
        result.status === 'fulfilled' ? { key: result.value.key, outcome: result.value.outcome } : { outcome: 'held' });
      return { status: jobs.every(job => job.outcome === 'archived') ? 'PASS' : 'PARTIAL',
        stage: machineMode, jobs };
    }
    const jobs = await runStandingStagingOperator(pin, { ...connection,
      readPolicySource: async (commit, policyPath) => git('show', commit + ':' + policyPath),
    }, async keys => {
      const admission = join(directory, 'standing-' + digest + '-jobs.json');
      try {
        await writeFile(admission, JSON.stringify(keys), { flag: 'wx', mode: 0o600, flush: true });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const admitted = JSON.parse(await readFile(admission, 'utf8'));
        if (keys.some(key => !admitted.includes(key))) throw Error();
      }
    }, phase => { failedPhase = phase; });
    return { status: jobs.some(job => job.state !== 'awaiting_editor') ? 'PARTIAL' : 'PASS', stage: standingMode, jobs };
  } catch (error) {
    if (failedPhase === 'machine-draft-test' && error instanceof MachineDraftEditorialHold)
      return { status: 'BLOCKED', stage: machineMode, failedPhase, outcome: error.state, reason: error.code };
    if (machineMode && ['MACHINE_ARRIVAL_AMBIGUOUS', 'MACHINE_ARRIVAL_REPLACED', 'MACHINE_ARRIVAL_UNSETTLED',
      'MACHINE_DRAFT_TEST_WATCH_TIMEOUT', 'MACHINE_DRAFT_TEST_INVENTORY_CHANGED', 'synthetic_source_mismatch'].includes(error?.message))
      return { status: 'BLOCKED', stage: machineMode, failedPhase, reason: error.message };
    const reason = ['STANDING_TRIAL_JOB_LIMIT_EXCEEDED', 'CONTINUATION_LOCK_MISMATCH',
      'CONTINUATION_EFFECTS_NOT_ABSENT', 'RECOVERY_OUTCOME_UNVERIFIED', 'PREVIOUS_WRITER_STILL_RUNNING',
      'JOURNAL_BINDING_INVALID', 'CONTINUATION_SOURCE_CHANGED'].includes(error?.message) ? error.message : undefined;
    return { status: 'BLOCKED', stage: standingMode, failedPhase, ...(reason ? { reason } : {}) };
  } finally {
    try { await connection?.close(); }
    finally { if (lock) await rmdir(lock); }
  }
}
