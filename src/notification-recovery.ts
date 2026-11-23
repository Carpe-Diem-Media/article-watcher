import { execFileSync } from 'node:child_process';
import { open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { URL, fileURLToPath } from 'node:url';
import { type ExistingArchiveMove, GraphPackageStore, sha256, sharePoint, stagingEndpoint, stagingOrigin, teamsChannel } from './external-e2e-adapters';
import { openLocalDatabase } from './external-e2e-database';
import { loadStagingInput } from './external-e2e-input';
import { preflightWordPress } from './external-e2e-wordpress';
import { getGraphToken, type ClientConfig, type Env } from './index';
import { LocalArticleJourney } from './local-article-journey';
import { verifyNotificationDraft, verifyNotificationPackage, verifyTeamsNotification } from './notification-recovery-evidence';
import {
  archivePath, candidateDigest, ctaAuthority, digest, inputDigest, isDecision, isDigest, jobId, messageId,
  operator, originalDecision, originals, preparedFolder, rawFolder, readyPath, requireEvidence, tenantId,
} from './notification-recovery-scope';
import {
  inspectRecovery, readRecoverySnapshot, recoverVerifiedNotification, type Receipt, type Verification,
} from './notification-recovery-state';
import { privateDirectory, readPrivateJson, snapshotDatabase, verifyPrivateBackup } from './notification-recovery-storage';

const root = fileURLToPath(new URL('../', import.meta.url));
const baseline = '188c292735673cf963fec6e6118b79399b246966';
const fingerprints = {
  database: '6174f9554b80f686c99034ea1a07cd5abe8f9fb41d8361533b37c2cc7330544b',
  uploads: '595352eb8280d028a2ce8f4a8f19e6cc489c2f50d07616d785860184dbb570ed',
};
const denied = async (): Promise<never> => { throw new Error('This recovery has no publishing or content delivery capability'); };
type Snapshot = Awaited<ReturnType<typeof readRecoverySnapshot>>;

function verifiedSource() {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }).trim();
  const head = git('rev-parse', 'HEAD');
  requireEvidence(git('symbolic-ref', '--short', 'HEAD') === 'main' &&
    head === git('rev-parse', 'refs/remotes/origin/main') &&
    /^(?:git@github\.com:|https:\/\/github\.com\/)Carpe-Diem-Media\/article-watcher(?:\.git)?$/.test(git('remote', 'get-url', 'origin')) &&
    !git('status', '--porcelain', '--untracked-files=no') &&
    head !== baseline, 'Use clean merged main after fetching origin');
  git('merge-base', '--is-ancestor', baseline, head);
  return head;
}

async function safeguards(path: string) {
  const evidence = await readPrivateJson(path);
  const refs = ['scannerDisabled', 'scannerExclusion', 'stagingIsolation', 'sharePointGrant', 'teamsBinding'] as const;
  const age = Date.now() - Date.parse(evidence.checkedAt);
  requireEvidence(evidence.jobId === jobId && evidence.operator === operator && age >= 0 && age < 30 * 60_000 &&
    Object.keys(evidence).length === refs.length + 3 &&
    refs.every(key => typeof evidence[key] === 'string' && /^[a-zA-Z0-9._-]{8,128}$/.test(evidence[key])),
  'Fresh operator evidence references for scanner, staging, Entra and Teams are required');
  return Object.fromEntries(refs.map(key => [key, evidence[key]]));
}

const need = (name: string) => {
  const value = process.env[name];
  requireEvidence(value, 'Missing environment variable ' + name);
  return value;
};

export async function runNotificationRecovery(args: string[], execute: boolean) {
  const [inputPath, safeguardsPath, receiptPath] = args;
  requireEvidence(args.length === (execute ? 3 : 2) && args.every(isAbsolute),
    'Usage: --verify-notification-recovery <absolute-input.json> <absolute-safeguards.json> | ' +
    '--recover-verified-notification <absolute-input.json> <absolute-safeguards.json> <absolute-approved-receipt.json>');
  requireEvidence(!execute || stdin.isTTY && stdout.isTTY, 'Notification recovery requires a real supervised terminal');
  const home = join(homedir(), '.local/state/article-watcher', jobId);
  const directory = join(home, 'd1');
  await privateDirectory(home, true);
  requireEvidence([inputPath, safeguardsPath, ...(execute ? [receiptPath] : [])].every(path =>
    path.startsWith(home + '/') && !path.startsWith(directory + '/') && !path.split('/').includes('..')),
  'Use only the held job’s private evidence files outside D1');
  await readPrivateJson(inputPath);
  const sourceCommit = verifiedSource();
  const refs = await safeguards(safeguardsPath);
  const supplied = await loadStagingInput(inputPath, jobId, inputDigest, Date.now());
  requireEvidence(supplied.editor === operator && supplied.inputs.cta?.authority === ctaAuthority &&
    supplied.candidateHash === candidateDigest && supplied.sources.every((file, i) =>
      file.name === originals[i].name && sha256(file.bytes) === originals[i].sha256),
  'Approved input, original, candidate or CTA binding changed');
  const config = await readPrivateJson(join(home, 'targets.json'));
  const { staging, teams, entra, verification } = config;
  const clientId = need('MS_CLIENT_ID');
  requireEvidence(config.jobId === jobId && config.site === sharePoint.site && config.drive === sharePoint.drive &&
    config.root === sharePoint.root && Object.entries(sharePoint.lanes).every(([name, id]) => config.lanes?.[name] === id) &&
    staging?.origin === stagingOrigin && staging.endpoint === stagingEndpoint && staging.category === 673 &&
    teams?.teamId === teamsChannel.teamId && teams.channelId === teamsChannel.channelId && isDigest(teams.webhookSha256) &&
    entra?.tenantId === tenantId && need('MS_TENANT_ID') === tenantId && entra.clientId === clientId &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId) &&
    verification?.inputSha256 === inputDigest && verification.authorization === originalDecision &&
    verification.database === fingerprints.database && verification.uploads === fingerprints.uploads,
  'Original destination, Entra application, staging fingerprints or execution binding changed');
  const runBinding = digest({ jobId, sharePoint, staging, teams, entra, fingerprints,
    inputSha256: inputDigest, authorization: originalDecision });
  const copy = await snapshotDatabase(directory);
  const before = inspectRecovery(copy.snapshot, runBinding);
  const receipt: Receipt | undefined = execute ? await readPrivateJson(receiptPath) : undefined;
  if (execute) {
    requireEvidence(receipt?.verification?.sourceCommit === sourceCommit && receipt.verification.jobId === jobId &&
      receipt.verification.operator === operator && receipt.verification.databaseIdentity === copy.identity &&
      isDecision(receipt.approval?.decision) && receipt.approval.evidenceDigest === digest(receipt.verification) &&
      Object.keys(receipt).length === 2 && Object.keys(receipt.approval).length === 2,
    'Separate exact owner recovery approval is required');
  }

  const client: ClientConfig = {
    company_slug: 'synthetic', company_name: 'SYNTHETIC TEST ' + jobId, wp_site_url: stagingOrigin,
    novamira_mcp_url: stagingEndpoint, default_category_id: 673, style_notes: null, request_redirect: 'error',
    wp_auth_header: need('ARTICLE_WATCHER_STAGING_WP_AUTH'),
  };
  const delegated = need('ARTICLE_WATCHER_TEAMS_READ_TOKEN');
  const token = await getGraphToken({ MS_CLIENT_ID: clientId, MS_TENANT_ID: tenantId, MS_CLIENT_SECRET: need('MS_CLIENT_SECRET') } as Env).catch(() => {
    throw new Error('Approved Entra application authentication failed');
  });
  let archiveEnabled = false;
  const graph = new GraphPackageStore(jobId, token, (input, init) => {
    const method = init?.method ?? 'GET';
    const item = 'https://graph.microsoft.com/v1.0/drives/' + encodeURIComponent(sharePoint.drive) + '/items/' + preparedFolder;
    requireEvidence(method === 'GET' || archiveEnabled && method === 'PATCH' && String(input) === item,
      'Only the approved folder move may write to Graph');
    return fetch(input, { ...init, signal: AbortSignal.timeout(15000) });
  });

  let moveGuard: ExistingArchiveMove | undefined;
  const verify = async (snapshot: Snapshot) => {
    const state = inspectRecovery(snapshot, runBinding);
    await graph.preflight();
    requireEvidence(digest(await preflightWordPress(client)) === digest(fingerprints), 'Staging isolation or fingerprints changed');
    const journey = new LocalArticleJourney({} as Env, client, jobId, graph, {
      graphToken: denied, extract: denied, format: denied, createDraft: denied, attachImage: denied, writePromotion: denied, notify: denied,
    }, { findDraft: denied, verifyDraft: denied, authorize: denied, schedule: denied, observe: denied, verifyPublished: denied }, supplied.inputs);
    const packageEvidence = () => verifyNotificationPackage(graph, journey, state.locked, state.intakeDigest,
      supplied.sources.map(file => file.bytes.length), state.checkpoint);
    const first = await packageEvidence();
    const message = await verifyTeamsNotification(delegated, state.job.wp_post_id!, state.job.article_title!);
    await verifyNotificationDraft(client, state.job, first.text, first.imageDigest);
    const checkedMove = first.location === 'ready' ? await graph.guardExistingArchiveMove(readyPath, archivePath, preparedFolder) : undefined;
    const archiveCompanyId = checkedMove?.parentId ?? await graph.existingArchiveParentId();
    const last = await packageEvidence();
    requireEvidence(digest(await safeguards(safeguardsPath)) === digest(refs), 'Safeguard evidence changed during read-back');
    moveGuard = checkedMove;
    requireEvidence(last.location === first.location && last.manifestDigest === state.manifestDigest, 'Prepared package changed during read-back');
    requireEvidence(state.phase !== 'held' || last.location === 'ready', 'Archive exists before reconciliation');
    requireEvidence(state.phase !== 'complete' || last.location === 'archived', 'Completed archive is not present');
    const evidence = {
      sharePoint, rawFolder, preparedFolder, archiveCompanyId,
      originals: state.locked, imageDigest: last.imageDigest, revision: last.revision, reportDigest: last.reportDigest,
      manifestDigest: last.manifestDigest, candidateDigest, ctaAuthority, originalDecision,
      wordpress: { origin: stagingOrigin, category: 673, ...fingerprints, postId: state.job.wp_post_id!, attachmentId: state.job.wp_attachment_id! },
      message,
    };
    return { message, location: last.location, providersDigest: digest(evidence), evidence };
  };

  const delivery = await verify(copy.snapshot);
  const verificationResult: Verification = {
    jobId, operator, sourceCommit, inputDigest, databaseIdentity: copy.identity,
    backupDigest: before.audit?.receipt.verification.backupDigest ?? copy.checksum,
    checkpointDigest: digest(before.audit?.baseline ?? copy.snapshot), manifestDigest: before.manifestDigest, messageId,
    postId: before.job.wp_post_id!, attachmentId: before.job.wp_attachment_id!, providersDigest: delivery.providersDigest, safeguardsDigest: digest(refs),
  };
  const evidenceDigest = digest(verificationResult);
  requireEvidence(!before.audit || before.audit.receipt.approval.evidenceDigest === evidenceDigest,
    'Verified replay differs from the immutable recovery receipt');
  if (!execute) {
    const after = await snapshotDatabase(directory);
    requireEvidence(after.identity === copy.identity && after.checksum === copy.checksum, 'D1 changed during read-only verification');
    console.log(JSON.stringify({ status: 'read_only_verified', phase: before.phase, verification: verificationResult, evidenceDigest,
      providers: delivery.evidence, safeguards: refs, checkpoint: copy.snapshot, checksum: copy.checksum }));
    return;
  }
  requireEvidence(receipt && digest(receipt.verification) === evidenceDigest &&
    (!before.audit || digest(before.audit.receipt) === digest(receipt)), 'Readbacks differ from the exact owner recovery receipt');
  const confirmation = `RECOVER ${jobId} ${messageId} ${inputDigest} ${before.manifestDigest} ${copy.identity} ${receipt.approval.decision}`;
  console.log(JSON.stringify({ verification: verificationResult, evidenceDigest, providers: delivery.evidence }));
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    requireEvidence(await terminal.question(
      'JC Schoeman: verify the Plane decision, current safeguard references, and the displayed IDs and hashes.\nType:\n' + confirmation + '\n> ',
    ) === confirmation, 'Notification recovery confirmation cancelled');
  } finally {
    terminal.close();
  }

  const lockPath = join(directory, 'runner.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    await lock.writeFile(String(process.pid));
    requireEvidence(verifiedSource() === sourceCommit && digest(await safeguards(safeguardsPath)) === digest(refs) &&
      digest(await readPrivateJson(receiptPath)) === digest(receipt), 'Source, owner receipt or safeguards changed during review');
    const current = await snapshotDatabase(directory, true);
    requireEvidence(current.checksum === copy.checksum && current.identity === copy.identity, 'D1 changed during review');
    await verifyPrivateBackup(join(home, 'notification-recovery-backup'), current, verificationResult.backupDigest, before.phase === 'held');
    if (before.phase === 'complete') {
      const replay = await verify(current.snapshot);
      requireEvidence(replay.providersDigest === delivery.providersDigest, 'Provider evidence changed during replay');
      console.log(JSON.stringify({ status: 'awaiting_editor', moved: false, jobId, receipt, providers: replay.evidence,
        archive: { path: archivePath, folderId: preparedFolder, readyAbsent: true },
        checksums: { pre: current.checksum, backup: verificationResult.backupDigest, post: current.checksum }, checkpoint: current.snapshot }));
      return;
    }
    const { db, close } = await openLocalDatabase(directory, true);
    let result;
    try {
      requireEvidence(digest(await readRecoverySnapshot(db)) === digest(copy.snapshot), 'D1 checkpoint changed after backup');
      result = await recoverVerifiedNotification(db, runBinding, receipt, {
        verify,
        async move() {
          requireEvidence(moveGuard, 'No verified READY move guard');
          archiveEnabled = true;
          try { await graph.move(readyPath, archivePath, moveGuard); }
          finally { archiveEnabled = false; }
        },
      });
    } finally {
      await close();
    }
    const after = await snapshotDatabase(directory, true);
    requireEvidence(after.identity === copy.identity && inspectRecovery(after.snapshot, runBinding).phase === 'complete',
      'Final D1 lifecycle or database identity did not verify');
    console.log(JSON.stringify({ ...result, jobId, receipt, providers: delivery.evidence,
      archive: { path: archivePath, folderId: preparedFolder, readyAbsent: true },
      checksums: { pre: copy.checksum, backup: verificationResult.backupDigest, post: after.checksum }, checkpoint: after.snapshot }));
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
