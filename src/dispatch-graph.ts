/** Bounded SharePoint provider for the approved two-company READY dispatch. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BoundProviders, Entry, Effect, File, Folder } from './ready-dispatch';

const graphOrigin = 'https://graph.microsoft.com';
const pageLimit = 20;
const itemLimit = 16;
const bodyLimit = 256 * 1024;
const packageLimit = 4 * 1024 * 1024;
const segment = encodeURIComponent;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const fixtures = {
  'company-1': { job: 'e2e-20261123-company-1', originals: [
    ['article-1.txt', '1bfab2def464fba21d36ac3e55cfef25b4b41b079f9a4cc031ce8bbe29f097e6', 555],
    ['image-1.jpg', 'e01ffd3abf4019c75631774458b2e96436ff3a63631ee75aab8766baafafd86d', 584],
  ] },
  'company-2': { job: 'e2e-20261123-company-2', originals: [
    ['article-2.txt', '86656514bd2bde2b5c7e3fdd496fddb9c5d7599d6f852ec03572b5cbe6ab3dbf', 555],
    ['image-2.jpg', '4dc1d81130c6cf3812a777f544350489bc8a6385355c7f021ede6133754d2c61', 584],
  ] },
} as const;

type Item = {
  id: string; name: string; eTag: string; size?: number; file?: object; folder?: object;
  parentReference?: { id: string; driveId: string };
};
type GraphResponse = { value?: Item[]; '@odata.nextLink'?: string };

export interface DispatchGraphTransport {
  graph(url: string, init?: RequestInit): Promise<Response>;
  transferOrigins: readonly string[];
  transfer(url: string, init?: RequestInit): Promise<Response>;
}

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function path(entry: Entry, id: string) {
  return `${graphOrigin}/v1.0/drives/${segment(entry.setup.destination.drive)}/items/${segment(id)}`;
}

async function body(response: Response, max: number): Promise<Uint8Array> {
  assert(response.body, 'Graph response body is missing');
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      assert(length <= max, 'Graph response exceeds its byte limit');
      parts.push(value);
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* discard provider details */ }
    if (error instanceof Error && error.message === 'Graph response exceeds its byte limit') throw error;
    throw new Error('Graph response body could not be read');
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}

function json<T>(bytes: Uint8Array): T {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) as T; }
  catch { throw new Error('Graph response was invalid JSON'); }
}

function checkedETag(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value);
}

function transferUrl(value: string | null, allowed: readonly string[]) {
  const url = new URL(value ?? '');
  assert(url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash && allowed.includes(url.origin) &&
    (/^([a-z0-9-]+\.)+sharepoint\.com$/i.test(url.hostname) || /^[a-z0-9-]+\.up\.1drv\.com$/i.test(url.hostname)),
  'Unapproved Graph download origin');
  return url.href;
}

/** Exposes only the read and single conditional archive move needed by dispatch. */
export function createDispatchGraph(entry: Entry, injected: DispatchGraphTransport,
  guard: (effect: Effect) => Promise<void>, routed?: { transferOrigins: readonly string[]; articleName: string; imageName?: string }): Pick<BoundProviders, 'folder' | 'folders' | 'files' | 'read' | 'move'> {
  entry = structuredClone(entry);
  const setup = entry.setup;
  const fixture = fixtures[setup.company as keyof typeof fixtures];
  assert(routed ? setup.admissionMode === 'route-aware-v2' &&
    isDeepStrictEqual(injected.transferOrigins, routed.transferOrigins) : fixture && setup.job === fixture.job, 'Company and job are outside the dispatch fixture allowlist');
  assert(setup.raw.id && setup.raw.parent && setup.ready.id && setup.ready.parent && setup.destination.drive &&
    setup.destination.archiveParent && setup.raw.id !== setup.ready.id &&
    (routed ? setup.originals.length > 0 && setup.originals.every(file => file.parent === setup.raw.id &&
      !!file.id && checkedETag(file.etag)) : setup.originals.length === 2 && setup.originals.every((file, index) => {
      const [name, sha, size] = fixture.originals[index]!;
      return file.name === name && file.sha256 === sha && file.size === size && file.parent === setup.raw.id &&
        !!file.id && checkedETag(file.etag);
    })) && new Set([setup.raw.id, setup.ready.id, setup.raw.parent, setup.ready.parent, setup.destination.archiveParent,
      ...setup.originals.map(file => file.id)]).size === 5 + setup.originals.length,
  'Graph binding does not match the approved fixture');
  assert(injected.transferOrigins.length > 0 && injected.transferOrigins.every(value => {
    const url = new URL(value);
    return url.origin === value && url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      (/^([a-z0-9-]+\.)+sharepoint\.com$/i.test(url.hostname) || /^[a-z0-9-]+\.up\.1drv\.com$/i.test(url.hostname));
  }), 'Invalid approved Graph transfer origins');

  const transport: DispatchGraphTransport = {
    transferOrigins: [...injected.transferOrigins],
    async graph(url, init) {
      assert(new URL(url).origin === graphOrigin, 'Graph request escaped the approved origin');
      try { return await injected.graph(url, { ...init, signal: AbortSignal.timeout(30_000) }); }
      catch { throw new Error('Graph request outcome is uncertain'); }
    },
    async transfer(url, init) {
      try { return await injected.transfer(url, { ...init, signal: AbortSignal.timeout(30_000) }); }
      catch { throw new Error('Graph download outcome is uncertain'); }
    },
  };

  const requestJson = async <T>(url: string): Promise<T> => {
    const response = await transport.graph(url, { redirect: 'error' });
    if (!response.ok) throw new Error(`Graph read failed with HTTP ${response.status}`);
    return json<T>(await body(response, bodyLimit));
  };
  const metadata = (id: string) => requestJson<Item>(path(entry, id));
  const parentIds = new Set([setup.raw.parent, setup.ready.parent, setup.destination.archiveParent]);
  const folderIds = new Set([setup.raw.id, setup.ready.id]);
  const observedFiles = new Map<string, { name: string; etag: string; size: number; parent: string }>();

  const checkedFolder = async (id: string): Promise<Item> => {
    assert(folderIds.has(id), 'Folder is outside the approved job');
    const item = await metadata(id);
    const binding = id === setup.raw.id ? setup.raw : setup.ready;
    assert(item.id === id && item.name === setup.job && !!item.folder && !item.file && checkedETag(item.eTag) &&
      item.parentReference?.driveId === setup.destination.drive &&
      (item.parentReference.id === binding.parent || (id === setup.ready.id && item.parentReference.id === setup.destination.archiveParent)),
    'Approved folder identity, revision, or parent changed');
    return item;
  };

  const list = async (parent: string): Promise<Item[]> => {
    assert(parentIds.has(parent) || folderIds.has(parent), 'Graph listing is outside the approved lanes');
    const root = `${path(entry, parent)}/children`;
    let next: string | undefined = root + '?$top=100';
    const seen = new Set<string>();
    const items = new Map<string, Item>();
    for (let page = 0; next; page++) {
      assert(page < pageLimit, 'Incomplete Graph listing');
      const url = new URL(next);
      assert(url.origin === graphOrigin && url.pathname === new URL(root).pathname && !url.username && !url.password &&
        !url.hash && !seen.has(url.href), 'Invalid Graph continuation link');
      seen.add(url.href);
      const response = await transport.graph(url.href, { redirect: 'error' });
      if (!response.ok) throw new Error(`Graph listing failed with HTTP ${response.status}`);
      const result = json<GraphResponse>(await body(response, bodyLimit));
      assert(Array.isArray(result.value) && result.value.length <= itemLimit, 'Incomplete or oversized Graph listing');
      for (const item of result.value) {
        assert(item?.id && !items.has(item.id) && item.parentReference?.id === parent &&
          item.parentReference.driveId === setup.destination.drive && typeof item.name === 'string' && item.name.length > 0 &&
          checkedETag(item.eTag), 'Unexpected or duplicate Graph child');
        assert(![...items.values()].some(other => other.name.toLocaleLowerCase('en-US') === item.name.toLocaleLowerCase('en-US')),
          'Ambiguous Graph child name');
        assert((!!item.folder !== !!item.file), 'Graph child has an invalid item type');
        items.set(item.id, item);
        assert(items.size <= itemLimit, 'Graph listing exceeds the item limit');
      }
      next = result['@odata.nextLink'];
      assert(next === undefined || (typeof next === 'string' && next.length > 0), 'Invalid Graph continuation link');
    }
    return [...items.values()];
  };

  const fileRecords = async (folder: string) => {
    assert(folderIds.has(folder), 'File listing is outside the approved job');
    const folderItem = await checkedFolder(folder);
    const items = await list(folder);
    if (folder === setup.raw.id) {
      assert(items.length === setup.originals.length && setup.originals.every(original => items.some(item =>
        item.id === original.id && item.name === original.name && item.eTag === original.etag && item.size === original.size &&
        item.file && !item.folder)), 'RAW originals changed');
      return items.map(item => remember(item, folder));
    }
    const required = [routed?.articleName ?? `${setup.job}.txt`, 'preparation.json', 'manifest.json', 'READY'];
    const imageName = routed ? routed.imageName : `${setup.job}.featured.jpg`;
    const expectedNames = new Set([...required, ...(imageName ? [imageName] : [])]);
    const imageCount = items.filter(item => item.name === imageName).length;
    assert(items.every(item => item.file && !item.folder && expectedNames.has(item.name) && Number.isSafeInteger(item.size) &&
      item.size! > 0 && item.size! <= packageLimit), 'Unexpected READY artifact');
    assert(required.every(name => items.filter(item => item.name === name).length === 1) &&
      imageCount <= 1 && (!routed || !imageName || imageCount === 1) && items.length === required.length + imageCount,
    'Incomplete or ambiguous READY inventory');
    assert(folderItem.id === setup.ready.id, 'READY folder identity changed');
    return items.map(item => remember(item, folder));
  };

  const asFile = (item: Item, parent: string): File => ({ id: item.id, parent, name: item.name, etag: item.eTag,
    size: item.size ?? -1, kind: item.file ? 'file' : 'folder' });
  const remember = (item: Item, parent: string) => {
    observedFiles.set(item.id, { name: item.name, etag: item.eTag, size: item.size ?? -1, parent });
    return asFile(item, parent);
  };

  const download = async (id: string, limit: number): Promise<Uint8Array> => {
    assert(Number.isSafeInteger(limit) && limit > 0 && limit <= packageLimit, 'Invalid Graph read limit');
    const allowedOriginal = setup.originals.find(file => file.id === id);
    const initialReady = await list(setup.ready.id);
    const readyItem = initialReady.find(item => item.id === id);
    assert(allowedOriginal || (readyItem?.file && !readyItem.folder), 'File ID is outside the approved package');
    const before = allowedOriginal ? await metadata(id) : readyItem!;
    const observed = observedFiles.get(id);
    assert(before.id === id && before.file && !before.folder && checkedETag(before.eTag) &&
      before.parentReference?.driveId === setup.destination.drive && Number.isSafeInteger(before.size) &&
      before.size! <= limit && (allowedOriginal
        ? before.parentReference.id === setup.raw.id && before.name === allowedOriginal.name && before.eTag === allowedOriginal.etag && before.size === allowedOriginal.size
        : before.parentReference.id === setup.ready.id && readyItem!.eTag === before.eTag && readyItem!.name === before.name) &&
      (!observed || (observed.name === before.name && observed.etag === before.eTag && observed.size === before.size &&
        observed.parent === before.parentReference.id)),
    'Graph file identity or revision changed before read');
    const response = await transport.graph(path(entry, id) + '/content', { redirect: 'manual' });
    assert(response.status === 302, 'Graph content redirect missing');
    const url = transferUrl(response.headers.get('location'), transport.transferOrigins);
    const transfer = await transport.transfer(url, { redirect: 'error' });
    if (!transfer.ok) throw new Error(`Graph content download failed with HTTP ${transfer.status}`);
    const bytes = await body(transfer, limit);
    assert(bytes.length === before.size, 'Graph content size changed');
    const after = await metadata(id);
    assert(after.id === before.id && after.name === before.name && after.eTag === before.eTag && after.size === before.size &&
      after.parentReference?.id === before.parentReference?.id && after.parentReference.driveId === setup.destination.drive && after.file && !after.folder,
    'Graph file changed during read');
    if (allowedOriginal) assert(digest(bytes) === allowedOriginal.sha256, 'RAW original hash changed');
    return bytes;
  };

  return {
    async folder(id) {
      const item = await checkedFolder(id);
      return { id: item.id, parent: item.parentReference!.id, name: item.name, etag: item.eTag };
    },
    async folders(parent) {
      assert(parentIds.has(parent), 'Folder listing is outside the approved lanes');
      const items = await list(parent);
      assert(!items.some(item => (!item.folder || item.file) &&
        (item.id === setup.ready.id || item.name.toLowerCase() === setup.job.toLowerCase())),
      'Prepared folder name collides with a non-folder item');
      return items.filter(item => item.folder && !item.file).map(item =>
        ({ id: item.id, parent, name: item.name, etag: item.eTag }));
    },
    async files(folder) { return fileRecords(folder); },
    async read(id, limit) { return download(id, limit); },
    async move(folder, archiveParent) {
      assert(isDeepStrictEqual(folder, { id: setup.ready.id, parent: setup.ready.parent, name: setup.job, etag: folder.etag }) &&
        archiveParent === setup.destination.archiveParent && checkedETag(folder.etag), 'Move binding is outside the approved archive');
      const [item, readyChildren, archiveChildren] = await Promise.all([
        checkedFolder(setup.ready.id), list(setup.ready.parent), list(archiveParent),
      ]);
      const match = (children: Item[]) => children.filter(child => child.id === setup.ready.id || child.name.toLocaleLowerCase('en-US') === setup.job.toLocaleLowerCase('en-US'));
      const sameListedFolder = (children: Item[], detail: Item) => {
        const matches = match(children);
        const child = matches[0];
        // Graph's detail and children routes attach different non-identity facets.
        return matches.length === 1 && !!child.folder && !child.file && child.id === detail.id &&
          child.name === detail.name && child.eTag === detail.eTag &&
          child.parentReference?.id === detail.parentReference?.id &&
          child.parentReference?.driveId === detail.parentReference?.driveId;
      };
      assert(item.parentReference?.id === setup.ready.parent && item.eTag === folder.etag &&
        sameListedFolder(readyChildren, item) && match(archiveChildren).length === 0,
      'Prepared folder changed or archive destination collides');
      const beforeFiles = await fileRecords(setup.ready.id);
      const beforeBytes = new Map<string, Uint8Array>();
      for (const file of beforeFiles) beforeBytes.set(file.id, await download(file.id, file.size));
      const [currentFolder, currentReady, currentArchive] = await Promise.all([
        checkedFolder(setup.ready.id), list(setup.ready.parent), list(archiveParent),
      ]);
      assert(currentFolder.parentReference?.id === setup.ready.parent && currentFolder.eTag === folder.etag &&
        sameListedFolder(currentReady, currentFolder) && match(currentArchive).length === 0,
      'Prepared folder or archive destination changed before move');
      await guard('archive');
      const holdUncertainMove = async (): Promise<never> => {
        const observed = routed ? await checkedFolder(setup.ready.id).catch(() => null) : null;
        const location = observed?.parentReference?.id === archiveParent ? ' (archive observed)' :
          observed?.parentReference?.id === setup.ready.parent ? ' (READY observed)' : '';
        throw new Error('Graph move outcome is uncertain; dispatch must hold for read-back' + location);
      };
      let response: Response;
      try {
        response = await transport.graph(path(entry, setup.ready.id), {
          method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/json', 'If-Match': folder.etag },
          body: JSON.stringify({ parentReference: { id: archiveParent } }),
        });
      } catch {
        return holdUncertainMove();
      }
      if (response.status === 408 || response.status >= 500)
        return holdUncertainMove();
      if (!response.ok) throw new Error(`Graph move failed with HTTP ${response.status}`);
      let moved: Item;
      try { moved = json<Item>(await body(response, bodyLimit)); }
      catch { return holdUncertainMove(); }
      assert(moved.id === setup.ready.id && moved.parentReference?.id === archiveParent &&
        moved.parentReference.driveId === setup.destination.drive && moved.name === setup.job && checkedETag(moved.eTag),
      'Graph move did not preserve the prepared folder identity');
      const afterFiles = await fileRecords(setup.ready.id);
      assert(isDeepStrictEqual(beforeFiles.map(({ id, name, size, kind }) => ({ id, name, size, kind })).sort((a, b) => a.id.localeCompare(b.id)),
        afterFiles.map(({ id, name, size, kind }) => ({ id, name, size, kind })).sort((a, b) => a.id.localeCompare(b.id))),
      'Prepared folder inventory changed during move');
      for (const file of afterFiles) assert(isDeepStrictEqual(beforeBytes.get(file.id), await download(file.id, file.size)),
        'Prepared folder contents changed during move');
    },
  };
}
