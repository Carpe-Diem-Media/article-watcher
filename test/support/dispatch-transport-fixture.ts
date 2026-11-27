import { expect } from 'vitest';
import { expectedImageMime } from '../../src/pipeline-utils';
import { createDispatchWordPressTeams, type DispatchInputs, type DispatchTransport } from '../../src/dispatch-wordpress-teams';
import type { RoutingSite } from '../../src/routing/policy';
import type { Entry } from '../../src/ready-dispatch';
import type { ClientConfig, Env, FormattedArticle } from '../../src/index';
import type { ArticleJob } from '../../src/article-pipeline';
import { buildArticleHtml, parseAdvertorial } from '../../src/article-content';

const origin = 'https://staging.example.test';
export const fixtureWebhook = 'https://prod-12.westus.logic.azure.com/workflows/opaque/triggers/manual/paths/invoke?sig=sensitive';
function response(data: unknown, headers?: Record<string, string>) {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function harness(entry: Entry, inputs: DispatchInputs, options: {
  existingDraft?: boolean; existingMedia?: boolean; existingPromo?: boolean; cards?: unknown[][]; failEffect?: string;
  wrongDraftCategory?: boolean;
  loseTeamsResponse?: boolean;
  invalidStaging?: boolean; wrongTeamsTarget?: boolean;
  racePromotion?: boolean;
  delayedDraftReads?: number; existingThumbnail?: number; routeSite?: RoutingSite;
  beforeWrite?: (operation: 'draft' | 'upload' | 'attach') => Promise<void>;
  guardFailsAt?: number; pages?: Array<{ value: unknown[]; next?: string }>;
} = {}) {
  let postId = 101;
  let attachmentId = 201;
  let writes = 0;
  let guards = 0;
  let promotionPresent = Boolean(options.existingPromo);
  let graphPageIndex = 0;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let draftReads = 0;
  let draftPresent = Boolean(options.existingDraft);
  let mediaPresent = Boolean(options.existingMedia);
  let thumbnail = options.existingThumbnail ?? (mediaPresent ? attachmentId : 0);
  let cardPages = options.pages ?? (options.cards ?? []).map(value => ({ value }));
  const transport: DispatchTransport = {
    resolveWorkflowWebhook: async (_reference, target) => ({
      url: fixtureWebhook,
      ...target,
      ...(options.wrongTeamsTarget ? { channelId: 'other-channel' } : {}),
    }),
    request: async (url, init) => {
      calls.push({ url, init });
      if (url === entry.setup.destination.wpEndpoint) {
        if (init.body && JSON.parse(String(init.body)).method === 'initialize')
          return response({ result: {} }, { 'mcp-session-id': 'session' });
        const call = JSON.parse(String(init.body));
        const code = call.params.arguments.parameters.code as string;
        let data: Record<string, unknown>;
        if (code.includes("'environment' => wp_get_environment_type()")) {
          data = { state: !options.invalidStaging, environment: options.routeSite?.environment ?? 'staging',
            database: options.invalidStaging ? '0'.repeat(64) : entry.setup.destination.databaseFingerprint,
            uploads: entry.setup.destination.uploadsFingerprint };
        } else if (code.includes("'matches' => array_map")) {
          const parsed = parseAdvertorial(inputs.canonical);
          data = { matches: draftPresent && ++draftReads > (options.delayedDraftReads ?? 0) ? [{ id: postId, status: 'draft', sourceETag: entry.manifestDigest,
            title: parsed.headline, excerpt: parsed.summary, content: buildArticleHtml(parsed),
            focusKeyword: parsed.seoKeywords[0] ?? parsed.headline, description: parsed.summary,
            editorial: 'approved_canonical', rawThumbnail: thumbnail ? [String(thumbnail)] : [],
            category: [entry.setup.destination.category + (options.wrongDraftCategory ? 1 : 0)], thumbnail }] : [] };
        } else if (code.includes("'matches' => $items")) {
          data = { matches: mediaPresent ? [{ id: attachmentId, etag: inputs.image?.sourceETag, status: 'inherit', mime: expectedImageMime(inputs.image?.name ?? ''), parent: postId,
            thumbnail, source: inputs.image?.sourceId, hash: inputs.image?.sha256, name: inputs.image?.name,
            size: inputs.image?.bytes.length, package: providerKey(entry), manifest: entry.manifestDigest }] : [] };
        } else if (code.includes("'verified' =>")) {
          data = { present: promotionPresent, verified: promotionPresent };
        } else if (code.includes("'post_id' => (int) $post")) {
          await options.beforeWrite?.('draft');
          writes++; draftPresent = true; data = { post_id: postId };
          if (options.failEffect === 'draft') throw new Error('lost provider response');
        } else if (code.includes("'attachment_id' => (int) $id")) {
          await options.beforeWrite?.('upload');
          writes++; mediaPresent = true; data = { attachment_id: attachmentId };
          if (code.includes('set_post_thumbnail')) thumbnail = attachmentId;
          if (options.failEffect === 'upload') throw new Error('lost upload response');
        } else if (code.includes("'attachment_id' => $asset")) {
          await options.beforeWrite?.('attach');
          if (thumbnail) data = { error: 'Featured image is already set' };
          else {
            writes++; thumbnail = attachmentId; data = { attachment_id: attachmentId };
            if (options.failEffect === 'attach') throw new Error('lost attach response');
          }
        } else if (code.includes("'promo_status' => 'written'")) {
          writes++; promotionPresent = true; data = { promo_status: 'written', post_id: postId,
            reconciled: options.racePromotion ? true : false };
        } else {
          data = { result: true };
        }
        return response({ result: { structuredContent: { data: { return_value: data } } } });
      }
      if (url.startsWith('https://graph.microsoft.com/')) {
        if (url.includes('$top=50')) graphPageIndex = 0;
        else graphPageIndex++;
        const page = cardPages[graphPageIndex] ?? { value: [] };
        return response({ value: page.value, ...(page.next ? { '@odata.nextLink': page.next } : {}) });
      }
      if (url.startsWith('https://prod-12.westus.logic.azure.com/')) {
        writes++;
        if (options.loseTeamsResponse) throw new Error('Teams response lost before the card was observable');
        const payload = JSON.parse(String(init.body));
        const card = payload.attachments[0].content;
        const cardPagesNow = cardPages;
        if (!cardPagesNow.length) cardPages = [{ value: [] }];
        cardPages[0].value.push({ id: 'sent-message-id', attachments: payload.attachments });
        return response({ accepted: true });
      }
      throw new Error('Unexpected transport URL');
    },
  };
  const factory = (guard?: Parameters<typeof createDispatchWordPressTeams>[3]) =>
    createDispatchWordPressTeams(entry, inputs, transport, guard ?? (async () => {
    guards++;
    if (options.guardFailsAt === guards) throw new Error('expired authorization');
  }), options.routeSite ?? (entry.setup.admissionMode === 'route-aware-v2' ? {
    siteKey: 'fixture', environment: 'staging', origin, endpoint: entry.setup.destination.wpEndpoint,
    databaseFingerprint: entry.setup.destination.databaseFingerprint, uploadsFingerprint: entry.setup.destination.uploadsFingerprint,
  } : undefined));
  const client = {} as ClientConfig;
  const env = {} as Env;
  const formatted: FormattedArticle = { title: 'Company title', excerpt: 'Approved summary', content_html: 'Approved body',
    focus_keyword: 'company', suggested_publish_iso: 'No approved publication date', editorial_status: 'approved_canonical' };
  const job = { file_id: `package:${entry.setup.company}:${entry.setup.job}`, source_etag: entry.manifestDigest,
    wp_post_id: postId, wp_attachment_id: attachmentId } as ArticleJob;
  return { factory, transport, calls, guards: () => guards, writes: () => writes, client, env, formatted, job };
}

export function providerKey(entry: Entry) { return `package:${entry.setup.company}:${entry.setup.job}`; }
