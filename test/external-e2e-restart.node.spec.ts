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

async function withRunner(test: (fixture: Awaited<ReturnType<typeof setupRunner>>) => Promise<void>) {
  const fixture = await setupRunner();
  try { await test(fixture); }
  finally { await fixture.cleanup(); }
}

async function setupRunner() {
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
      '--execute', configFile, join(directory, 'd1'), ...flags.filter(flag => !flag.startsWith('--fixture-')),
    ], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, MOCK_TARGETS: configFile, MOCK_STATE: stateFile, MOCK_CLOCK: clock,
        MOCK_REJECT: flags.includes('--fixture-reject') ? '1' : '0',
        MOCK_DRIFT: flags.includes('--fixture-drift') ? '1' : '0',
        MS_CLIENT_ID: entra.clientId, MS_TENANT_ID: entra.tenantId, MS_CLIENT_SECRET: 'fixture',
        ARTICLE_WATCHER_STAGING_WP_AUTH: 'fixture', TEAMS_WEBHOOK_URL: webhook },
    });
    return { directory, configFile, stateFile, jobId, verification, readState, run,
      cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

it('restarts the CLI with persistent D1, holds missing originals without writes, and rejects archive tampering', () =>
  withRunner(async ({ stateFile, readState, run }) => {
    const { writeFile } = await import('node:fs/promises');
    const { sha256 } = await import('../src/external-e2e-adapters');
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
  }), 45_000);

it.each(['approve', 'reject', 'review drift', 'invalid authority', 'invalid source', 'invalid proposal'])(
  'validates supplied staging input with %s in the actual CLI',
  (scenario) => withRunner(async ({ directory, configFile, jobId, verification, readState, run }) => {
    const { readFile, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { sha256 } = await import('../src/external-e2e-adapters');
    const { body, ctaLines, rawDocument, rawImage } = await import('../src/synthetic-e2e-fixture');
    const document = scenario === 'invalid source' ? Buffer.from('broken archive') : rawDocument;
    const article = { name: 'Client supplied copy (review).docx', sha256: sha256(document) };
    const image = { name: 'Selected photo.png', sha256: sha256(rawImage) };
    const input = {
      version: 1, jobId, article, image, language: 'en', editor: 'Staging Editor',
      cta: { authority: 'approved-cta-fixture', lines: ctaLines },
      proposal: {
        version: 1, kind: 'proposal', diagnostics: [],
        blocks: body.map((text, paragraph) => ({
          text, role: ['headline', 'summary', 'heading', 'body', 'body'][paragraph],
          refs: [{ paragraph, run: 0, start: 0, end: text.length }],
        })),
      },
    };
    if (scenario === 'invalid proposal') input.proposal.blocks[3].text = 'Product A costs R999.';
    const inputFile = join(directory, 'input.json');
    const bytes = JSON.stringify(input);
    await writeFile(inputFile, bytes);
    await writeFile(join(directory, article.name), document);
    await writeFile(join(directory, image.name), rawImage);
    const targets = JSON.parse(await readFile(configFile, 'utf8'));
    await writeFile(configFile, JSON.stringify({ ...targets, verification: {
      ...verification, inputSha256: scenario === 'invalid authority' ? '0'.repeat(64) : sha256(bytes),
    } }));
    const flags = ['--input', inputFile];
    const reviewFlags = scenario === 'reject' ? ['--fixture-reject'] : scenario === 'review drift' ? ['--fixture-drift'] : [];
    const result = run('2026-11-22T06:00:00Z', ...flags, ...reviewFlags);
    const state = await readState();
    if (scenario.startsWith('invalid')) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(scenario === 'invalid authority' ? 'authorized input digest' : 'editorial validation');
      expect(state.writes).toEqual([]);
      return;
    }
    if (scenario === 'reject' || scenario === 'review drift') {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(scenario === 'reject'
        ? 'Candidate approval was rejected' : 'Original item identity, eTag or hash changed during review');
      expect(result.stdout).toMatch(/candidateHash.*[a-f0-9]{64}/);
      expect(state.writes.filter(action => ['draft', 'attachment', 'acf', 'teams', 'move'].includes(action))).toEqual([]);
      expect(Object.values(state.items).some(file => file.name === 'READY')).toBe(false);
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('"status":"archived"');
    expect(state.writes.filter(action => ['draft', 'attachment', 'acf', 'teams', 'move'].includes(action)))
      .toEqual(['draft', 'attachment', 'acf', 'teams', 'move']);
    expect(Object.values(state.items).map(file => file.name)).toEqual(expect.arrayContaining([article.name, image.name, 'READY']));
    const replay = run('2026-11-22T06:06:00Z', ...flags);
    expect(replay.status, replay.stderr).toBe(0);
    expect(replay.stdout).not.toContain('candidateHash');
    expect(await readState()).toEqual(state);
    await writeFile(join(directory, image.name), Buffer.from('changed original'));
    const changedOriginal = run('2026-11-22T06:12:00Z', ...flags);
    expect(changedOriginal.status).toBe(1);
    expect(changedOriginal.stderr).toContain('original hash');
    await writeFile(join(directory, image.name), rawImage);
    input.proposal.blocks[2].text += '.';
    const changed = JSON.stringify(input);
    await writeFile(inputFile, changed);
    targets.verification.inputSha256 = sha256(changed);
    await writeFile(configFile, JSON.stringify(targets));
    const altered = run('2026-11-22T06:12:00Z', ...flags);
    expect(altered.status).toBe(1);
    expect(altered.stderr).toContain('different job, destination or approved input');
    expect(await readState()).toEqual(state);
    await writeFile(inputFile, bytes);
    targets.verification.inputSha256 = sha256(bytes);
    targets.verification.authorization = 'different decision';
    await writeFile(configFile, JSON.stringify(targets));
    const changedDecision = run('2026-11-22T06:12:00Z', ...flags);
    expect(changedDecision.status).toBe(1);
    expect(changedDecision.stderr).toContain('different job, destination or approved input');
    expect(await readState()).toEqual(state);
  }), 45_000,
);
