import { execFileSync } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSupervisedOperator } from '../src/supervised-operator.ts';
import { ownerDigest, readSupervisedApproval, supervisedBatchMode, supervisedMode } from '../src/supervised-approval.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

export async function openApprovedSupervisedBinding(approval, modulePath) {
  const record = await readSupervisedApproval(approval);
  if (ownerDigest(await readFile(modulePath)) !== record.bindingDigest) throw Error();
  const { openSupervisedBinding } = await import(pathToFileURL(modulePath).href);
  return openSupervisedBinding({ approval, record,
    assertCurrent: () => readSupervisedApproval(approval) });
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
    connection = await openApprovedSupervisedBinding(approval, modulePath);
    if (connection.databaseId !== databaseId) throw Error();
    const operator = await createSupervisedOperator({ ...connection, approval,
      readPolicySource: async (commit, path) => git('show', commit + ':' + path) });
    if (stage === 'discover') {
      const result = await operator.discoverAndQualify(connection.discoveryGraph);
      const qualified = result.jobs.some(job => job.state === 'qualified');
      const matched = result.jobs.some(job => job.state === 'approved_match');
      const incomplete = result.unboundCompanies.length > 0 ||
        result.jobs.some(job => job.state !== 'qualified' && job.state !== 'approved_match');
      return { status: qualified ? (incomplete ? 'PARTIAL' : 'PASS') :
        matched ? 'HISTORICAL' : 'BLOCKED', stage, ...result };
    }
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
