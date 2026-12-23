import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { canonicalJson, policyIdentity, sha256 } from '../src/routing/canonical';
import { machineArrivalTestMode, machineDraftTestMode, readStandingApproval, standingMode, type StandingApproval } from '../src/standing-approval';
import { parsePolicy } from '../src/routing/policy';
import { ownerDigest } from '../src/supervised-approval';

it('authenticates the protected staging record and rejects identity, digest, expiry and withdrawal changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'standing-approval-'));
  try {
    const path = join(directory, 'approval.json');
    const record = await fixtureRecord(directory);
    const { sourceSha, bindingDigest: digest } = record;
    const write = async (value: StandingApproval) => {
      const bytes = JSON.stringify(value);
      await writeFile(path, bytes, { mode: 0o600 });
      return { path, digest: ownerDigest(bytes), sourceSha, databaseId: record.databaseId };
    };
    const pin = await write(record);
    await expect(readStandingApproval(pin)).resolves.toEqual(record);
    await expect(readStandingApproval({ ...pin, sourceSha: 'b'.repeat(40) })).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await expect(readStandingApproval({ ...pin, databaseId: 'other-db' })).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await expect(readStandingApproval({ ...pin, digest })).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await expect(readStandingApproval(await write({ ...record, validUntil: Date.now() - 1 }))).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await write(record);
    for (const marker of ['STOP', 'WITHDRAWN']) {
      await writeFile(join(directory, marker), '');
      await expect(readStandingApproval(pin)).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
      await rm(join(directory, marker));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixtureRecord(directory: string) {
  const sourceSha = 'a'.repeat(40);
  const digest = 'a'.repeat(64);
  const target = { tenant: 'tenant', site: 'site', drive: 'drive' };
  const validFrom = Date.now() - 10_000;
  const validUntil = Date.now() + 240_000;
  const actor = 'fixture-owner';
  const rootId = 'root';
  const origin = 'https://wordpress.example';
  const companies = await Promise.all(['first', 'second'].map(async company => {
    const namespace = { ...target, rootId, companyId: company + '-company', rawParentId: company + '-raw',
      readyParentId: company + '-ready', archiveParentId: company + '-archive' };
    const payload = { issuer: actor, company, reference: company + '-intake', revision: 'r1',
      namespace, validFrom, validUntil, stages: ['admission', 'qualification', 'preparation'] as const,
      destinations: { wordpress: origin, team: 'team', channel: 'channel' } };
    return { ...namespace, company, enabled: true, downloadOrigins: ['https://fixture.sharepoint.com'],
      standingGrant: { payload, digest: await sha256(canonicalJson(payload)) },
      handoff: { reference: company + '-handoff', validFrom, validUntil } };
  }));
  const record: StandingApproval = {
    mode: standingMode, sourceSha, bindingDigest: digest, databaseId: 'isolated-db', operator: 'operator',
    owner: { kind: 'direct', actor, reference: 'fixture-decision', approvedAt: new Date(validFrom).toISOString() },
    evidence: { passDirectory: directory, producerDirectory: directory, dispatchDirectory: directory },
    target, rootId, team: 'team', channel: 'channel', validFrom, validUntil,
    policy: { commit: sourceSha, path: 'routing.yaml', sourceDigest: digest, digest, revision: 'r1',
      site: { siteKey: 'staging', environment: 'staging', origin, endpoint: origin + '/wp-json/',
        databaseFingerprint: digest, uploadsFingerprint: digest } },
    teams: { credentialReference: 'workflow', webhookSha256: digest },
    companies: [companies[0], companies[1]],
  };
  return record;
}

it('runs the protected CLI with its real lock, evidence pins and durable reservation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'standing-launcher-'));
  const run = promisify(execFile);
  try {
    const repo = join(directory, 'repo');
    await mkdir(repo);
    await cp('src', join(repo, 'src'), { recursive: true });
    await cp('scripts', join(repo, 'scripts'), { recursive: true });
    await cp('migrations', join(repo, 'migrations'), { recursive: true });
    await mkdir(join(repo, 'test/fixtures/e2e'), { recursive: true });
    await cp('test/fixtures/e2e/local-schema.sql', join(repo, 'test/fixtures/e2e/local-schema.sql'));
    await symlink(join(process.cwd(), 'node_modules'), join(repo, 'node_modules'));
    const yaml = (await readFile('test/fixtures/vaw-37/policy.yaml', 'utf8')).replace('environment: isolated-test', 'environment: staging');
    await writeFile(join(repo, 'routing.yaml'), yaml);
    const git = (...args: string[]) => run('git', args, { cwd: repo });
    await git('init', '-q');
    await git('add', 'src', 'scripts', 'migrations', 'routing.yaml');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Standing launcher fixture');
    const sourceSha = (await git('rev-parse', 'HEAD')).stdout.trim();
    const modulePath = join(directory, 'binding.mjs');
    await cp('test/support/standing-launcher-binding.mjs', modulePath);
    await chmod(modulePath, 0o600);
    const record = await fixtureRecord(directory);
    const origin = 'https://sponsor-routing.fixture.test';
    const site = { siteKey: 'sponsor-routing-fixture', environment: 'staging', origin,
      endpoint: origin + '/wp-json/mcp/novamira', databaseFingerprint: 'a'.repeat(64), uploadsFingerprint: 'b'.repeat(64) };
    const policy = parsePolicy(yaml, site);
    record.policy = { commit: sourceSha, path: 'routing.yaml', sourceDigest: ownerDigest(yaml),
      digest: (await policyIdentity(policy)).digest, revision: policy.revision, site };
    record.sourceSha = sourceSha;
    record.bindingDigest = ownerDigest(await readFile(modulePath));
    for (const company of record.companies) {
      company.standingGrant.payload.destinations.wordpress = origin;
      company.standingGrant.digest = await sha256(canonicalJson(company.standingGrant.payload));
    }
    for (const key of Object.keys(record.evidence) as (keyof typeof record.evidence)[]) {
      record.evidence[key] = join(directory, key);
      await mkdir(record.evidence[key], { mode: 0o700 });
    }
    const db = join(directory, 'db');
    const alternate = join(directory, 'alternate');
    for (const path of [db, alternate]) await mkdir(path, { mode: 0o700 });
    const recordPath = join(directory, 'record.json');
    const trace = join(directory, 'trace');
    const invoke = async (value = record, count = [1, 1], override?: Record<string, string>) => {
      const bytes = JSON.stringify(value);
      await writeFile(recordPath, bytes, { mode: 0o600 });
      await writeFile(join(directory, 'scenario.json'), JSON.stringify({ count, override }));
      const args = ['scripts/external-e2e.mjs', '--standing-staging-v1', modulePath, recordPath, ownerDigest(bytes), record.databaseId];
      return run(process.execPath, args, { cwd: repo }).then(
        ({ stdout }) => ({ code: 0, ...JSON.parse(stdout) }),
        error => ({ code: error.code, ...JSON.parse(error.stdout) }),
      );
    };
    expect(await invoke({ ...record, sourceSha: 'f'.repeat(40) })).toMatchObject({ code: 1, status: 'BLOCKED', failedPhase: 'authority' });
    expect(await invoke({ ...record, bindingDigest: 'f'.repeat(64) })).toMatchObject({ code: 1, status: 'BLOCKED', failedPhase: 'binding' });
    await expect(readFile(trace)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const key of ['databaseId', ...Object.keys(record.evidence)]) {
      expect(await invoke(record, [1, 1], { [key]: alternate })).toMatchObject({ code: 1, status: 'BLOCKED' });
    }
    expect(await readFile(trace, 'utf8')).not.toContain('orchestrate');
    const machineRecord: StandingApproval = { ...record, machineDraftTest: {
      mode: machineDraftTestMode, company: record.companies[0].company, job: 'vaw-58-test-fixture',
      machineActor: 'fixture-machine', account: 'a'.repeat(32), model: '@cf/openai/gpt-oss-120b',
      policyDigest: 'b'.repeat(64), sourceDigest: 'c'.repeat(64), budgetDirectory: directory, utcDay: new Date().toISOString().slice(0, 10),
      dailyNeurons: 1_500, reserveForOtherUsage: 0,
    } };
    for (const utcDay of ['2026-02-30', '2000-01-01']) {
      expect(await invoke({ ...machineRecord, machineDraftTest: { ...machineRecord.machineDraftTest!, utcDay } }, [1, 1], {}))
        .toMatchObject({ code: 1, status: 'BLOCKED', failedPhase: 'authority' });
    }
    expect(await invoke({ ...machineRecord, validUntil: machineRecord.validFrom + 3_600_001 }, [1, 1], {}))
      .toMatchObject({ code: 1, status: 'BLOCKED', failedPhase: 'authority' });
    expect(await invoke(machineRecord, [1, 1], {})).toMatchObject({
      code: 1, status: 'BLOCKED', failedPhase: 'machine-draft-test',
    });
    const machine = machineRecord.machineDraftTest!;
    if (machine.mode !== machineDraftTestMode) throw Error();
    const { job, sourceDigest, ...common } = machine;
    const originalHashes = { 'Article.txt': 'd'.repeat(64), 'Image.jpg': 'e'.repeat(64) };
    const arrival = { ...common, mode: machineArrivalTestMode, originalHashes,
      watch: { intervalMs: 1000, maxWaitMs: 5000, filenames: Object.keys(originalHashes) } } as const;
    for (const invalid of [{ job }, { sourceDigest }, { watch: undefined },
      { originalHashes: { ...originalHashes, 'Image.jpg': '' } },
      { originalHashes: { 'Article.txt': 'd'.repeat(64), 'Wrong.jpg': 'e'.repeat(64) } }]) {
      const bytes = JSON.stringify({ ...record, machineDraftTest: { ...arrival, ...invalid } });
      await writeFile(recordPath, bytes);
      await expect(readStandingApproval({ path: recordPath, sourceSha, digest: ownerDigest(bytes), databaseId: record.databaseId }))
        .rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    }
    await mkdir(join(directory, 'standing.lock'), { mode: 0o700 });
    const imports = await readFile(trace, 'utf8');
    await expect(invoke({ ...record, machineDraftTest: arrival })).resolves.toMatchObject({
      code: 1, status: 'BLOCKED', failedPhase: 'invocation-lock',
    });
    expect(await readFile(trace, 'utf8')).toBe(imports);
    expect(await invoke()).toMatchObject({ code: 1, status: 'BLOCKED' });
    await rm(join(directory, 'standing.lock'), { recursive: true });
    expect(await invoke(record, [3, 1])).toMatchObject({ code: 1, failedPhase: 'discovery', reason: 'STANDING_TRIAL_JOB_LIMIT_EXCEEDED' });
    expect((await readdir(directory)).filter(name => name.endsWith('-jobs.json'))).toHaveLength(0);
    const wrongPredecessor = { approvalDigest: 'f'.repeat(64), sourceSha, reference: record.owner.reference, operator: record.operator };
    expect(await invoke({ ...record, activationAuthority: wrongPredecessor }))
      .toMatchObject({ code: 1, status: 'BLOCKED' });
    expect(await invoke()).toMatchObject({ code: 0, status: 'PARTIAL', jobs: [{ state: 'held' }, { state: 'held' }] });
    const reservation = 'standing-' + ownerDigest(JSON.stringify(record)) + '-jobs.json';
    const before = await readFile(join(directory, reservation), 'utf8');
    expect(JSON.parse(before)).toHaveLength(2);
    expect(await invoke()).toMatchObject({ code: 0, status: 'PARTIAL' });
    expect(await invoke(record, [2, 1])).toMatchObject({ code: 1, status: 'BLOCKED' });
    expect(await invoke(record, [0, 0])).toMatchObject({ code: 0, status: 'PASS', jobs: [] });
    expect(await readFile(join(directory, reservation), 'utf8')).toBe(before);
    expect(await invoke({ ...record, activationAuthority: wrongPredecessor }))
      .toMatchObject({ code: 1, status: 'BLOCKED' });
    const renewed = { ...record, owner: { ...record.owner, reference: 'fixture-retry-decision' } };
    expect(await invoke(renewed)).toMatchObject({ code: 1, status: 'BLOCKED' });
    const activationAuthority = {
      approvalDigest: ownerDigest(JSON.stringify(record)),
      sourceSha,
      reference: record.owner.reference,
      operator: record.operator,
    };
    expect(await invoke({ ...renewed, activationAuthority: { ...activationAuthority, approvalDigest: 'f'.repeat(64) } }))
      .toMatchObject({ code: 1, status: 'BLOCKED' });
    expect(await invoke({ ...renewed, activationAuthority }))
      .toMatchObject({ code: 0, status: 'PARTIAL', jobs: [{ state: 'held' }, { state: 'held' }] });
    expect(await readFile(join(directory, reservation), 'utf8')).toBe(before);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
