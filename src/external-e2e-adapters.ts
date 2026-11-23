import { createHash } from 'node:crypto';
import type { LocalPackageStore } from './local-article-journey';

export const stagingOrigin = 'http://localhost:10059';
export const stagingEndpoint = stagingOrigin + '/wp-json/mcp/novamira';
export const sharePoint = {
  site: 'carpediemmedia96.sharepoint.com,5c8793d3-d568-422d-84f4-9e7c0704cb50,8361b3fa-81f5-4f7b-a08d-0d0a8c122886',
  drive: 'b!05OHXGjVLUKE9J58BwTLUPqzYYP1gXtPoI0NCowSKIbKPBlPDqqGRZ4JUvTckPVx',
  root: '01LCOY4GQIU4P5TVWLJBHZHEWSXGF6MAVP',
  lanes: {
    '00-raw-unedited': '01LCOY4GTO33QYZ7DAHNEICRY6Z6MS5IP5',
    '01-ready-for-wp': '01LCOY4GU7HSALSLDVXBGIRSV6Y4OTUUAL',
    '02-drafts-created': '01LCOY4GXV7MUVIT7RZ5AJ3OAPW6H2ZJ66',
  },
} as const;

export function assertStagingTarget(origin: string, endpoint: string, category: number) {
  if (origin !== stagingOrigin || endpoint !== stagingEndpoint || !Number.isSafeInteger(category) || category <= 1)
    throw new Error('Invalid staging origin, Novamira endpoint or test category');
}

export const teamsChannel = {
  teamId: 'f4ec4b7b-36b3-45b7-9551-52e438941c44',
  channelId: '19:52ec819092d0485f88c5036d3f81dd41@thread.tacv2',
} as const;

export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
type Lane = keyof typeof sharePoint.lanes;
type Item = {
  id: string;
  eTag: string;
  name: string;
  size?: number;
  folder?: object;
  file?: object;
  parentReference?: { id: string; driveId: string };
};

export interface ExistingArchiveMove {
  id: string;
  eTag: string;
  parentId: string;
}

export interface StagedOriginal {
  id: string;
  name: string;
  parentId: string;
  size: number;
  sha256: string;
  uploadETag: string;
}

const graph = 'https://graph.microsoft.com/v1.0';
const maxBytes = 3 * 1024 * 1024;
const itemPath = (id: string) => '/items/' + encodeURIComponent(id);
const segment = (name: string) => encodeURIComponent(name);

export class GraphPackageStore implements LocalPackageStore {
  private readonly base = graph + '/drives/' + segment(sharePoint.drive);
  private readonly companySlug: 'synthetic' | 'company-1' | 'company-2';

  constructor(private readonly jobId: string, private readonly token: string, private readonly request = fetch,
    private readonly options: {
      interruptAfterMove?: boolean;
      companyFolderCreated?: (id: string, parentId: string) => Promise<void>;
      companySlug?: 'company-1' | 'company-2';
    } = {}) {
    if (!/^e2e-[a-z0-9-]{3,60}$/.test(jobId)) throw new Error('Invalid synthetic job name');
    if ((jobId === 'e2e-20261123-company-1' || jobId === 'e2e-20261123-company-2') &&
        options.companySlug === undefined) throw new Error('Reserved pilot job requires an explicit company binding');
    if (options.companySlug !== undefined) {
      const expectedJob = options.companySlug === 'company-1' ? 'e2e-20261123-company-1' :
        options.companySlug === 'company-2' ? 'e2e-20261123-company-2' : undefined;
      if (!expectedJob || jobId !== expectedJob) throw new Error('Invalid company and synthetic job binding');
      this.companySlug = options.companySlug;
    } else this.companySlug = 'synthetic';
  }

  private lane(path: string): Lane {
    const [lane, company, job, extra] = path.split('/');
    if (!Object.hasOwn(sharePoint.lanes, lane) || company !== this.companySlug || job !== this.jobId || extra !== undefined)
      throw new Error('Path is outside the bound package');
    return lane as Lane;
  }

  private async send(path: string, init: RequestInit = {}) {
    return this.request(this.base + path, {
      ...init, redirect: 'error', headers: { Authorization: 'Bearer ' + this.token, ...init.headers },
    });
  }

  private async metadata(response: Response, operation: string): Promise<Item> {
    if (!response.ok) throw new Error('Graph ' + operation + ' failed with HTTP ' + response.status);
    return response.json();
  }

  private check(item: Item, name: string, parent: string, kind: 'folder' | 'file') {
    if (!item.id || !item.eTag || !item[kind] || item.name !== name || item.parentReference?.id !== parent ||
        item.parentReference.driveId !== sharePoint.drive) throw new Error('Unexpected Graph ' + kind + ' identity');
    return item;
  }

  async preflight() {
    const response = await this.request(graph + '/sites/' + segment(sharePoint.site) + '/drive',
      { redirect: 'error', headers: { Authorization: 'Bearer ' + this.token } });
    if (!response.ok || (await response.json<{ id: string }>()).id !== sharePoint.drive) throw new Error('Graph site/drive binding mismatch');
    const root = await this.metadata(await this.send('/root:/automated-workflow/promosie-artikels'), 'workflow root read');
    if (root.id !== sharePoint.root || root.name !== 'promosie-artikels' || !root.folder ||
        root.parentReference?.driveId !== sharePoint.drive) throw new Error('Graph workflow root binding mismatch');
    for (const [name, id] of Object.entries(sharePoint.lanes)) {
      const item = await this.metadata(await this.send(itemPath(id)), 'lane read');
      if (item.id !== id || !item.folder || item.name !== name || item.parentReference?.id !== sharePoint.root ||
          item.parentReference.driveId !== sharePoint.drive) throw new Error('Graph lane binding mismatch');
    }
  }

  private async child(parent: string, name: string, kind: 'folder' | 'file') {
    const response = await this.send(itemPath(parent) + ':/' + segment(name));
    if (response.status === 404) return null;
    return this.check(await this.metadata(response, 'item lookup'), name, parent, kind);
  }

  private async folder(parent: string, name: string, create: boolean) {
    const found = await this.child(parent, name, 'folder');
    if (found || !create) return found;
    const response = await this.send(itemPath(parent) + '/children', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
    });
    if (response.status === 409 && name === this.companySlug) return this.child(parent, name, 'folder');
    const created = this.check(await this.metadata(response, 'folder creation'), name, parent, 'folder');
    if (name === this.companySlug) await this.options.companyFolderCreated?.(created.id, parent);
    return created;
  }

  private async package(path: string, create = false) {
    const lane = this.lane(path);
    const company = await this.folder(sharePoint.lanes[lane], this.companySlug, create);
    return company && this.folder(company.id, this.jobId, create);
  }

  private validateName(name: string) {
    if (!name || /[\\/:*?"<>|#%\x00-\x1f]/.test(name) || /^\.{1,2}$/.test(name))
      throw new Error('Invalid synthetic filename');
  }

  private async bytes(item: Item) {
    if (!Number.isSafeInteger(item.size) || item.size! <= 0 || item.size! > maxBytes)
      throw new Error('Graph file size outside verified limit');
    // Fetch pre-authorized Graph downloads without forwarding the Graph bearer.
    const metadata = await this.metadata(await this.send(itemPath(item.id)), 'download metadata') as
      Item & { '@microsoft.graph.downloadUrl'?: string };
    const url = this.transferUrl(metadata['@microsoft.graph.downloadUrl']);
    if (metadata.eTag !== item.eTag) throw new Error('Graph file changed before download');
    const result = await this.request(url, { redirect: 'error' });
    if (!result.ok) throw new Error('Graph download failed with HTTP ' + result.status);
    const bytes = new Uint8Array(await result.arrayBuffer());
    if (bytes.length !== item.size) throw new Error('Graph file size changed during download');
    const current = await this.metadata(await this.send(itemPath(item.id)), 'download read-back');
    if (current.eTag !== item.eTag) throw new Error('Graph file changed during download');
    return bytes;
  }

  private transferUrl(value?: string, upload = false) {
    const url = new URL(value ?? '');
    const sharePointHost = /^([a-z0-9-]+\.)+sharepoint\.com$/i.test(url.hostname);
    const uploadHost = upload && /^[a-z0-9-]+\.up\.1drv\.com$/i.test(url.hostname);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || (!sharePointHost && !uploadHost))
      throw new Error('Unapproved Graph transfer origin');
    return url;
  }

  async readOriginal(path: string, name: string) {
    this.validateName(name);
    const folder = await this.package(path);
    const item = folder && await this.child(folder.id, name, 'file');
    if (!item) throw new Error('Synthetic file missing');
    return { id: item.id, etag: item.eTag, name, bytes: await this.bytes(item) };
  }

  async read(path: string, name: string) {
    return (await this.readOriginal(path, name)).bytes;
  }

  private async upload(folderId: string, name: string, bytes: Uint8Array) {
    const response = await this.send(itemPath(folderId) + ':/' + segment(name) + ':/createUploadSession', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      // The URL supplies the filename. SharePoint rejects a redundant item.name for this request.
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }),
    });
    if (!response.ok) throw new Error('Graph upload session failed with HTTP ' + response.status);
    const uploadUrl = this.transferUrl((await response.json<{ uploadUrl: string }>()).uploadUrl, true);
    const uploaded = await this.request(uploadUrl, {
      method: 'PUT', redirect: 'error', headers: { 'Content-Range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length },
      body: Uint8Array.from(bytes),
    });
    if (uploaded.status !== 200 && uploaded.status !== 201)
      throw new Error('Graph upload did not confirm new file: HTTP ' + uploaded.status);
    return this.check(await uploaded.json(), name, folderId, 'file');
  }

  private async write(path: string, name: string, bytes: Uint8Array, create: boolean, requireNew = false) {
    this.validateName(name);
    if (!bytes.length || bytes.length > maxBytes) throw new Error('File exceeds staged upload limit');
    if (this.lane(path) === '02-drafts-created') throw new Error('Cannot write files to archived package');
    const folder = await this.package(path, create);
    if (!folder) throw new Error('Synthetic folder missing');
    const existing = await this.child(folder.id, name, 'file');
    if (requireNew && existing) throw new Error('Fresh original already exists');
    const uploaded = existing ?? await this.upload(folder.id, name, bytes);
    if (!requireNew) {
      const saved = await this.read(path, name);
      if (sha256(saved) !== sha256(bytes)) throw new Error('Synthetic upload read-back hash mismatch');
    }
    return { id: uploaded.id, name, parentId: folder.id, size: bytes.length, sha256: sha256(bytes), uploadETag: uploaded.eTag };
  }

  stageOriginal(path: string, name: string, bytes: Uint8Array, requireNew = false) {
    if (this.lane(path) !== '00-raw-unedited') throw new Error('Original staging requires the raw lane');
    return this.write(path, name, bytes, true, requireNew);
  }

  // Only initial stabilization uses this observer. Every observation proves the
  // upload identity and bytes, even if SharePoint changes a tag mid-download.
  async observeFreshOriginal(original: StagedOriginal) {
    const verifyMetadata = (item: Item | null) => {
      if (!item || item.id !== original.id || item.name !== original.name || !item.file ||
          item.parentReference?.id !== original.parentId || item.parentReference.driveId !== sharePoint.drive)
        throw new Error('Original identity or parent changed before checkpoint');
      if (item.size !== original.size) throw new Error('Original size changed before checkpoint');
      if (typeof item.eTag !== 'string' || !item.eTag) throw new Error('Original eTag is missing before checkpoint');
      return item.eTag;
    };
    const readById = () => this.send(itemPath(original.id))
      .then(response => this.metadata(response, 'original stabilization metadata')) as
      Promise<Item & { '@microsoft.graph.downloadUrl'?: string }>;
    const byPath = await this.child(original.parentId, original.name, 'file');
    const pathETag = verifyMetadata(byPath);
    const before = await readById();
    const beforeETag = verifyMetadata(before);
    const response = await this.request(this.transferUrl(before['@microsoft.graph.downloadUrl']), { redirect: 'error' });
    if (!response.ok) throw new Error('Graph stabilization download failed with HTTP ' + response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== original.size) throw new Error('Original size changed before checkpoint');
    if (sha256(bytes) !== original.sha256) throw new Error('Original read-back hash mismatch before checkpoint');
    const afterETag = verifyMetadata(await readById());
    const pathAfterETag = verifyMetadata(await this.child(original.parentId, original.name, 'file'));
    return { bytes, eTags: [pathETag, beforeETag, afterETag, pathAfterETag] };
  }

  async put(path: string, name: string, bytes: Uint8Array) {
    if (this.lane(path) === '00-raw-unedited') {
      if (sha256(await this.read(path, name)) !== sha256(bytes)) throw new Error('Staged original changed: ' + name);
      return;
    }
    await this.write(path, name, bytes, true);
  }

  async putInExistingFolder(path: string, name: string, bytes: Uint8Array) {
    await this.write(path, name, bytes, false);
  }

  async fileNames(path: string) {
    const folder = await this.package(path);
    if (!folder) throw new Error('Synthetic package missing');
    const response = await this.send(itemPath(folder.id) + '/children?$top=100');
    if (!response.ok) throw new Error('Graph package inventory failed');
    const page = await response.json() as { value?: Item[]; '@odata.nextLink'?: string };
    if (!Array.isArray(page.value) || page['@odata.nextLink']) throw new Error('Incomplete package inventory');
    return page.value.map(item => this.check(item, item.name, folder.id, 'file').name);
  }

  async packageId(path: string) {
    return (await this.package(path))?.id ?? null;
  }

  async location(ready: string, archive: string) {
    if (this.lane(ready) !== '01-ready-for-wp' || this.lane(archive) !== '02-drafts-created')
      throw new Error('Invalid archive lane pair');
    const [source, destination] = await Promise.all([this.package(ready), this.package(archive)]);
    if (Boolean(source) === Boolean(destination)) throw new Error('Prepared package location is ambiguous');
    return source ? 'ready' as const : 'archived' as const;
  }

  async existingArchiveParentId() {
    const parent = await this.folder(sharePoint.lanes['02-drafts-created'], this.companySlug, false);
    if (!parent) throw new Error('Approved archive company folder is missing');
    return parent.id;
  }

  async guardExistingArchiveMove(ready: string, archive: string, id: string): Promise<ExistingArchiveMove> {
    if (await this.location(ready, archive) !== 'ready') throw new Error('Prepared folder is no longer in READY');
    const source = await this.package(ready);
    if (source?.id !== id) throw new Error('Existing prepared folder did not verify');
    return { id, eTag: source.eTag, parentId: await this.existingArchiveParentId() };
  }

  async move(ready: string, archive: string, expected?: ExistingArchiveMove) {
    if (await this.location(ready, archive) === 'archived') {
      if (expected && await this.packageId(archive) !== expected.id) throw new Error('Unexpected archived folder identity');
      return;
    }
    const source = await this.package(ready);
    if (!source) throw new Error('Prepared folder disappeared before move');
    if (expected && (source.id !== expected.id || source.eTag !== expected.eTag))
      throw new Error('Prepared folder identity changed before move');
    const parent = await this.folder(sharePoint.lanes['02-drafts-created'], this.companySlug, !expected);
    if (!parent || expected && parent.id !== expected.parentId || await this.child(parent.id, this.jobId, 'folder')) throw new Error('Archive destination collision');
    const response = await this.send(itemPath(source.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': source.eTag },
      body: JSON.stringify({ parentReference: { id: parent.id } }),
    });
    const moved = this.check(await this.metadata(response, 'prepared folder move'), this.jobId, parent.id, 'folder');
    if (moved.id !== source.id || (await this.package(archive))?.id !== source.id || await this.package(ready))
      throw new Error('Archive move did not verify');
    if (this.options.interruptAfterMove) throw new Error('Synthetic interruption after verified archive move');
  }
}
