import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { PipelineDependencies } from './article-pipeline';
import { assertStagingTarget, GraphPackageStore, sha256, sharePoint, stagingEndpoint, stagingOrigin, teamsChannel } from './external-e2e-adapters';
import { openLocalDatabase } from './external-e2e-database';
import { findStagingDraft, preflightWordPress, verifyStagingDraft, webhookMatches } from './external-e2e-wordpress';
import {
  attachFeaturedImageViaNovamira, createDraftViaNovamira, getGraphToken, sendTeamsAdaptiveCard,
  writePromotionViaNovamira, type ClientConfig, type Env,
} from './index';
import { LocalArticleJourney } from './local-article-journey';
import { approvedStagingProposal, loadStagingInput } from './external-e2e-input';
import { body, ctaLines, rawDocument, rawImage } from './synthetic-e2e-fixture';

const unavailable = async (): Promise<never> => { throw new Error('Capability disabled for the synthetic run'); };

async function guarded<T>(operation: string, call: () => Promise<T>) {
  try { return await call(); }
  catch { throw new Error(operation + ' failed or was unconfirmed'); }
}

export async function runExternalE2E(args: string[]) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('npm run e2e:external -- --preflight <target.json> | --execute <target.json> <absolute-private-state-dir> [--interrupt-after-move | --input <absolute-input.json>]');
    return;
  }
  const [mode, configFile, directory, option, inputFile] = args;
  const fault = option === '--interrupt-after-move' ? option : undefined;
  if (!['--preflight', '--execute'].includes(mode) || !configFile || args.length > 5 ||
      (option !== undefined && option !== '--interrupt-after-move' && option !== '--input') ||
      (fault && inputFile !== undefined) ||
      (option === '--input' && (!inputFile || !isAbsolute(inputFile))) ||
      (mode === '--execute' && (!directory || !isAbsolute(directory))) ||
      (mode === '--preflight' && (directory !== undefined || option !== undefined)))
    throw new Error('Usage: npm run e2e:external -- --preflight <target.json> | --execute <target.json> <absolute-private-state-dir> [--interrupt-after-move | --input <absolute-input.json>]');
  const targets = JSON.parse(await readFile(configFile, 'utf8'));
  const { jobId, staging, teams, entra, verification } = targets;
  if (targets.site !== sharePoint.site || targets.drive !== sharePoint.drive || targets.root !== sharePoint.root ||
      Object.entries(sharePoint.lanes).some(([k, v]) => targets.lanes?.[k] !== v))
    throw new Error('SharePoint targets differ from the approved workflow');
  assertStagingTarget(staging?.origin, staging?.endpoint, staging?.category);
  if (!/^e2e-[a-f0-9]{32}$/.test(jobId) || teams?.teamId !== teamsChannel.teamId ||
      teams?.channelId !== teamsChannel.channelId || typeof teams?.webhookSha256 !== 'string')
    throw new Error('Exact synthetic job and Teams team/channel/webhook binding required');

  // Source+proposal validation is entirely local and happens BEFORE Graph, WP or Teams calls.
  const supplied = inputFile ? await loadStagingInput(inputFile, jobId) : undefined;

  const need = (key: string) => {
    const value = process.env[key];
    if (!value) throw new Error('Missing environment variable ' + key);
    return value;
  };
  const webhook = need('TEAMS_WEBHOOK_URL');
  if (!webhookMatches(webhook, teams.webhookSha256)) throw new Error('Existing Teams webhook does not match the verified binding');
  const client: ClientConfig = {
    company_slug: 'synthetic', company_name: 'SYNTHETIC TEST ' + jobId,
    wp_site_url: stagingOrigin, novamira_mcp_url: stagingEndpoint,
    default_category_id: staging.category, style_notes: null, request_redirect: 'error',
    wp_auth_header: need('ARTICLE_WATCHER_STAGING_WP_AUTH'),
  };
  const clientId = need('MS_CLIENT_ID');
  const tenantId = need('MS_TENANT_ID');
  if (!/^[a-f0-9-]{36}$/i.test(clientId) || !/^[a-f0-9-]{36}$/i.test(tenantId) ||
      entra?.clientId !== clientId || entra?.tenantId !== tenantId)
    throw new Error('Entra credentials do not match the approved app binding');
  const token = await guarded('Existing Entra authentication', () => getGraphToken({
    MS_CLIENT_ID: clientId, MS_TENANT_ID: tenantId, MS_CLIENT_SECRET: need('MS_CLIENT_SECRET'),
  } as Env));
  await new GraphPackageStore(jobId, token).preflight();
  const fingerprints = await preflightWordPress(client);
  console.log(JSON.stringify({ jobId, sharePoint, staging: { ...fingerprints, category: staging.category },
    teams: { teamId: teams.teamId, channelId: teams.channelId }, status: 'read_only_preflight_passed' }));
  if (mode === '--preflight') return;

  if (!stdin.isTTY || !stdout.isTTY) throw new Error('The external run requires a supervised terminal');
  if (!verification || verification.database !== fingerprints.database || verification.uploads !== fingerprints.uploads ||
      !['scannerExclusion', 'stagingIsolation', 'teamsBinding', 'sharePointGrant', 'authorization']
        .every(key => typeof verification[key] === 'string' && verification[key].trim()))
    throw new Error('Verified isolation, channel binding, app grant and scoped owner authorization are required');
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    if ((await terminal.question('Type EXECUTE ' + jobId + ' to authorize this exact synthetic run: ')) !== 'EXECUTE ' + jobId)
      throw new Error('Execution cancelled');
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const state = await lstat(directory);
    if (!state.isDirectory() || (state.mode & 0o777) !== 0o700 || state.uid !== process.getuid?.())
      throw new Error('Use an owner-only 0700 state directory');
    const lock = await open(directory + '/runner.lock', 'wx', 0o600);
    await lock.writeFile(String(process.pid));
    try {
      const { db, close } = await openLocalDatabase(directory);
      try {
        const store = new GraphPackageStore(jobId, token, fetch, {
          interruptAfterMove: fault === '--interrupt-after-move',
          async companyFolderCreated(id, parentId) {
            await db.prepare('INSERT INTO external_created_company_folders VALUES (?, ?)').bind(id, parentId).run();
          },
        });
        const env = { watcher_state: db, TEAMS_WEBHOOK_URL: webhook } as Env;
        const importer: PipelineDependencies = {
          graphToken: unavailable, extract: unavailable, format: unavailable,
          createDraft: (...values) => guarded('WordPress draft creation', () => createDraftViaNovamira(...values)),
          attachImage: (...values) => guarded('WordPress media attachment', () => attachFeaturedImageViaNovamira(...values)),
          writePromotion: (...values) => guarded('WordPress ACF write', () => writePromotionViaNovamira(...values)),
          async notify(...values) {
            await guarded('Existing Teams webhook', () => sendTeamsAdaptiveCard(...values));
            const answer = await terminal.question('Verify the one card for this job and post in the approved channel, then paste its Teams message link: ');
            const message = new URL(answer);
            if (message.origin !== 'https://teams.microsoft.com' || message.username || message.password ||
                message.searchParams.get('groupId') !== teams.teamId ||
                !message.pathname.startsWith('/l/message/' + encodeURIComponent(teams.channelId) + '/'))
              throw new Error('Teams delivery was not verified in the approved channel');
            await db.prepare('UPDATE external_run SET message_url = ? WHERE id = 1').bind(message.href).run();
          },
        };
        const journey = new LocalArticleJourney(env, client, jobId, store, importer, {
          findDraft: (key, digest) => findStagingDraft(client, key, digest),
          async verifyDraft(job, manifest) {
            if (!('sha256' in manifest.featured)) throw new Error('Approved synthetic media is missing');
            const bytes = await store.read(journey.ready, manifest.article.name);
            if (sha256(bytes) !== manifest.article.sha256) throw new Error('Approved article changed before WordPress verification');
            await verifyStagingDraft(client, job, new TextDecoder().decode(bytes), manifest.featured.sha256);
          },
          authorize: async () => null, schedule: unavailable, observe: unavailable, verifyPublished: unavailable,
        }, { cta: supplied?.cta ?? { authority: 'synthetic-e2e-fixture', lines: ctaLines } });

        // Existing fixture-only binding bytes remain unchanged.
        // Operator submissions bind exact source, CTA, language and proposal to D1 on replay.
        const binding = sha256(JSON.stringify({ jobId, sharePoint, staging, teams, entra, fingerprints,
          ...(supplied && { inputDigest: supplied.digest }) }));
        const prior = await db.prepare('SELECT binding, ready_id, message_url FROM external_run WHERE id = 1')
          .first<{ binding: string; ready_id: string | null; message_url: string | null }>();
        if (prior && prior.binding !== binding) throw new Error('Local D1 belongs to a different job or destination');
        if (!prior) {
          for (const lane of [journey.raw, journey.ready, journey.archive]) {
            if (await store.packageId(lane)) throw new Error('The synthetic job already exists in SharePoint');
          }
          await db.prepare('INSERT INTO external_run (id, binding) VALUES (1, ?)').bind(binding).run();
        }

        const sources = supplied
          ? [{ name: supplied.article.name, bytes: supplied.article.bytes },
            { name: supplied.image.name, bytes: supplied.image.bytes }]
          : [{ name: 'Synthetic advertiser submission.docx', bytes: rawDocument },
            { name: 'Synthetic featured source.png', bytes: rawImage }];
        const savedOriginals = await db.prepare('SELECT folder_id, files FROM external_originals WHERE job_key = ?')
          .bind(journey.key).first<{ folder_id: string; files: string }>();
        if (!savedOriginals) {
          // Older runner state lacks authoritative raw folder identity. Do not adopt or recreate it.
          if (await db.prepare('SELECT 1 FROM local_article_journeys WHERE job_key = ?').bind(journey.key).first())
            throw new Error('Previously bound job lacks original folder evidence; reconciliation required');
          for (const source of sources) await store.stageOriginal(journey.raw, source.name, source.bytes);
        }
        const rawFolderId = await store.packageId(journey.raw);
        if (!rawFolderId || (savedOriginals && rawFolderId !== savedOriginals.folder_id))
          throw new Error('Original folder is missing, moved or replaced');
        const originalEvidence = ({ bytes, ...file }: Awaited<ReturnType<GraphPackageStore['readOriginal']>>) =>
          ({ ...file, sha256: sha256(bytes) });
        const readOriginals = async () => {
          const files = await Promise.all(sources.map(source => store.readOriginal(journey.raw, source.name)));
          if (await store.packageId(journey.raw) !== rawFolderId)
            throw new Error('Original folder is missing, moved or replaced');
          return files;
        };
        const originals = await readOriginals();
        const evidence = JSON.stringify(originals.map(originalEvidence));
        if (savedOriginals) {
          if (evidence !== savedOriginals.files) throw new Error('Original item identity, eTag or hash changed');
        } else {
          if (originals.some((file, i) => sha256(file.bytes) !== sha256(sources[i].bytes)))
            throw new Error('Original read-back differs from the synthetic fixture');
          await db.prepare('INSERT INTO external_originals (job_key, folder_id, files) VALUES (?, ?, ?)')
            .bind(journey.key, rawFolderId, evidence).run();
        }
        const [article, image] = originals;
        const approval = await journey.prepare({
          companyId: 'synthetic', jobId, article, media: [image], featured: { sourceId: image.id },
        }, { [article.id]: article.etag, [image.id]: image.etag }, {
          profiles: { synthetic: supplied?.language ?? 'en' },
          authorize: decision => decision.actor === 'supervised-editor',
          propose: async request => supplied
            ? approvedStagingProposal(request, supplied, jobId)
            : JSON.stringify({
              version: 1, kind: 'proposal', diagnostics: [],
              blocks: body.map((text, paragraph) => ({
                role: ['headline', 'summary', 'heading', 'body', 'body'][paragraph], text,
                refs: [{ paragraph, run: 0, start: 0, end: request.paragraphs[paragraph].runs[0].length }],
              })),
            }),
        }, async (candidate, text) => {
          if (supplied && candidate.candidateHash !== supplied.candidateHash)
            throw new Error('Prepared candidate differs from validated operator proposal');
          console.log(text);
          const answer = await terminal.question('Type APPROVE ' + candidate.candidateHash + ' to approve those exact bytes: ');
          return { binding: candidate, actor: 'supervised-editor', reason: 'Supervised synthetic E2E review',
            action: answer === 'APPROVE ' + candidate.candidateHash ? 'approve' : 'reject' };
        }, Date.now());
        if (!['ready', 'awaiting_editor'].includes(approval)) throw new Error('Synthetic package did not pass guarded approval');
        const location = await store.location(journey.ready, journey.archive);
        const folderId = await store.packageId(location === 'ready' ? journey.ready : journey.archive);
        if (!folderId || (prior?.ready_id && prior.ready_id !== folderId) || (location === 'archived' && !prior?.ready_id))
          throw new Error('Prepared folder identity changed');
        await db.prepare('UPDATE external_run SET ready_id = ? WHERE id = 1').bind(folderId).run();

        const job = await journey.ingest();
        if (job.status !== 'archived') throw new Error('Ingest stopped at ' + job.status + '; preserve state for reconciliation');
        const archived = await store.packageId(journey.archive);
        if (archived !== folderId || await store.packageId(journey.ready))
          throw new Error('Archive location was not confirmed');
        if (JSON.stringify((await readOriginals()).map(originalEvidence)) !== evidence)
          throw new Error('Original item identity, eTag or hash changed');
        const receipt = await db.prepare('SELECT message_url FROM external_run WHERE id = 1').first<{ message_url: string }>();
        if (!receipt?.message_url || !job.wp_attachment_id || !job.wp_post_id) throw new Error('External evidence is incomplete');
        const replay = await journey.ingest();
        if (replay.wp_post_id !== job.wp_post_id || replay.wp_attachment_id !== job.wp_attachment_id)
          throw new Error('Duplicate replay returned different WordPress IDs');
        const approvedArchive = await journey.verifyArchivedPackage();
        if (approvedArchive.digest !== job.source_etag || !approvedArchive.image)
          throw new Error('Archived package revision or featured image did not verify');
        await verifyStagingDraft(client, job, approvedArchive.article.text, sha256(approvedArchive.image.bytes));
        const { results: createdCompanyFolders } = await db.prepare('SELECT id, parent_id FROM external_created_company_folders').all();
        console.log(JSON.stringify({ jobId, status: 'archived', createdCompanyFolders, rawFolderId, preparedFolderId: archived,
          postId: job.wp_post_id, attachmentId: job.wp_attachment_id, messageUrl: receipt.message_url,
          manifestDigest: approvedArchive.digest,
          originals: originals.map(originalEvidence) }));
      } finally {
        await close();
      }
    } finally {
      await lock.close();
      await unlink(directory + '/runner.lock');
    }
  } finally {
    terminal.close();
  }
}
