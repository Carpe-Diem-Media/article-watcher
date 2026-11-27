import type { RoutingSite } from '../src/routing/policy';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';
import { expectedImageMime } from '../src/pipeline-utils';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { Entry } from '../src/ready-dispatch';
import { createDispatchWordPressTeams, type DispatchInputs, type DispatchTransport } from '../src/dispatch-wordpress-teams';
import type { ReadySetup } from '../src/trusted-ready';
import type { ClientConfig, Env, FormattedArticle } from '../src/index';
import type { ArticleJob } from '../src/article-pipeline';
import { buildArticleHtml, parseAdvertorial } from '../src/article-content';

const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const article1 = readFileSync(new URL('./fixtures/vaw-44/company-1/article-1.txt', import.meta.url), 'utf8');
const article2 = readFileSync(new URL('./fixtures/vaw-44/company-2/article-2.txt', import.meta.url), 'utf8');
const jpeg1 = new Uint8Array(readFileSync(new URL('./fixtures/vaw-44/company-1/image-1.jpg', import.meta.url)));
const jpeg2 = new Uint8Array(readFileSync(new URL('./fixtures/vaw-44/company-2/image-2.jpg', import.meta.url)));
const origin = 'https://staging.example.test';

function makeEntry(company: 'company-1' | 'company-2', image: Uint8Array, content: string): Entry {
  const imageName = `job-${company}.featured.jpg`;
  const imageId = `raw-image-${company}`;
  const imageETag = `etag-${company}`;
  const hash = digest(image);
  const setup: ReadySetup = {
    decision: 'approved', sourceSha: 'a'.repeat(40), operator: 'operator', databaseId: 'pilot-db', company,
    job: `job-${company}`, raw: { id: `raw-${company}`, parent: `raw-parent-${company}` },
    ready: { id: `ready-${company}`, parent: `ready-parent-${company}` },
    originals: [
      { id: `article-${company}`, name: `${company}.txt`, etag: `article-etag-${company}`, size: content.length, sha256: digest(content) },
      { id: imageId, name: company === 'company-1' ? 'image-1.jpg' : 'image-2.jpg', etag: imageETag, size: image.length, sha256: hash },
    ],
    featured: { sourceId: imageId }, editorialRevision: 'revision', evaluatedAt: 1,
    editor: 'editor', language: 'en', inputs: {} as ReadySetup['inputs'],
    destination: {
      tenant: 'tenant-id', site: 'site-id', drive: 'drive-id', archiveParent: `archive-${company}`,
      wpOrigin: origin, wpEndpoint: origin + '/wp-json/mcp/novamira', category: company === 'company-1' ? 7 : 8,
      databaseFingerprint: 'a'.repeat(64), uploadsFingerprint: 'b'.repeat(64),
      team: 'team-id', channel: 'channel-id', mode: 'workflows-webhook',
    },
  };
  return { setup, manifestDigest: digest(content), rowDigest: 'c'.repeat(64), ctaDigest: 'd'.repeat(64),
    teamsCredentialReference: `teams-credential-${company}` };
}

function response(data: unknown, headers?: Record<string, string>) {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
}

function harness(entry: Entry, inputs: DispatchInputs, options: {
  existingDraft?: boolean; existingMedia?: boolean; existingPromo?: boolean; cards?: unknown[][]; failEffect?: string;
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
      url: 'https://prod-12.westus.logic.azure.com/workflows/opaque/triggers/manual/paths/invoke?sig=sensitive',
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
            category: [entry.setup.destination.category], thumbnail }] : [] };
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
  return { factory, calls, guards: () => guards, writes: () => writes, client, env, formatted, job };
}

function inputsFor(entry: Entry, image: Uint8Array, name: string, id: string, etag: string, canonical: string): DispatchInputs {
  return { canonical, webhookSha256: digest('https://prod-12.westus.logic.azure.com/workflows/opaque/triggers/manual/paths/invoke?sig=sensitive'),
    image: { bytes: image, name, sourceId: id, sourceETag: etag, sha256: digest(image) } };
}

describe('WordPress and Teams dispatch adapter', () => {
  const company1 = makeEntry('company-1', jpeg1, article1);
  const company2 = makeEntry('company-2', jpeg2, article2);
  const data1 = inputsFor(company1, jpeg1, 'job-company-1.featured.jpg', 'raw-image-company-1', 'etag-company-1', article1);
  const data2 = inputsFor(company2, jpeg2, 'job-company-2.featured.jpg', 'raw-image-company-2', 'etag-company-2', article2);

  const formattedFor = (canonical: string): FormattedArticle => {
    const parsed = parseAdvertorial(canonical);
    return { title: parsed.headline, excerpt: parsed.summary, content_html: buildArticleHtml(parsed),
      focus_keyword: parsed.seoKeywords[0] ?? parsed.headline,
      suggested_publish_iso: 'No approved publication date', editorial_status: 'approved_canonical' };
  };

  it('binds each company to its exact HTTPS Novamira site and JPEG provenance', async () => {
    const first = harness(company1, data1);
    const second = harness(company2, data2);
    expect(first.factory()).toBeDefined();
    expect(second.factory()).toBeDefined();
    expect(() => first.factory()).not.toThrow();
    const wrongOrigin = structuredClone(company1);
    wrongOrigin.setup.destination.wpOrigin = 'http://staging.example.test';
    expect(() => createDispatchWordPressTeams(wrongOrigin, data1, {} as DispatchTransport, async () => {}))
      .toThrow(/HTTPS Novamira/);
    expect(() => first.factory()).not.toThrow();
  });

  it('rejects changed JPEG bytes, non-JPEG data, and mismatched RAW provenance', () => {
    const changed = { ...data1, image: { ...data1.image!, bytes: jpeg2 } };
    expect(() => createDispatchWordPressTeams(company1, changed, {} as DispatchTransport, async () => {}))
      .toThrow(/hash, MIME or RAW provenance/);
    const pngName = { ...data1, image: { ...data1.image!, name: 'image.featured.png' } };
    expect(() => createDispatchWordPressTeams(company1, pngName, {} as DispatchTransport, async () => {}))
      .toThrow();
    const wrongSource = { ...data1, image: { ...data1.image!, sourceId: 'other-source' } };
    expect(() => createDispatchWordPressTeams(company1, wrongSource, {} as DispatchTransport, async () => {}))
      .toThrow(/RAW provenance/);
  });

  it('rejects invalid category and an unexpected endpoint path', () => {
    const category = structuredClone(company1);
    category.setup.destination.category = 1;
    expect(() => createDispatchWordPressTeams(category, data1, {} as DispatchTransport, async () => {}))
      .toThrow(/category/);
    const endpoint = structuredClone(company1);
    endpoint.setup.destination.wpEndpoint += '/extra';
    expect(() => createDispatchWordPressTeams(endpoint, data1, {} as DispatchTransport, async () => {}))
      .toThrow(/HTTPS Novamira/);
  });

  it('blocks a mismatched staging fingerprint before WordPress writes', async () => {
    const h = harness(company1, data1, { invalidStaging: true });
    await expect(h.factory().writes.createDraft(h.client, formattedFor(article1), providerKey(company1),
      company1.manifestDigest)).rejects.toThrow(/staging, fingerprint, permission or ACF/);
    expect(h.guards()).toBe(0);
    expect(h.writes()).toBe(0);
  });

  it('blocks workflow webhook references bound to a different channel before sending', async () => {
    const h = harness(company1, data1, { existingDraft: true, existingMedia: true, existingPromo: true,
      wrongTeamsTarget: true });
    await expect(h.factory().writes.notify(h.env, h.client, 'article.txt', 101, formattedFor(article1), '', ''))
      .rejects.toThrow(/does not bind the approved Teams channel/);
    expect(h.guards()).toBe(0);
    expect(h.writes()).toBe(0);
  });

  it('does not adopt an exact preexisting ACF CTA during normal dispatch', async () => {
    const h = harness(company1, data1, { existingDraft: true, existingMedia: true, existingPromo: true });
    const promo = parseAdvertorial(article1).promotion;
    if (promo.kind !== 'structured') throw new Error('fixture CTA unavailable');
    await expect(h.factory().writes.writePromotion(h.client, 101, providerKey(company1), company1.manifestDigest,
      promo.value, 201)).rejects.toThrow(/requires explicit recovery/);
    expect(h.guards()).toBe(0);
    expect(h.writes()).toBe(0);
  });

  it('holds when the guarded ACF helper reports reconciliation after the precheck', async () => {
    const h = harness(company1, data1, { existingDraft: true, existingMedia: true, racePromotion: true });
    const promo = parseAdvertorial(article1).promotion;
    if (promo.kind !== 'structured') throw new Error('fixture CTA unavailable');
    await expect(h.factory().writes.writePromotion(h.client, 101, providerKey(company1), company1.manifestDigest,
      promo.value, 201)).rejects.toThrow(/single automatic CTA row/);
    expect(h.guards()).toBe(1);
    expect(h.writes()).toBe(1);
  });

  it('checks staging, creates one draft and JPEG, writes ACF, then sends one bound card', async () => {
    const h = harness(company1, data1);
    const provider = h.factory();
    const post = await provider.writes.createDraft(h.client, formattedFor(article1), providerKey(company1), company1.manifestDigest);
    expect(post).toBe(101);
    const attachment = await provider.writes.attachImage(h.client, post, data1.image!.sourceId,
      data1.image!.sourceETag, data1.image!.name, data1.image!.bytes);
    expect(attachment).toBe(201);
    const promo = (await import('../src/article-content')).parseAdvertorial(article1).promotion;
    if (promo.kind !== 'structured') throw new Error('fixture CTA unavailable');
    await provider.writes.writePromotion(h.client, post, providerKey(company1), company1.manifestDigest, promo.value, attachment);
    await provider.writes.notify(h.env, h.client, 'article.txt', post, h.formatted, '', '');
    expect(h.guards()).toBe(4);
    expect(h.writes()).toBe(4);
    expect(h.calls.filter(call => call.url === origin + '/wp-json/mcp/novamira').length).toBeGreaterThan(0);
    const phpPrograms = h.calls.filter(call => call.url === origin + '/wp-json/mcp/novamira')
      .map(call => JSON.parse(String(call.init.body)))
      .filter(call => call.method === 'tools/call')
      .map(call => call.params.arguments.parameters.code as string);
    expect(phpPrograms.length).toBeGreaterThan(0);
    for (const php of phpPrograms) {
      const lint = spawnSync('php', ['-l'], { input: `<?php\n${php}`, encoding: 'utf8' });
      expect(lint.status, lint.stderr || lint.stdout).toBe(0);
    }
    const mediaProgram = phpPrograms.find(php => php.includes("$raw = base64_decode($p['image'], true)"))!;
    const server = spawnSync('php', [], { encoding: 'utf8', input: `<?php
      function get_posts($args) { return []; }
      function get_post_stati() { return ['inherit' => 'inherit']; }
      function get_post_type($id) { return 'post'; }
      function get_post_status($id) { return 'draft'; }
      function get_post_meta($id, $name, $single) {
        return $name === '_article_watcher_source_file_id' ? '${providerKey(company1)}' : '${company1.manifestDigest}';
      }
      function current_user_can($cap, ...$args) { return $cap === 'upload_files'; }
      function get_post_thumbnail_id($id) { return 0; }
      $result = (static function () { ${mediaProgram} })();
      echo json_encode($result);
    ` });
    expect(server.status, server.stderr).toBe(0);
    expect(JSON.parse(server.stdout)).toEqual({ error: 'Image, draft, uniqueness or permission check failed' });
    await expect(provider.verifyNotification(providerKey(company1), post)).resolves.toBe('sent-message-id');
    expect((await provider.inspect()).notification).toEqual({ count: 1, postId: post, messageId: 'sent-message-id' });
  });

  it('refuses existing draft or media, duplicate cards, and incomplete pagination', async () => {
    const duplicate = harness(company1, data1, { existingDraft: true });
    await expect(duplicate.factory().writes.createDraft(duplicate.client, formattedFor(article1),
      providerKey(company1), company1.manifestDigest)).rejects.toThrow(/Existing draft/);
    expect(duplicate.writes()).toBe(0);

    const existingMedia = harness(company1, data1, { existingDraft: true, existingMedia: true });
    await expect(existingMedia.factory().writes.attachImage(existingMedia.client, 101, data1.image!.sourceId,
      data1.image!.sourceETag, data1.image!.name, data1.image!.bytes)).rejects.toThrow(/Existing attachment/);
    expect(existingMedia.writes()).toBe(0);

    const card = {
      id: 'message-one',
      attachments: [{
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
          body: [
            { type: 'TextBlock', weight: 'Bolder', text: 'Draft ready for editorial review' },
            { type: 'TextBlock', text: `Article Watcher ${JSON.stringify({ key: providerKey(company1), manifestDigest: company1.manifestDigest,
              company: company1.setup.company, job: company1.setup.job })}` },
            { type: 'TextBlock', text: 'WordPress draft 101' },
          ],
          actions: [{ type: 'Action.OpenUrl', title: 'Review draft', url: `${origin}/wp-admin/post.php?post=101&action=edit` }],
        },
      }],
    };
    const duplicateCards = harness(company1, data1, { cards: [[card, { ...card, id: 'message-two' }]] });
    await expect(duplicateCards.factory().verifyNotification(providerKey(company1), 101)).rejects.toThrow(/duplicate/);
    const original = card.attachments[0].content;
    const template = new URL('https://teams.microsoft.com/l/task/c3a1996d-db0f-4857-a6ea-7aabf0266b00');
    template.searchParams.set('url', 'https://make.powerautomate.com/teams/store/flowCreation?templateId=example');
    template.searchParams.set('launchAgent', 'workflowsFooter');
    const workflow = {
      type: 'AdaptiveCard', version: '1.2', actions: original.actions,
      body: [{ ...original.body[0], weight: 'bolder' }, ...original.body.slice(1), {
        type: 'Container', separator: true, items: [{ type: 'TextBlock', size: 'small', weight: 'lighter',
          wrap: true, text: `Workflow operator used a Workflow template to send this card. [Get template](${template})` }],
      }],
    };
    const workflowCard = (value: typeof workflow) => ({ ...card, attachments: [
      { ...card.attachments[0], content: JSON.stringify(value) },
    ] });
    await expect(harness(company1, data1, { cards: [[workflowCard(workflow)]] }).factory()
      .verifyNotification(providerKey(company1), 101)).resolves.toBe('message-one');
    const wrongWorkflow = { ...workflow, actions: [{ ...original.actions[0], url: origin + '/other' }] };
    await expect(harness(company1, data1, { cards: [[workflowCard(wrongWorkflow)]] }).factory()
      .verifyNotification(providerKey(company1), 101)).rejects.toThrow(/conflicting/);
    const changedCard = structuredClone(card);
    changedCard.attachments[0].content.actions.push({ type: 'Action.OpenUrl', title: 'Other', url: `${origin}/other` });
    const changed = harness(company1, data1, { cards: [[changedCard]] });
    await expect(changed.factory().verifyNotification(providerKey(company1), 101)).rejects.toThrow(/conflicting/);

    const conflictOnlyCard = structuredClone(card);
    conflictOnlyCard.attachments[0].content.body[1].text =
      conflictOnlyCard.attachments[0].content.body[1].text.replace(company1.manifestDigest, '0'.repeat(64));
    const conflictOnly = harness(company1, data1, {
      existingDraft: true, existingMedia: true, existingPromo: true, cards: [[conflictOnlyCard]],
    });
    await expect(conflictOnly.factory().writes.notify(conflictOnly.env, conflictOnly.client, 'article.txt',
      101, formattedFor(article1), '', '')).rejects.toThrow(/Teams card identity/);
    expect(conflictOnly.writes()).toBe(0);

    const pages = harness(company1, data1, { pages: Array.from({ length: 20 }, () => ({
      value: [], next: 'https://graph.microsoft.com/v1.0/teams/team-id/channels/channel-id/messages?$skip=next',
    })) });
    await expect(pages.factory().verifyNotification(providerKey(company1), 101)).rejects.toThrow(/repeated a page/);
  });

  it('guards each WordPress write and Teams delivery after reads', async () => {
    for (let guardedMutation = 1; guardedMutation <= 4; guardedMutation++) {
      const h = harness(company1, data1, { guardFailsAt: 1,
        existingDraft: guardedMutation !== 1, existingMedia: guardedMutation >= 3, existingPromo: guardedMutation >= 4 });
      const provider = h.factory();
      const post = 101;
      if (guardedMutation === 1) {
        await expect(provider.writes.createDraft(h.client, formattedFor(article1), providerKey(company1), company1.manifestDigest))
          .rejects.toThrow(/expired authorization/);
      } else {
        // The mock's provider state starts with the exact post and media for later write-boundary checks.
        const promo = (await import('../src/article-content')).parseAdvertorial(article1).promotion;
        if (guardedMutation === 2) {
          await expect(provider.writes.attachImage(h.client, post, data1.image!.sourceId, data1.image!.sourceETag,
            data1.image!.name, data1.image!.bytes)).rejects.toThrow(/expired authorization/);
        } else if (guardedMutation === 3) {
          if (promo.kind !== 'structured') throw new Error('fixture CTA unavailable');
          await expect(provider.writes.writePromotion(h.client, post, providerKey(company1), company1.manifestDigest,
            promo.value, 201)).rejects.toThrow(/expired authorization/);
        } else {
          await expect(provider.writes.notify(h.env, h.client, 'article.txt', post, h.formatted, '', ''))
            .rejects.toThrow(/expired authorization/);
        }
      }
      expect(h.writes()).toBe(0);
    }
  });

  it.each([0, 1, 4])('reads back an uncertain routed draft without resending (%i delayed reads)', async (delay) => {
    const entry = structuredClone(company1);
    entry.setup.admissionMode = 'route-aware-v2';
    const h = harness(entry, data1, { failEffect: 'draft', delayedDraftReads: delay });
    const result = h.factory().writes.createDraft(h.client, formattedFor(article1), h.job.file_id, entry.manifestDigest);
    if (delay < 4) await expect(result).resolves.toBe(101);
    else await expect(result).rejects.toThrow(/manual review/);
    expect(h.writes()).toBe(1);
  });

  it.each([undefined, 'upload', 'attach'])('verifies a separate upload and association (%s response lost)', async failEffect => {
    const entry = structuredClone(company1);
    entry.setup.admissionMode = 'route-aware-v2';
    const h = harness(entry, data1, { failEffect });
    const adapter = h.factory();
    const post = await adapter.writes.createDraft(h.client, formattedFor(article1), h.job.file_id, entry.manifestDigest);
    const observation = await adapter.inspectRoute!();
    expect(observation.matches[0]).toMatchObject({ categoryIds: [7], contentVerified: true, attachmentId: null });
    const image = data1.image!;
    const binding = { site: observation.site, postId: post, packageKey: h.job.file_id, manifestDigest: entry.manifestDigest,
      sourceId: image.sourceId, sourceETag: image.sourceETag, sha256: image.sha256 };
    const asset = await adapter.uploadRouteMedia!(binding, image.name, image.bytes, async () => {});
    expect((await adapter.inspectRoute!()).matches[0].attachmentId).toBeNull();
    await adapter.attachExistingMedia!(binding, asset, async () => {});
    expect((await adapter.inspectRoute!()).matches[0]).toMatchObject({ attachmentId: asset, mediaVerified: true });
    await expect(adapter.uploadRouteMedia!(binding, image.name, image.bytes, async () => {})).rejects.toThrow();
    await expect(adapter.writes.createDraft(h.client, formattedFor(article1), h.job.file_id, entry.manifestDigest))
      .rejects.toThrow(/Existing draft/);
    expect(h.writes()).toBe(3);
    for (const call of h.calls) {
      const php = JSON.parse(String(call.init.body)).params?.arguments?.parameters?.code;
      if (!php) continue;
      const lint = spawnSync('php', ['-l'], { input: '<?php\n' + php, encoding: 'utf8' });
      expect(lint.status, lint.stderr).toBe(0);
    }
  });

  it('preserves a different featured image', async () => {
    const entry = structuredClone(company1);
    entry.setup.admissionMode = 'route-aware-v2';
    const h = harness(entry, data1, { existingDraft: true, existingMedia: true, existingThumbnail: 999 });
    const adapter = h.factory();
    const observation = await adapter.inspectRoute!();
    const image = data1.image!;
    const binding = { site: observation.site, postId: 101, packageKey: h.job.file_id, manifestDigest: entry.manifestDigest,
      sourceId: image.sourceId, sourceETag: image.sourceETag, sha256: image.sha256 };
    await expect(adapter.attachExistingMedia!(binding, 201, async () => {})).rejects.toThrow(/manual review/);
    expect((await adapter.inspectRoute!()).matches[0].attachmentId).toBe(999);
    expect(h.writes()).toBe(0);
  });

  it.each(['lost upload', 'uncertain draft', 'expired upload intent'] as const)(
    'runs the pinned singleton with %s', async scenario => {
    const unresolved = scenario === 'uncertain draft';
    const expireDuringIntent = scenario === 'expired upload intent';
    const fixture = await createPinnedRouteFixture();
    try {
      const prepared = await fixture.prepare();
      const manifest = JSON.parse(prepared.manifest);
      const canonical = new TextDecoder().decode(fixture.readyBytes.get(manifest.article.name));
      const image = fixture.readyBytes.get(manifest.featured.name)!;
      let active: ReturnType<typeof harness> | undefined;
      const dispatch = () => fixture.dispatch({
        db: {
          ...fixture.db,
          prepare(sql) {
            const statement = fixture.db.prepare(sql);
            if (!expireDuringIntent || !sql.includes('INSERT INTO local_article_events')) return statement;
            return { bind(...values: unknown[]) {
              const bound = statement.bind(...values);
              if (values[1] !== 'dispatch:wordpress:upload') return bound;
              return { async run() {
                const result = await bound.run();
                fixture.expireAttempt();
                return result;
              } } as D1PreparedStatement;
            } } as D1PreparedStatement;
          },
        },
        bind: async (entry, guard, site) => {
          active ??= harness(entry, inputsFor(entry, image, manifest.featured.name, manifest.featured.sourceId,
            manifest.featured.sourceETag, canonical), {
            routeSite: site, failEffect: unresolved ? 'draft' : 'upload', delayedDraftReads: unresolved ? 4 : 0,
            beforeWrite: async operation => {
              const intent = await fixture.db.prepare('SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = ?')
                .bind(prepared.key, 'dispatch:wordpress:' + operation).first<string>('evidence');
              if (!intent) throw new Error('Operation intent missing');
              expect(JSON.parse(intent)).toMatchObject({ manifestDigest: prepared.manifestDigest });
            },
          });
          return { ...fixture.provider, ...active.factory(guard) };
        },
      });
      if (unresolved) {
        const [result] = await dispatch();
        expect(result).toMatchObject({ status: 'rejected', reason: expect.any(Error) });
        expect(await fixture.db.prepare('SELECT status, wp_post_id, last_error FROM article_jobs WHERE file_id = ?')
          .bind(prepared.key).first()).toMatchObject({
          status: 'needs_attention', wp_post_id: null, last_error: expect.stringContaining('manual review'),
        });
      } else if (expireDuringIntent) {
        expect(await dispatch()).toMatchObject([{ status: 'fulfilled', value: { outcome: 'held',
          job: { wp_post_id: 101, wp_attachment_id: null, media_status: 'needs_attention' } } }]);
        expect(await fixture.db.prepare('SELECT evidence FROM local_article_events WHERE job_key = ? AND stage = ?')
          .bind(prepared.key, 'dispatch:wordpress:upload').first()).toBeTruthy();
      } else {
        expect(await dispatch()).toMatchObject([{ status: 'fulfilled', value: { outcome: 'wordpress_ready',
          job: { wp_post_id: 101, wp_attachment_id: 201, media_status: 'attached' } } }]);
      }
      if (!expireDuringIntent) expect(await dispatch()).toMatchObject([{ status: 'fulfilled', value: { outcome: 'held' } }]);
      expect(active!.writes()).toBe(unresolved || expireDuringIntent ? 1 : 3);
      expect(active!.calls.every(call => call.url === fixture.setup.destination.wpEndpoint)).toBe(true);
      expect(fixture.effects()).toEqual({ draft: 0, media: 0, promotion: 0, teams: 0, archive: 0 });
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it('does not retry a lost create or webhook response', async () => {
    const h = harness(company1, data1, { failEffect: 'draft' });
    const provider = h.factory();
    const initialCalls = () => h.calls.filter(call => call.url === origin + '/wp-json/mcp/novamira').length;
    await expect(provider.writes.createDraft(h.client, formattedFor(article1), providerKey(company1), company1.manifestDigest))
      .rejects.toThrow(/status may be unknown/);
    const after = initialCalls();
    expect(after).toBeGreaterThan(0);
    expect(h.writes()).toBe(1);
    const recoveryRead = await provider.inspect();
    expect(recoveryRead.draft).toMatchObject({ postId: 101, attachmentId: null, mediaVerified: false,
      promotionVerified: false });
    expect(recoveryRead.notification.count).toBe(0);
  });

  it('requires a unique exact Teams card read-back after bounded paging', async () => {
    const h = harness(company1, data1, { pages: [{ value: [], next: 'https://graph.microsoft.com/v1.0/teams/other/channels/other/messages?$top=50' }] });
    await expect(h.factory().verifyNotification(providerKey(company1), 101)).rejects.toThrow(/pagination link/);
  });
});

function providerKey(entry: Entry) { return `package:${entry.setup.company}:${entry.setup.job}`; }
