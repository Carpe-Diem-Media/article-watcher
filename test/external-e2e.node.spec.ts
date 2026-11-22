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
