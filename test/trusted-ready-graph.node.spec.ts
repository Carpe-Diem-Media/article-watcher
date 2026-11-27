import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createRoutedTrustedReadyGraphStorage, createTrustedReadyGraphStorage } from '../src/trusted-ready-graph';
import { canonicalEditorialRevision } from '../src/editorial-preparation';
import { composeTrustedReady, createReadyAuthority } from '../src/trusted-ready-provider';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, chmod, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDatabase } from '../src/external-e2e-database';
import { DefinitiveReadyCreateError, type ReadySetup } from '../src/trusted-ready';
import { rawImage } from '../src/synthetic-e2e-fixture';

const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown, status = 200) => Response.json(value, { status });

async function fixture(company = 'company-1', routed?: { company: string; job: string }) {
  const job = routed?.job ?? (company === 'company-1' ? 'e2e-20261123-company-1' : 'e2e-20261123-company-2');
  const fixtureNames = company === 'company-1' ? ['article-1.txt', 'image-1.jpg'] : ['article-2.txt', 'image-2.jpg'];
  const files = routed ? ['artikel-test.txt', 'featured-test.png'] : fixtureNames;
  const source = await Promise.all(fixtureNames.map(name => readFile(`test/fixtures/vaw-44/${company}/${name}`)));
  if (routed) source[1] = Buffer.from(rawImage);
  company = routed?.company ?? company;
  const setup = {
    decision: 'decision', sourceSha: 'a'.repeat(40), operator: 'operator', databaseId: 'local-test',
    company, job, ...(routed && { admissionMode: 'route-aware-v2' }), raw: { id: `${company}-raw`, parent: `${company}-raw-parent` },
    ready: { id: `${company}-ready`, parent: `${company}-ready-parent` },
    originals: files.map((name, index) => ({ id: `${company}-${index}`, name,
      parent: `${company}-raw`, etag: 'revision-1', size: source[index].length, sha256: hash(source[index]) })),
    featured: { sourceId: `${company}-1` }, language: 'en', inputs: { cta: { authority: 'fixture', lines: [] } },
    editorialRevision: 'b'.repeat(64), evaluatedAt: 1, editor: 'editor',
    destination: { tenant: 'tenant', site: 'site', drive: 'drive', archiveParent: `${company}-archive`,
      wpOrigin: 'https://staging.example', wpEndpoint: 'https://staging.example/mcp', category: 42,
      databaseFingerprint: 'db', uploadsFingerprint: 'uploads', team: 'team', channel: 'channel', mode: 'workflows-webhook' as const },
  } as ReadySetup;
  setup.inputs.cta.lines = new TextDecoder().decode(source[0]).split('\n').filter(line => line.startsWith('CTA '));
  setup.editorialRevision = canonicalEditorialRevision({ companyId: company, jobId: job,
    article: { id: setup.originals[0].id, name: files[0], bytes: source[0] },
    media: [{ id: setup.originals[1].id, name: files[1], bytes: source[1] }], featured: setup.featured });
  const item = (id: string, name: string, parent: string, bytes: Uint8Array, folder = false) => ({
    id, name, eTag: 'revision-1', size: bytes.length, ...(folder ? { folder: {} } : { file: {} }),
    parentReference: { id: parent, driveId: 'drive' },
  });
  const folders = new Map([
    [setup.raw.id, item(setup.raw.id, setup.job, setup.raw.parent, new Uint8Array(), true)],
    [setup.ready.id, item(setup.ready.id, setup.job, setup.ready.parent, new Uint8Array(), true)],
  ]);
  const originals = setup.originals.map((original, index) => ({
    ...item(original.id, original.name, setup.raw.id, source[index]), '@microsoft.graph.downloadUrl': `https://files.sharepoint.com/${original.id}`,
  }));
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/');
    const id = decodeURIComponent(segments.at(-1)!);
    if (url.includes('/content')) return new Response(null, { status: 302, headers: { location: `https://files.sharepoint.com/${segments.at(-2)}` } });
    if (parsed.pathname.endsWith('/children')) return json({ value: originals });
    if (folders.has(id)) return json(folders.get(id));
    const original = setup.originals.find(file => file.id === id);
    if (original) return json(originals.find(file => file.id === id));
    throw new Error(`Unexpected Graph request ${init?.method ?? 'GET'} ${url}`);
  });
  const transfer = vi.fn(async (url: string) => {
    const index = setup.originals.findIndex(file => url.endsWith(file.id));
    return new Response(source[index]);
  });
  const transport = { graph: request, transfer, transferOrigins: ['https://files.sharepoint.com'] };
  const authorize = vi.fn(async (bound: ReadySetup) => { expect(bound).toEqual(setup); });
  const hierarchy = vi.fn(async () => {});
  const storage = routed ? createRoutedTrustedReadyGraphStorage(setup, transport, authorize, hierarchy)
    : createTrustedReadyGraphStorage(setup, transport);
  const assertOwner = vi.fn(async () => {});
  return { setup, storage, request, transfer, source, assertOwner, authorize, hierarchy };
}

it.each(['company-1', 'company-2'])('reads only the bound RAW folder and exact originals for %s', async company => {
  const f = await fixture(company);
  await expect(f.storage.folder(f.setup, f.setup.raw.id)).resolves.toEqual({ id: f.setup.raw.id, parent: f.setup.raw.parent });
  await expect(f.storage.originals(f.setup)).resolves.toHaveLength(2);
  await expect(f.storage.readOriginal(f.setup, f.setup.originals[0].id, f.setup.originals[0].size))
    .resolves.toEqual(new Uint8Array(f.source[0]));
  expect(f.request).toHaveBeenCalled();
});

it('rejects a cross-company binding before making a Graph request', async () => {
  const f = await fixture();
  await expect(f.storage.originals({ ...f.setup, company: 'company-2' })).rejects.toThrow('Graph request binding changed');
  expect(f.request).not.toHaveBeenCalled();
});

it('rejects a folder moved to a different parent', async () => {
  const f = await fixture();
  f.request.mockImplementation(async url => {
    if (url.includes('/items/company-1-raw')) return json({
      id: f.setup.raw.id, folder: {}, parentReference: { id: 'other-parent', driveId: 'drive' },
    });
    throw new Error('Unexpected Graph request');
  });
  await expect(f.storage.folder(f.setup, f.setup.raw.id)).rejects.toThrow('Approved folder identity or parent changed');
});

it.each(['manifest.json', 'READY'])('conditionally creates and verifies %s', async name => {
  const f = await writableFixture();
  const bytes = new TextEncoder().encode('exact approved bytes');
  await f.storage.createReadyFile(f.setup, name, bytes, f.assertOwner);
  expect(await f.storage.readReady(f.setup, name)).toEqual(bytes);
  expect(f.writes()).toBe(1);
  await expect(f.storage.createReadyFile(f.setup, name, bytes, f.assertOwner)).rejects.toThrow();
  expect(f.writes()).toBe(1);
});

async function writableFixture(company = 'company-1', routed?: { company: string; job: string }) {
  const f = await fixture(company, routed);
  const files = new Map<string, { id: string; name: string; eTag: string; size: number; file: object;
    parentReference: { id: string; driveId: string }; bytes: Uint8Array }>();
  let pending = '';
  let writes = 0;
  const original = f.request.getMockImplementation()!;
  f.request.mockImplementation(async (url, init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith('/createUploadSession')) {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body)).item['@microsoft.graph.conflictBehavior']).toBe('fail');
      pending = path.split(':/')[1].split(':/')[0];
      return json({ uploadUrl: 'https://files.sharepoint.com/upload' });
    }
    if (path.endsWith('/children') && path.includes(f.setup.ready.id)) return json({ value: [...files.values()] });
    if (path.includes(f.setup.ready.id + ':/')) {
      const name = path.split(':/')[1];
      return files.has(name) ? json(files.get(name)) : new Response(null, { status: 404 });
    }
    const file = [...files.values()].find(file => path.includes('/items/' + file.id));
    if (file) return path.endsWith('/content') ? new Response(null, { status: 302,
      headers: { location: 'https://files.sharepoint.com/' + file.id } }) : json(file);
    return original(url, init);
  });
  const rawTransfer = f.transfer.getMockImplementation()!;
  f.transfer.mockImplementation(async (url, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      writes++;
      const bytes = Uint8Array.from(init.body as Uint8Array);
      files.set(pending, { id: 'ready-' + pending, name: pending, eTag: 'ready-v1', size: bytes.length,
        file: {}, parentReference: { id: f.setup.ready.id, driveId: 'drive' }, bytes });
      return new Response(null, { status: 201 });
    }
    const file = [...files.values()].find(file => url.endsWith(file.id));
    return file ? new Response(file.bytes) : rawTransfer(url);
  });
  return { ...f, files, writes: () => writes };
}

it.each([
  { company: 'onderwys-test-1', job: 'vaw-39-onderwys-test-001' },
  { company: 'vakansie-test-2', job: 'vaw-39-vakansie-test-002' },
])('binds routed RAW bytes and create-only PNG READY output to $company', async routed => {
  const f = await writableFixture('company-1', routed);
  const image = f.setup.originals[1];
  expect(await f.storage.readOriginal(f.setup, image.id, image.size)).toEqual(rawImage);
  await expect(f.storage.createReadyFile(f.setup, image.name, rawImage, f.assertOwner)).rejects.toThrow('Invalid READY artifact');
  await expect(f.storage.createReadyFile({ ...f.setup, ready: f.setup.raw }, 'READY', rawImage, f.assertOwner))
    .rejects.toThrow('Graph request binding changed');
  const approvedName = routed.job + '.featured.png';
  await f.storage.createReadyFile(f.setup, approvedName, rawImage, f.assertOwner);
  expect(await f.storage.readReady(f.setup, approvedName)).toEqual(rawImage);
  expect(f.writes()).toBe(1);
  expect(f.hierarchy).toHaveBeenCalledTimes(2);
  expect(f.request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url))
    .toEqual([expect.stringContaining('/items/' + f.setup.ready.id + ':/' + approvedName + ':/createUploadSession')]);
});

it('rejects ownership lost during the final hierarchy read without PUT or adopting matching content', async () => {
  const f = await writableFixture('company-1', { company: 'onderwys-test-1', job: 'vaw-39-onderwys-test-001' });
  const bytes = new TextEncoder().encode('matching bytes deposited by another writer');
  let owned = true;
  f.hierarchy.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {
    owned = false;
    f.files.set('READY', { id: 'competing-marker', name: 'READY', eTag: 'v1', size: bytes.length, file: {},
      parentReference: { id: f.setup.ready.id, driveId: 'drive' }, bytes });
  });
  f.assertOwner.mockImplementation(async () => {
    if (!owned) throw new Error('OWNERSHIP_LOST');
  });
  await expect(f.storage.createReadyFile(f.setup, 'READY', bytes, f.assertOwner))
    .rejects.toThrow(DefinitiveReadyCreateError);
  expect(f.writes()).toBe(0);
  expect(f.transfer).not.toHaveBeenCalled();
});

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
it.each([false, true])('replays immutable packages after editor expiry with fresh grants, missing marker %s', async missingMarker => {
  const directory = await mkdtemp(join(tmpdir(), 'vaw45-composition-'));
  await chmod(directory, 0o700);
  const local = await openLocalDatabase(join(directory, 'd1'));
  try {
    const fixtures = await Promise.all(['company-1', 'company-2'].map(company => writableFixture(company)));
    const pair = fixtures.map(f => f.setup) as [ReadySetup, ReadySetup];
    const authority = generateKeyPairSync('ed25519'), editor = generateKeyPairSync('ed25519'), producer = generateKeyPairSync('ed25519');
    const signed = (payload: unknown, key = producer.privateKey) => {
      const text = JSON.stringify(payload);
      return { payload: text, signature: sign(null, Buffer.from(text), key).toString('base64') };
    };
    for (const f of fixtures) {
      let now = 1000;
      const compose = () => composeTrustedReady({ setup: f.setup, pair, db: local.db, databaseId: f.setup.databaseId,
        directory, producerKey: producer.publicKey, signCheckpoint: async payload => signed(payload),
        transport: { graph: f.request, transfer: f.transfer, transferOrigins: ['https://files.sharepoint.com'] },
        authority: { setup: f.setup, pairDigest: sha(pair), authorityKey: authority.publicKey, editorKey: editor.publicKey, now: () => now,
          grant: signed({ kind: 'ready-grant-v1', setupDigest: sha(f.setup), pairDigest: sha(pair), operator: f.setup.operator,
            editor: f.setup.editor, human: true, issuedAt: now - 100, expiresAt: now + 100,
            permissions: ['raw:read', 'ready:create', 'editor:decide'] }, authority.privateKey),
          requestDecision: async candidate => signed({ kind: 'ready-editor-v1', setupDigest: sha(f.setup), human: true,
            issuedAt: 950, expiresAt: 1100, decision: { binding: candidate.binding, action: 'approve',
              actor: f.setup.editor, reason: 'Human reviewed exact synthetic candidate and report' } }, editor.privateKey),
        },
      });
      const originalRun = compose();
      const result = await originalRun();
      expect(result.readyFolderId).toBe(f.setup.ready.id);
      expect([...f.files.keys()].at(-1)).toBe('READY');
      expect(new TextDecoder().decode(f.files.get('READY')!.bytes)).toBe(result.manifestDigest);
      const scope = sha({ databaseId: f.setup.databaseId, company: f.setup.company, job: f.setup.job });
      const journal = JSON.parse(await readFile(join(directory, scope + '.journal'), 'utf8'));
      expect(JSON.parse(journal.payload)).toMatchObject({ kind: 'article-watcher-producer-v1',
        databaseId: f.setup.databaseId, sourceSha: f.setup.sourceSha, rowDigest: result.rowDigest,
        checkpoint: { key: result.key, manifest: result.manifest } });
      if (missingMarker) f.files.delete('READY');
      now = 2000;
      const requestsBeforeDenial = f.request.mock.calls.length;
      await expect(originalRun()).rejects.toThrow('AUTHORITY_STALE');
      expect(f.request.mock.calls.length).toBe(requestsBeforeDenial);
      expect(await compose()()).toEqual(result);
      expect(await readFile(join(directory, scope + '.journal'), 'utf8')).toBe(JSON.stringify(journal));
      expect(f.writes()).toBe(missingMarker ? 6 : 5);
      expect(await compose()()).toEqual(result);
      expect(f.writes()).toBe(missingMarker ? 6 : 5);
    }
    expect(await local.db.prepare('SELECT COUNT(*) AS count FROM local_article_journeys').first('count')).toBe(2);
  } finally { await local.close(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

it.each(['wrong hash', 'wrong size', 'wrong revision', 'partial pagination', 'case collision', 'lost create response'])('%s fails safely or reconciles exactly', async fault => {
  const f = await writableFixture();
  const original = f.request.getMockImplementation()!;
  if (fault === 'wrong hash' || fault === 'wrong size') {
    const setup = structuredClone(f.setup);
    if (fault === 'wrong hash') setup.originals[0].sha256 = '0'.repeat(64);
    else setup.originals[0].size++;
    expect(() => createTrustedReadyGraphStorage(setup, { graph: f.request, transfer: f.transfer,
      transferOrigins: ['https://files.sharepoint.com'] })).toThrow();
  } else if (fault === 'wrong revision') {
    f.request.mockImplementation(async (url, init) => {
      const response = await original(url, init);
      if (url.endsWith('/' + f.setup.originals[0].id)) return json({ ...await response.json(), eTag: 'changed' });
      return response;
    });
    await expect(f.storage.readOriginal(f.setup, f.setup.originals[0].id, 555)).rejects.toThrow();
  } else if (fault === 'partial pagination' || fault === 'case collision') {
    f.request.mockImplementation(async (url, init) => {
      const response = await original(url, init);
      if (url.includes('/children')) {
        const body = await response.json();
        if (fault === 'partial pagination') body['@odata.nextLink'] = url;
        else body.value.push({ ...body.value[0], id: 'collision', name: body.value[0].name.toUpperCase() });
        return json(body);
      }
      return response;
    });
    await expect(f.storage.originals(f.setup)).rejects.toThrow();
  } else {
    const transfer = f.transfer.getMockImplementation()!;
    f.transfer.mockImplementation(async (url, init) => {
      const response = await transfer(url, init);
      if (init?.method === 'PUT') throw new Error('lost response');
      return response;
    });
    await f.storage.createReadyFile(f.setup, 'READY', new TextEncoder().encode('marker'), f.assertOwner);
    expect(f.writes()).toBe(1);
  }
  if (fault !== 'lost create response') expect(f.writes()).toBe(0);
});

it.each(['job', 'folder alias', 'reversed originals'])('rejects invalid %s before transport access', async fault => {
  const f = await fixture();
  const setup = structuredClone(f.setup);
  if (fault === 'job') setup.job = 'e2e-20261123-company-2';
  if (fault === 'folder alias') setup.ready.id = setup.raw.id;
  if (fault === 'reversed originals') setup.originals.reverse();
  expect(() => createTrustedReadyGraphStorage(setup, { graph: f.request, transfer: f.transfer,
    transferOrigins: ['https://files.sharepoint.com'] })).toThrow();
  expect(f.request).not.toHaveBeenCalled();
});

it('cancels oversized downloaded bytes before returning content', async () => {
  const f = await fixture();
  const cancel = vi.fn();
  f.transfer.mockImplementation(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(556)); }, cancel,
  })));
  await expect(f.storage.readOriginal(f.setup, f.setup.originals[0].id, 555)).rejects.toThrow('byte limit');
  expect(cancel).toHaveBeenCalled();
});

it.each(['raw', 'ready'])('rejects a renamed %s folder retaining its ID and parent before content or writes', async lane => {
  const f = await writableFixture();
  const original = f.request.getMockImplementation()!;
  const id = lane === 'raw' ? f.setup.raw.id : f.setup.ready.id;
  f.request.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (new URL(url).pathname.endsWith('/items/' + id)) return json({ ...await response.json(), name: 'renamed-job' });
    return response;
  });
  if (lane === 'raw') await expect(f.storage.readOriginal(f.setup, f.setup.originals[0].id, 555)).rejects.toThrow();
  else await expect(f.storage.createReadyFile(f.setup, 'READY', new TextEncoder().encode('marker'), f.assertOwner)).rejects.toThrow();
  expect(f.transfer).not.toHaveBeenCalled();
  expect(f.request.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  expect(f.writes()).toBe(0);
});

it.each(['', '   ', undefined, 'bad\nrevision'])('rejects invalid folder revision %j', async revision => {
  const f = await writableFixture();
  const original = f.request.getMockImplementation()!;
  f.request.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (new URL(url).pathname.endsWith('/items/' + f.setup.ready.id)) return json({ ...await response.json(), eTag: revision });
    return response;
  });
  await expect(f.storage.createReadyFile(f.setup, 'READY', new TextEncoder().encode('marker'), f.assertOwner)).rejects.toThrow();
  expect(f.writes()).toBe(0);
});

it.each([403, 409, 412])('rejects definitive session HTTP %s even if identical bytes appear', async status => {
  const f = await writableFixture();
  const original = f.request.getMockImplementation()!;
  const bytes = new TextEncoder().encode('same bytes');
  f.request.mockImplementation(async (url, init) => {
    if (url.endsWith('/createUploadSession')) {
      f.files.set('READY', { id: 'ready-READY', name: 'READY', eTag: 'ready-v1', size: bytes.length,
        file: {}, parentReference: { id: f.setup.ready.id, driveId: 'drive' }, bytes });
      return new Response(null, { status });
    }
    return original(url, init);
  });
  await expect(f.storage.createReadyFile(f.setup, 'READY', bytes, f.assertOwner)).rejects.toThrow();
  expect(f.writes()).toBe(0);
});

it.each([403, 409, 412])('rejects definitive upload HTTP %s even if identical bytes appear', async status => {
  const f = await writableFixture();
  const transfer = f.transfer.getMockImplementation()!;
  f.transfer.mockImplementation(async (url, init) => {
    const response = await transfer(url, init);
    return init?.method === 'PUT' ? new Response(null, { status }) : response;
  });
  await expect(f.storage.createReadyFile(f.setup, 'READY', new TextEncoder().encode('same bytes'), f.assertOwner)).rejects.toThrow();
});

it('reports an already present artifact as a definitive collision', async () => {
  const f = await writableFixture();
  const bytes = new TextEncoder().encode('same bytes');
  await f.storage.createReadyFile(f.setup, 'READY', bytes, f.assertOwner);
  await expect(f.storage.createReadyFile(f.setup, 'READY', bytes, f.assertOwner)).rejects.toMatchObject({ name: 'Error',
    message: 'READY artifact already exists' });
  await expect(f.storage.createReadyFile(f.setup, 'READY', bytes, f.assertOwner)).rejects.toBeInstanceOf(DefinitiveReadyCreateError);
});


it.each([
  ['preliminary reads', 'grant expiry'], ['preliminary reads', 'ownership loss'],
  ['after POST', 'grant expiry'], ['after POST', 'ownership loss'],
])('holds on %s with %s before the next mutation', async (stage, fault) => {
  const f = await writableFixture();
  let now = 1000, owner = true, posted = false;
  const authority = generateKeyPairSync('ed25519'), editor = generateKeyPairSync('ed25519');
  const payload = JSON.stringify({ kind: 'ready-grant-v1', setupDigest: sha(f.setup), operator: f.setup.operator,
    editor: f.setup.editor, human: true, issuedAt: 900, expiresAt: 1100,
    permissions: ['raw:read', 'ready:create', 'editor:decide'] });
  const verifier = createReadyAuthority({ setup: f.setup, authorityKey: authority.publicKey, editorKey: editor.publicKey,
    now: () => now, grant: { payload, signature: sign(null, Buffer.from(payload), authority.privateKey).toString('base64') },
    requestDecision: async () => { throw Error('unused'); } });
  const assertOwner = vi.fn(async () => {
    await verifier.verifySetup(f.setup);
    if (!owner) throw Error('OWNERSHIP_LOST');
  });
  await assertOwner();
  const original = f.request.getMockImplementation()!;
  f.request.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (init?.method === 'POST') posted = true;
    const expire = stage === 'preliminary reads' ? url.endsWith(':/READY')
      : posted && url.endsWith('/items/' + f.setup.ready.id);
    if (expire) { if (fault === 'grant expiry') now = 1200; else owner = false; }
    return response;
  });
  await expect(f.storage.createReadyFile(f.setup, 'READY', new TextEncoder().encode('marker'), assertOwner))
    .rejects.toBeInstanceOf(DefinitiveReadyCreateError);
  expect(f.request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(stage === 'preliminary reads' ? 0 : 1);
  expect(f.transfer.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  expect(f.writes()).toBe(0);
  expect(f.files.size).toBe(0);
});

it('rejects a missing active-session assertion before any provider access', async () => {
  const f = await writableFixture();
  await expect(f.storage.createReadyFile(f.setup, 'READY', new TextEncoder().encode('marker'), undefined as any))
    .rejects.toBeInstanceOf(DefinitiveReadyCreateError);
  expect(f.request).not.toHaveBeenCalled();
  expect(f.transfer).not.toHaveBeenCalled();
});
