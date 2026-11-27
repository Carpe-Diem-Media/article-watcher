import { execFileSync } from 'node:child_process';
import { constants, existsSync, readFileSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline';
import { isatty } from 'node:tty';
import { createRequire, registerHooks } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function assert(condition, code) { if (!condition) throw new Error(code); }
async function privateDirectory(path) {
  const info = await lstat(path);
  assert(await realpath(path) === path && info.isDirectory() && info.uid === process.getuid() &&
    (info.mode & 0o7777) === 0o700, 'RECOVERY_PRIVATE_DIRECTORY');
}
async function noStop(directory) {
  for (const marker of ['STOP', 'WITHDRAWN']) {
    const info = await lstat(resolve(directory, marker)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    assert(!info, 'RECOVERY_STOPPED');
  }
}
async function privateBytes(path) {
  await privateDirectory(dirname(path));
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    assert(info.isFile() && info.nlink === 1 && info.uid === process.getuid() &&
      (info.mode & 0o7777) === 0o600 && info.size > 0 && info.size <= 262144, 'RECOVERY_PRIVATE_FILE');
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    assert(bytesRead === info.size, 'RECOVERY_PRIVATE_FILE');
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function confirmHuman(grant, pin, privateSourceDigest, verify) {
  const { uid, username } = userInfo();
  assert(uid > 0 && uid === process.getuid() && uid === process.geteuid() &&
    uid === grant.osOperator.uid && username === grant.osOperator.username, 'RECOVERY_OPERATOR_IDENTITY');
  assert(isatty(process.stdin.fd) && isatty(process.stdout.fd), 'RECOVERY_TTY_REQUIRED');
  const prompt = `CONFIRM ${grant.subject.key} ${grant.owner.reference} ${pin.digest}`;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise(resolve => {
    terminal.once('close', () => resolve(undefined));
    terminal.once('SIGINT', () => terminal.close());
    terminal.question(
      'Verify the separate Plane decision author, recovery scope, operator mapping and approval time.\n' +
      `Owner: ${grant.owner.actor}, approved: ${grant.owner.approvedAt}\n` +
      `Operator: ${grant.operator} (${username}, UID ${uid})\n` +
      `Draft ${grant.subject.postId}, attachment ${grant.subject.attachmentId}, effects: ${grant.subject.effects.join(', ')}\n` +
      `Window: ${new Date(grant.startsAt).toISOString()} to ${new Date(grant.expiresAt).toISOString()}\n` +
      'Then type this exact line:\n' + prompt + '\n> ', resolve);
  }).finally(() => terminal.close());
  assert(answer === prompt, 'RECOVERY_CONFIRMATION_DENIED');
  await verify();
  const directory = dirname(pin.path);
  const receiptPath = resolve(directory, `confirmation-${grant.subject.lockDigest}.json`);
  const receipt = JSON.stringify({ kind: 'supervised-recovery-confirmation-v1', operator: grant.operator,
    uid, username, confirmedAt: new Date().toISOString(), stdinTTY: true, stdoutTTY: true,
    ownerDecision: grant.owner.reference, grantDigest: pin.digest, privateSourceDigest,
    ...Object.fromEntries(['key', 'postId', 'attachmentId', 'lockDigest', 'claimDigest', 'priorAttemptId', 'effects']
      .map(key => [key, grant.subject[key]])), startsAt: grant.startsAt, expiresAt: grant.expiresAt });
  const file = await open(receiptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(receipt); await file.sync(); } finally { await file.close(); }
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await parent.sync(); } finally { await parent.close(); }
  return async () => assert(sha(await privateBytes(receiptPath)) === sha(receipt), 'RECOVERY_CONFIRMATION_CHANGED');
}

const accepted = {
  sourceSha: '7402e775c952086493a4b38b08888c3d6c461e57',
  sourceTree: '9f7cb3773889b3fa92d033209690cfd079111907',
  databaseId: 'vaw-39-replacement.fCsSQr',
  claimDigest: '7701a164f9a02aad2919bf78386c539bf1266637ab6440d3bbfe93e261c50094',
  destinationsDigest: 'bd7084e38264f9cc6a11662bd8ebe1bc580d449c0a18e8dbfe3dc3f8a8aa8230',
  originalApprovalDigest: '0eec8e711624975f24326332538e07f298e6c31e5858a755175ebf3a3209d757',
  key: 'package:onderwys-test-1:vaw-39-onderwys-test-003',
  peerKey: 'package:vakansie-test-2:vaw-39-vakansie-test-002',
  postId: 116552, attachmentId: 116553,
  snapshotDigest: 'bb33a6d7784164862828435c83e3c9bef0470c9d174d4844b410d70856f9fdc1',
  peerSnapshotDigest: 'ab824321c72962220740590d6497e587086cc6d0b0cdc62fbe88f5ce6cf7e213',
  lockDigest: '9d9b7cb57cd3158fd58edc4d482efc363e8c92ac37262e06bf418d371b7aff32',
  writerIdentityDigest: 'c4cc45ce3eb35ed6208240d38fcd56bc7d7fb0cbec037012ff212a69f68e43ec',
  writerPid: 323336, priorAttemptId: 'vaw39-handoff-onderwys-7de112cf-e826-4f12-9ee0-2925f30128a2',
  manifestDigest: 'e56192db4554d75943c4efcbd8ac98f93836a4ec6e7e240eecf1f2046bdb03f8',
  journalDigest: '39068fad90c446ea03c1ad6d62ba91b85a724d404e94b7d59cf3a996157cdfed',
  peerJournalDigest: 'dcbe75576277aebd52023f37f1cc47d9f9d6764044e5d96210d406c9d5dfc585',
  routeDigest: '9ba485272572ab6fbe6c757adbca179533438633b4c4a3d822a9e097873dcb77',
  policyDigest: '0f3b4755de6c308ab9c12e0da2693988c44ac9adf4b718e7965aa8fc7c395808',
  initialPassDigest: '19354fb45111f1388558ad71db7465a98e443627672e9e192ff0af5de2a8b501',
  finalPassDigest: 'b97abbf09f03d0d70c9a7d3c4f3ec4d21e285b7934a19f781c846c1aa4858528',
};
const bindingFiles = {
  'supervised-binding.mjs': '0e2207f283c272890bbfb75bed2d66ab59789e262abaa63ba96a5bb80b262aaa',
  'routed-providers.mjs': '1a5e9d132f16640f43f89a5f2234be7099308e8858c19dd516077c4e3f059333',
  'supervised-targets.mjs': '712c8775d41644334b1629ba720923cd789d3a101eb431683661d8f0c1bb5cfd',
  'supervised-staging-observer.mjs': 'f19dda475b0f9f6208455f5b82f0fc3d964473bd81c94d2ba7ae0835c0a1ff9a',
  'replacement-provisioning.json': '727aed0e783581e35de71c05df1f3418244f3aa31148adf0c54e072bec813a48',
};
const privateNames = ['run-supervised-recovery.mjs', 'recovery-caller.mjs', 'recovery-grant.mjs', 'continuation.mjs'];

async function main(args) {
  const [root, originalPath, bindingPath, grantPath, grantDigest, privateSourceDigest, ownerReference, envPath] = args;
  assert(args.length === 8 && [root, originalPath, bindingPath, grantPath, envPath].every(isAbsolute) &&
    /^[0-9a-f]{64}$/.test(privateSourceDigest) && bindingPath === resolve(dirname(bindingPath), 'supervised-binding.mjs'),
    'RECOVERY_USAGE');
  assert(process.versions.node.split('.')[0] === '24', 'RECOVERY_NODE_VERSION');
  assert(isatty(process.stdin.fd) && isatty(process.stdout.fd), 'RECOVERY_TTY_REQUIRED');
  const git = (...words) => execFileSync('git', ['-C', root, ...words], { encoding: 'utf8' });
  const source = pathToFileURL(resolve(root, 'src') + '/');
  const directory = dirname(fileURLToPath(import.meta.url));
  const verifySources = async () => {
    for (const dir of [directory, dirname(bindingPath), dirname(originalPath), dirname(grantPath)]) {
      await privateDirectory(dir);
      await noStop(dir);
    }
    assert(git('rev-parse', 'HEAD').trim() === accepted.sourceSha &&
      git('rev-parse', 'HEAD^{tree}').trim() === accepted.sourceTree &&
      !git('status', '--porcelain', '--untracked-files=no').trim() &&
      !git('ls-files', '--others', '--', 'src', 'scripts').trim(), 'RECOVERY_APPLICATION_DRIFT');
    const privateFiles = [];
    for (const name of privateNames) privateFiles.push([name, sha(await privateBytes(resolve(directory, name)))]);
    assert(sha(JSON.stringify(privateFiles)) === privateSourceDigest, 'RECOVERY_PRIVATE_SOURCE_DRIFT');
    for (const [name, expected] of Object.entries(bindingFiles)) {
      assert(sha(await privateBytes(resolve(dirname(bindingPath), name))) === expected, 'RECOVERY_BINDING_DRIFT');
    }
  };
  await verifySources();
  const require = createRequire(resolve(root, 'package.json'));
  const pinnedTS = JSON.parse(git('show', 'HEAD:package-lock.json')).packages['node_modules/typescript'];
  const installedTS = JSON.parse(readFileSync(require.resolve('typescript/package.json'), 'utf8'));
  assert(installedTS.name === 'typescript' && installedTS.version === pinnedTS.version &&
    /^sha512-/.test(pinnedTS.integrity), 'RECOVERY_TYPESCRIPT_VERSION');
  const ts = require('typescript');
  assert(ts.version === pinnedTS.version, 'RECOVERY_TYPESCRIPT_VERSION');
  const { readRecoveryGrant } = await import('./recovery-grant.mjs');
  const { composeRecovery, runRecovery } = await import('./recovery-caller.mjs');
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith(source.href)) {
        const typed = new URL(specifier + '.ts', context.parentURL);
        if (existsSync(fileURLToPath(typed))) return next(typed.href, context);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.startsWith(source.href) || !url.endsWith('.ts')) return next(url, context);
      return { shortCircuit: true, format: 'module', source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
      }).outputText };
    },
  });
  const src = name => import(new URL(name + '.ts', source));
  const approval = { mode: 'supervised-v0.4.0', path: originalPath, digest: accepted.originalApprovalDigest,
    databaseId: accepted.databaseId, sourceSha: accepted.sourceSha };
  const { readSupervisedApproval } = await src('supervised-approval');
  const record = await readSupervisedApproval(approval);
  assert(record.bindingDigest === bindingFiles['supervised-binding.mjs'] && record.policy.revision === 'vaw-39-test-1' &&
    record.jobs.map(({ setup }) => `package:${setup.company}:${setup.job}`).join('|') ===
      [accepted.key, accepted.peerKey].join('|') && record.jobs[0].setup.destination.category === 646 &&
    record.jobs[1].setup.destination.category === 581, 'RECOVERY_APPROVED_PAIR_DRIFT');
  const mod = Object.assign({}, ...await Promise.all([
    'ready-dispatch', 'dispatch-session', 'dispatch-graph', 'dispatch-wordpress-teams',
    'routing/lifecycle', 'routing/store', 'routing/policy', 'routing/route-package', 'staging-preflight',
    'trusted-ready-provider', 'routed-pass-store',
  ].map(src)));
  const pin = { path: grantPath, digest: grantDigest };
  const expected = { ownerActor: record.owner.actor, operator: record.operator, ownerReference,
    subject: { ...accepted, privateSourceDigest } };
  assert(![record.owner.reference, ...record.jobs.map(({ setup }) => setup.decision),
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-84a65bf2-cebb-4db8-acc3-59b6960b6bda',
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-e316ed56-9fb5-48b1-93c8-ca3a2d9ea01a',
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-2f8156e3-c557-40a8-89e1-97bb31de14fc',
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-a05f1da0-fba1-4be5-bd9a-2e0da1fa83d8']
    .includes(ownerReference), 'RECOVERY_OWNER_REFERENCE');
  const verify = async () => {
    await verifySources();
    await readSupervisedApproval(approval);
    return readRecoveryGrant(pin, expected, Date.now);
  };
  const grant = await verify();
  const receipt = await confirmHuman(grant, pin, privateSourceDigest, verify);
  await verify();
  await receipt();
  await privateBytes(envPath);
  process.loadEnvFile(envPath);
  const { openSupervisedBinding } = await import(pathToFileURL(bindingPath).href);
  return runRecovery(pin, {
    core: mod, now: Date.now, expected,
    async assertBaseline() { await verify(); await receipt(); },
    async compose(grant, assertDecision) {
      const host = await openSupervisedBinding({ approval, record, assertCurrent: assertDecision });
      try {
        assert(host.databaseId === accepted.databaseId, 'RECOVERY_ALLOCATION_DRIFT');
        return await composeRecovery(mod, host, record, approval, git, grant, assertDecision);
      } catch (error) { await host.close(); throw error; }
    },
  });
}

try {
  const [result] = await main(process.argv.slice(2));
  console.log(JSON.stringify({ status: 'PASS', outcome: result.value.outcome,
    postId: result.value.job.wp_post_id, attachmentId: result.value.job.wp_attachment_id }));
} catch (error) {
  console.log(JSON.stringify({ status: 'BLOCKED',
    code: /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'RECOVERY_GUARD_OR_PROVIDER_HOLD' }));
  process.exitCode = 1;
}
