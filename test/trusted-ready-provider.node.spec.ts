import { mkdtemp, chmod, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { preparedArticleKey } from '../src/article-pipeline';
import { createReadyAuthority, createFileProducerSession, recoverFileProducerOwnership, type SignedReceipt } from '../src/trusted-ready-provider';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const keys = () => generateKeyPairSync('ed25519');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receipt = (payload: unknown, key: ReturnType<typeof keys>['privateKey']): SignedReceipt => {
  const text = JSON.stringify(payload);
  return { payload: text, signature: sign(null, Buffer.from(text), key).toString('base64') };
};

export async function sessionFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'vaw45-session-'));
  dirs.push(directory);
  await chmod(directory, 0o700);
  const producer = keys();
  const setup = { databaseId: 'test-d1', company: 'company-1', job: 'e2e-20261123-company-1', sourceSha: 'a'.repeat(40), operator: 'human' } as any;
  const make = () => createFileProducerSession({ directory, setup, producerKey: producer.publicKey,
    signCheckpoint: async payload => receipt(payload, producer.privateKey), validateCheckpoint: () => {} });
  return { directory, setup, make, producer };
}

it('persists one authenticated checkpoint independently and reuses it on replay', async () => {
  const f = await sessionFixture();
  const checkpoint = { key: preparedArticleKey(f.setup.company, f.setup.job), setupDigest: digest(f.setup),
    intakeDigest: 'intake', manifest: 'manifest', decision: {} } as any;
  await f.make()(checkpoint.key, async session => {
    expect(await session.read()).toBeNull();
    await session.record(checkpoint);
    await session.record(checkpoint);
    await expect(session.record({ ...checkpoint, manifest: 'forged' })).rejects.toThrow();
  });
  await f.make()(checkpoint.key, async session => { expect(await session.read()).toEqual(checkpoint); });
});

it('retains ownership after an interrupted operation and refuses automatic takeover', async () => {
  const f = await sessionFixture();
  await expect(f.make()(preparedArticleKey(f.setup.company, f.setup.job), async () => { throw new Error('interrupted'); })).rejects.toThrow('interrupted');
  await expect(f.make()(preparedArticleKey(f.setup.company, f.setup.job), async () => {})).rejects.toThrow('OWNERSHIP_HELD');
});

it('rejects a forged journal rather than reconstructing it', async () => {
  const f = await sessionFixture();
  const cp = { key: preparedArticleKey(f.setup.company, f.setup.job), manifest: 'manifest', setupDigest: digest(f.setup) } as any;
  await f.make()(preparedArticleKey(f.setup.company, f.setup.job), async session => { await session.record(cp); });
  const { readdir } = await import('node:fs/promises');
  const path = join(f.directory, (await readdir(f.directory)).find(file => file.endsWith('.journal'))!);
  const envelope = JSON.parse(await readFile(path, 'utf8'));
  envelope.payload += ' ';
  await writeFile(path, JSON.stringify(envelope));
  await expect(f.make()(preparedArticleKey(f.setup.company, f.setup.job), async session => { await session.read(); })).rejects.toThrow('SIGNATURE');
});

it('rejects missing or forged authority before any review request', async () => {
  const authority = keys(), editor = keys();
  const setup = { company: 'company-1', job: 'e2e-20261123-company-1', operator: 'human', editor: 'editor' } as any;
  const options = { setup, authorityKey: authority.publicKey, editorKey: editor.publicKey, now: () => 1000,
    grant: receipt({ kind: 'ready-grant-v1', setupDigest: digest(setup), operator: 'human', editor: 'editor',
      issuedAt: 900, expiresAt: 1100, permissions: ['raw:read', 'ready:create', 'editor:decide'], human: true }, authority.privateKey),
    requestDecision: async () => { throw new Error('must not request'); } };
  const verifier = createReadyAuthority(options);
  await verifier.verifySetup(setup);
  await expect(createReadyAuthority({ ...options, grant: { ...options.grant, signature: 'bad' } }).verifySetup(setup))
    .rejects.toThrow('SIGNATURE');
  await expect(createReadyAuthority({ ...options, now: () => 1200 }).verifySetup(setup)).rejects.toThrow('STALE');
});

it('prevents a second independent process from entering the same job', async () => {
  const f = await sessionFixture();
  const { spawn } = await import('node:child_process');
  // Bundle the actual provider for Node's separate process; no duplicate lock implementation.
  const { build } = await import('esbuild');
  const modulePath = join(f.directory, 'provider.cjs');
  await build({ entryPoints: ['src/trusted-ready-provider.ts'], outfile: modulePath, bundle: true,
    platform: 'node', format: 'cjs' });
  const script = `import {createPublicKey} from 'node:crypto';
    import {createFileProducerSession} from ${JSON.stringify('file://' + modulePath)};
    const run = createFileProducerSession({ directory: process.argv[1], setup: JSON.parse(process.argv[2]),
      producerKey: createPublicKey(process.argv[3]), signCheckpoint: async () => { throw Error('unused'); }, validateCheckpoint() {} });
    try { await run(${JSON.stringify('package:company-1:e2e-20261123-company-1')}, async () => { process.stdout.write('ENTERED'); }); }
    catch (e) { process.stdout.write(e.message); process.exitCode = 2; }`;
  const child = () => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const processChild = spawn(process.execPath, ['--input-type=module', '-e', script, f.directory,
      JSON.stringify(f.setup), f.producer.publicKey.export({ type: 'spki', format: 'pem' }).toString()], { env: {} });
    let output = '';
    processChild.stdout.on('data', data => { output += data; });
    processChild.stderr.on('data', data => { output += data; });
    processChild.on('error', reject);
    processChild.on('close', code => resolve({ code, output }));
  });
  await f.make()(preparedArticleKey(f.setup.company, f.setup.job), async () => {
    const result = await child();
    expect(result.code).toBe(2);
    expect(result.output).toContain('OWNERSHIP_HELD');
  });
  expect(await child()).toEqual({ code: 0, output: 'ENTERED' });
});

it('detects ownership loss and prevents checkpoint recording', async () => {
  const f = await sessionFixture();
  const { readdir } = await import('node:fs/promises');
  await expect(f.make()(preparedArticleKey(f.setup.company, f.setup.job), async session => {
    const path = join(f.directory, (await readdir(f.directory)).find(file => file.endsWith('.lock'))!);
    await writeFile(path, 'different owner');
    await session.assertOwner();
  })).rejects.toThrow('OWNERSHIP_LOST');
  expect((await readdir(f.directory)).some(file => file.endsWith('.journal'))).toBe(false);
});

it.each(['missing', 'forged', 'stale', 'wrong report', 'wrong company', 'automatic'])('rejects %s editor proof', async fault => {
  const authority = keys(), editor = keys();
  const binding = { companyId: 'company-1', jobId: 'job', revision: 'rev', attempt: 1,
    candidateHash: createHash('sha256').update('candidate').digest('hex'), reportHash: createHash('sha256').update('report').digest('hex') };
  const setup = { company: binding.companyId, job: binding.jobId, editorialRevision: binding.revision,
    operator: 'operator', editor: 'editor', featured: { sourceId: 'image' } } as any;
  const decision = { actor: 'editor', action: 'approve', reason: 'Explicit review', binding: { ...binding } };
  if (fault === 'wrong report') decision.binding.reportHash = '0'.repeat(64);
  if (fault === 'wrong company') decision.binding.companyId = 'company-2';
  const proof = receipt({ kind: 'ready-editor-v1', setupDigest: digest(setup), human: fault !== 'automatic',
    issuedAt: 900, expiresAt: fault === 'stale' ? 999 : 1100, decision }, fault === 'forged' ? authority.privateKey : editor.privateKey);
  const verifier = createReadyAuthority({ setup, now: () => 1000, authorityKey: authority.publicKey,
    editorKey: editor.publicKey, grant: receipt({ kind: 'ready-grant-v1', setupDigest: digest(setup),
      operator: 'operator', editor: 'editor', issuedAt: 900, expiresAt: 1100, human: true,
      permissions: ['raw:read', 'ready:create', 'editor:decide'] }, authority.privateKey),
    requestDecision: async () => fault === 'missing' ? undefined as any : proof });
  await expect(verifier.review({ binding, article: 'candidate', report: 'report', featured: setup.featured })).rejects.toThrow();
});


it('requires authenticated exact stopped-writer recovery and verified uncertain outcomes', async () => {
  const f = await sessionFixture();
  const { spawn } = await import('node:child_process');
  const { build } = await import('esbuild');
  const { readdir } = await import('node:fs/promises');
  const modulePath = join(f.directory, 'provider.cjs');
  await build({ entryPoints: ['src/trusted-ready-provider.ts'], outfile: modulePath, bundle: true, platform: 'node', format: 'cjs' });
  const script = `import { createPublicKey } from 'node:crypto';
    import {createFileProducerSession} from ${JSON.stringify('file://' + modulePath)};
    const run = createFileProducerSession({ directory: process.argv[1], setup: JSON.parse(process.argv[2]),
      producerKey: createPublicKey(process.argv[3]), signCheckpoint: async () => {throw Error('unused')}, validateCheckpoint(){} });
    try { await run(${JSON.stringify(preparedArticleKey(f.setup.company, f.setup.job))}, async () => { throw Error('interrupted'); }); }
    catch { process.exitCode = 2; }`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.directory, JSON.stringify(f.setup),
      f.producer.publicKey.export({ type: 'spki', format: 'pem' }).toString()], { env: {} });
    child.on('error', reject); child.on('exit', code => code === 2 ? resolve() : reject(Error('child did not retain lock')));
  });
  const path = join(f.directory, (await readdir(f.directory)).find(file => file.endsWith('.lock'))!);
  const lockDigest = createHash('sha256').update(await readFile(path)).digest('hex');
  const authority = keys();
  const payload = { kind: 'ready-ownership-recovery-v1', setupDigest: digest(f.setup), lockDigest,
    operator: f.setup.operator, stoppedWriter: true, issuedAt: 900, expiresAt: 1100 };
  const options = { directory: f.directory, setup: f.setup, authorityKey: authority.publicKey, now: 1000,
    receipt: receipt(payload, authority.privateKey), reconcile: async () => true };
  await expect(recoverFileProducerOwnership({ ...options, receipt: receipt({ ...payload, lockDigest: 'wrong' }, authority.privateKey) }))
    .rejects.toThrow('RECOVERY_BINDING');
  await expect(recoverFileProducerOwnership({ ...options, reconcile: async () => false })).rejects.toThrow('OUTCOME_UNVERIFIED');
  await recoverFileProducerOwnership(options);
  await f.make()(preparedArticleKey(f.setup.company, f.setup.job), async session => { await session.assertOwner(); });
});

it.each(['forged', 'empty window', 'future issuance'])('rejects %s historical editor evidence', async fault => {
  const authority = keys(), editor = keys();
  const setup = { company: 'company-1', job: 'job', editorialRevision: 'rev', editor: 'editor' } as any;
  const verifier = createReadyAuthority({ setup, now: () => 2000, authorityKey: authority.publicKey,
    editorKey: editor.publicKey, grant: undefined as any, requestDecision: async () => { throw Error('unused'); } });
  const proof = receipt({ kind: 'ready-editor-v1', setupDigest: digest(setup), human: true,
    issuedAt: fault === 'future issuance' ? 2100 : 900,
    expiresAt: fault === 'empty window' ? 900 : fault === 'future issuance' ? 2200 : 1100,
    decision: { actor: 'editor', action: 'approve', reason: 'Human review',
      binding: { companyId: 'company-1', jobId: 'job', revision: 'rev' } },
  }, fault === 'forged' ? authority.privateKey : editor.privateKey);
  expect(() => verifier.validateHistoricalDecision(proof)).toThrow();
});
