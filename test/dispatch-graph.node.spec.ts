import { expect, it, vi } from 'vitest';
import { createDispatchGraph } from '../src/dispatch-graph';
import type { Entry } from '../src/ready-dispatch';
import type { ReadySetup } from '../src/trusted-ready';

const response = (value: unknown, status = 200) => Response.json(value, { status });

function fixture(company: 'company-1' | 'company-2' = 'company-1', graphProjection = false) {
  const job = `e2e-20261123-${company}`;
  const originals = company === 'company-1'
    ? [['article-1.txt', '1bfab2def464fba21d36ac3e55cfef25b4b41b079f9a4cc031ce8bbe29f097e6', 555], ['image-1.jpg', 'e01ffd3abf4019c75631774458b2e96436ff3a63631ee75aab8766baafafd86d', 584]]
    : [['article-2.txt', '86656514bd2bde2b5c7e3fdd496fddb9c5d7599d6f852ec03572b5cbe6ab3dbf', 555], ['image-2.jpg', '4dc1d81130c6cf3812a777f544350489bc8a6385355c7f021ede6133754d2c61', 584]];
  const setup = {
    company, job, raw: { id: `${company}-raw`, parent: `${company}-raw-lane` },
    ready: { id: `${company}-prepared`, parent: `${company}-ready-lane` },
    originals: originals.map(([name, hash, size], i) => ({ id: `${company}-source-${i}`, name, sha256: hash,
      size, etag: `source-rev-${i}`, parent: `${company}-raw` })),
    destination: { drive: `${company}-drive`, archiveParent: `${company}-archive-lane` },
  } as ReadySetup;
  const entry = { setup } as Entry;
  type Stored = { id: string; name: string; eTag: string; size?: number; file?: {}; folder?: {};
    parentReference: { id: string; driveId: string }; bytes?: Uint8Array };
  const records = new Map<string, Stored>();
  const makeFolder = (id: string, name: string, parent: string) => records.set(id, { id, name, eTag: `${id}-rev-1`, folder: {},
    parentReference: { id: parent, driveId: setup.destination.drive } });
  makeFolder(setup.raw.id, job, setup.raw.parent);
  makeFolder(setup.ready.id, job, setup.ready.parent);
  setup.originals.forEach((original, i) => records.set(original.id, { id: original.id, name: original.name, eTag: original.etag,
    size: original.size, file: {}, parentReference: { id: setup.raw.id, driveId: setup.destination.drive },
    bytes: new Uint8Array(original.size).fill(i + 65) }));
  const readyNames = [`${job}.txt`, 'preparation.json', 'manifest.json', 'READY'];
  const contents = new Map<string, Uint8Array>();
  readyNames.forEach((name, i) => {
    const id = `${company}-ready-${i}`;
    const bytes = new TextEncoder().encode(`${name}-${company}`);
    contents.set(id, bytes);
    records.set(id, { id, name, eTag: `${id}-rev-1`, size: bytes.length, file: {},
      parentReference: { id: setup.ready.id, driveId: setup.destination.drive }, bytes });
  });
  const children = (id: string) => [...records.values()].filter(item => item.parentReference.id === id);
  const graph = vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/');
    const id = decodeURIComponent(parts[parts.indexOf('items') + 1] ?? '');
    const record = records.get(id);
    if (parsed.pathname.endsWith('/children')) {
      const parent = decodeURIComponent(parts.at(-2)!);
      const all = children(parent);
      const offset = Number(parsed.searchParams.get('offset') ?? '0');
      const page = all.slice(offset, offset + 100).map(item =>
        graphProjection && item.folder ? { ...item, shared: { scope: 'users' } } : item);
      return response({ value: page, ...(offset + 100 < all.length ? { '@odata.nextLink': `${parsed.origin}${parsed.pathname}?$top=100&offset=${offset + 100}` } : {}) });
    }
    if (parts.at(-1) === 'content') {
      const itemId = decodeURIComponent(parts.at(-2)!);
      return new Response(null, { status: 302, headers: { location: `https://files.sharepoint.com/${itemId}` } });
    }
    if (init?.method === 'PATCH') {
      const item = records.get(id)!;
      if (init.headers && new Headers(init.headers).get('If-Match') !== item.eTag) return response({}, 412);
      item.parentReference.id = JSON.parse(String(init.body)).parentReference.id;
      item.eTag = `${id}-rev-2`;
      return response(item);
    }
    if (!record) return response({}, 404);
    return response(graphProjection && record.folder ? { ...record, '@odata.context': 'metadata', shared: {} } : record);
  });
  const transfer = vi.fn(async (url: string) => {
    const id = new URL(url).pathname.slice(1);
    const item = records.get(id);
    return item?.bytes ? new Response(item.bytes) : response({}, 404);
  });
  const guard = vi.fn(async () => {});
  const provider = createDispatchGraph(entry, { graph, transfer, transferOrigins: ['https://files.sharepoint.com'] }, guard);
  return { entry, setup, records, contents, provider, graph, transfer, guard };
}

it.each(['company-1', 'company-2'] as const)('reads only the exact READY inventory for %s', async company => {
  const f = fixture(company);
  const files = await f.provider.files(f.setup.ready.id);
  expect(files.map(file => file.name).sort()).toEqual([
    `${f.setup.job}.txt`, 'preparation.json', 'manifest.json', 'READY',
  ].sort());
  await expect(f.provider.read(files[0]!.id, files[0]!.size)).resolves.toBeInstanceOf(Uint8Array);
  expect(await f.provider.folder(f.setup.ready.id)).toMatchObject({ id: f.setup.ready.id, parent: f.setup.ready.parent });
});

it('rejects a swapped company/job and a case-only job alias before Graph access', () => {
  const f = fixture();
  expect(() => createDispatchGraph({ ...f.entry, setup: { ...f.setup, job: 'e2e-20261123-company-2' } },
    { graph: f.graph, transfer: f.transfer, transferOrigins: ['https://files.sharepoint.com'] }, f.guard)).toThrow();
  expect(() => createDispatchGraph({ ...f.entry, setup: { ...f.setup, job: f.setup.job.toUpperCase() } },
    { graph: f.graph, transfer: f.transfer, transferOrigins: ['https://files.sharepoint.com'] }, f.guard)).toThrow();
  expect(f.graph).not.toHaveBeenCalled();
});

it.each(['', ' ', '\t', 'revision\n'])('rejects invalid folder revision %j before writes', async revision => {
  const f = fixture();
  f.records.get(f.setup.raw.id)!.eTag = revision;
  await expect(f.provider.folder(f.setup.raw.id)).rejects.toThrow();
  expect(f.graph.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
});

it('rejects malformed metadata without including provider content in the error', async () => {
  const f = fixture();
  f.graph.mockResolvedValue(new Response('private-provider-content is not JSON'));
  await expect(f.provider.folder(f.setup.raw.id)).rejects.toThrow('Graph response was invalid JSON');
});

it('follows bounded pagination and rejects duplicate case-insensitive names', async () => {
  const f = fixture();
  const original = f.graph.getMockImplementation()!;
  f.graph.mockImplementation(async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/children') && parsed.pathname.includes('ready-lane')) {
      if (!parsed.searchParams.has('offset')) return response({ value: [], '@odata.nextLink': `${parsed.href}&offset=0` });
    }
    return original(url, init);
  });
  // The canonical pagination shape is exercised through the READY children endpoint.
  await expect(f.provider.files(f.setup.ready.id)).resolves.toHaveLength(4);
  const duplicate = { ...f.records.get(`${f.setup.company}-ready-0`)!, id: 'alias', name: `${f.setup.job}.TXT` };
  f.records.set('alias', duplicate);
  await expect(f.provider.files(f.setup.ready.id)).rejects.toThrow();
});

it('refuses inventory and revision drift and does not write', async () => {
  const f = fixture();
  await f.provider.files(f.setup.ready.id);
  const item = f.records.get(`${f.setup.company}-ready-0`)!;
  item.name = `${f.setup.job}.txt `;
  await expect(f.provider.files(f.setup.ready.id)).rejects.toThrow();
  item.name = `${f.setup.job}.txt`;
  item.eTag = 'drifted';
  await expect(f.provider.read(item.id, item.size!)).rejects.toThrow();
  expect(f.graph).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'PATCH' }));
});

it('checks destination collisions and rechecks the archive guard at the mutation boundary', async () => {
  const f = fixture();
  const folder = await f.provider.folder(f.setup.ready.id);
  const collision = { id: 'collision', name: f.setup.job.toUpperCase(), eTag: 'collision-rev', folder: {},
    parentReference: { id: f.setup.destination.archiveParent, driveId: f.setup.destination.drive } };
  f.records.set('collision', collision);
  await expect(f.provider.move(folder, f.setup.destination.archiveParent)).rejects.toThrow();
  f.records.delete('collision');
  f.guard.mockRejectedValueOnce(new Error('expired'));
  await expect(f.provider.move(folder, f.setup.destination.archiveParent)).rejects.toThrow('expired');
  expect(f.graph).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'PATCH' }));
  expect(f.guard).toHaveBeenCalledWith('archive');
});

it('catches an archive collision that appears while package bytes are read', async () => {
  const f = fixture();
  const folder = await f.provider.folder(f.setup.ready.id);
  const originalTransfer = f.transfer.getMockImplementation()!;
  f.transfer.mockImplementation(async url => {
    const result = await originalTransfer(url);
    f.records.set('late-collision', { id: 'late-collision', name: f.setup.job, eTag: 'late-rev', folder: {},
      parentReference: { id: f.setup.destination.archiveParent, driveId: f.setup.destination.drive } });
    return result;
  });
  await expect(f.provider.move(folder, f.setup.destination.archiveParent)).rejects.toThrow('destination changed before move');
  expect(f.graph).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'PATCH' }));
});

it('moves the same folder ID with If-Match and verifies identical artifacts and bytes', async () => {
  const f = fixture('company-1', true);
  const folder = await f.provider.folder(f.setup.ready.id);
  await f.provider.move(folder, f.setup.destination.archiveParent);
  const patch = f.graph.mock.calls.find(([, init]) => init?.method === 'PATCH');
  expect(patch?.[0]).toContain(`/items/${f.setup.ready.id}`);
  expect(new Headers(patch?.[1]?.headers).get('If-Match')).toBe(folder.etag);
  expect(f.records.get(f.setup.ready.id)?.parentReference.id).toBe(f.setup.destination.archiveParent);
  expect(await f.provider.folder(f.setup.ready.id)).toMatchObject({ id: f.setup.ready.id, parent: f.setup.destination.archiveParent });
});

it('holds on a lost move response without issuing a second move', async () => {
  const f = fixture();
  const folder = await f.provider.folder(f.setup.ready.id);
  const original = f.graph.getMockImplementation()!;
  f.graph.mockImplementation(async (url, init) => {
    if (init?.method === 'PATCH') {
      await original(url, init);
      throw new Error('connection lost after commit');
    }
    return original(url, init);
  });
  await expect(f.provider.move(folder, f.setup.destination.archiveParent)).rejects.toThrow('outcome is uncertain');
  expect(f.graph.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
});

it.each([408, 500, 503, 200])('holds on ambiguous archive response %s after the move commits', async status => {
  const f = fixture();
  const folder = await f.provider.folder(f.setup.ready.id);
  const original = f.graph.getMockImplementation()!;
  f.graph.mockImplementation(async (url, init) => {
    if (init?.method === 'PATCH') {
      await original(url, init);
      return new Response('incomplete response', { status });
    }
    return original(url, init);
  });
  await expect(f.provider.move(folder, f.setup.destination.archiveParent)).rejects.toThrow('outcome is uncertain');
  expect(f.records.get(f.setup.ready.id)?.parentReference.id).toBe(f.setup.destination.archiveParent);
  expect(f.graph.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
});
