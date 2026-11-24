import { mkdtemp, chmod, readFile, rm, readdir, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { build } from 'esbuild';
import { afterEach, expect, it } from 'vitest';
import { preparedArticleKey } from '../src/article-pipeline';
import { withDispatchOwnership, recoverDispatchOwnership } from '../src/dispatch-session';
import type { SignedReceipt } from '../src/trusted-ready-provider';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const keys = () => generateKeyPairSync('ed25519');
const receipt = (payload: unknown, key: ReturnType<typeof keys>['privateKey']): SignedReceipt => {
  const text = JSON.stringify(payload);
  return { payload: text, signature: sign(null, Buffer.from(text), key).toString('base64') };
};
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'vaw46-dispatch-'));
  dirs.push(directory);
  await chmod(directory, 0o700);
  return { directory, databaseId: 'test-d1', key: preparedArticleKey('company-1', 'job-20261124') };
}

it('serializes independent processes for one exact job and releases clean success', async () => {
  const f = await fixture();
  const modulePath = join(f.directory, 'dispatch.cjs');
  await build({ entryPoints: ['src/dispatch-session.ts'], outfile: modulePath, bundle: true, platform: 'node', format: 'cjs' });
  const childScript = `const {withDispatchOwnership}=require(${JSON.stringify(modulePath)});
    withDispatchOwnership({directory:process.argv[1],databaseId:process.argv[2],keys:[process.argv[3]],assertAuthority:async()=>{}},
    async()=>new Promise(r=>setTimeout(r,800))).then(()=>process.exit(0)).catch(()=>process.exit(4));`;
  const child = spawn(process.execPath, ['-e', childScript, f.directory, f.databaseId, f.key], { env: {} });
  const lockFile = async () => {
    for (let i = 0; i < 100; i++) {
      const files = await readdir(f.directory);
      const found = files.find(name => name.startsWith('dispatch-') && name.endsWith('.lock'));
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('child did not acquire lock');
  };
  const lock = await lockFile();
  await expect(withDispatchOwnership({ ...f, keys: [f.key], assertAuthority: async () => {} }, async () => {}))
    .rejects.toThrow();
  await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(Error(`child exited ${code}`))); });
  expect(await readdir(f.directory)).not.toContain(lock);
});

it('retains interrupted ownership until signed stopped-writer recovery verifies outcomes', async () => {
  const f = await fixture();
  const bundle = join(f.directory, 'dispatch.cjs');
  await build({ entryPoints: ['src/dispatch-session.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' });
  const childScript = `const {withDispatchOwnership}=require(${JSON.stringify(bundle)});
    withDispatchOwnership({directory:process.argv[1],databaseId:process.argv[2],keys:[process.argv[3]],assertAuthority:async()=>{}},
    async()=>{throw Error('interrupted')}).catch(()=>process.exit(2));`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childScript, f.directory, f.databaseId, f.key], { env: {} });
    child.once('error', reject); child.once('exit', code => code === 2 ? resolve() : reject(Error('lock was not retained')));
  });
  const file = (await readdir(f.directory)).find(name => name.startsWith('dispatch-') && name.endsWith('.lock'))!;
  const lockPath = join(f.directory, file);
  const previousLock = JSON.parse(await readFile(lockPath, 'utf8'));
  // Model PID reuse: this PID belongs to this test process, but its process start identity differs.
  await writeFile(lockPath, JSON.stringify({ ...previousLock, pid: process.pid, processIdentity: 'old-boot:1' }), { mode: 0o600 });
  const lockBytes = await readFile(lockPath, 'utf8');
  const lockDigest = createHash('sha256').update(lockBytes).digest('hex');
  const authority = keys();
  const payload = { kind: 'dispatch-ownership-recovery-v1', databaseId: f.databaseId, key: f.key, lockDigest,
    operator: 'human', stoppedWriter: true, issuedAt: 900, expiresAt: 1100 };
  const base = { ...f, authorityKey: authority.publicKey, now: 1000, reconcile: async () => true };
  await expect(recoverDispatchOwnership({ ...base, receipt: { ...receipt(payload, authority.privateKey), signature: 'AA==' } }))
    .rejects.toThrow('RECEIPT_SIGNATURE_INVALID');
  await expect(recoverDispatchOwnership({ ...base, receipt: receipt({ ...payload, lockDigest: 'wrong' }, authority.privateKey) }))
    .rejects.toThrow('RECOVERY_BINDING');
  await expect(recoverDispatchOwnership({ ...base, receipt: receipt({ ...payload, issuedAt: 1101 }, authority.privateKey) }))
    .rejects.toThrow('AUTHORITY_STALE');
  await expect(withDispatchOwnership({ ...f, keys: [f.key], assertAuthority: async () => {} }, async () => {})).rejects.toThrow();
  await recoverDispatchOwnership({ ...base, receipt: receipt(payload, authority.privateKey) });
  await expect(recoverDispatchOwnership({ ...base, receipt: receipt(payload, authority.privateKey) })).rejects.toThrow();
  await withDispatchOwnership({ ...f, keys: [f.key], assertAuthority: async () => {} }, async session => session.assertOwner());
});

it('rechecks recovery expiry after asynchronous reconciliation', async () => {
  const f = await fixture();
  const bundle = join(f.directory, 'dispatch.cjs');
  await build({ entryPoints: ['src/dispatch-session.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' });
  const script = `const {withDispatchOwnership}=require(${JSON.stringify(bundle)});
    withDispatchOwnership({directory:process.argv[1],databaseId:process.argv[2],keys:[process.argv[3]],assertAuthority:async()=>{}},
    async()=>{throw Error('interrupted')}).catch(()=>process.exit(2));`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, f.directory, f.databaseId, f.key], { env: {} });
    child.once('error', reject); child.once('exit', code => code === 2 ? resolve() : reject(Error('lock was not retained')));
  });
  const filename = (await readdir(f.directory)).find(name => name.startsWith('dispatch-') && name.endsWith('.lock'))!;
  const path = join(f.directory, filename);
  const bytes = await readFile(path, 'utf8');
  const authority = keys();
  const payload = { kind: 'dispatch-ownership-recovery-v1', databaseId: f.databaseId, key: f.key,
    lockDigest: createHash('sha256').update(bytes).digest('hex'), operator: 'human', stoppedWriter: true,
    issuedAt: 900, expiresAt: 1100 };
  let now = 1000;
  await expect(recoverDispatchOwnership({ ...f, authorityKey: authority.publicKey, now: () => now,
    receipt: receipt(payload, authority.privateKey), reconcile: async () => { now = 1100; return true; } }))
    .rejects.toThrow('AUTHORITY_STALE');
  expect(await readdir(f.directory)).toContain(filename + '.recovery');
});

it('refuses recovery by a live writer and leaves a failed reconciliation mutex in place', async () => {
  const f = await fixture();
  const bundle = join(f.directory, 'dispatch.cjs');
  await build({ entryPoints: ['src/dispatch-session.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' });
  const childScript = `const {withDispatchOwnership}=require(${JSON.stringify(bundle)});
    withDispatchOwnership({directory:process.argv[1],databaseId:process.argv[2],keys:[process.argv[3]],assertAuthority:async()=>{}},
    async()=>new Promise(r=>setTimeout(r,5000))).catch(()=>process.exit(4));`;
  const child = spawn(process.execPath, ['-e', childScript, f.directory, f.databaseId, f.key], { env: {} });
  try {
    let filename = '';
    for (let i = 0; i < 100; i++) {
      filename = (await readdir(f.directory)).find(name => name.startsWith('dispatch-') && name.endsWith('.lock')) ?? '';
      if (filename) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(filename).not.toBe('');
    const bytes = await readFile(join(f.directory, filename), 'utf8');
    const lockDigest = createHash('sha256').update(bytes).digest('hex');
    const authority = keys();
    const payload = { kind: 'dispatch-ownership-recovery-v1', databaseId: f.databaseId, key: f.key, lockDigest,
      operator: 'human', stoppedWriter: true, issuedAt: 900, expiresAt: 1100 };
    const options = { ...f, receipt: receipt(payload, authority.privateKey), authorityKey: authority.publicKey,
      now: 1000, reconcile: async () => true };
    await expect(recoverDispatchOwnership(options)).rejects.toThrow('PREVIOUS_WRITER_STILL_RUNNING');
    child.kill('SIGKILL');
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    await expect(recoverDispatchOwnership({ ...options, reconcile: async () => false })).rejects.toThrow('RECOVERY_OUTCOME_UNVERIFIED');
    await expect(withDispatchOwnership({ ...f, keys: [f.key], assertAuthority: async () => {} }, async () => {}))
      .rejects.toThrow('OWNERSHIP_RECOVERY_IN_PROGRESS');
  } finally {
    child.kill('SIGKILL');
  }
});

it('checks every exact key and filesystem lock before authority at the owner boundary', async () => {
  const f = await fixture();
  const order: string[] = [];
  const bad = 'package:company-1:../other';
  await expect(withDispatchOwnership({ ...f, keys: [bad], assertAuthority: async () => {} }, async () => {})).rejects.toThrow('SESSION_KEY_INVALID');
  const second = preparedArticleKey('company-2', 'job-20261124');
  await withDispatchOwnership({ ...f, keys: [second, f.key], assertAuthority: async () => { order.push('authority'); } }, async session => {
    order.push('work');
    await session.assertOwner();
  });
  expect(order).toEqual(['work', 'authority', 'authority']);
});

it('rechecks lock ownership after asynchronous authority validation', async () => {
  const f = await fixture();
  await expect(withDispatchOwnership({ ...f, keys: [f.key], assertAuthority: async () => {
    const name = (await readdir(f.directory)).find(file => file.startsWith('dispatch-') && file.endsWith('.lock'))!;
    await unlink(join(f.directory, name));
  } }, async session => session.assertOwner())).rejects.toThrow('OWNERSHIP_LOST');
});
