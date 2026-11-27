import { execFileSync, fork } from 'node:child_process';
import { constants, existsSync, readFileSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { getCACertificates } from 'node:tls';
import { parseEnv } from 'node:util';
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

function requireOperator(grant) {
  const { uid, username } = userInfo();
  assert(uid > 0 && uid === process.getuid() && uid === process.geteuid() &&
    uid === grant.osOperator.uid && username === grant.osOperator.username, 'RECOVERY_OPERATOR_IDENTITY');
  assert(isatty(process.stdin.fd) && isatty(process.stdout.fd), 'RECOVERY_TTY_REQUIRED');
  return { uid, username };
}

async function confirmHuman(grant, pin, privateSourceDigest, verify) {
  const { uid, username } = requireOperator(grant);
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
      `Review the actual Teams workflow destination and evidence SHA-256 ${grant.admission.recipient.digest}.\n` +
      'Then type this exact line:\n' + prompt + '\n> ', resolve);
  }).finally(() => terminal.close());
  assert(answer === prompt, 'RECOVERY_CONFIRMATION_DENIED');
  await verify();
  const directory = dirname(pin.path);
  const receiptPath = resolve(directory, `confirmation-${grant.subject.lockDigest}.json`);
  const receipt = JSON.stringify({ kind: 'supervised-recovery-confirmation-v1', operator: grant.operator,
    uid, username, confirmedAt: new Date().toISOString(), stdinTTY: true, stdoutTTY: true,
    ownerDecision: grant.owner.reference, grantDigest: pin.digest, privateSourceDigest, startup: grant.startup, admission: grant.admission,
    ...Object.fromEntries(['key', 'postId', 'attachmentId', 'lockDigest', 'claimDigest', 'priorAttemptId', 'effects']
      .map(key => [key, grant.subject[key]])), startsAt: grant.startsAt, expiresAt: grant.expiresAt });
  const file = await open(receiptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(receipt); await file.sync(); } finally { await file.close(); }
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await parent.sync(); } finally { await parent.close(); }
  return sha(receipt);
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
// Independently reconciled host allocation. A replacement grant cannot retarget it.
const reviewedAllocation = {
  root: resolve(userInfo().homedir, '.local/state/article-watcher/vaw-39-replacement.fCsSQr'),
  manifestDigest: '55e8e18dfc8f47ee08a9c0f873f9f397db5d604e91887925d35cd6f2ffae379a',
  directories: Object.fromEntries([
    ['databaseDirectory', 'd1', '105828195'], ['passDirectory', 'pass', '105828196'],
    ['producerDirectory', 'producer', '105828197'], ['dispatchDirectory', 'dispatch', '105828198'],
  ].map(([key, name, inode]) => [key, { name, identity: { device: '66306', inode } }])),
  database: { device: '66306', inode: '105828212' },
};
const configTargetsPath = resolve(userInfo().homedir, '.config/article-watcher/targets.json');
const acceptedOriginalBinding = '0e2207f283c272890bbfb75bed2d66ab59789e262abaa63ba96a5bb80b262aaa';
const approvalLoaderDigest = '5bfef8d2eb1666948157e0d8f8096274108bce5520bc320e4328e60e0876c887';
const bindingFiles = {
  'supervised-binding.mjs': 'b61bcf860903f9cdbf3c61603bea13fd1ccf268790829f6665e4ae3b070af693',
  'routed-providers.mjs': '2fe482df2b90de92f895c1435ca8b33f66c30ccb416d3fe01b38a548b213e0d4',
  'supervised-targets.mjs': '712c8775d41644334b1629ba720923cd789d3a101eb431683661d8f0c1bb5cfd',
  'supervised-staging-observer.mjs': 'cd945f9c6a853860122066a628c786290cea706c4a661e412ff774d6e8a740dd',
  'recovery-process.mjs': '3ef1f0fec150d77dbcd2dee0eca1b392702c7599aa135bd2811847cddd292407',
  'replacement-provisioning.json': '727aed0e783581e35de71c05df1f3418244f3aa31148adf0c54e072bec813a48',
};
const toolchainManifestDigest = '385171c4cececca4a53836ca9520deb0f953eca22c0d5ded2d77f6a4af029425';
const privateNames = ['run-supervised-recovery.mjs', 'recovery-caller.mjs', 'recovery-grant.mjs', 'continuation.mjs', 'recovery-process.mjs', 'recovery-evidence.mjs',
  'fingerprint-recovery-toolchain.mjs', 'recovery-toolchain-manifest.json'];

const delegatedTokenKey = 'ARTICLE_WATCHER_TEAMS_READ_TOKEN';
let inheritedToken;
const wranglerAuth = {};
const scopedKeys = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];
const ambientStartup = new Set(['HOME', 'XDG_CONFIG_HOME', 'NODE_EXTRA_CA_CERTS', delegatedTokenKey, ...scopedKeys]);
for (const name of Object.keys(process.env)) if (!ambientStartup.has(name)) delete process.env[name];

function captureCredentials() {
  inheritedToken = process.env[delegatedTokenKey];
  delete process.env[delegatedTokenKey];
  for (const key of scopedKeys) {
    if (process.env[key]) wranglerAuth[key] = process.env[key];
    delete process.env[key];
  }
}

async function main(args, inherited) {
  const [root, originalPath, bindingPath, grantPath, grantDigest, privateSourceDigest, ownerReference, envPath, nodeDigest] = args;
  assert(args.length === 9 && [root, originalPath, bindingPath, grantPath, envPath].every(isAbsolute) &&
    /^[0-9a-f]{64}$/.test(privateSourceDigest) && bindingPath === resolve(dirname(bindingPath), 'supervised-binding.mjs'),
    'RECOVERY_USAGE');
  assert(process.versions.node.split('.')[0] === '24', 'RECOVERY_NODE_VERSION');
  assert(isatty(process.stdin.fd) && isatty(process.stdout.fd), 'RECOVERY_TTY_REQUIRED');
  assert(realpathSync(process.execPath) === process.execPath &&
    sha(readFileSync(process.execPath)) === nodeDigest, 'RECOVERY_NODE_DIGEST');
  for (const tool of ['/usr/bin/git', '/usr/bin/ss']) {
    const st = lstatSync(tool);
    assert(realpathSync(tool) === tool && st.isFile() && st.uid === 0 && !(st.mode & 0o022),
      'RECOVERY_SYSTEM_TOOL');
  }
  const git = (...words) => execFileSync('/usr/bin/git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, ...words], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' } });
  const source = pathToFileURL(resolve(root, 'src') + '/');
  const directory = dirname(fileURLToPath(import.meta.url));
  let tracked;
  const applicationFile = async name => {
    const path = resolve(root, name);
    const info = await lstat(path).catch(() => null);
    assert(tracked.has(name) && info?.isFile() && info.nlink === 1 && await realpath(path) === path,
      'RECOVERY_APPLICATION_SOURCE');
    return path;
  };
  const verifySources = async () => {
    for (const dir of [directory, dirname(bindingPath), dirname(originalPath), dirname(grantPath)]) {
      await privateDirectory(dir);
      await noStop(dir);
    }
    assert(git('rev-parse', 'HEAD').trim() === accepted.sourceSha &&
      git('rev-parse', 'HEAD^{tree}').trim() === accepted.sourceTree &&
      !git('status', '--porcelain', '--untracked-files=no').trim() &&
      !git('ls-files', '--others', '--', 'src', 'scripts').trim(), 'RECOVERY_APPLICATION_DRIFT');
    tracked = new Map(git('ls-tree', '-r', '-z', 'HEAD', '--', 'src', 'scripts').split('\0').filter(Boolean)
      .map(line => {
        assert(/^100(?:644|755) blob [0-9a-f]{40}\t/.test(line), 'RECOVERY_APPLICATION_SOURCE');
        const [metadata, name] = line.split('\t');
        return [name, metadata.split(' ')[2]];
      }));
    const loader = await applicationFile('src/supervised-approval.ts');
    assert(sha(readFileSync(loader)) === approvalLoaderDigest, 'RECOVERY_APPROVAL_LOADER_DRIFT');
    const privateFiles = [];
    for (const name of privateNames) privateFiles.push([name, sha(await privateBytes(resolve(directory, name)))]);
    privateFiles.push(['src/supervised-approval.ts', approvalLoaderDigest]);
    assert(sha(JSON.stringify(privateFiles)) === privateSourceDigest, 'RECOVERY_PRIVATE_SOURCE_DRIFT');
    for (const [name, expected] of Object.entries(bindingFiles)) {
      assert(sha(await privateBytes(resolve(dirname(bindingPath), name))) === expected, 'RECOVERY_BINDING_DRIFT');
    }
  };
  await verifySources();
  const require = createRequire(resolve(root, 'package.json'));
  const manifestBytes = await privateBytes(resolve(directory, 'recovery-toolchain-manifest.json'));
  assert(sha(manifestBytes) === toolchainManifestDigest, 'RECOVERY_TOOLCHAIN_MANIFEST_DIGEST');
  const manifest = JSON.parse(manifestBytes);
  const { verifyToolchain } = await import('./fingerprint-recovery-toolchain.mjs');
  const { compiler, wrangler } = verifyToolchain(root, manifest);
  captureCredentials();
  const ts = require(compiler);
  const { readRecoveryGrant } = await import('./recovery-grant.mjs');
  const { composeRecovery, runRecovery } = await import('./recovery-caller.mjs');
  const { verifyPhysicalAllocation, verifyOriginalTargets, verifyRecipient } = await import('./recovery-evidence.mjs');
  const { startupEnvironment, withCredentials } = await import('./recovery-process.mjs');
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith(source.href)) {
        const typed = new URL(specifier + '.ts', context.parentURL);
        if (existsSync(fileURLToPath(typed))) {
          const path = fileURLToPath(typed);
          assert(tracked.has(path.slice(root.length + 1)), 'RECOVERY_APPLICATION_SOURCE');
          return next(typed.href, context);
        }
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.startsWith(source.href)) return next(url, context);
      const path = fileURLToPath(url);
      const blob = tracked.get(path.slice(root.length + 1));
      const info = lstatSync(path);
      assert(blob && realpathSync(path) === path && info.isFile() && info.nlink === 1, 'RECOVERY_APPLICATION_SOURCE');
      const bytes = readFileSync(path);
      const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      assert(hash === blob, 'RECOVERY_APPLICATION_BLOB_DRIFT');
      if (!url.endsWith('.ts')) return next(url, context);
      return { shortCircuit: true, format: 'module', source: ts.transpileModule(bytes.toString('utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
      }).outputText };
    },
  });
  const src = name => import(new URL(name + '.ts', source));
  const approval = { mode: 'supervised-v0.4.0', path: originalPath, digest: accepted.originalApprovalDigest,
    databaseId: accepted.databaseId, sourceSha: accepted.sourceSha };
  const { readSupervisedApproval } = await src('supervised-approval');
  const record = await readSupervisedApproval(approval);
  assert(record.bindingDigest === acceptedOriginalBinding && record.policy.revision === 'vaw-39-test-1' &&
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
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-f36df16c-af95-4eb3-b33b-9a8d73753745',
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-84a65bf2-cebb-4db8-acc3-59b6960b6bda',
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-e316ed56-9fb5-48b1-93c8-ca3a2d9ea01a',
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-2f8156e3-c557-40a8-89e1-97bb31de14fc',
    'https://app.plane.so/symphony-development/browse/VAW-39#comment-a05f1da0-fba1-4be5-bd9a-2e0da1fa83d8']
    .includes(ownerReference), 'RECOVERY_OWNER_REFERENCE');
  const startup = async grant => {
    const envBytes = await privateBytes(envPath);
    const caBytes = await privateBytes(grant.startup.caPath);
    assert(sha(envBytes) === grant.startup.envDigest && sha(caBytes) === grant.startup.caDigest,
      'RECOVERY_STARTUP_DRIFT');
    const env = parseEnv(envBytes.toString('utf8'));
    assert(!env.NODE_OPTIONS && !env.NODE_PATH && !env.NODE_TLS_REJECT_UNAUTHORIZED &&
      !env[delegatedTokenKey] && (!env.NODE_EXTRA_CA_CERTS || env.NODE_EXTRA_CA_CERTS === grant.startup.caPath),
      'RECOVERY_STARTUP_ENV');
    const pem = caBytes.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    assert(pem?.length, 'RECOVERY_CA_INVALID');
    return { env, fingerprints: pem.map(cert => new X509Certificate(cert).fingerprint256).sort().join(',') };
  };
  const manifestPath = resolve(dirname(bindingPath), 'trial-allocation.private.json');
  let allocation;
  const verifyTools = async grant => {
    const config = resolve(root, 'wrangler.jsonc');
    const configInfo = lstatSync(config);
    assert(realpathSync(config) === config && configInfo.isFile() && configInfo.nlink === 1 &&
      sha(readFileSync(config)) === sha(git('show', 'HEAD:wrangler.jsonc')), 'RECOVERY_WRANGLER_CONFIG_DRIFT');
    const cliInfo = lstatSync(wrangler);
    assert(cliInfo.isFile() && cliInfo.nlink === 1 && !(cliInfo.mode & 0o022) && realpathSync(wrangler) === wrangler &&
      grant.admission.tools.nodeDigest === nodeDigest && sha(readFileSync(process.execPath)) === nodeDigest &&
      sha(readFileSync(wrangler)) === grant.admission.tools.wranglerDigest, 'RECOVERY_TOOLCHAIN_DRIFT');
  };
  const verify = async () => {
    await verifySources();
    await readSupervisedApproval(approval);
    const grant = await readRecoveryGrant(pin, expected, Date.now);
    await startup(grant);
    allocation = await verifyPhysicalAllocation(grant.admission.allocation, manifestPath, record.databaseId, reviewedAllocation);
    await verifyOriginalTargets(grant.admission.targets, allocation, record, grant, configTargetsPath);
    await verifyRecipient(grant.admission.recipient, record, grant, Date.now());
    await verifyTools(grant);
    return grant;
  };
  const grant = await verify();
  requireOperator(grant);
  if (!inherited) {
    assert(typeof inheritedToken === 'string' && inheritedToken.length > 0, 'RECOVERY_TEAMS_SESSION_MISSING');
    const receiptDigest = await confirmHuman(grant, pin, privateSourceDigest, verify);
    await verify();
    const child = fork(fileURLToPath(import.meta.url), ['--confirmed-worker', ...args], {
      execArgv: [], env: startupEnvironment(process.env, grant.startup.caPath),
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    try {
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => {
          if (signal) reject(Error('RECOVERY_WORKER_SIGNAL'));
          else { process.exitCode = code ?? 1; resolve(); }
        });
        child.send({ receiptDigest, token: inheritedToken, wranglerAuth }, error => { if (error) reject(error); });
        inheritedToken = undefined;
      });
    } finally { if (child.connected) child.disconnect(); }
    return null;
  }

  const assertReceipt = async () => {
    assert(process.connected && /^[0-9a-f]{64}$/.test(inherited.receiptDigest), 'RECOVERY_WORKER_AUTHORITY');
    const receiptPath = resolve(dirname(pin.path), `confirmation-${grant.subject.lockDigest}.json`);
    const bytes = await privateBytes(receiptPath);
    assert(sha(bytes) === inherited.receiptDigest, 'RECOVERY_CONFIRMATION_CHANGED');
    const receipt = JSON.parse(bytes);
    assert(receipt.kind === 'supervised-recovery-confirmation-v1' && receipt.grantDigest === pin.digest &&
      receipt.ownerDecision === ownerReference && receipt.privateSourceDigest === privateSourceDigest &&
      receipt.uid === grant.osOperator.uid && receipt.username === grant.osOperator.username &&
      receipt.stdinTTY === true && receipt.stdoutTTY === true, 'RECOVERY_CONFIRMATION_CHANGED');
  };
  const { env, fingerprints } = await startup(grant);
  assert(process.env.NODE_EXTRA_CA_CERTS === grant.startup.caPath &&
    getCACertificates('extra').map(cert => new X509Certificate(cert).fingerprint256).sort().join(',') === fingerprints,
    'RECOVERY_CA_NOT_LOADED');
  await assertReceipt();
  const { openSupervisedBinding } = await import(pathToFileURL(bindingPath).href);
  try {
    return await withCredentials(env, inherited.token, grant.startup.caPath, async credentials =>
      runRecovery(pin, {
        core: mod, now: Date.now, expected,
        async assertBaseline() { await verify(); await assertReceipt(); },
        async compose(grant, assertDecision) {
          const host = await openSupervisedBinding({ approval, record, assertCurrent: assertDecision, credentials, verifiedAllocation: allocation,
            recoveryEffects: grant.subject.effects,
            tools: { applicationRoot: root, node: process.execPath, wrangler, verify: async () => {
              await verifyTools(grant);
              assert(verifyToolchain(root, manifest).wrangler === wrangler, 'RECOVERY_TOOLCHAIN_DRIFT');
            } },
            toolEnvironment: { ...process.env, ...inherited.wranglerAuth } });
          try {
            assert(host.databaseId === accepted.databaseId, 'RECOVERY_ALLOCATION_DRIFT');
            return await composeRecovery(mod, host, record, approval, git, grant, assertDecision, () => verifyRecipient(grant.admission.recipient, record, grant, Date.now()));
          } catch (error) { await host.close(); throw error; }
        },
      }));
  } finally { inherited.token = undefined; }
}

try {
  let args = process.argv.slice(2);
  let inherited;
  if (args[0] === '--confirmed-worker') {
    assert(process.connected && typeof process.send === 'function', 'RECOVERY_WORKER_AUTHORITY');
    args = args.slice(1);
    const parent = readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0').slice(0, -1);
    assert(realpathSync(`/proc/${process.ppid}/exe`) === realpathSync(process.execPath) &&
      JSON.stringify(parent.slice(1)) === JSON.stringify([process.argv[1], ...args]), 'RECOVERY_WORKER_AUTHORITY');
    inherited = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('RECOVERY_WORKER_AUTHORITY')), 10_000);
      process.once('message', value => { clearTimeout(timeout); resolve(value); });
      process.once('disconnect', () => { clearTimeout(timeout); reject(Error('RECOVERY_WORKER_AUTHORITY')); });
    });
    assert(typeof inherited?.token === 'string' && inherited.token.length > 0, 'RECOVERY_WORKER_AUTHORITY');
  }
  try {
    const result = await main(args, inherited);
    if (result) console.log(JSON.stringify({ status: 'PASS', outcome: result[0].value.outcome,
      postId: result[0].value.job.wp_post_id, attachmentId: result[0].value.job.wp_attachment_id }));
  } finally {
    inheritedToken = undefined;
    if (inherited) { inherited.token = undefined; inherited.wranglerAuth = undefined; }
    if (process.connected) process.disconnect();
  }
} catch (error) {
  console.log(JSON.stringify({ status: 'BLOCKED',
    code: /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'RECOVERY_GUARD_OR_PROVIDER_HOLD' }));
  process.exitCode = 1;
}
