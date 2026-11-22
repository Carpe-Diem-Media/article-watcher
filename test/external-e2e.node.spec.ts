import { expect, it, vi } from 'vitest';
import { assertStagingTarget, GraphPackageStore, sharePoint } from '../src/external-e2e-adapters';

it('allows only the registered loopback staging origin and endpoint', () => {
  expect(() => assertStagingTarget('http://localhost:10059', 'http://localhost:10059/wp-json/mcp/novamira', 73)).not.toThrow();
  expect(() => assertStagingTarget('https://voelgoed.co.za', 'https://voelgoed.co.za/wp-json/mcp/novamira', 73)).toThrow();
  expect(() => assertStagingTarget('http://localhost:10059', 'http://localhost:10039/wp-json/mcp/novamira', 73)).toThrow();
  expect(() => assertStagingTarget('http://localhost:10059', 'http://localhost:10059/wp-json/mcp/novamira', 1)).toThrow();
});

it('rejects another job or direct file in a shared lane before any Graph request', async () => {
  const request = vi.fn();
  const store = new GraphPackageStore('e2e-123', 'fixture-token', request);
  await expect(store.put('01-ready-for-wp', 'article.txt', new Uint8Array())).rejects.toThrow();
  await expect(store.read('01-ready-for-wp/synthetic/e2e-other', 'article.txt')).rejects.toThrow();
  await expect(store.put('01-ready-for-wp/synthetic/e2e-123', '../article.txt', new Uint8Array())).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it('preflights lane identity and rejects a lane moved out of the approved root', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ id: sharePoint.drive }))
    .mockResolvedValueOnce(Response.json({
      id: sharePoint.root, name: 'promosie-artikels', folder: {}, parentReference: { driveId: sharePoint.drive },
    })).mockResolvedValueOnce(Response.json({
    id: sharePoint.lanes['00-raw-unedited'], name: '00-raw-unedited', folder: {},
    parentReference: { id: 'wrong-parent', driveId: sharePoint.drive },
  }));
  const store = new GraphPackageStore('e2e-123', 'fixture-token', request);
  await expect(store.preflight()).rejects.toThrow('lane');
  expect(request.mock.calls).toHaveLength(3);
});

it('archives a folder by ID and reconciles a successful move after the local checkpoint is interrupted', async () => {
  const ready = '01-ready-for-wp/synthetic/e2e-123';
  const archive = '02-drafts-created/synthetic/e2e-123';
  const readyLane = sharePoint.lanes['01-ready-for-wp'];
  const archiveLane = sharePoint.lanes['02-drafts-created'];
  const item = (name: string, id: string, parent: string) => Response.json({
    name, id, folder: {}, eTag: '"revision"', parentReference: { id: parent, driveId: sharePoint.drive },
  });
  let parent = 'ready-company';
  let moves = 0;
  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.split('/items/')[1];
    if (path === readyLane + ':/synthetic') return item('synthetic', 'ready-company', readyLane);
    if (path === archiveLane + ':/synthetic') return item('synthetic', 'archive-company', archiveLane);
    if (path === 'ready-company:/e2e-123' || path === 'archive-company:/e2e-123')
      return path.startsWith(parent + ':') ? item('e2e-123', 'folder', parent) : new Response(null, { status: 404 });
    if (path === 'folder' && init?.method === 'PATCH') {
      expect(new Headers(init.headers).get('If-Match')).toBe('"revision"');
      expect(JSON.parse(String(init.body)).parentReference).toEqual({ id: 'archive-company' });
      parent = 'archive-company';
      moves++;
      return item('e2e-123', 'folder', parent);
    }
    throw new Error('Unexpected Graph request');
  });
  const interrupted = new GraphPackageStore('e2e-123', 'fixture-token', request, { interruptAfterMove: true });
  await expect(interrupted.move(ready, archive)).rejects.toThrow('Synthetic interruption');
  const resumed = new GraphPackageStore('e2e-123', 'fixture-token', request);
  expect(await resumed.location(ready, archive)).toBe('archived');
  await resumed.move(ready, archive);
  expect(await resumed.packageId(archive)).toBe('folder');
  expect(moves).toBe(1);
});

it('opens the local database again with the same run identity and complete schema', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openLocalDatabase } = await import('../src/external-e2e-database');
  const directory = await mkdtemp(join(tmpdir(), 'article-watcher-adapter-'));
  try {
    const first = await openLocalDatabase(directory);
    try {
      await first.db.prepare("INSERT INTO external_run (id, binding) VALUES (1, 'fixture')").run();
      await first.db.prepare("INSERT INTO local_article_journeys VALUES ('key', 'hash', 'received', NULL, NULL, '{}')").run();
    } finally {
      await first.close();
    }
    const resumed = await openLocalDatabase(directory);
    try {
      expect(await resumed.db.prepare('SELECT binding FROM external_run WHERE id = 1').first('binding')).toBe('fixture');
      expect(await resumed.db.prepare('SELECT stage FROM local_article_events').first('stage')).toBe('received');
    } finally {
      await resumed.close();
    }
  } finally {
    await rm(directory, { recursive: true });
  }
});

it('refuses to overwrite an existing file containing different bytes', async () => {
  const name = 'example.png';
  const lane = sharePoint.lanes['01-ready-for-wp'];
  const entry = (basename: string, id: string, parent: string, file = false) => ({
    name: basename, id, eTag: '"actual"', parentReference: { id: parent, driveId: sharePoint.drive },
    ...(file ? { file: {}, size: 1 } : { folder: {} }),
  });
  const item = entry(name, 'image', 'job', true);
  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET');
    const url = new URL(String(input));
    if (url.hostname.endsWith('.sharepoint.com')) {
      expect(init?.headers).toBeUndefined();
      return new Response(new Uint8Array([1]));
    }
    const path = url.pathname.split('/items/')[1];
    if (path === lane + ':/synthetic') return Response.json(entry('synthetic', 'company', lane));
    if (path === 'company:/e2e-123') return Response.json(entry('e2e-123', 'job', 'company'));
    if (path === 'job:/example.png') return Response.json(item);
    if (path === 'image') return Response.json({
      ...item, '@microsoft.graph.downloadUrl': 'https://fixture.sharepoint.com/image',
    });
    throw new Error('Unexpected Graph request');
  });
  const store = new GraphPackageStore('e2e-123', 'fixture-token', request);
  const folder = '01-ready-for-wp/synthetic/e2e-123';
  await expect(store.put(folder, name, new Uint8Array([1]))).resolves.toBeUndefined();
  await expect(store.put(folder, name, new Uint8Array([2]))).rejects.toThrow('hash mismatch');
});

const rawFolder = '00-raw-unedited/synthetic/e2e-123';
const uploadName = 'Synthetic advertiser submission.docx';
const uploadBytes = new Uint8Array([1, 2, 3]);

function uploadFixture({ sessionStatus = 200, completionStatus = 201, loseReceipt = false, changeReadback = false } = {}) {
  const rawLane = sharePoint.lanes['00-raw-unedited'];
  const graphItems = 'https://graph.microsoft.com/v1.0/drives/' + encodeURIComponent(sharePoint.drive) + '/items/';
  const filePath = 'job:/' + encodeURIComponent(uploadName);
  const uploadUrl = 'https://fixture.sharepoint.com/upload';
  const downloadUrl = 'https://fixture.sharepoint.com/download';
  const entry = (name: string, id: string, parent: string) => ({
    name, id, eTag: '"original"', parentReference: { id: parent, driveId: sharePoint.drive },
  });
  const file = { ...entry(uploadName, 'original', 'job'), file: {}, size: uploadBytes.length };
  let committed = false;
  const writes: string[] = [];

  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    expect(init?.redirect).toBe('error');
    if (url.startsWith(graphItems)) {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-token');
      const path = url.slice(graphItems.length);
      if (method === 'GET') {
        if (path === rawLane + ':/synthetic')
          return Response.json({ ...entry('synthetic', 'company', rawLane), folder: {} });
        if (path === 'company:/e2e-123')
          return Response.json({ ...entry('e2e-123', 'job', 'company'), folder: {} });
        if (path === filePath) return committed ? Response.json(file) : new Response(null, { status: 404 });
        if (path === 'original') return Response.json({ ...file, '@microsoft.graph.downloadUrl': downloadUrl });
      }
      if (method === 'POST' && path === filePath + ':/createUploadSession') {
        writes.push('session');
        expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
        expect(JSON.parse(String(init?.body))).toEqual({ item: { '@microsoft.graph.conflictBehavior': 'fail' } });
        return sessionStatus === 200 ? Response.json({ uploadUrl }) : Response.json(
          { error: { code: sessionStatus === 400 ? 'invalidRequest' : 'nameAlreadyExists' } }, { status: sessionStatus },
        );
      }
    }
    if (url === uploadUrl && method === 'PUT') {
      writes.push('transfer');
      expect(new Headers(init?.headers).get('Authorization')).toBeNull();
      expect(new Headers(init?.headers).get('Content-Range')).toBe('bytes 0-2/3');
      expect(init?.body).toEqual(uploadBytes);
      if (completionStatus === 200 || completionStatus === 201) committed = true;
      if (loseReceipt) throw new TypeError('response lost after commit');
      return Response.json(committed ? file : { error: { code: 'nameAlreadyExists' } }, { status: completionStatus });
    }
    if (url === downloadUrl && method === 'GET' && committed) {
      expect(init?.headers).toBeUndefined();
      return new Response(changeReadback ? new Uint8Array([4, 5, 6]) : uploadBytes);
    }
    throw new Error('Unexpected upload fixture request');
  });
  return { store: new GraphPackageStore('e2e-123', 'fixture-token', request), writes };
}

it.each([200, 201])('creates an original through a create-only session with HTTP %i completion', async status => {
  const { store, writes } = uploadFixture({ completionStatus: status });
  await store.stageOriginal(rawFolder, uploadName, uploadBytes);
  expect(await store.readOriginal(rawFolder, uploadName)).toEqual({
    id: 'original', etag: '"original"', name: uploadName, bytes: uploadBytes,
  });
  expect(writes).toEqual(['session', 'transfer']);
});

it.each([400, 409])('stops after upload-session HTTP %i without a transfer or replacement', async status => {
  const { store, writes } = uploadFixture({ sessionStatus: status });
  await expect(store.stageOriginal(rawFolder, uploadName, uploadBytes))
    .rejects.toThrow('Graph upload session failed with HTTP ' + status);
  expect(writes).toEqual(['session']);
});

it.each([409, 202])('rejects upload completion HTTP %i without a replacement attempt', async status => {
  const { store, writes } = uploadFixture({ completionStatus: status });
  await expect(store.stageOriginal(rawFolder, uploadName, uploadBytes))
    .rejects.toThrow('Graph upload did not confirm new file: HTTP ' + status);
  expect(writes).toEqual(['session', 'transfer']);
});

it('fails after a successful completion response if the original bytes differ on readback', async () => {
  const { store, writes } = uploadFixture({ changeReadback: true });
  await expect(store.stageOriginal(rawFolder, uploadName, uploadBytes)).rejects.toThrow('read-back hash mismatch');
  expect(writes).toEqual(['session', 'transfer']);
});

it('verifies already committed bytes on recovery after a lost upload response without duplicate writes', async () => {
  const { store, writes } = uploadFixture({ loseReceipt: true });
  await expect(store.stageOriginal(rawFolder, uploadName, uploadBytes)).rejects.toThrow('response lost after commit');
  await store.stageOriginal(rawFolder, uploadName, uploadBytes);
  expect(await store.readOriginal(rawFolder, uploadName)).toMatchObject({ id: 'original', etag: '"original"' });
  expect(writes).toEqual(['session', 'transfer']);
});
