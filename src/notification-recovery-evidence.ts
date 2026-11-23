import type { ArticleJob } from './article-pipeline';
import { canonicalEditorialRevision } from './editorial-preparation';
import { type GraphPackageStore, sha256, stagingOrigin, teamsChannel } from './external-e2e-adapters';
import { readStaging, verifyStagingDraft } from './external-e2e-wordpress';
import type { ClientConfig } from './index';
import { type LocalArticleJourney, canonicalIntakeSnapshot } from './local-article-journey';
import { isApprovedTeamsMessageLink } from './teams-message-link';
import {
  archivePath, articleName, candidateDigest, digest, imageName, jobId, messageId, messageTime,
  operator, originals, preparedFolder, rawFolder, rawPath, readyPath, requireEvidence, tenantId,
} from './notification-recovery-scope';

type TeamsMessage = {
  id: string;
  createdDateTime: string;
  webUrl: string;
  deletedDateTime?: string | null;
  channelIdentity?: { teamId: string; channelId: string };
  from?: { application?: { displayName: string } };
  body?: { content?: string };
  attachments?: Array<{ contentType: string; content?: string }>;
};

const cardType = 'application/vnd.microsoft.card.adaptive';

export function exactMessageLink(link: string) {
  return isApprovedTeamsMessageLink(link, { ...teamsChannel, tenantId }) &&
    new URL(link).pathname.endsWith('/' + messageId) &&
    new URL(link).searchParams.get('tenantId') === tenantId;
}

export async function verifyTeamsNotification(token: string, postId: number, title: string, request = fetch) {
  const base = new URL('https://graph.microsoft.com/v1.0/teams/' + teamsChannel.teamId + '/channels/' +
    encodeURIComponent(teamsChannel.channelId) + '/messages');
  const channelPath = decodeURIComponent(base.pathname);
  const editUrl = stagingOrigin + '/wp-admin/post.php?post=' + postId + '&action=edit';
  let next: unknown = base.href + '?$top=50';
  const seen = new Set<string>();
  const matches: TeamsMessage[] = [];
  while (next !== undefined) {
    requireEvidence(typeof next === 'string' && seen.size < 100 && !seen.has(next), 'Incomplete Teams pagination');
    const url = new URL(next);
    requireEvidence(url.origin === base.origin && decodeURIComponent(url.pathname) === channelPath &&
      !url.hash && !url.username && !url.password && !/[\\\p{White_Space}\p{Cc}]/u.test(next),
    'Unexpected Teams pagination destination');
    if (seen.size) requireEvidence(url.searchParams.getAll('$skiptoken').length === 1 &&
      Boolean(url.searchParams.get('$skiptoken')) && [...url.searchParams.keys()].every(key => key === '$skiptoken'),
    'Unexpected Teams continuation query');
    seen.add(next);
    const response = await request(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token } });
    requireEvidence(response.ok, 'Teams channel read failed');
    const page = await response.json() as { value?: TeamsMessage[]; '@odata.nextLink'?: unknown };
    requireEvidence(Array.isArray(page.value), 'Incomplete Teams channel response');
    for (const message of page.value) {
      requireEvidence(typeof message?.id === 'string' &&
        (message.attachments === undefined || Array.isArray(message.attachments)), 'Malformed Teams channel response');
      if (message.id === messageId || [message.body?.content, ...(message.attachments ?? []).map(
        (attachment: { content?: unknown }) => attachment?.content,
      )].some(content => typeof content === 'string' && (content.includes(jobId) || content.includes(editUrl)))) matches.push(message);
    }
    next = page['@odata.nextLink'];
  }
  const [message] = matches;
  requireEvidence(matches.length === 1 && message.id === messageId && !message.deletedDateTime &&
    message.channelIdentity?.teamId === teamsChannel.teamId && message.channelIdentity?.channelId === teamsChannel.channelId &&
    Date.parse(message.createdDateTime) === Date.parse(messageTime) &&
    message.from?.application?.displayName === 'Workflows' && typeof message.webUrl === 'string' &&
    exactMessageLink(message.webUrl), 'Exactly one existing Workflows notification was not verified');

  const attachments = message.attachments?.filter((attachment: { contentType: string }) => attachment.contentType === cardType);
  requireEvidence(attachments?.length === 1 && typeof attachments[0].content === 'string', 'Missing or ambiguous Adaptive Card');
  const card = JSON.parse(attachments[0].content);
  requireEvidence(card.type === 'AdaptiveCard' && Array.isArray(card.body) && Array.isArray(card.actions),
    'Unexpected Adaptive Card structure');
  const headline = 'New WordPress Draft Ready — SYNTHETIC TEST ' + jobId;
  const sets = card.body.filter((part: { type: string }) => part.type === 'FactSet');
  const facts = sets[0]?.facts;
  const [action] = card.actions;
  requireEvidence(card.body.some((part: { type: string; text: string }) => part.type === 'TextBlock' && part.text === headline) &&
    sets.length === 1 && Array.isArray(facts) && Object.entries({
      'WP Post ID:': '#' + postId, 'Source File:': articleName, 'Article Title:': title,
    }).every(([name, value]) => {
      const found = facts.filter((fact: { title: string }) => fact.title === name);
      return found.length === 1 && found[0].value === value;
    }) && card.actions.length === 1 && action?.type === 'Action.OpenUrl' &&
    action.url === editUrl,
  'Teams card does not identify the approved job and WordPress draft');
  return { id: messageId, link: message.webUrl as string, cardDigest: sha256(attachments[0].content),
    createdAt: messageTime, creator: 'Workflows', ...teamsChannel, tenantId };
}

export async function verifyNotificationDraft(client: ClientConfig, job: ArticleJob, text: string, imageDigest: string) {
  await verifyStagingDraft(client, job, text, imageDigest);
  // Query all statuses, including trashed attachments and duplicates with a different digest.
  const imageKey = Buffer.from(job.image_file_id!).toString('base64');
  const result = await readStaging<{ images: Array<{ id: number; parent: number }> }>(client, `
    $images = get_posts(['post_type' => 'attachment', 'post_status' => array_values(get_post_stati()),
      'posts_per_page' => 2, 'suppress_filters' => true,
      'meta_key' => '_article_watcher_source_image_id', 'meta_value' => base64_decode('${imageKey}')]);
    return ['images' => array_map(static function ($p) {
      return ['id' => (int) $p->ID, 'parent' => (int) $p->post_parent];
    }, $images)];`);
  requireEvidence(Array.isArray(result.images) && result.images.length === 1 &&
    result.images[0].id === job.wp_attachment_id && result.images[0].parent === job.wp_post_id,
  'Existing attached WordPress image is missing, changed or duplicated');
}

export type LockedOriginals = Array<{ id: string; name: string; etag: string; sha256: string }>;
type Reader = Pick<GraphPackageStore, 'packageId' | 'fileNames' | 'read' | 'observeFreshOriginal'>;

export async function verifyNotificationPackage(store: Reader,
  journey: Pick<LocalArticleJourney, 'verifyReleasedPackage'>, locked: LockedOriginals,
  intakeDigest: string, sourceSizes: number[], checkpoint?: Parameters<LocalArticleJourney['verifyReleasedPackage']>[1]) {
  const location = async () => {
    const [ready, archive, raw] = await Promise.all(
      [readyPath, archivePath, rawPath].map(path => store.packageId(path)));
    requireEvidence(raw === rawFolder &&
      (ready === preparedFolder && archive === null || archive === preparedFolder && ready === null),
    'RAW, READY or archive identity changed');
    return ready ? 'ready' as const : 'archived' as const;
  };
  const observed = await location();
  const path = observed === 'ready' ? readyPath : archivePath;
  const checkInventory = async (folder: string, expected: string[]) =>
    requireEvidence(JSON.stringify((await store.fileNames(folder)).sort()) === JSON.stringify(expected.sort()),
      'Unexpected package inventory');
  await Promise.all([
    checkInventory(rawPath, originals.map(original => original.name)),
    checkInventory(path, [articleName, imageName, 'manifest.json', 'preparation.json', 'READY']),
  ]);
  const approved = await journey.verifyReleasedPackage(observed, checkpoint);
  const { manifest } = approved;
  requireEvidence(approved.image && 'sourceId' in manifest.featured &&
    manifest.article.name === articleName && manifest.article.sha256 === candidateDigest &&
    manifest.featured.name === imageName && manifest.featured.sourceId === originals[1].id &&
    manifest.report.name === 'preparation.json' && manifest.approval.actor === operator &&
    manifest.approval.binding.jobId === jobId && manifest.approval.binding.companyId === 'synthetic' &&
    manifest.publication.requested === null && manifest.publication.exception === 'date_missing' && digest(manifest.originals) === digest(locked) &&
    digest(canonicalIntakeSnapshot(locked, { sourceId: originals[1].id }, undefined, manifest.contractDigest)) === intakeDigest,
  'Exact original, candidate, manifest or approval binding changed');
  const reportBytes = await store.read(path, 'preparation.json');
  const { preparation, transformation } = JSON.parse(new TextDecoder().decode(reportBytes));
  requireEvidence(sha256(reportBytes) === manifest.report.sha256 &&
    digest({ preparation, transformation }) === manifest.approval.binding.reportHash, 'Approved preparation report changed');
  requireEvidence(sha256(await store.read(path, 'manifest.json')) === approved.digest &&
    sha256(await store.read(path, 'READY')) === sha256(approved.digest), 'Manifest or READY bytes changed');

  // Re-read the originals last. Every path/ID observation must have the *locked*
  // eTag. This mode never adopts a newer tag even for identical bytes.
  const [article, image] = await Promise.all(locked.map(async (file, i) => {
    const readback = await store.observeFreshOriginal({
      ...file, parentId: rawFolder, size: sourceSizes[i], uploadETag: file.etag,
    });
    requireEvidence(readback.eTags.length === 4 && readback.eTags.every(tag => tag === file.etag) &&
      sha256(readback.bytes) === file.sha256, 'Locked original eTag or content changed');
    return { ...file, bytes: readback.bytes };
  }));
  requireEvidence(canonicalEditorialRevision({
    jobId, companyId: 'synthetic', article, media: [image], featured: { sourceId: image.id },
  }) === manifest.revision && await location() === observed, 'Original revision or package location changed');
  return { location: observed, manifestDigest: approved.digest, text: approved.article.text,
    imageDigest: manifest.featured.sha256, revision: manifest.revision, reportDigest: manifest.report.sha256 };
}
