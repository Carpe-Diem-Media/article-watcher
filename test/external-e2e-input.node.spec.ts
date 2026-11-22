import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { rawDocument, rawImage, body, ctaLines } from '../src/synthetic-e2e-fixture';
import { sha256, sharePoint, stagingEndpoint, stagingOrigin, teamsChannel } from '../src/external-e2e-adapters';

/**
 * Slice 1 staging CLI test: full supervised CLI through intercepted
 * Graph/WordPress/Teams + disposable D1. No external credentials or writes.
 */
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'article-watcher-external-input-'));
  const jobId = 'e2e-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const articlePath = join(directory, 'An independently named article.docx');
  const imagePath = join(directory, 'Client picture.png');
  const inputPath = join(directory, 'approved-input.json');
  const configFile = join(directory, 'targets.json');
  const stateFile = join(directory, 'transport.json');
  const d1Dir = join(directory, 'd1');
  const webhook = 'https://fixture.office.com/webhook';
  const entra = {
    clientId: '00000000-0000-4000-8000-000000000001',
    tenantId: '00000000-0000-4000-8000-000000000002',
  };
  const verification = {
    database: 'a'.repeat(64), uploads: 'b'.repeat(64), scannerExclusion: 'fixture',
    stagingIsolation: 'fixture', teamsBinding: 'fixture', sharePointGrant: 'fixture', authorization: 'fixture',
  };
  const proposal = {
    version: 1, kind: 'proposal', diagnostics: [],
    blocks: body.map((text, index) => ({
      role: ['headline', 'summary', 'heading', 'body', 'body'][index], text,
      refs: [{ paragraph: index, run: 0, start: 0, end: text.length }],
    })),
  };
  const input = {
    version: 1, jobId,
    article: { path: articlePath, sha256: sha256(rawDocument) },
    featured: { path: imagePath, sha256: sha256(rawImage) },
    cta: { authority: 'client-authorized-cta-001', lines: ctaLines },
    editorial: { language: 'en', sourceSha256: sha256(rawDocument), proposal },
  };
  await Promise.all([
    writeFile(articlePath, rawDocument), writeFile(imagePath, rawImage),
    writeFile(inputPath, JSON.stringify(input)),
    writeFile(configFile, JSON.stringify({
      ...sharePoint, jobId, entra, verification,
      staging: { origin: stagingOrigin, endpoint: stagingEndpoint, category: 73 },
      teams: { ...teamsChannel, webhookSha256: sha256(webhook) },
    })),
    writeFile(stateFile, JSON.stringify({
      writes: [],
      items: Object.fromEntries(Object.entries(sharePoint.lanes).map(([name, id]) =>
        [id, { id, name, parentReference: { id: sharePoint.root, driveId: sharePoint.drive }, folder: {} }])),
    })),
  ]);

  const run = (opts: { rejectApproval?: boolean } = {}) => spawnSync(process.execPath, [
    '--import', './test/fixtures/e2e/mock-external-transport.mjs', './scripts/external-e2e.mjs',
    '--execute', configFile, d1Dir, '--input', inputPath,
  ], {
    encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, MOCK_TARGETS: configFile, MOCK_STATE: stateFile,
      MOCK_CLOCK: '2026-11-22T06:00:00Z',
      ...(opts.rejectApproval && { MOCK_REJECT_APPROVAL: '1' }),
      MS_CLIENT_ID: entra.clientId, MS_TENANT_ID: entra.tenantId, MS_CLIENT_SECRET: 'fixture',
      ARTICLE_WATCHER_STAGING_WP_AUTH: 'fixture', TEAMS_WEBHOOK_URL: webhook },
  });
  const state = async (): Promise<{ writes: string[]; items: Record<string, { name: string; bytes?: string }> }> =>
    JSON.parse(await readFile(stateFile, 'utf8'));
  const saveInput = async () => writeFile(inputPath, JSON.stringify(input));
  const cleanup = async () => rm(directory, { recursive: true, force: true });
  return { run, state, saveInput, cleanup, input, articlePath, inputPath, jobId };
}

it('runs supplied DOCX and image through archive and replays without a duplicate external effect', async () => {
  const fixture = await setup();
  try {
    const first = fixture.run();
    expect(first.error).toBeUndefined();
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('"status":"archived"');
    expect(first.stdout).toContain(fixture.jobId);
    const completed = await fixture.state();
    expect(completed.writes.filter(value => ['draft', 'attachment', 'acf', 'teams', 'move'].includes(value)))
      .toEqual(['draft', 'attachment', 'acf', 'teams', 'move']);
    expect(Object.values(completed.items).some(value => value.name === 'An independently named article.docx')).toBe(true);
    expect(Object.values(completed.items).some(value => value.name === 'Client picture.png')).toBe(true);

    const replay = fixture.run();
    expect(replay.status, replay.stderr).toBe(0);
    expect(replay.stdout).toContain('"status":"archived"');
    expect(await fixture.state()).toEqual(completed);
  } finally {
    await fixture.cleanup();
  }
}, 60_000);

it('rejects candidate approval and never writes a draft, Teams card or archive move', async () => {
  const fixture = await setup();
  try {
    const result = fixture.run({ rejectApproval: true });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('Synthetic package did not pass guarded approval');
    const { writes } = await fixture.state();
    expect(writes.filter(value => ['draft', 'attachment', 'acf', 'teams', 'move'].includes(value))).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

it('fails locally before ANY remote write for changed original bytes or unsupported proposal edits', async () => {
  const fixture = await setup();
  try {
    await writeFile(fixture.articlePath, Uint8Array.from([...rawDocument, 0]));
    const changed = fixture.run();
    expect(changed.status, changed.stderr).toBe(1);
    expect(changed.stderr).toContain('Staging article source SHA-256 mismatch');
    expect((await fixture.state()).writes).toEqual([]);

    await writeFile(fixture.articlePath, rawDocument);
    fixture.input.editorial.proposal.blocks[3].text = 'Product A costs R199.';
    await fixture.saveInput();
    const unapproved = fixture.run();
    expect(unapproved.status, unapproved.stderr).toBe(1);
    expect(unapproved.stderr).toContain('Supplied editorial proposal failed local validation: protected_content');
    expect((await fixture.state()).writes).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

it('rejects changed CTA and proposal on replay before any duplicate processing', async () => {
  const fixture = await setup();
  try {
    const first = fixture.run();
    expect(first.status, first.stderr).toBe(0);
    const committed = await fixture.state();

    fixture.input.cta.lines[3] = 'CTA knoppie: Discover';
    await fixture.saveInput();
    const changedCta = fixture.run();
    expect(changedCta.status, changedCta.stderr).toBe(1);
    expect(changedCta.stderr).toContain('Local D1 belongs to a different job or destination');
    expect(await fixture.state()).toEqual(committed);

    fixture.input.cta.lines[3] = ctaLines[3];
    fixture.input.editorial.proposal.blocks[2].text = 'Details.';
    await fixture.saveInput();
    const changedProposal = fixture.run();
    expect(changedProposal.status, changedProposal.stderr).toBe(1);
    expect(changedProposal.stderr).toContain('Local D1 belongs to a different job or destination');
    expect(await fixture.state()).toEqual(committed);
  } finally {
    await fixture.cleanup();
  }
}, 60_000);
