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
      encoding: 'utf8', timeout: 35_000,
      env: { ...process.env, MOCK_TARGETS: configFile, MOCK_STATE: stateFile, MOCK_CLOCK: clock,
        MOCK_REJECT: flags.includes('--fixture-reject') ? '1' : '0',
        MOCK_DRIFT: flags.includes('--fixture-drift') ? '1' : '0',
        MOCK_STABILIZATION: flags.find(flag => flag.startsWith('--fixture-original='))?.split('=')[1] ?? '',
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

it('archives independent copy and transmits its exact draft and CTA values', () =>
  withRunner(async ({ directory, configFile, verification, readState, run }) => {
    const { readFile, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { strToU8, zipSync } = await import('fflate');
    const { sha256, sharePoint } = await import('../src/external-e2e-adapters');
    const jobId = 'e2e-8d2c0d606a2e4b85a157bcc58da687bf';
    const headline = 'A second life for old bicycles';
    const summary = 'The neighbourhood repair club shares tools and skills.';
    const heading = 'Bring a bicycle to the repair bench';
    const paragraph = 'Volunteers demonstrate how to patch a puncture.';
    const source = [
      { role: 'headline', runs: [headline] },
      { role: 'summary', runs: [summary] },
      { role: 'heading', runs: [heading] },
      { role: 'body', runs: [paragraph.slice(0, -1)], proposed: paragraph },
    ];
    const document = zipSync({
      '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
      '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
      'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        source.map(({ runs }) => '<w:p>' + runs.map(text => '<w:r><w:t>' + text + '</w:t></w:r>').join('') + '</w:p>').join('') +
        '</w:body></w:document>'),
    });
    // A two-pixel PNG supplied separately from the built-in fixture.
    const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgqNDNU2AAAASdATTsWkojAAAAAElFTkSuQmCC', 'base64');
    const article = { name: 'Repair club submission.docx', sha256: sha256(document) };
    const image = { name: 'Workshop bench.png', sha256: sha256(picture) };
    const promo = {
      heading: 'Join the repair session',
      body: 'Reserve a space at the bicycle bench.',
      url: 'https://example.org/bicycle-repair',
      buttonLabel: 'Reserve a space',
      closingText: 'Bring your bicycle along.',
      image: 'featured',
      placement: 'auto',
    };
    const cta = { authority: 'repair-club-approved-copy', lines: [
      'CTA opskrif: ' + promo.heading, 'CTA teks: ' + promo.body, 'CTA bestemming: ' + promo.url,
      'CTA knoppie: ' + promo.buttonLabel, 'CTA slot: ' + promo.closingText, 'CTA beeld: ' + promo.image,
    ] };
    const editor = 'Repair club staging editor';
    const input = JSON.stringify({
      version: 1, jobId, article, image, language: 'en', editor, cta,
      proposal: {
        version: 1, kind: 'proposal', diagnostics: [],
        blocks: source.map(({ role, runs, proposed }, paragraph) => ({
          role, text: proposed ?? runs.join(''),
          refs: runs.map((text, run) => ({ paragraph, run, start: 0, end: text.length })),
        })),
      },
    });
    const inputFile = join(directory, 'independent-input.json');
    await writeFile(inputFile, input);
    await writeFile(join(directory, article.name), document);
    await writeFile(join(directory, image.name), picture);
    const targets = JSON.parse(await readFile(configFile, 'utf8'));
    const copiedTeamsLink = 'https://teams.cloud.microsoft/l/message/' + targets.teams.channelId +
      '/12345?tenantId=' + targets.entra.tenantId + '&groupId=' + targets.teams.teamId +
      '&parentMessageId=12345&teamName=Editorial%20Team&channelName=automated-workflow&createdTime=12345';
    await writeFile(configFile, JSON.stringify({
      ...targets, jobId, captureWpWrites: true, copiedTeamsLink, verification: { ...verification, inputSha256: sha256(input) },
    }));

    const initial = run('2026-11-22T06:00:00Z', '--input', inputFile);
    expect(initial.status, initial.stderr).toBe(0);
    const receipt = JSON.parse(initial.stdout.trimEnd().split('\n').at(-1)!);
    expect(receipt).toMatchObject({
      jobId, status: 'archived', inputSha256: sha256(input), postId: 21, attachmentId: 31, messageUrl: copiedTeamsLink,
    });
    const state = await readState();
    const items = Object.values(state.items);
    const rawFolder = state.items[receipt.rawFolderId];
    const archiveFolder = state.items[receipt.preparedFolderId];
    expect(rawFolder.name).toBe(jobId);
    expect(state.items[rawFolder.parentReference.id].parentReference.id).toBe(sharePoint.lanes['00-raw-unedited']);
    expect(archiveFolder.name).toBe(jobId);
    expect(state.items[archiveFolder.parentReference.id].parentReference.id).toBe(sharePoint.lanes['02-drafts-created']);
    expect(items.filter(item => item.name === jobId).map(item => item.id).sort())
      .toEqual([rawFolder.id, archiveFolder.id].sort());
    const archived = (name: string) => {
      const item = items.find(file => file.name === name && file.parentReference.id === archiveFolder.id);
      return Buffer.from(item!.bytes!, 'base64');
    };
    const manifestBytes = archived('manifest.json');
    const manifestDigest = sha256(manifestBytes);
    expect(archived('READY').toString()).toBe(manifestDigest);
    expect(receipt.manifestDigest).toBe(manifestDigest);

    const originals = [article, image].map(original => {
      const item = items.find(file => file.name === original.name && file.parentReference.id === rawFolder.id)!;
      expect(sha256(Buffer.from(item.bytes!, 'base64'))).toBe(original.sha256);
      return { ...original, id: item.id, etag: item.eTag };
    });
    expect(receipt.originals).toEqual(originals);
    const canonical = [
      '1 - Opskrif', headline, '2 - Samevatting van artikel', summary,
      '3 - Subopskrif 1', heading, paragraph, '4 - Oproep tot aksie', ...cta.lines, '',
    ].join('\n');
    const manifest = JSON.parse(manifestBytes.toString());
    expect(manifest).toMatchObject({
      version: 1, company: 'synthetic', job: jobId, originals,
      article: { name: jobId + '.txt', sha256: sha256(canonical) },
      featured: { name: jobId + '.featured.png', sha256: image.sha256, sourceId: originals[1].id, sourceETag: originals[1].etag },
      approval: { actor: editor, binding: { jobId, candidateHash: sha256(canonical) } },
    });
    expect(archived(manifest.article.name).toString()).toBe(canonical);
    expect(archived(manifest.featured.name)).toEqual(picture);
    const report = archived(manifest.report.name);
    expect(sha256(report)).toBe(manifest.report.sha256);
    expect(JSON.parse(report.toString()).transformation).toMatchObject({
      sourceHash: article.sha256, cta: { approval: cta, lines: cta.lines },
      changes: expect.arrayContaining([{
        role: 'body', before: paragraph.slice(0, -1), after: paragraph,
        refs: [{ paragraph: 3, run: 0, start: 0, end: paragraph.length - 1 }],
      }]),
    });

    const sourceKey = 'package:synthetic:' + jobId;
    expect(state).toMatchObject({
      draftWrite: {
        sourceKey, title: headline, excerpt: summary, status: 'draft',
        content: '<!-- wp:heading --><h2 class="wp-block-heading">' + heading + '</h2><!-- /wp:heading -->\n\n' +
          '<!-- wp:paragraph --><p>' + paragraph + '</p><!-- /wp:paragraph -->',
      },
      attachmentWrite: { sourceKey: sourceKey + ':featured', digest: manifestDigest, bytes: picture.toString('base64') },
      acfWrite: { postId: receipt.postId, sourceFileId: sourceKey, sourceETag: manifestDigest, promo, imageId: receipt.attachmentId },
    });
    expect(state.writes.filter(action => ['draft', 'attachment', 'acf', 'teams', 'move'].includes(action)))
      .toEqual(['draft', 'attachment', 'acf', 'teams', 'move']);

    const replay = run('2026-11-22T06:06:00Z', '--input', inputFile);
    expect(replay.status, replay.stderr).toBe(0);
    expect(JSON.parse(replay.stdout.trimEnd().split('\n').at(-1)!)).toEqual(receipt);
    expect(await readState()).toEqual(state);
  }), 45_000);


it.each(['stable', 'settles', 'unstable', 'bytes', 'identity', 'parent'])(
  'stabilizes freshly uploaded originals before review (%s)',
  (scenario) => withRunner(async ({ directory, run, readState }) => {
    const { readFile, readdir } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');
    const result = run('2026-11-22T06:00:00Z', '--fixture-original=' + scenario);
    const state = await readState();
    const d1 = join(directory, 'd1');
    const evidence = (await readFile(join(d1, 'original-stabilization.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const observations = evidence.filter(row => row.event === 'observation');
    const effectNames = ['draft', 'attachment', 'acf', 'teams', 'move'];
    if (scenario === 'stable' || scenario === 'settles') {
      expect(result.status, result.stderr).toBe(0);
      expect(evidence.at(-1)).toMatchObject({ event: 'stable', quietMs: 5000 });
      expect(observations.length).toBeGreaterThan(1);
      const pngTags = observations.flatMap(row => row.files[1].eTags);
      expect(pngTags).toContain(scenario === 'settles' ? '"3"' : '"2"');
      if (scenario === 'settles') expect(pngTags).toContain('"2"');
      const manifest = Object.values(state.items).find(file => file.name === 'manifest.json')!;
      expect(JSON.parse(Buffer.from(manifest.bytes!, 'base64').toString()).originals[1].etag)
        .toBe(scenario === 'settles' ? '"3"' : '"2"');
      expect(state.writes.filter(action => effectNames.includes(action))).toEqual(effectNames);
      return;
    }

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(scenario === 'unstable' ? 'did not stabilize' :
      scenario === 'bytes' ? 'read-back hash mismatch' : 'identity or parent changed');
    expect(result.stdout).not.toContain('Oproep tot aksie');
    expect(evidence.at(-1)).toMatchObject({ event: scenario === 'unstable' ? 'timeout' : 'failed' });
    if (scenario === 'unstable') expect(observations.length).toBeGreaterThan(1);
    else expect(observations).toHaveLength(0);
    expect(state.writes.filter(action => effectNames.includes(action))).toEqual([]);
    expect(Object.values(state.items).some(file => file.name === 'READY' || file.name === 'manifest.json')).toBe(false);
    const checkpoints: number[][] = [];
    for (const file of (await readdir(d1, { recursive: true })).filter(name => name.endsWith('.sqlite'))) {
      const db = new DatabaseSync(join(d1, file), { readOnly: true });
      try {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='external_originals'").get())
          checkpoints.push(['external_originals', 'local_article_journeys', 'article_jobs']
            .map(table => Number(db.prepare('SELECT COUNT(*) AS count FROM ' + table).get()?.count)));
      } finally { db.close(); }
    }
    expect(checkpoints).toEqual([[0, 0, 0]]);
  }), 45_000,
);

it('holds an already-sent card when its copied link targets the wrong tenant', () =>
  withRunner(async ({ configFile, readState, run }) => {
    const { readFile, writeFile } = await import('node:fs/promises');
    const targets = JSON.parse(await readFile(configFile, 'utf8'));
    const copiedTeamsLink = 'https://teams.cloud.microsoft/l/message/' + targets.teams.channelId +
      '/12345?groupId=' + targets.teams.teamId + '&tenantId=' + targets.entra.clientId;
    await writeFile(configFile, JSON.stringify({ ...targets, copiedTeamsLink }));
    const first = run('2026-11-22T06:00:00Z');
    expect(first.status).toBe(1);
    expect(first.stderr).toContain('Ingest stopped at notification_unknown');
    const stopped = await readState();
    expect(stopped.writes.filter(action => ['draft', 'attachment', 'acf', 'teams', 'move'].includes(action)))
      .toEqual(['draft', 'attachment', 'acf', 'teams']);
    const replay = run('2026-11-22T06:06:00Z');
    expect(replay.status).toBe(1);
    expect(replay.stderr).toContain('Ingest stopped at notification_unknown');
    expect(await readState()).toEqual(stopped);
  }), 45_000);
