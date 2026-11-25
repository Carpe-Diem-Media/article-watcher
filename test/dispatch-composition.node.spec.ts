import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readDispatchRecoverySnapshot, dispatchRecoverySnapshotDigest, type Entry } from '../src/ready-dispatch';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { openLocalDatabase } from '../src/external-e2e-database';
import { composeTrustedReady } from '../src/trusted-ready-provider';
import { canonicalEditorialRevision } from '../src/editorial-preparation';
import { parseAdvertorial } from '../src/article-content';
import { buildArticleHtml } from '../src/article-content';
import { createDispatchComposition, type DispatchCompositionOptions } from '../src/dispatch-provider';
import type { ReadySetup } from '../src/trusted-ready';
import type { DispatchGraphTransport } from '../src/dispatch-graph';
import type { DispatchTransport } from '../src/dispatch-wordpress-teams';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const signed = (payload: unknown, key: ReturnType<typeof generateKeyPairSync>['privateKey']) => {
  const text = JSON.stringify(payload);
  return { payload: text, signature: sign(null, Buffer.from(text), key).toString('base64') };
};
const json = (value: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(value, { status, headers });

async function temp(sharedDirectory?: string) {
  const directory = sharedDirectory ?? await mkdtemp(join(tmpdir(), 'vaw46-composition-'));
  await chmod(directory, 0o700);
  if (!sharedDirectory) cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const local = await openLocalDatabase(join(directory, 'd1'));
  cleanup.push(local.close);
  return { directory, db: local.db };
}

type World = Awaited<ReturnType<typeof world>>;
type ReadyFile = World['readyItems'] extends Map<string, infer File> ? File : never;
async function setupFor(company: 'company-1' | 'company-2') {
  const index = company === 'company-1' ? 1 : 2;
  const job = `e2e-20261123-company-${index}`;
  const sourceNames = [`article-${index}.txt`, `image-${index}.jpg`];
  const source = await Promise.all(sourceNames.map(name => readFile(join(
    'test', 'fixtures', 'vaw-44', company, name))));
  const setup: ReadySetup = {
    decision: `decision-${company}`, sourceSha: 'b'.repeat(40), operator: 'operator', databaseId: 'pilot-d1',
    company, job, raw: { id: `${company}-raw`, parent: `${company}-raw-parent` },
    ready: { id: `${company}-ready`, parent: `${company}-ready-parent` },
    originals: sourceNames.map((name, i) => ({ id: `${company}-source-${i}`, name, parent: `${company}-raw`,
      etag: `${company}-source-v1`, size: source[i].length, sha256: hash(source[i]) })),
    featured: { sourceId: `${company}-source-1`, sourceETag: `${company}-source-v1` },
    editorialRevision: '', evaluatedAt: Date.parse('2026-11-23T00:00:00Z'), editor: 'editor', language: 'en',
    inputs: { cta: { authority: 'fixture', lines: new TextDecoder().decode(source[0]).split('\n')
      .filter(line => line.startsWith('CTA ')) } },
    destination: { tenant: 'test-tenant', site: 'test-site', drive: 'test-drive',
      archiveParent: `${company}-archive`, wpOrigin: 'https://staging.example.test',
      wpEndpoint: 'https://staging.example.test/wp-json/mcp/novamira', category: 40 + index,
      databaseFingerprint: hash('pilot-db'), uploadsFingerprint: hash('pilot-uploads'),
      team: 'test-team', channel: `${company}-channel`, mode: 'workflows-webhook' },
  };
  setup.editorialRevision = canonicalEditorialRevision({ companyId: company, jobId: job,
    article: { id: setup.originals[0].id, name: sourceNames[0], bytes: source[0] },
    media: [{ id: setup.originals[1].id, name: sourceNames[1], bytes: source[1] }], featured: setup.featured });
  return { setup, source };
}

async function world(setup: ReadySetup, source: Uint8Array[], db: D1Database, directory: string,
  pair: [ReadySetup, ReadySetup], keys: { authority: ReturnType<typeof generateKeyPairSync>;
    editor: ReturnType<typeof generateKeyPairSync>; producer: ReturnType<typeof generateKeyPairSync> }) {
  const company = setup.company as 'company-1' | 'company-2';
  const job = setup.job;
  const sourceItems = new Map(setup.originals.map((record, i) => [record.id, {
    id: record.id, name: record.name, eTag: record.etag, size: record.size, file: {},
    parentReference: { id: setup.raw.id, driveId: setup.destination.drive }, bytes: source[i],
  }]));
  const readyItems = new Map<string, { id: string; name: string; eTag: string; size: number; file: object;
    parentReference: { id: string; driveId: string }; bytes: Uint8Array }>();
  const folders = new Map([setup.raw.id, setup.ready.id].map((id, i) => [id, {
    id, name: job, eTag: `${company}-folder-v1`, folder: {},
    parentReference: { id: i === 0 ? setup.raw.parent : setup.ready.parent, driveId: setup.destination.drive },
  }]));
  const item = (id: string) => sourceItems.get(id) ?? readyItems.get(id);
  const filesByParent = (parent: string) => [...sourceItems.values(), ...readyItems.values()]
    .filter(file => file.parentReference.id === parent)
    .map(({ bytes: _bytes, ...file }) => file);
  let archiveMoves = 0;
  let loseMoveResponse = false;
  const graph: DispatchGraphTransport['graph'] = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname);
    const id = path.split('/items/')[1]?.split('/')[0];
    if (init.method === 'PATCH' && id === setup.ready.id) {
      archiveMoves++;
      const moved = folders.get(setup.ready.id)!;
      moved.parentReference.id = JSON.parse(String(init.body)).parentReference.id;
      moved.eTag = `${company}-folder-moved`;
      if (loseMoveResponse) { loseMoveResponse = false; throw new Error('Simulated lost archive response'); }
      return json(moved);
    }
    if (path.endsWith('/children')) return json({ value: filesByParent(id ?? '')
      .concat([...folders.values()].filter(folder => folder.parentReference.id === id)) });
    if (path.endsWith('/content')) {
      const fileId = path.split('/items/')[1]?.split('/')[0];
      const found = fileId ? item(fileId) : undefined;
      return found ? new Response(null, { status: 302, headers: { location: `https://files.sharepoint.com/${fileId}` } })
        : new Response(null, { status: 404 });
    }
    const readyName = path.match(new RegExp(`/items/${setup.ready.id}:/([^/]+)$`))?.[1];
    if (readyName) {
      const found = [...readyItems.values()].find(file => file.name === readyName);
      return found ? json(found) : new Response(null, { status: 404 });
    }
    const foundFolder = id ? folders.get(id) : undefined;
    if (foundFolder) return json(foundFolder);
    const found = id ? item(id) : undefined;
    return found ? json(found) : new Response(null, { status: 404 });
  };
  let pendingName = '';
  const transfer: DispatchGraphTransport['transfer'] = async (url, init = {}) => {
    if (init.method === 'PUT') {
      const bytes = Uint8Array.from(init.body as Uint8Array);
      const file = { id: `${company}-ready-${pendingName}`, name: pendingName, eTag: 'ready-v1', size: bytes.length,
        file: {}, parentReference: { id: setup.ready.id, driveId: setup.destination.drive }, bytes };
      readyItems.set(file.id, file);
      return new Response(null, { status: 201 });
    }
    const found = [...sourceItems.values(), ...readyItems.values()].find(file => url.endsWith(file.id));
    return found ? new Response(found.bytes) : new Response(null, { status: 404 });
  };
  const producerGraph: DispatchGraphTransport['graph'] = async (url, init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const upload = path.match(new RegExp(`/items/${setup.ready.id}:/([^/]+):/createUploadSession$`));
    if (upload) {
      pendingName = upload[1];
      return json({ uploadUrl: 'https://files.sharepoint.com/upload' });
    }
    return graph(url, init);
  };
  const producerTransfer: DispatchGraphTransport['transfer'] = async (url, init) => {
    if (init?.method === 'PUT') return transfer(url, init);
    return transfer(url, init);
  };
  const producerKeys = keys;
  const now = Date.parse('2026-11-25T00:00:00Z');
  const setupDigest = hash(JSON.stringify(setup));
  const pairDigest = hash(JSON.stringify(pair));
  const producer = composeTrustedReady({ setup, pair, db, databaseId: setup.databaseId, directory,
    producerKey: producerKeys.producer.publicKey,
    signCheckpoint: async payload => signed(payload, producerKeys.producer.privateKey),
    transport: { graph: producerGraph, transfer: producerTransfer, transferOrigins: ['https://files.sharepoint.com'] },
    authority: { setup, pairDigest, authorityKey: producerKeys.authority.publicKey, editorKey: producerKeys.editor.publicKey,
      now: () => now,
      grant: signed({ kind: 'ready-grant-v1', setupDigest, pairDigest, operator: setup.operator, editor: setup.editor,
        issuedAt: now - 1000, expiresAt: now + 86_400_000, human: true,
        permissions: ['raw:read', 'ready:create', 'editor:decide'] }, producerKeys.authority.privateKey),
      requestDecision: async candidate => signed({ kind: 'ready-editor-v1', setupDigest,
        issuedAt: now - 1000, expiresAt: now + 86_400_000, human: true,
        decision: { actor: setup.editor, action: 'approve', reason: 'Reviewed fixed fictional fixture',
          binding: candidate.binding } }, producerKeys.editor.privateKey),
    },
  });
  return { setup, source, readyItems, folders, runProducer: producer, graph, transfer,
    archiveMoves: () => archiveMoves, loseNextMoveResponse: () => { loseMoveResponse = true; } };
}

async function preparedPair(sharedDirectory?: string) {
  const local = await temp(sharedDirectory);
  const keys = { authority: generateKeyPairSync('ed25519'), editor: generateKeyPairSync('ed25519'),
    producer: generateKeyPairSync('ed25519') };
  const [first, second] = await Promise.all([setupFor('company-1'), setupFor('company-2')]);
  const pair: [ReadySetup, ReadySetup] = [first.setup, second.setup];
  const worlds = await Promise.all([first, second].map(({ setup, source }) =>
    world(setup, source, local.db, local.directory, pair, keys)));
  const produced = await Promise.all(worlds.map(item => item.runProducer()));
  const entries = worlds.map((item, index) => {
    const article = new TextDecoder().decode(item.source[0]);
    const promotion = parseAdvertorial(article).promotion;
    if (promotion.kind !== 'structured') throw new Error('Fixture CTA is not structured');
    const { heading, body, url, buttonLabel, image, closingText } = promotion.value;
    return { setup: item.setup, manifestDigest: produced[index].manifestDigest,
      rowDigest: produced[index].rowDigest,
      ctaDigest: hash(JSON.stringify([heading, body, url, buttonLabel, image, closingText])),
      teamsCredentialReference: `${item.setup.company}-workflow-reference` };
  });
  return { ...local, keys, worlds, entries };
}

type WordPressState = {
  postId: number; attachmentId: number; draft?: { title: string; excerpt: string; content: string; category: number };
  media?: { sourceId: string; sourceETag: string; sha256: string; parent: number };
  acf?: { sourceId: string; sourceETag: string; heading: string; body: string; url: string;
    buttonLabel: string; imageId: number; closingText: string; active: number; placement: string };
  cards: Array<{ id: string; attachments: unknown[] }>;
  writes: { draft: number; media: number; promotion: number; teams: number };
  php: string[];
};

function payload(code: string) {
  for (const [, encoded] of code.matchAll(/base64_decode\('([A-Za-z0-9+/=]+)'/g)) {
    const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<string, any>;
    if (data.promo) return data;
  }
  throw new Error('Generated PHP promotion payload was not found');
}

function providerTransports(f: Awaited<ReturnType<typeof preparedPair>>) {
  const states = new Map(f.entries.map((entry, index) => [entry.setup.company, {
    postId: 1001 + index, attachmentId: 2001 + index, cards: [],
    writes: { draft: 0, media: 0, promotion: 0, teams: 0 }, php: [],
  } as WordPressState]));
  const responseFor = (entry: (typeof f.entries)[number], code: string) => {
    const setup = entry.setup;
    const state = states.get(setup.company)!;
    const prepared = f.worlds.find(world => world.setup.company === setup.company)!;
    const canonicalBytes = [...prepared.readyItems.values()].find(file => file.name === `${setup.job}.txt`)?.bytes;
    if (!canonicalBytes) throw new Error('Prepared article fixture was not released');
    const canonical = new TextDecoder().decode(canonicalBytes);
    state.php.push(code);
    if (code.includes("'environment' => wp_get_environment_type()")) return {
      state: true, environment: 'staging', database: setup.destination.databaseFingerprint,
      uploads: setup.destination.uploadsFingerprint,
    };
    if (code.includes("'matches' => array_map")) {
      if (!state.draft) return { matches: [] };
      const result = { matches: [{ id: state.postId, status: 'draft', sourceETag: entry.manifestDigest,
        title: state.draft.title, excerpt: state.draft.excerpt, content: state.draft.content,
        focusKeyword: parseAdvertorial(canonical).seoKeywords[0] ?? state.draft.title, description: state.draft.excerpt,
        category: [state.draft.category], thumbnail: state.media ? state.attachmentId : 0 }] };
      return result;
    }
    if (code.includes("'matches' => $items")) return { matches: state.media ? [{ id: state.attachmentId,
      etag: state.media.sourceETag, status: 'inherit', name: setup.job + '.featured.jpg', mime: 'image/jpeg', parent: state.postId, thumbnail: state.attachmentId,
      source: state.media.sourceId, hash: state.media.sha256 }] : [] };
    if (code.includes("'verified' =>")) {
      const expected = payload(code);
      const actual = state.acf;
      const verified = Boolean(actual && actual.sourceId === expected.sourceFileId && actual.sourceETag === expected.sourceETag &&
        actual.heading === expected.promo.heading && actual.body === expected.promo.body && actual.url === expected.promo.url &&
        actual.buttonLabel === expected.promo.buttonLabel && actual.imageId === expected.imageId &&
        actual.closingText === expected.promo.closingText && actual.active === 1 && actual.placement === 'auto');
      return { present: Boolean(actual), verified };
    }
    if (code.includes("'post_id' => (int) $post")) {
      const parsed = parseAdvertorial(canonical);
      state.writes.draft++;
      state.draft = { title: parsed.headline, excerpt: parsed.summary, content: buildArticleHtml(parsed),
        category: setup.destination.category };
      return { post_id: state.postId };
    }
    if (code.includes("'attachment_id' => (int) $id")) {
      state.writes.media++;
      const image = prepared.source[1];
      state.media = { sourceId: setup.originals[1].id, sourceETag: setup.originals[1].etag,
        sha256: hash(image), parent: state.postId };
      return { attachment_id: state.attachmentId };
    }
    if (code.includes("'promo_status' => 'written'")) {
      const data = payload(code);
      state.writes.promotion++;
      state.acf = { sourceId: data.sourceFileId, sourceETag: data.sourceETag,
        heading: data.promo.heading, body: data.promo.body, url: data.promo.url,
        buttonLabel: data.promo.buttonLabel, imageId: data.imageId, closingText: data.promo.closingText,
        active: 1, placement: 'auto' };
      return { promo_status: 'written', post_id: state.postId, reconciled: false };
    }
    return { result: true };
  };
  const transports = new Map(f.entries.map(entry => {
    const state = states.get(entry.setup.company)!;
    const workflowUrl = `https://prod-12.westus.logic.azure.com/workflows/${entry.setup.company}/triggers/manual/paths/invoke?sig=fixture`;
    const transport: DispatchTransport = {
      resolveWorkflowWebhook: async (_reference, target) => ({ url: workflowUrl, ...target }),
      request: async (url, init) => {
        if (url === entry.setup.destination.wpEndpoint) {
          const request = JSON.parse(String(init.body));
          if (request.method === 'initialize') return json({ result: {} }, 200, { 'mcp-session-id': 'local-test-session' });
          const code = request.params.arguments.parameters.code as string;
          const data = responseFor(entry, code);
          return json({ result: { structuredContent: { data: { return_value: data } } } });
        }
        if (url === workflowUrl) {
          state.writes.teams++;
          state.cards.push({ id: `message-${entry.setup.company}`, attachments: JSON.parse(String(init.body)).attachments });
          return json({ accepted: true });
        }
        if (url.startsWith('https://graph.microsoft.com/')) return json({ value: state.cards });
        throw new Error(`Unexpected dispatch URL ${new URL(url).origin}`);
      },
    };
    return [entry.setup.company, { transport, workflowUrl }];
  }));
  return {
    states,
    forEntry(entry: (typeof f.entries)[number]) {
      const result = transports.get(entry.setup.company)! as { transport: DispatchTransport; workflowUrl: string };
      return { ...result, workflowSha256: hash(result.workflowUrl) };
    },
  };
}

function composition(f: Awaited<ReturnType<typeof preparedPair>>, transports = providerTransports(f), attemptId = 'attempt-vaw46-offline') {
  const now = Date.parse('2026-11-25T00:00:00Z');
  const approval = JSON.stringify(f.entries);
  const approvalDigest = hash(approval);
  const keys = { approval: generateKeyPairSync('ed25519'), execution: generateKeyPairSync('ed25519'),
    evidence: generateKeyPairSync('ed25519') };
  const attempt = { id: attemptId, operator: 'operator', sourceSha: 'b'.repeat(40), approvalDigest,
    keys: f.entries.map(entry => `package:${entry.setup.company}:${entry.setup.job}`), validFrom: now - 1000,
    expiresAt: now + 86_400_000, effects: ['draft', 'media', 'promotion', 'teams', 'archive'] };
  const approvalReceipt = signed({ kind: 'article-watcher-dispatch-approval-v1', databaseId: 'pilot-d1',
    sourceSha: 'b'.repeat(40), approvalDigest, operator: 'operator', approval }, keys.approval.privateKey);
  const executionReceipt = signed({ ...attempt, kind: 'article-watcher-dispatch-execution-v1' }, keys.execution.privateKey);
  const permissionByEffect: Record<string, string> = { draft: 'wordpress:draft', media: 'wordpress:media',
    promotion: 'wordpress:promotion', teams: 'teams:send', archive: 'sharepoint:move' };
  const permissions = ['sharepoint:read', 'wordpress:read', 'teams:read'];
  const authorityCalls: Array<{ key?: string; effect?: string }> = [];
  const options: DispatchCompositionOptions = {
    approval, approvalReceipt, executionReceipt, approvalKey: keys.approval.publicKey,
    executionKey: keys.execution.publicKey, evidenceKey: keys.evidence.publicKey,
    producerKey: f.keys.producer.publicKey, editorKey: f.keys.editor.publicKey,
    directory: f.directory, db: f.db, databaseId: 'pilot-d1', sourceSha: 'b'.repeat(40), now: () => now,
    currentAuthority: async context => {
      authorityCalls.push({ key: context.key, effect: context.effect });
      const entry = context.entry;
      const scopedPermissions = context.effect ? [...permissions, permissionByEffect[context.effect]] : permissions;
      return signed({ kind: 'article-watcher-dispatch-current-authority-v1', databaseId: 'pilot-d1',
        sourceSha: 'b'.repeat(40), approvalDigest, attemptId: attempt.id, operator: attempt.operator,
        ...(context.key ? { key: context.key } : {}), ...(context.effect ? { effect: context.effect } : {}),
        ...(entry ? { entryDigest: hash(JSON.stringify(entry)), databaseFingerprint: entry.setup.destination.databaseFingerprint,
          uploadsFingerprint: entry.setup.destination.uploadsFingerprint,
          workflowSha256: transports.forEntry(entry).workflowSha256,
          teamsCredentialReference: entry.teamsCredentialReference, tenant: entry.setup.destination.tenant,
          team: entry.setup.destination.team, channel: entry.setup.destination.channel } : {}),
        issuedAt: now - 100, expiresAt: now + 10_000, scannerExcluded: true, operatorGrant: true,
        editorGrant: true, permissions: scopedPermissions,
      }, keys.evidence.privateKey);
    },
    graph(entry) {
      const current = f.worlds.find(value => value.setup.company === entry.setup.company)!;
      return { graph: current.graph, transfer: current.transfer,
        transferOrigins: ['https://files.sharepoint.com'] };
    },
    wordpressTeams(entry) { return transports.forEntry(entry).transport; },
    workflowSha256(entry) { return transports.forEntry(entry).workflowSha256; },
  };
  return { create: (override: Partial<DispatchCompositionOptions> = {}) => createDispatchComposition({ ...options, ...override }),
    options, transports, attempt, approval, approvalDigest, authorityKeys: keys, authorityCalls };
}

it('composes signed READY evidence into two verified staging drafts and archives the same folders', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const dispatch = built.create();
  const first = await dispatch.run();
  expect(first.map(result => result.status === 'rejected' ? String(result.reason) : result.value.outcome)).toEqual(['archived', 'archived']);
  expect(first.every(result => result.status === 'fulfilled' && result.value.outcome === 'archived')).toBe(true);
  expect(first.map(result => result.status === 'fulfilled' ? result.value.job?.client_slug : '')).toEqual(['company-1', 'company-2']);
  expect(first.map(result => result.status === 'fulfilled' ? result.value.job?.wp_post_id : 0)).toEqual([1001, 1002]);
  expect(first.map(result => result.status === 'fulfilled' ? result.value.job?.wp_attachment_id : 0)).toEqual([2001, 2002]);

  const states = built.transports.states;
  for (const entry of f.entries) {
    const state = states.get(entry.setup.company)!;
    const source = f.worlds.find(value => value.setup.company === entry.setup.company)!.source;
    const promo = parseAdvertorial(new TextDecoder().decode(source[0])).promotion;
    if (promo.kind !== 'structured') throw new Error('Fixture CTA is not structured');
    const { heading, body, url, buttonLabel, image, closingText } = promo.value;
    expect(state.draft).toMatchObject({ category: entry.setup.destination.category });
    expect(state.media).toMatchObject({ sourceId: entry.setup.originals[1].id,
      sourceETag: entry.setup.originals[1].etag, sha256: hash(source[1]), parent: state.postId });
    expect(state.acf).toEqual({ sourceId: `package:${entry.setup.company}:${entry.setup.job}`,
      sourceETag: entry.manifestDigest, heading, body, url, buttonLabel, imageId: state.attachmentId,
      closingText, active: 1, placement: 'auto' });
    expect(state.writes).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1 });
    expect(state.cards).toHaveLength(1);
    expect(JSON.stringify(state.cards[0])).toContain(`${entry.setup.destination.wpOrigin}/wp-admin/post.php`);
    expect(state.php.some(code => code.includes('wp_publish_post') || code.includes('wp_schedule_single_event'))).toBe(false);
    const writer = state.php.find(code => code.includes("'promo_status' => 'written'"));
    expect(writer).toBeDefined();
    for (const field of ['field_vg_promo_v1_active', 'field_vg_promo_v1_heading', 'field_vg_promo_v1_body',
      'field_vg_promo_v1_url', 'field_vg_promo_v1_button', 'field_vg_promo_v1_image', 'field_vg_promo_v1_closing'])
      expect(writer).toContain(field);
    expect(entry.setup.originals.map(original => original.id)).toEqual(source.map((_bytes, index) =>
      `${entry.setup.company}-source-${index}`));
    expect(f.worlds.find(value => value.setup.company === entry.setup.company)!.archiveMoves()).toBe(1);
    const archived = f.worlds.find(value => value.setup.company === entry.setup.company)!.folders.get(entry.setup.ready.id)!;
    expect(archived.id).toBe(entry.setup.ready.id);
    expect(archived.parentReference.id).toBe(entry.setup.destination.archiveParent);
  }
  expect(states.get('company-1')!.draft?.category).not.toBe(states.get('company-2')!.draft?.category);
  expect(states.get('company-1')!.cards[0]).not.toEqual(states.get('company-2')!.cards[0]);

  const writesBeforeReplay = structuredClone([...states].map(([company, state]) => [company, state.writes, state.cards]));
  const replay = await dispatch.run();
  expect(replay).toEqual(first);
  expect([...states].map(([company, state]) => [company, state.writes, state.cards])).toEqual(writesBeforeReplay);
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([1, 1]);
});

it('rejects a wrong-company approval before any provider mutation', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const changed = f.entries.map(entry => structuredClone(entry));
  changed[0].setup.company = 'company-2';
  const approval = JSON.stringify(changed);
  const approvalDigest = hash(approval);
  const invalidApproval = signed({ kind: 'article-watcher-dispatch-approval-v1', databaseId: 'pilot-d1',
    sourceSha: 'b'.repeat(40), approvalDigest, operator: 'operator', approval }, built.authorityKeys.approval.privateKey);
  const invalidAttempt = { ...built.attempt, approvalDigest };
  const executionReceipt = signed({ ...invalidAttempt, kind: 'article-watcher-dispatch-execution-v1' },
    built.authorityKeys.execution.privateKey);
  expect(() => built.create({ approval, approvalReceipt: invalidApproval, executionReceipt })).toThrow('DISPATCH_PAIR_INVALID');
  expect([...built.transports.states.values()].every(state => Object.values(state.writes).every(count => count === 0))).toBe(true);
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([0, 0]);
});

it('holds a lost archive response and never repeats the move on replay', async () => {
  const f = await preparedPair();
  f.worlds[0].loseNextMoveResponse();
  const built = composition(f);
  const dispatch = built.create();
  const first = await dispatch.run();
  expect(first[0].status).toBe('rejected');
  expect(first[1].status).toBe('fulfilled');
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([1, 1]);
  const writes = structuredClone([...built.transports.states].map(([company, state]) => [company, state.writes]));
  await expect(dispatch.run()).rejects.toThrow('DISPATCH_OWNERSHIP_BUSY');
  expect([...built.transports.states].map(([company, state]) => [company, state.writes])).toEqual(writes);
  expect(f.worlds.map(value => value.archiveMoves())).toEqual([1, 1]);
});

it('rejects a replacement Teams message during terminal replay', async () => {
  const f = await preparedPair();
  const built = composition(f);
  expect((await built.create().run()).every(item => item.status === 'fulfilled' && item.value.outcome === 'archived')).toBe(true);
  built.transports.states.get('company-2')!.cards[0].id = 'replacement-message';
  await expect(built.create().run()).rejects.toThrow(/Teams.*identity/);
});

it.each([999, null])('rejects durable attachment ID %s during terminal replay', async attachmentId => {
  const f = await preparedPair();
  const built = composition(f);
  expect((await built.create().run()).every(item => item.status === 'fulfilled' && item.value.outcome === 'archived')).toBe(true);
  await f.db.prepare('UPDATE article_jobs SET wp_attachment_id = ? WHERE client_slug = ?').bind(attachmentId, 'company-2').run();
  await expect(built.create().run()).rejects.toThrow(/WordPress draft/);
});

it('rejects a regular file occupying the company 2 archive name before provider writes', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const dispatch = built.create({ graph(entry) {
    const transport = built.options.graph(entry);
    return { ...transport, async graph(url, init) {
      if (entry.setup.company === 'company-2' && new URL(url).pathname.endsWith('/company-2-archive/children'))
        return json({ value: [{ id: 'archive-collision', name: entry.setup.job.toUpperCase(),
          eTag: 'collision', file: {}, size: 1,
          parentReference: { id: entry.setup.destination.archiveParent, driveId: entry.setup.destination.drive } }] });
      return transport.graph(url, init);
    } };
  } });
  await expect(dispatch.run()).rejects.toThrow(/colli/i);
  for (const state of built.transports.states.values())
    expect(state.writes).toEqual({ draft: 0, media: 0, promotion: 0, teams: 0 });
});

const childDirectory = process.env.VAW46_INTERRUPTED_DISPATCH_DIRECTORY;
it.skipIf(!childDirectory)('records both claims in the interrupted dispatch subprocess', async () => {
  const f = await preparedPair(childDirectory!);
  const mode = process.env.VAW46_INTERRUPTION_MODE ?? 'claims';
  const built = composition(f);
  if (mode === 'archive') for (const world of f.worlds) world.loseNextMoveResponse();
  const result = await (mode === 'claims' ? built.create({ db: {

    prepare(sql: string) {
      const statement = f.db.prepare(sql);
      if (!sql.includes('AND NOT EXISTS (SELECT 1 FROM article_jobs WHERE file_id = ?)')) return statement;
      return {
        bind(...args: unknown[]) {
          return { async run() {
            await statement.bind(...args).run();
            throw new Error('Simulated interruption after durable claim');
          } };
        },
      };
    },
  } as D1Database }) : built.create({ wordpressTeams(entry) {
    const transport = built.options.wordpressTeams(entry);
    return { ...transport, async request(url, init) {
      const response = await transport.request(url, init);
      if (mode === 'teams' && url === built.transports.forEntry(entry).workflowUrl)
        throw new Error('Response lost after Teams delivered');
      return response;
    } };
  } })).run();
  expect(result.every(item => item.status === 'rejected' || item.value.outcome === 'held')).toBe(true);
  if (mode === 'claims') expect(result.map(item => item.status === 'rejected' ? item.reason.message : item.status))
    .toEqual(Array(2).fill('Simulated interruption after durable claim'));
  await writeFile(join(f.directory, 'stopped-dispatch-fixture.json'), JSON.stringify({
    entries: f.entries, attemptId: built.attempt.id, approvalReceipt: built.options.approvalReceipt,
    approvalSigner: built.options.approvalKey.export({ type: 'spki', format: 'pem' }),
    producer: f.keys.producer.publicKey.export({ type: 'spki', format: 'pem' }),
    editor: f.keys.editor.publicKey.export({ type: 'spki', format: 'pem' }),
    providerStates: [...built.transports.states.values()],
    folders: f.worlds.map(world => world.folders.get(world.setup.ready.id)),
    ready: f.worlds.map(world => [...world.readyItems.values()].map(file => ({ ...file, bytes: [...file.bytes] }))),
  }), { mode: 0o600 });
});

async function dispatchSubprocess(directory: string, mode: string, name: string) {
  await promisify(execFile)(process.execPath, ['node_modules/vitest/vitest.mjs', '--config', 'vitest.node.config.mts',
    '--run', 'test/dispatch-composition.node.spec.ts', '-t', name],
  { env: { ...process.env, VAW46_INTERRUPTED_DISPATCH_DIRECTORY: directory,
    VAW46_INTERRUPTION_MODE: mode }, timeout: 30_000 });
}

async function recoverStoppedDispatch(directory: string, mode: string) {
  const saved = JSON.parse(await readFile(join(directory, 'stopped-dispatch-fixture.json'), 'utf8')) as {
    entries: Entry[]; attemptId: string; producer: string; editor: string;
    approvalReceipt: DispatchCompositionOptions['approvalReceipt']; approvalSigner: string;
    ready: Array<Array<Omit<ReadyFile, 'bytes'> & { bytes: number[] }>>;
    providerStates: WordPressState[]; folders: Array<NonNullable<ReturnType<World['folders']['get']>>>;
  };
  const local = await openLocalDatabase(join(directory, 'd1'), true);
  cleanup.push(local.close);
  const keys = { authority: generateKeyPairSync('ed25519'),
    producer: { ...generateKeyPairSync('ed25519'), publicKey: createPublicKey(saved.producer) },
    editor: { ...generateKeyPairSync('ed25519'), publicKey: createPublicKey(saved.editor) } };
  const pair = saved.entries.map(entry => entry.setup) as [ReadySetup, ReadySetup];
  const worlds = await Promise.all(saved.entries.map(async ({ setup }, index) => {
    const { source } = await setupFor(setup.company as 'company-1' | 'company-2');
    const restored = await world(setup, source, local.db, directory, pair, keys);
    for (const file of saved.ready[index]) restored.readyItems.set(file.id, { ...file, bytes: Uint8Array.from(file.bytes) });
    restored.folders.set(setup.ready.id, saved.folders[index]);
    return restored;
  }));
  const f = { directory, db: local.db, keys, entries: saved.entries, worlds };
  const transports = providerTransports(f);
  for (const [index, entry] of f.entries.entries())
    Object.assign(transports.states.get(entry.setup.company)!, saved.providerStates[index]);
  const resumed = composition(f, transports, 'recovery-' + mode.replaceAll(' ', '-'));
  const recoveryKey = generateKeyPairSync('ed25519');
  const recoveries: NonNullable<DispatchCompositionOptions['recoveries']> = {};
  const ownershipRecoveries: typeof recoveries = {};
  const recoveryEvidence: typeof recoveries = {};
  const now = resumed.options.now();
  const times = { issuedAt: now - 100, expiresAt: now + 10_000 };
  for (const [index, entry] of f.entries.entries()) {
    const { setup } = entry;
    const key = resumed.attempt.keys[index];
    const snapshot = await readDispatchRecoverySnapshot(f.db, key);
    expect(snapshot.claim).toBeTruthy();
    if (mode === 'teams') expect(snapshot.job?.status).toBe('notification_unknown');
    else if (mode === 'archive') expect(snapshot.job?.status).toBe('archive_pending');
    else expect(snapshot.job).toBeNull();
    const lockScope = hash(JSON.stringify({ namespace: 'article-watcher-dispatch-v1', databaseId: setup.databaseId, company: setup.company, job: setup.job }));
    const lock = await readFile(join(directory, 'dispatch-' + lockScope + '.lock'));
    const binding = { databaseId: setup.databaseId, key, operator: setup.operator };
    const ownership = signed({ kind: 'dispatch-ownership-recovery-v1', ...binding, lockDigest: hash(lock),
      stoppedWriter: true, ...times }, recoveryKey.privateKey);
    ownershipRecoveries[key] = ownership;
    const ordered = <T extends { id: string }>(items: T[]) => items.sort((a, b) => a.id.localeCompare(b.id));
    const inventory = ordered([...worlds[index].readyItems.values()]).map(file => ({
      id: file.id, parent: file.parentReference.id, name: file.name, etag: file.eTag, size: file.size, sha256: hash(file.bytes),
    }));
    const rawInventory = ordered([...setup.originals]).map(({ id, parent, name, etag, size, sha256 }) =>
      ({ id, parent, name, etag, size, sha256 }));
    const state = transports.states.get(setup.company)!;
    const folder = worlds[index].folders.get(setup.ready.id)!;
    const committed = mode === 'teams' || mode === 'archive';
    const inspection = committed ? {
      draft: { postId: state.postId, attachmentId: state.attachmentId, mediaVerified: true, promotionVerified: true },
      notification: { count: 1, postId: state.postId, messageId: state.cards[0].id },
    } : { draft: null, notification: { count: 0 } };
    const remainingEffects = mode === 'archive' ? [] : mode === 'teams' ? ['archive'] : resumed.attempt.effects;
    const readbackDigest = hash(JSON.stringify({
      inspection,
      location: { state: mode === 'archive' ? 'archived' : 'ready',
        folder: { id: setup.ready.id, parent: folder.parentReference.id, name: setup.job, etag: folder.eTag },
        inventory, rawInventory },
    }));
    const decision = { ...binding, sourceSha: resumed.attempt.sourceSha, approvalDigest: resumed.approvalDigest,
      attemptId: resumed.attempt.id, ...times, checkpointDigest: dispatchRecoverySnapshotDigest(snapshot),
      readbackDigest, settledEffects: resumed.attempt.effects, settledEvidenceRefs: ['offline-claim-only-readback'] };
    const history = snapshot.events.filter(event => event.stage === 'dispatch:recovered')
      .map(event => JSON.parse(event.evidence).recoveryAttemptId as string);
    const hasPriorRecovery = mode === 'history' || mode === 'stale history';
    expect(history).toEqual(hasPriorRecovery ? ['recover-' + setup.company] : []);
    recoveries[key] = signed({ kind: 'dispatch-recovery-v1', ...decision, originalAttemptId: saved.attemptId,
      previousRecoveryAttempts: mode === 'stale history' ? [] : history, previousOwnerStopped: true, lockRecoveryReceiptDigest: hash(JSON.stringify(ownership)),
      plan: { recoveryAttemptId: (hasPriorRecovery ? 'recover-again-' : 'recover-') + setup.company, remainingEffects,
        ...(committed ? { observedPostId: state.postId, observedAttachmentId: state.attachmentId,
          promotionVerified: true, notificationMessageId: state.cards[0].id } : {}),
        ...(mode === 'archive' ? { archived: true } : {}) } },
    recoveryKey.privateKey);
    const current = await resumed.options.currentAuthority({ approval: resumed.approval, approvalDigest: resumed.approvalDigest,
      attempt: resumed.attempt, entry, key });
    recoveryEvidence[key] = signed({ ...JSON.parse(current.payload), ...decision,
      kind: 'article-watcher-dispatch-recovery-evidence-v1' }, resumed.authorityKeys.evidence.privateKey);
  }
  const recoveryOptions = { approvalReceipt: saved.approvalReceipt, approvalKey: createPublicKey(saved.approvalSigner),
    recoveryKey: recoveryKey.publicKey, recoveries, ownershipRecoveries, recoveryEvidence };
  const replaceFile = () => {
    const files = worlds[0].readyItems;
    const file = [...files.values()].find(item => item.name === 'preparation.json')!;
    files.delete(file.id);
    const id = file.id + '-replacement';
    files.set(id, { ...file, id, eTag: file.eTag + '-replacement' });
  };
  const firstKey = resumed.attempt.keys[0];
  if (mode === 'release drift') {
    const dispatch = resumed.create({ ...recoveryOptions, async currentAuthority(context) {
      if (context.key === firstKey) replaceFile();
      return resumed.options.currentAuthority(context);
    } });
    await expect(dispatch.releaseStoppedOwner(firstKey)).rejects.toThrow('RECOVERY_READBACK_CHANGED');
    await expect(dispatch.run()).rejects.toThrow(/OWNERSHIP_RECOVERY_IN_PROGRESS|DISPATCH_OWNERSHIP_BUSY/);
    return;
  }
  const dispatch = resumed.create(recoveryOptions);
  if (mode === 'stale history') {
    await expect(dispatch.releaseStoppedOwner(firstKey)).rejects.toThrow('RECOVERY_AUTHORIZATION_INVALID');
    const snapshot = await readDispatchRecoverySnapshot(f.db, firstKey);
    expect(snapshot.job).toBeNull();
    expect(snapshot.events.filter(event => event.stage === 'dispatch:recovered')).toHaveLength(1);
    return;
  }
  for (const key of resumed.attempt.keys) await dispatch.releaseStoppedOwner(key);
  if (mode === 'interrupt recovery') {
    const interrupted = resumed.create({ ...recoveryOptions, db: {
      prepare: f.db.prepare.bind(f.db),
      async batch(statements: D1PreparedStatement[]) {
        await f.db.batch(statements);
        throw new Error('Simulated interruption after durable recovery event');
      },
    } as D1Database });
    const outcome = await interrupted.run();
    expect(outcome.map(item => item.status === 'rejected' ? item.reason.message : item.status))
      .toEqual(Array(2).fill('Simulated interruption after durable recovery event'));
    for (const key of resumed.attempt.keys) {
      const snapshot = await readDispatchRecoverySnapshot(f.db, key);
      expect(snapshot.job).toBeNull();
      expect(snapshot.events.filter(event => event.stage === 'dispatch:recovered')).toHaveLength(1);
    }
    return;
  }
  if (mode === 'repair drift') {
    let validations = 0;
    const drift = resumed.create({ ...recoveryOptions, async currentAuthority(context) {
      if (context.key === firstKey && ++validations === 2) replaceFile();
      return resumed.options.currentAuthority(context);
    } });
    const result = await drift.run();
    expect(result[0]).toMatchObject({ status: 'rejected', reason: { message: 'RECOVERY_READBACK_CHANGED' } });
    const snapshot = await readDispatchRecoverySnapshot(f.db, firstKey);
    expect(snapshot.job).toBeNull();
    expect(snapshot.events.some(event => event.stage === 'dispatch:recovered')).toBe(false);
    expect(transports.states.get('company-1')!.writes).toEqual({ draft: 0, media: 0, promotion: 0, teams: 0 });
    return;
  }
  const first = await dispatch.run();
  expect(first.map(item => item.status === 'rejected' ? item.reason.message : item.value.outcome))
    .toEqual(['archived', 'archived']);
  for (const key of resumed.attempt.keys) {
    const snapshot = await readDispatchRecoverySnapshot(f.db, key);
    expect(snapshot.job?.status).toBe('archived');
    expect(snapshot.journey?.state).toBe('awaiting_editor');
    expect(snapshot.events.filter(event => event.stage === 'dispatch:recovered')
      .map(event => JSON.parse(event.evidence).recoveryAttemptId)).toEqual(
        mode === 'history' ? ['recover-' + snapshot.job.client_slug, 'recover-again-' + snapshot.job.client_slug] :
          ['recover-' + snapshot.job.client_slug]);
  }
  expect(await dispatch.run()).toEqual(first);
  for (const state of resumed.transports.states.values())
    expect(state.writes).toEqual({ draft: 1, media: 1, promotion: 1, teams: 1 });
  expect(worlds.map(world => world.archiveMoves())).toEqual(mode === 'archive' ? [0, 0] : [1, 1]);
}

it.skipIf(!childDirectory)('interrupts a recovery subprocess after its audit commits', async () => {
  await recoverStoppedDispatch(childDirectory!, 'interrupt recovery');
});

it.skipIf(!!childDirectory).each(['claims', 'teams', 'archive', 'release drift', 'repair drift', 'history', 'stale history'])(
  'recovers or holds a stopped dispatch after %s through the real importer', async mode => {
    const directory = await mkdtemp(join(tmpdir(), 'vaw46-stopped-dispatch-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    await dispatchSubprocess(directory, mode === 'teams' || mode === 'archive' ? mode : 'claims',
      'records both claims in the interrupted dispatch subprocess');
    if (mode.endsWith('history')) await dispatchSubprocess(directory, 'interrupt recovery',
      'interrupts a recovery subprocess after its audit commits');
    await recoverStoppedDispatch(directory, mode);
  }, 40_000);

it('rejects a second Teams card for the same scoped job with a conflicting digest', async () => {
  const f = await preparedPair();
  const built = composition(f);
  const dispatch = built.create();
  expect((await dispatch.run()).every(item => item.status === 'fulfilled' && item.value.outcome === 'archived')).toBe(true);
  const entry = f.entries[1];
  const cards = built.transports.states.get(entry.setup.company)!.cards;
  const attachments = JSON.parse(JSON.stringify(cards[0].attachments).replace(entry.manifestDigest, '0'.repeat(64)));
  cards.push({ id: 'conflicting-card', attachments });
  await expect(dispatch.run()).rejects.toThrow(/Teams card identity/);
});
