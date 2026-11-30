import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const [command, argument] = process.argv.slice(2);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, data) => writeFileSync(path, JSON.stringify(data));
const vitest = resolve('node_modules/vitest/vitest.mjs');
const offlineConfig = ['--config', 'vitest.node.config.mts'];
const handoffFile = 'test/routed-staging-handoff.node.spec.ts';
const candidate = {
  sha: process.env.GITHUB_SHA ?? 'local',
  run: process.env.GITHUB_RUN_ID ?? 'local',
  attempt: process.env.GITHUB_RUN_ATTEMPT ?? 'local',
};
const inheritedSkips = [
  'records both claims in the interrupted dispatch subprocess',
  'interrupts a recovery subprocess after its audit commits',
].map(name => ({
  file: 'test/dispatch-composition.node.spec.ts', name, status: 'skipped',
}));

function invoke(args) {
  const result = spawnSync(process.execPath, [vitest, ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Vitest must exit successfully');
}

function discover(config, kind) {
  const report = `ci-plan/${kind}.json`;
  const filesReport = `ci-plan/${kind}-files.json`;
  invoke(['list', '--filesOnly', `--json=${filesReport}`, ...config]);
  invoke(['list', '--no-static-parse', '--maxWorkers=2', `--json=${report}`, ...config]);
  // Dynamic collection expands test.each but omits disabled cases.
  assert.deepEqual(
    [...new Set(read(report).map(test => test.file))].sort(),
    read(filesReport).map(test => test.file).sort(),
    `Every ${kind} test file must contribute runnable cases`,
  );
  const cases = read(report).map(({ file, name }) => ({
    file: relative(process.cwd(), file), name: name.replaceAll(' > ', ' '), status: 'passed',
  }));
  assert(cases.length > 0, `Empty ${kind} inventory`);
  return cases;
}

function plan(count) {
  assert([2, 4, 6, 8].includes(count), 'Unsupported shard count');
  mkdirSync('ci-plan', { recursive: true });
  const worker = discover([], 'worker');
  const offline = [...discover(offlineConfig, 'offline'), ...inheritedSkips];
  const weights = read('.github/ci-offline-timings.json');
  const files = [...new Set(offline.map(test => test.file))];
  const fileWeight = file => weights[file] ?? 1000;
  files.sort((a, b) => fileWeight(b) - fileWeight(a) || a.localeCompare(b));
  assert(files.includes(handoffFile), 'Missing routed staging handoff coverage');
  // The fresh handoff timed out when run alongside another workerd-heavy file.
  const bins = Array.from({ length: count - 1 }, () => ({ files: [], weight: 0 }));
  for (const file of files.filter(file => file !== handoffFile)) {
    const bin = bins.reduce((lightest, next) => next.weight < lightest.weight ? next : lightest);
    bin.files.push(file);
    bin.weight += fileWeight(file);
  }
  bins.unshift({ files: [handoffFile], weight: fileWeight(handoffFile) });
  assert(bins.every(bin => bin.files.length > 0));
  const groups = { worker };
  for (const [index, bin] of bins.entries()) {
    const key = `offline-${index + 1}`;
    groups[key] = offline.filter(test => bin.files.includes(test.file));
    console.log(`${key}: ${bin.files.length} files, estimated ${Math.round(bin.weight / 1000)} runner seconds`);
  }
  write('ci-plan/plan.json', { candidate, groups });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `shards=${JSON.stringify(Object.keys(groups).slice(1))}\n`);
  }
}

function getPlan() {
  const plan = read('ci-plan/plan.json');
  assert.deepEqual(plan.candidate, candidate, 'Plan must match this SHA, workflow run and attempt');
  return plan.groups;
}

function run(group) {
  const expected = getPlan()[group];
  assert(expected?.length, `Unknown test group ${group}`);
  const isWorker = group === 'worker';
  const files = [...new Set(expected.map(test => test.file))];
  invoke(['run', ...(isWorker ? [] : [...offlineConfig, '--maxWorkers=2', ...files]),
    '--reporter=default', '--reporter=json', '--outputFile.json=ci-test-result.json']);
  const report = read('ci-test-result.json');
  assert.equal(report.success, true);
  const cases = report.testResults.flatMap(file => file.assertionResults.map(test => ({
    file: relative(process.cwd(), file.name), name: test.fullName, status: test.status,
  })));
  const timings = report.testResults.map(file => ({
    file: relative(process.cwd(), file.name), milliseconds: Math.round(file.endTime - file.startTime),
  }));
  reconcile(cases, expected, group);
  write('ci-evidence.json', { candidate, group, cases, timings });
}

function reconcile(actual, expected, group) {
  const identities = cases => cases.map(({ file, name, status }) => JSON.stringify([file, name, status])).sort();
  assert.deepEqual(identities(actual), identities(expected), `Test inventory mismatch in ${group}`);
}

function verify() {
  let total = 0;
  for (const [group, expected] of Object.entries(getPlan())) {
    const evidence = read(`ci-reports/evidence-${group}-${candidate.attempt}/ci-evidence.json`);
    assert.deepEqual(evidence.candidate, candidate, 'Results belong to a different candidate or attempt');
    assert.equal(evidence.group, group);
    reconcile(evidence.cases, expected, group);
    total += expected.length;
    for (const { file, milliseconds } of evidence.timings) console.log(`${group}\t${milliseconds}ms\t${file}`);
  }
  console.log(`Verified ${total} test outcomes, including ${inheritedSkips.length} inherited skips.`);
}

switch (command) {
  case 'plan': plan(Number(argument)); break;
  case 'run': run(argument); break;
  case 'verify': verify(); break;
  default: throw new Error('Expected plan, run or verify');
}
