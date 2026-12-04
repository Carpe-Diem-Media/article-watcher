import { reviewedOriginalRoles } from './reviewed-ready';
/** Create-only Graph storage for supervised READY preparation. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isKey } from './routing/policy';
import { DefinitiveReadyCreateError, type PreparationStorage, type ReadySetup } from './trusted-ready';

export class RawSourceValidationError extends Error {}

const origin = 'https://graph.microsoft.com';
const maxPages = 20;
const maxItems = 16;
const maxBytes = 4 * 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const segment = encodeURIComponent;

export interface TrustedReadyGraphTransport {
  /** Supplies the currently authenticated, target-scoped Graph request. */
  graph(url: string, init?: RequestInit): Promise<Response>;
  /** Exact origins independently approved for current Graph-issued transfer URLs. */
  transferOrigins: readonly string[];
  /** Sends to a validated Graph-issued SharePoint download or upload URL without Graph credentials. */
  transfer(url: string, init?: RequestInit): Promise<Response>;
}

type GraphItem = {
  id: string; name: string; eTag: string; size?: number; file?: object; folder?: object;
  parentReference?: { id: string; driveId: string };
  '@microsoft.graph.downloadUrl'?: string;
};

const expectedJob: Record<string, string> = {
  'company-1': 'e2e-20261123-company-1',
  'company-2': 'e2e-20261123-company-2',
};

function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function itemPath(setup: ReadySetup, id: string) {
  return `${origin}/v1.0/drives/${segment(setup.destination.drive)}/items/${segment(id)}`;
}

export function isApprovedGraphTransferOrigin(value: string): boolean {
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value &&
    !url.username && !url.password && !url.port &&
    (/^([a-z0-9-]+\.)+sharepoint\.com$/i.test(url.hostname) || /^[a-z0-9-]+\.up\.1drv\.com$/i.test(url.hostname));
}

function transferUrl(value: string | undefined, approvedOrigins: readonly string[]) {
  const url = new URL(value ?? '');
  requireThat(url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
    approvedOrigins.includes(url.origin) &&
    (/^([a-z0-9-]+\.)+sharepoint\.com$/i.test(url.hostname) || /^[a-z0-9-]+\.up\.1drv\.com$/i.test(url.hostname)),
    'Unapproved Graph transfer origin');
  return url.href;
}

export async function boundedBody(response: Response, limit: number) {
  const reader = response.body?.getReader();
  requireThat(reader, 'Graph content body is missing');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) {
        await reader.cancel();
        throw new Error('Graph content exceeds the approved byte limit');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}

/** Preserves the historical VAW-45 allowlist. */
export function createTrustedReadyGraphStorage(setup: ReadySetup, transport: TrustedReadyGraphTransport): PreparationStorage {
  requireThat(setup.admissionMode !== 'route-aware-v2' && expectedJob[setup.company] === setup.job,
    'Company and job are outside the VAW-45 allowlist');
  const first = setup.company === 'company-1';
  const names = first ? ['article-1.txt', 'image-1.jpg'] : ['article-2.txt', 'image-2.jpg'];
  const hashes = first
    ? ['1bfab2def464fba21d36ac3e55cfef25b4b41b079f9a4cc031ce8bbe29f097e6',
      'e01ffd3abf4019c75631774458b2e96436ff3a63631ee75aab8766baafafd86d']
    : ['86656514bd2bde2b5c7e3fdd496fddb9c5d7599d6f852ec03572b5cbe6ab3dbf',
      '4dc1d81130c6cf3812a777f544350489bc8a6385355c7f021ede6133754d2c61'];
  requireThat(setup.originals.every((file, index) => file.name === names[index] &&
    file.sha256 === hashes[index] && file.size === [555, 584][index]), 'RAW fixture binding changed');
  return bindStorage(setup, transport, 'jpg');
}

/** The host authenticates the exact routed setup, namespace and grant before each request. */
export function createRoutedTrustedReadyGraphStorage(
  setup: ReadySetup,
  transport: TrustedReadyGraphTransport,
  authorizeRouted: (setup: ReadySetup, phase?: 'mutation') => Promise<void>,
  verifyHierarchy: () => Promise<unknown>,
): PreparationStorage {
  const roles = setup.reviewedEditorial && reviewedOriginalRoles(setup);
  const [article, image] = roles ? [roles.article, roles.image] : setup.originals;
  const extension = image?.name.match(/\.(jpe?g|png|webp)$/i)?.[1].toLowerCase();
  requireThat(setup.admissionMode === 'route-aware-v2' && isKey(setup.company) && isKey(setup.job) &&
    typeof authorizeRouted === 'function' && typeof verifyHierarchy === 'function', 'Routed preparation authority is required');
  requireThat(article && /\.(txt|md|rtf|docx)$/i.test(article.name) && extension &&
    'sourceId' in setup.featured && setup.featured.sourceId === image.id, 'Routed article or selected image is invalid');
  return bindStorage(setup, transport, extension, authorizeRouted, verifyHierarchy);
}

function bindStorage(setup: ReadySetup, supplied: TrustedReadyGraphTransport, extension: string,
  authorizeRouted?: (setup: ReadySetup, phase?: 'mutation') => Promise<void>, verifyHierarchy?: () => Promise<unknown>): PreparationStorage {
  setup = structuredClone(setup);
  const transport: TrustedReadyGraphTransport = {
    transferOrigins: [...supplied.transferOrigins],
    async graph(url, init) {
      if (authorizeRouted) await authorizeRouted(structuredClone(setup));
      try { return await supplied.graph(url, { ...init, signal: AbortSignal.timeout(30_000) }); }
      catch { throw new Error('Graph request outcome is uncertain'); }
    },
    async transfer(url, init) {
      if (authorizeRouted) await authorizeRouted(structuredClone(setup));
      try { return await supplied.transfer(url, { ...init, signal: AbortSignal.timeout(30_000) }); }
      catch { throw new Error('Graph transfer outcome is uncertain'); }
    },
  };
  const authorizeMutation = async (assertOwner: () => Promise<void>) => {
    if (authorizeRouted) {
      await authorizeRouted(structuredClone(setup), 'mutation');
      await verifyHierarchy!();
    }
    await assertOwner();
  };
  const ids = [setup.raw.id, setup.raw.parent, setup.ready.id, setup.ready.parent, setup.destination.archiveParent,
    ...setup.originals.map(file => file.id)];
  requireThat(setup.destination.drive && (setup.originals.length === 2 || authorizeRouted && setup.reviewedEditorial && setup.originals.length === 3) && ids.every(id => id?.trim()) &&
    new Set(ids).size === ids.length &&
    setup.originals.every(file => file.parent === setup.raw.id && file.etag && file.name &&
      !/[\/\\\x00-\x1f]/.test(file.name) && /^[a-f0-9]{64}$/.test(file.sha256) &&
      Number.isSafeInteger(file.size) && file.size > 0 && file.size <= maxBytes) &&
    new Set(setup.originals.map(file => file.name.toLowerCase())).size === setup.originals.length &&
    transport.transferOrigins.length > 0 && transport.transferOrigins.every(isApprovedGraphTransferOrigin),
    'Invalid Graph preparation binding');
  const readyNames = new Set([`${setup.job}.txt`, `${setup.job}.featured.${extension}`, 'preparation.json', 'manifest.json', 'READY']);

  const metadata = async (id: string): Promise<GraphItem> => {
    requireThat(id === setup.raw.id || id === setup.ready.id || setup.originals.some(file => file.id === id),
      'Graph item is outside the approved job');
    const response = await transport.graph(itemPath(setup, id), { redirect: 'error' });
    if (response.status === 404 && setup.originals.some(file => file.id === id) &&
        !(await list(setup.raw.id)).some(item => item.id === id))
      throw new RawSourceValidationError('RAW_SOURCE_ITEM_MISSING');
    if (!response.ok) throw new Error(`Graph metadata failed with HTTP ${response.status}`);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await boundedBody(response, 256 * 1024))) as GraphItem;
  };

  const checkedFolder = async (id: string) => {
    requireThat(id === setup.raw.id || id === setup.ready.id, 'Folder is outside the approved job');
    const item = await metadata(id);
    const expected = id === setup.raw.id ? setup.raw : setup.ready;
    requireThat(item.id === expected.id && item.name === setup.job && item.folder && !item.file &&
      typeof item.eTag === 'string' && item.eTag.trim().length > 0 && item.eTag.length <= 1024 &&
      !/[\x00-\x1f\x7f]/.test(item.eTag) && item.parentReference?.id === expected.parent &&
      item.parentReference.driveId === setup.destination.drive, 'Approved folder identity or parent changed');
    return item;
  };

  const list = async (folderId: string): Promise<GraphItem[]> => {
    await checkedFolder(folderId);
    const path = itemPath(setup, folderId) + '/children';
    let next: string | undefined = path + '?$top=100';
    const seen = new Set<string>();
    const items = new Map<string, GraphItem>();
    for (let page = 0; next; page++) {
      requireThat(page < maxPages, 'Incomplete Graph inventory');
      const url = new URL(next);
      requireThat(url.origin === origin && !url.username && !url.password && url.pathname === new URL(path).pathname && !url.hash && !seen.has(url.href),
        'Incomplete Graph inventory');
      seen.add(url.href);
      const response = await transport.graph(url.href, { redirect: 'error' });
      if (!response.ok) throw new Error(`Graph inventory failed with HTTP ${response.status}`);
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await boundedBody(response, 256 * 1024))) as { value?: GraphItem[]; '@odata.nextLink'?: string };
      requireThat(Array.isArray(body.value) && body.value.length <= maxItems, 'Incomplete Graph inventory');
      for (const item of body.value) {
        requireThat(item?.id && !items.has(item.id) && item.parentReference?.id === folderId &&
          item.parentReference.driveId === setup.destination.drive && item.file && !item.folder,
        'Unexpected or duplicate Graph child');
        requireThat(typeof item.name === 'string' && item.name.length > 0 && ![...items.values()].some(other =>
          other.name.toLowerCase() === item.name.toLowerCase()), 'Ambiguous Graph filename');
        items.set(item.id, item);
        requireThat(items.size <= maxItems, 'Graph inventory exceeds the file limit');
      }
      next = body['@odata.nextLink'];
      requireThat(next === undefined || (typeof next === 'string' && next.length > 0), 'Incomplete Graph inventory');
    }
    return [...items.values()];
  };

  const download = async (item: GraphItem, bound: number): Promise<Uint8Array> => {
    const before = item.parentReference?.id === setup.ready.id && readyNames.has(item.name)
      ? await (async () => {
        const response = await transport.graph(itemPath(setup, item.id));
        if (!response.ok) throw new Error(`Graph READY metadata failed with HTTP ${response.status}`);
        return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await boundedBody(response, 256 * 1024))) as GraphItem;
      })()
      : await metadata(item.id);
    requireThat(before.id === item.id && before.eTag === item.eTag && before.size === item.size && before.file &&
      before.parentReference?.driveId === setup.destination.drive && before.parentReference.id === item.parentReference?.id &&
      before.name === item.name && !before.folder, 'Graph file changed before download');
    const response = await transport.graph(itemPath(setup, item.id) + '/content', { redirect: 'manual' });
    requireThat(response.status === 302, 'Graph content redirect missing');
    const url = transferUrl(response.headers.get('location') ?? undefined, transport.transferOrigins);
    const downloaded = await transport.transfer(url, { redirect: 'error' });
    if (!downloaded.ok) throw new Error(`Graph content download failed with HTTP ${downloaded.status}`);
    const bytes = await boundedBody(downloaded, bound);
    requireThat(bytes.length <= bound && bytes.length === item.size, 'Graph file size changed');
    const afterResponse = await transport.graph(itemPath(setup, item.id));
    if (!afterResponse.ok) throw new Error(`Graph file recheck failed with HTTP ${afterResponse.status}`);
    const after = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await boundedBody(afterResponse, 256 * 1024))) as GraphItem;
    requireThat(after.id === before.id && after.eTag === before.eTag && after.size === before.size &&
      after.parentReference?.id === before.parentReference?.id && after.parentReference?.driveId === setup.destination.drive &&
      after.name === before.name && after.file && !after.folder,
    'Graph file changed during download');
    return bytes;
  };

  const readReady = async (name: string): Promise<Uint8Array | null> => {
    requireThat(readyNames.has(name), 'READY filename is outside the approved package');
    await checkedFolder(setup.ready.id);
    const response = await transport.graph(itemPath(setup, setup.ready.id) + ':/' + segment(name));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Graph READY lookup failed with HTTP ${response.status}`);
    const item = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await boundedBody(response, 256 * 1024))) as GraphItem;
    requireThat(item.file && !item.folder && item.name === name && item.parentReference?.id === setup.ready.id &&
      item.parentReference.driveId === setup.destination.drive && Number.isSafeInteger(item.size) && item.size! <= maxBytes,
    'Unexpected READY file identity');
    return download(item, maxBytes);
  };

  return {
    async folder(binding, id) {
      requireThat(isDeepStrictEqual(binding, setup), 'Graph request binding changed');
      const item = await checkedFolder(id);
      return { id: item.id, parent: item.parentReference!.id };
    },
    async originals(binding) {
      requireThat(isDeepStrictEqual(binding, setup), 'Graph request binding changed');
      const items = await list(setup.raw.id);
      return items.map(item => ({ id: item.id, name: item.name, parent: item.parentReference!.id,
        etag: item.eTag, size: item.size ?? -1 }));
    },
    async readOriginal(binding, id, byteLimit) {
      requireThat(isDeepStrictEqual(binding, setup), 'Graph request binding changed');
      const approved = setup.originals.find(file => file.id === id);
      requireThat(approved && Number.isSafeInteger(byteLimit) && byteLimit <= maxBytes, 'Unknown RAW original');
      await checkedFolder(setup.raw.id);
      const item = await metadata(id);
      if (item.id !== approved.id || item.name !== approved.name || item.parentReference?.id !== setup.raw.id ||
          item.parentReference.driveId !== setup.destination.drive || item.size !== approved.size || item.eTag !== approved.etag)
        throw new RawSourceValidationError('RAW file identity or parent changed');
      const bytes = await download(item, Math.min(byteLimit, maxBytes));
      if (digest(bytes) !== approved.sha256) throw new RawSourceValidationError('RAW content hash changed');
      return bytes;
    },
    async readyNames(binding) {
      requireThat(isDeepStrictEqual(binding, setup), 'Graph request binding changed');
      return (await list(setup.ready.id)).map(item => item.name);
    },
    async readReady(binding, name) {
      requireThat(isDeepStrictEqual(binding, setup), 'Graph request binding changed');
      return readReady(name);
    },
    async createReadyFile(binding, name, bytes, assertOwner) {
      if (typeof assertOwner !== 'function') throw new DefinitiveReadyCreateError('Active producer session assertion required');
      requireThat(isDeepStrictEqual(binding, setup), 'Graph request binding changed');
      requireThat(readyNames.has(name) &&
        bytes.length > 0 && bytes.length <= maxBytes,
        'Invalid READY artifact');
      try {
        await checkedFolder(setup.ready.id);
        if (await readReady(name) !== null) throw new DefinitiveReadyCreateError('READY artifact already exists');
      } catch (error) {
        if (error instanceof DefinitiveReadyCreateError) throw error;
        throw new DefinitiveReadyCreateError('Graph READY admission failed before upload');
      }
      // Session creation sends no artifact bytes. Failure at this stage cannot
      // establish a successful content commit, even if another file appears.
      let uploadUrl: string;
      try {
        await authorizeMutation(assertOwner);
        const response = await supplied.graph(itemPath(setup, setup.ready.id) + ':/' + segment(name) + ':/createUploadSession', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }),
        });
        if (!response.ok) throw new Error();
        const session = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await boundedBody(response, 256 * 1024))) as { uploadUrl?: string };
        uploadUrl = transferUrl(session.uploadUrl, transport.transferOrigins);
      } catch {
        throw new DefinitiveReadyCreateError('Graph create-only session did not authorize an upload');
      }
      try { await checkedFolder(setup.ready.id); }
      catch { throw new DefinitiveReadyCreateError('Graph READY folder changed before upload'); }
      try { await authorizeMutation(assertOwner); }
      catch { throw new DefinitiveReadyCreateError('Active producer session rejected content upload'); }
      let failure: Error | undefined;
      let upload: Response | undefined;
      try {
        upload = await supplied.transfer(uploadUrl, {
          method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` },
          body: Uint8Array.from(bytes),
        });
      } catch {
        failure = new Error('Graph transfer outcome is uncertain');
      }
      if (upload && upload.status !== 200 && upload.status !== 201) {
        const message = `Graph create-only upload failed with HTTP ${upload.status}`;
        if (upload.status !== 408 && upload.status < 500) throw new DefinitiveReadyCreateError(message);
        failure = new Error(message);
      }
      const readback = await readReady(name);
      if (readback && digest(readback) === digest(bytes)) return;
      if (failure) throw failure;
      throw new Error('Graph READY create could not be confirmed');
    },
  };
}
