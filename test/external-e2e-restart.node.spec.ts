import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('generates identical original DOCX bytes across processes and clocks', () => {
  const load = (clock: string, timeZone: string) => execFileSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--input-type=module', '--eval', `
    import { createHash } from 'node:crypto';
    Date.now = () => Date.parse(${JSON.stringify(clock)});
    const { rawDocument } = await import('./src/synthetic-e2e-fixture.ts');
    process.stdout.write(JSON.stringify({
      bytes: Buffer.from(rawDocument).toString('base64'),
      sha256: createHash('sha256').update(rawDocument).digest('hex'),
    }));
  `], { env: { ...process.env, TZ: timeZone }, encoding: 'utf8' });
  expect(load('2026-11-22T06:00:00Z', 'UTC')).toBe(load('2026-11-22T06:06:00Z', 'Africa/Johannesburg'));
});

it('restarts the CLI with persistent D1, holds missing originals without writes, and rejects archive tampering', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { sha256, sharePoint, stagingOrigin, stagingEndpoint, teamsChannel } = await import('../src/external-e2e-adapters');
  const directory = await mkdtemp(join(tmpdir(), 'article-watcher-cli-'));
  try {
    const configFile = join(directory, 'targets.json');
    const stateFile = join(directory, 'transport.json');
    const jobId = 'e2e-b3660c8db12c4aa9a4afa60d64fb00b8';
    const webhook = 'https://fixture.office.com/webhook';
    const entra = { clientId: '00000000-0000-4000-8000-000000000001', tenantId: '00000000-0000-4000-8000-000000000002' };
    const verification = {
      database: 'a'.repeat(64), uploads: 'b'.repeat(64), scannerExclusion: 'fixture', stagingIsolation: 'fixture',
      teamsBinding: 'fixture', sharePointGrant: 'fixture', authorization: 'fixture',
    };
    await writeFile(configFile, JSON.stringify({
      ...sharePoint, jobId, entra, verification, staging: { origin: stagingOrigin, endpoint: stagingEndpoint, category: 73 },
      teams: { ...teamsChannel, webhookSha256: sha256(webhook) },
    }));
    await writeFile(stateFile, JSON.stringify({
      writes: [],
      items: Object.fromEntries(Object.entries(sharePoint.lanes).map(([name, id]) =>
        [id, { id, name, parentReference: { id: sharePoint.root, driveId: sharePoint.drive }, folder: {} }])),
    }));
    type TransportState = {
      writes: string[];
      items: Record<string, { id: string; name: string; bytes?: string; eTag: string; parentReference: { id: string } }>;
    };
    const readState = async (): Promise<TransportState> => JSON.parse(await readFile(stateFile, 'utf8'));
    const run = (clock: string, ...flags: string[]) => spawnSync(process.execPath, [
      '--import', './test/fixtures/e2e/mock-external-transport.mjs', './scripts/external-e2e.mjs',
      '--execute', configFile, join(directory, 'd1'), ...flags,
    ], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, MOCK_TARGETS: configFile, MOCK_STATE: stateFile, MOCK_CLOCK: clock,
        MS_CLIENT_ID: entra.clientId, MS_TENANT_ID: entra.tenantId, MS_CLIENT_SECRET: 'fixture',
        ARTICLE_WATCHER_STAGING_WP_AUTH: 'fixture', TEAMS_WEBHOOK_URL: webhook },
    });
    const initial = run('2026-11-22T06:00:00Z', '--interrupt-after-move');
    expect(initial.status, initial.stderr).toBe(1);
    expect(initial.stderr).toContain('Synthetic interruption after verified archive move');
    const interrupted = await readState();
    const raw = Object.values(interrupted.items).find(file => file.name.endsWith('.docx'))!;
    const rawFolder = interrupted.items[raw.id].parentReference.id;
    for (const [missingId, reason] of [[raw.id, 'Synthetic file missing'], [rawFolder, 'Original folder is missing']]) {
      const missing = structuredClone(interrupted);
      delete missing.items[missingId];
      await writeFile(stateFile, JSON.stringify(missing));
      const stopped = run('2026-11-22T06:06:00Z');
      expect(stopped.status, stopped.stderr).toBe(1);
      expect(stopped.stderr).toContain(reason);
      expect(await readState()).toEqual(missing);
    }
    const changed = structuredClone(interrupted);
    changed.items[raw.id].eTag = '"changed"';
    await writeFile(stateFile, JSON.stringify(changed));
    const stopped = run('2026-11-22T06:06:00Z');
    expect(stopped.status, stopped.stderr).toBe(1);
    expect(stopped.stderr).toContain('Original item identity, eTag or hash changed');
    expect(await readState()).toEqual(changed);
    await writeFile(stateFile, JSON.stringify(interrupted));

    const recovered = run('2026-11-22T06:06:00Z');
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(recovered.stdout).toContain('"status":"archived"');
    expect(recovered.stdout).toContain(sha256(Buffer.from(raw.bytes!, 'base64')));
    const completed = await readState();
    expect(completed.writes).toEqual(interrupted.writes);
    expect(completed.writes.filter(action => ['draft', 'attachment', 'acf', 'teams', 'move'].includes(action)))
      .toEqual(['draft', 'attachment', 'acf', 'teams', 'move']);

    const report = Object.values(completed.items).find(file => file.name === 'preparation.json')!;
    completed.items[report.id].bytes = Buffer.from('Tampered archived report').toString('base64');
    await writeFile(stateFile, JSON.stringify(completed));
    const replay = run('2026-11-22T06:12:00Z');
    expect(replay.status, replay.stderr).toBe(1);
    expect(replay.stderr).toContain('Package artifact changed: preparation.json');
    expect(replay.stdout).not.toContain('"status":"archived"');
    expect(await readState()).toEqual(completed);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);
