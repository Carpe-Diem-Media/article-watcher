/** Shared fictional two-company fixtures for dispatch composition and operator execution tests. */
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { openLocalDatabase } from '../../src/external-e2e-database';
import { composeTrustedReady } from '../../src/trusted-ready-provider';
import { canonicalEditorialRevision } from '../../src/editorial-preparation';
import { parseAdvertorial, buildArticleHtml } from '../../src/article-content';
import { createDispatchComposition, type DispatchCompositionOptions } from '../../src/dispatch-provider';
import type { ReadySetup } from '../../src/trusted-ready';
import type { DispatchGraphTransport } from '../../src/dispatch-graph';
import type { DispatchTransport } from '../../src/dispatch-wordpress-teams';
import type { Entry } from '../../src/ready-dispatch';

export const cleanup: Array<() => Promise<unknown>> = [];
export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const signed = (payload: unknown, key: ReturnType<typeof generateKeyPairSync>['privateKey']) => {
  const text = JSON.stringify(payload);
  return { payload: text, signature: sign(null, Buffer.from(text), key).toString('base64') };
};
export const json = (value: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(value, { status, headers });

export async function temp(sharedDirectory?: string) {
  const directory = sharedDirectory ?? await mkdtemp(join(tmpdir(), 'vaw46-composition-'));
  await chmod(directory, 0o700);
  if (!sharedDirectory) cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const local = await openLocalDatabase(join(directory, 'd1'));
  cleanup.push(local.close);
  return { directory, db: local.db };
}

export type World = Awaited<ReturnType<typeof world>>;
export type ReadyFile = World['readyItems'] extends Map<string, infer File> ? File : never;
export async function setupFor(company: 'company-1' | 'company-2') {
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

/** Provider transports and in-memory SharePoint state for one company, without a producer composition. */
export function fixtureWorld(setup: ReadySetup, source: Uint8Array[]) {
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
  return { setup, source, readyItems, folders, graph, transfer, producerGraph, producerTransfer,
    archiveMoves: () => archiveMoves, loseNextMoveResponse: () => { loseMoveResponse = true; } };
}

/** Composes the trusted producer for the fixture world, using the supplied keys and database. */
export async function world(setup: ReadySetup, source: Uint8Array[], db: D1Database, directory: string,
  pair: [ReadySetup, ReadySetup], keys: { authority: ReturnType<typeof generateKeyPairSync>;
    editor: ReturnType<typeof generateKeyPairSync>; producer: ReturnType<typeof generateKeyPairSync> }) {
  const base = fixtureWorld(setup, source);
  const producerKeys = keys;
  const now = Date.parse('2026-11-25T00:00:00Z');
  const setupDigest = hash(JSON.stringify(setup));
  const pairDigest = hash(JSON.stringify(pair));
  const producer = composeTrustedReady({ setup, pair, db, databaseId: setup.databaseId, directory,
    producerKey: producerKeys.producer.publicKey,
    signCheckpoint: async payload => signed(payload, producerKeys.producer.privateKey),
    transport: { graph: base.producerGraph, transfer: base.producerTransfer, transferOrigins: ['https://files.sharepoint.com'] },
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
  return { ...base, runProducer: producer };
}

export async function preparedPair(sharedDirectory?: string) {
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

export type WordPressState = {
  postId: number; attachmentId: number; draft?: { title: string; excerpt: string; content: string; category: number };
  media?: { sourceId: string; sourceETag: string; sha256: string; parent: number };
  acf?: { sourceId: string; sourceETag: string; heading: string; body: string; url: string;
    buttonLabel: string; imageId: number; closingText: string; active: number; placement: string };
  cards: Array<{ id: string; attachments: unknown[] }>;
  writes: { draft: number; media: number; promotion: number; teams: number };
  php: string[];
};

export function payload(code: string) {
  for (const [, encoded] of code.matchAll(/base64_decode\('([A-Za-z0-9+/=]+)'/g)) {
    const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<string, any>;
    if (data.promo) return data;
  }
  throw new Error('Generated PHP promotion payload was not found');
}

export function providerTransports(f: { entries: Entry[]; worlds: Array<ReturnType<typeof fixtureWorld>> }, sharedWorkflowUrl?: string) {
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
    const workflowUrl = sharedWorkflowUrl ?? `https://prod-12.westus.logic.azure.com/workflows/${entry.setup.company}/triggers/manual/paths/invoke?sig=fixture`;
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

export function composition(f: Awaited<ReturnType<typeof preparedPair>>, transports = providerTransports(f), attemptId = 'attempt-vaw46-offline') {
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
