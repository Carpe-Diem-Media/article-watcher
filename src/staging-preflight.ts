import { matchesReviewedReadyPin } from './reviewed-ready';
/** Read-only, injected entry point for the two-company staging pilot. */
import { isDeepStrictEqual } from 'node:util';
import { preparedArticleKey } from './article-pipeline';
import { parseAdvertorial } from './article-content';
import { evaluatePublication } from './editorial-preparation';
import { sha256, sharePoint, stagingEndpoint, stagingOrigin } from './external-e2e-adapters';
import { findStagingDraft, preflightWordPress } from './external-e2e-wordpress';
import { LocalArticleJourney, manifestApproval, matchesReleaseActor, type MachineReleaseProvenance } from './local-article-journey';
import { validateImage } from './pipeline-utils';
import type { ClientConfig, Env } from './index';
import type { ProducerCheckpoint, ReadySetup } from './trusted-ready';
import type { PackageRoute } from './routing/route-package';

const graphOrigin = 'https://graph.microsoft.com';
const maxPages = 20;
const maxFileBytes = 4 * 1024 * 1024;
const maxLoopbackObservationAgeMs = 30_000;
const wallClock = Date.now;
const loopbackPort = Number(new URL(stagingOrigin).port);
const sha = /^[a-f0-9]{64}$/;
const lanes = ['00-raw-unedited', '01-ready-for-wp', '02-drafts-created'] as const;
type Lane = typeof lanes[number];
export type Item = {
  id: string; name: string; eTag: string; size?: number; folder?: object; file?: object;
  parentReference?: { id: string; driveId: string };
};
type Artifact = { id: string; name: string; etag: string; size: number; sha256: string };
type Target = {
  setup: ReadySetup;
  companyFolders: Record<Lane, string>;
  downloadOrigins: string[];
  artifacts: Artifact[];
  manifestDigest: string;
  rowDigest: string;
  ctaDigest: string;
};
type ReadyRow = { job_key: string; state: string; intake_digest: string; manifest: string; manifest_digest: string; evidence: string };
type Listener = { processId: number; processStart: string; owner: string; namespace: string };
type LoopbackApproval = {
  origin: string; endpoint: string; sourceSha: string; evidenceDigest: string;
  validFrom: number; expiresAt: number; listener: Listener;
};
type Authority = { operator: string; decision: string; digest: string; loopback?: LoopbackApproval };
type LoopbackEvidence = {
  origin: string; endpoint: string; evidenceDigest: string; observedAt: number; expiresAt: number;
  sockets: (Listener & { address: string; port: number })[];
  operatorNamespace: string; resolvedAddresses: string[];
  externallyAccessible: boolean; stagingOnly: boolean; database: string; uploads: string;
};
type LoopbackDependencies = {
  /** Attest the executing checkout independently of the approval. */
  sourceSha: string;
  /** Authenticate the complete exception and its exact bytes binding, including the owner and operator. */
  authenticate(bytes: string, authority: Authority): Promise<boolean>;
  /** Verify the approved evidence record and independently observe the current local socket and backend. No WP credentials. */
  verifyIsolation(approval: LoopbackApproval): Promise<LoopbackEvidence | null>;
  /** Supply the approved staging credential only after both admission checks. */
  client(target: ReadySetup['destination']): Promise<ClientConfig>;
};
type Dependencies = {
  /** Independently authenticate the exact approval, editor/operator grants, scanner exclusion and D1 allocation. */
  verifyAuthority(bytes: string, authority: Authority): Promise<boolean>;
  /** Bind trusted token claims, using the read credential for this tenant only. */
  graph(target: ReadySetup['destination'], purpose: 'files' | 'teams'): Promise<{
    tenant: string;
    request: typeof fetch;
  }>;
  /** The injected read credential must be scoped to the exact target and current permissions. */
  wordpress(target: ReadySetup['destination'], key: string, digest: string): Promise<{
    origin: string; endpoint: string; category: number; database: string; uploads: string;
    draftOnly: boolean; acf: boolean; permitted: boolean; draft: number | null;
  }>;
  loopback?: LoopbackDependencies;
  databaseId: string;
  readyRow(key: string): Promise<ReadyRow | null>;
  producer(key: string): Promise<ProducerCheckpoint | null>;
};

export class StagingPreflightError extends Error {
  constructor(readonly code: string, readonly status?: number) { super(code); }
}
function check(value: unknown, code: string): asserts value {
  if (!value) throw new StagingPreflightError(code);
}
const unavailable = async (): Promise<never> => { throw new StagingPreflightError('WRITES_DISABLED'); };
const segment = encodeURIComponent;

/** The existing local WordPress attestation is confined to its exact, approved loopback endpoint. */
export async function readLoopbackWordPress(client: ClientConfig, key: string, digest: string,
  verifyBackend?: (evidence: { database: string; uploads: string }) => void) {
  check(client.wp_site_url === stagingOrigin && client.novamira_mcp_url === stagingEndpoint &&
    Number.isSafeInteger(client.default_category_id) && client.default_category_id > 1, 'WP_LOOPBACK_TARGET_MISMATCH');
  client = { ...client, request_redirect: 'error' };
  const evidence = await preflightWordPress(client);
  verifyBackend?.(evidence);
  return { ...evidence, origin: client.wp_site_url, endpoint: client.novamira_mcp_url,
    category: client.default_category_id, draftOnly: true, acf: true, permitted: true,
    draft: await findStagingDraft(client, key, digest) };
}

async function admitLoopback(bytes: string, authority: Authority, deps: LoopbackDependencies | undefined,
  targets: readonly ReadySetup['destination'][]) {
  const approval = authority.loopback;
  check(approval && deps, 'OWNER_WP_HTTPS_BINDING_DECISION_REQUIRED');
  const { listener } = approval;
  const active = (at = wallClock()) => Number.isFinite(approval.validFrom) && Number.isFinite(approval.expiresAt) &&
    approval.validFrom <= at && at < approval.expiresAt;
  check(approval.origin === stagingOrigin && approval.endpoint === stagingEndpoint &&
    /^[a-f0-9]{40}$/.test(approval.sourceSha) && approval.sourceSha === deps.sourceSha &&
    sha.test(approval.evidenceDigest) && listener && Number.isSafeInteger(listener.processId) &&
    listener.processId > 0 && listener.processStart && listener.owner && listener.namespace && active() &&
    await deps.authenticate(bytes, structuredClone(authority)) === true && active(),
  'WP_LOOPBACK_AUTHORITY_REQUIRED');

  const evidence = structuredClone(await deps.verifyIsolation(structuredClone(approval)));
  const fresh = () => {
    const at = wallClock();
    return evidence && evidence.evidenceDigest === approval.evidenceDigest &&
      evidence.origin === stagingOrigin && evidence.endpoint === stagingEndpoint &&
      Number.isFinite(evidence.observedAt) && Number.isFinite(evidence.expiresAt) &&
      approval.validFrom <= evidence.observedAt && evidence.observedAt <= at &&
      at - evidence.observedAt < maxLoopbackObservationAgeMs && at < evidence.expiresAt && active(at);
  };
  check(fresh() && evidence, 'WP_LOOPBACK_ISOLATION_UNVERIFIED');
  check(Array.isArray(evidence.resolvedAddresses), 'WP_LOOPBACK_EXPOSURE_UNSAFE');
  const resolutions = new Set(evidence.resolvedAddresses);
  check(resolutions.size > 0 &&
    [...resolutions].every(address => address === '127.0.0.1' || address === '::1') &&
    Array.isArray(evidence.sockets) && evidence.sockets.length === resolutions.size &&
    Array.from(evidence.sockets).every(socket => socket && resolutions.has(socket.address)) &&
    new Set(evidence.sockets.map(socket => socket.address)).size === resolutions.size &&
    evidence.externallyAccessible === false, 'WP_LOOPBACK_EXPOSURE_UNSAFE');
  check(evidence.operatorNamespace === listener.namespace && evidence.sockets.every(({ address, port, ...identity }) =>
    port === loopbackPort && isDeepStrictEqual(identity, listener)), 'WP_LOOPBACK_LISTENER_MISMATCH');

  check(evidence.stagingOnly === true && targets.every(target =>
    evidence.database === target.databaseFingerprint && evidence.uploads === target.uploadsFingerprint),
  'WP_LOOPBACK_BACKEND_MISMATCH');

  return async (target: ReadySetup['destination'], key: string, digest: string) => {
    const credentialTarget = structuredClone(target);
    check(fresh(), 'WP_LOOPBACK_ISOLATION_UNVERIFIED');
    const client = await deps.client(credentialTarget);
    check(fresh(), 'WP_LOOPBACK_ISOLATION_UNVERIFIED');
    check(client.wp_site_url === target.wpOrigin && client.novamira_mcp_url === target.wpEndpoint &&
      client.default_category_id === target.category && client.wp_auth_header,
    'WP_LOOPBACK_TARGET_MISMATCH');
    const verified = await readLoopbackWordPress(client, key, digest, wordpress => {
      check(fresh(), 'WP_LOOPBACK_ISOLATION_UNVERIFIED');
      check(wordpress.database === target.databaseFingerprint && wordpress.uploads === target.uploadsFingerprint,
        'WP_DESTINATION_MISMATCH');
    });
    check(fresh(), 'WP_LOOPBACK_ISOLATION_UNVERIFIED');
    return verified;
  };
}

function canonicalGraphPath(path: string): string | undefined {
  try {
    const segments = path.slice(1).split('/').map(segment => decodeURIComponent(segment));
    if (segments.some(segment => !segment || segment === '.' || segment === '..' ||
      /[\\/%\x00-\x20\x7f]/.test(segment))) return undefined;
    return '/' + segments.map(encodeURIComponent).join('/');
  } catch {
    return undefined;
  }
}

export class GraphRead {
  constructor(private readonly request: typeof fetch) {}

  private async get(url: string, redirect: 'error' | 'manual' = 'error') {
    const response = await this.request(url, { method: 'GET', redirect, signal: AbortSignal.timeout(15000) });
    if (response.status === 401 || response.status === 403) throw new StagingPreflightError('GRAPH_READ_PERMISSION_MISSING', response.status);
    return response;
  }

  async object<T>(path: string): Promise<T> {
    const response = await this.get(graphOrigin + path);
    if (!response.ok) throw new StagingPreflightError('GRAPH_METADATA_UNAVAILABLE', response.status);
    return response.json() as Promise<T>;
  }

  async list<T extends { id: string }>(path: string): Promise<T[]> {
    let next: string | undefined = graphOrigin + path;
    const collection = canonicalGraphPath(path);
    check(collection, 'GRAPH_PAGINATION_INCOMPLETE');
    const visited = new Set<string>();
    const items = new Map<string, T>();
    while (next) {
      let url: URL;
      try { url = new URL(next); } catch { throw new StagingPreflightError('GRAPH_PAGINATION_INCOMPLETE'); }
      // Inspect the raw path because URL parsing removes dot segments before exposing pathname.
      const queryIndex = next.indexOf('?');
      const rawPath = next.slice(graphOrigin.length, queryIndex < 0 ? undefined : queryIndex);
      const pageKey = collection + url.search;
      check(url.origin === graphOrigin && next.startsWith(graphOrigin + '/') &&
        !next.includes('#') && !/[\x00-\x20\x7f]/.test(next) &&
        canonicalGraphPath(rawPath) === collection &&
        visited.size < maxPages && !visited.has(pageKey), 'GRAPH_PAGINATION_INCOMPLETE');
      visited.add(pageKey);
      const response = await this.get(next);
      if (!response.ok) throw new StagingPreflightError('GRAPH_PAGE_UNAVAILABLE', response.status);
      const page = await response.json() as { value: T[]; '@odata.nextLink'?: string };
      check(Array.isArray(page.value) && page.value.length <= 500, 'GRAPH_PAGINATION_INCOMPLETE');
      for (const item of page.value) {
        check(item?.id && !items.has(item.id), 'GRAPH_DUPLICATE_ITEM');
        items.set(item.id, item);
      }
      next = page['@odata.nextLink'];
      check(next === undefined || (typeof next === 'string' && next.length > 0), 'GRAPH_PAGINATION_INCOMPLETE');
    }
    return [...items.values()];
  }

  async bytes(path: string, size: number, origins: string[], download: typeof fetch) {
    let response = await this.get(graphOrigin + path, 'manual');
    if (response.status === 302) {
      const url = new URL(response.headers.get('location') ?? 'about:blank');
      check(url.protocol === 'https:' && origins.includes(url.origin) && !url.username &&
        !url.password && !url.hash, 'GRAPH_DOWNLOAD_ORIGIN_UNAPPROVED');
      await response.body?.cancel();
      // The signed URL is already scoped. Never forward the Graph credential.
      response = await download(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000) });
    }
    check(response.ok && response.body, 'GRAPH_CONTENT_UNAVAILABLE');
    const reader = response.body.getReader();
    const bytes = new Uint8Array(size);
    let offset = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        check(offset + value.length <= size, 'GRAPH_CONTENT_SIZE_MISMATCH');
        bytes.set(value, offset);
        offset += value.length;
      }
    } finally {
      await reader.cancel();
    }
    check(offset === size, 'GRAPH_CONTENT_SIZE_MISMATCH');
    return bytes;
  }
}

export type RoutedGraphNamespace = {
  layout: 'company-first-v1'; rootId: string; companyId: string;
  lanes: Record<Lane, string>; downloadOrigins: string[];
};
type RoutedFolderRevision = { id: string; parent: string; name: string; etag: string };
export type RoutedReadyInventory = {
  rawFolder: RoutedFolderRevision;
  folder: RoutedFolderRevision;
  artifacts: (Artifact & { parent: string })[];
};

/** Read and validate one signed routed package using injected GET transports only. */
export async function verifyRoutedGraph(setup: ReadySetup, namespace: RoutedGraphNamespace,
  inventory: RoutedReadyInventory | null, transport: { tenant: string; request: typeof fetch; download: typeof fetch }, mode: 'full' | 'metadata' | 'hierarchy' = 'full',
  preparedDigests?: ReadonlyMap<string, string>, expectedRawETag?: string) {
  const { destination, raw, ready, originals, company, job } = structuredClone(setup);
  const d = destination;
  const origins = [...namespace.downloadOrigins];
  check(setup.admissionMode === 'route-aware-v2' && transport.tenant === d.tenant &&
    namespace.layout === 'company-first-v1' && namespace.rootId && namespace.companyId &&
    lanes.every(lane => typeof namespace.lanes[lane] === 'string' && namespace.lanes[lane].length > 0) &&
    origins.every(origin => origin.startsWith('https://') && new URL(origin).origin === origin), 'ROUTED_GRAPH_BINDING_INVALID');
  const bindsFolder = (observed: RoutedFolderRevision, expected: typeof ready) =>
    observed.id === expected.id && observed.parent === expected.parent && observed.name === job &&
    typeof observed.etag === 'string' && observed.etag.trim();
  check(!inventory || (bindsFolder(inventory.rawFolder, raw) && bindsFolder(inventory.folder, ready) &&
    inventory.artifacts.every(file => file.parent === ready.id)), 'GRAPH_READY_INVENTORY_BINDING_INVALID');
  check(originals.every(file => file.parent === raw.id), 'RAW_PARENT_MAPPING_MISMATCH');

  const reader = new GraphRead(transport.request);
  const drive = '/v1.0/drives/' + segment(d.drive);
  const itemPath = (id: string) => drive + '/items/' + segment(id);
  const read = (id: string) => reader.object<Item>(itemPath(id));
  async function children(id: string) {
    const items = await reader.list<Item>(itemPath(id) + '/children');
    check(items.every(item => typeof item.id === 'string' && item.id.trim() &&
      typeof item.name === 'string' && item.name.trim() &&
      item.parentReference?.id === id && item.parentReference.driveId === d.drive), 'GRAPH_FOLDER_IDENTITY_MISMATCH');
    return items;
  }
  const exactFolder = (item: Item, id: string, name: string, parent: string) => item.id === id && item.name === name &&
    item.eTag && item.parentReference?.id === parent && item.parentReference.driveId === d.drive && item.folder && !item.file;

  async function uniqueFolder(items: Item[], id: string, name: string, parent: string) {
    const matches = items.filter(item => item.id === id || item.name?.toLowerCase() === name.toLowerCase());
    check(matches.length === 1 && matches[0].id === id, 'GRAPH_FOLDER_MISSING_OR_COLLISION');
    const observed = await read(id);
    check(exactFolder(matches[0], id, name, parent) && exactFolder(observed, id, name, parent) &&
      observed.eTag === matches[0].eTag, 'GRAPH_FOLDER_IDENTITY_MISMATCH');
    return observed;
  }

  const parents = [raw.parent, ready.parent, d.archiveParent];
  const jobs = [raw, ready];
  async function checkHierarchy() {
    const observedDrive = await reader.object<{ id: string }>('/v1.0/sites/' + segment(d.site) + '/drive');
    check(observedDrive.id === d.drive, 'GRAPH_SITE_DRIVE_MISMATCH');
    const root = await reader.object<Item>(drive + '/root:/automated-workflow/promosie-artikels');
    check(root.id === namespace.rootId && root.name === 'promosie-artikels' && root.eTag &&
      root.folder && !root.file && root.parentReference?.driveId === d.drive, 'GRAPH_ROOT_MISMATCH');
    const rootChildren = await children(root.id);
    const companyFolder = await uniqueFolder(rootChildren, namespace.companyId, company, root.id);
    const companyStages = await children(companyFolder.id);
    const jobFolders: Item[] = [];
    for (const [index, lane] of lanes.entries()) {
      const stageId = namespace.lanes[lane];
      const stage = await uniqueFolder(companyStages, stageId, lane, companyFolder.id);
      check(stageId === parents[index], 'GRAPH_COMPANY_PARENT_MISMATCH');
      const siblings = await children(stage.id);
      const expected = jobs[index];
      if (expected) jobFolders.push(await uniqueFolder(siblings, expected.id, job, expected.parent));
      else check(siblings.every(item => item.id !== ready.id && item.id !== raw.id && item.name.toLowerCase() !== job.toLowerCase()),
        'GRAPH_FOLDER_MISSING_OR_COLLISION');
    }
    return jobFolders;
  }

  const [rawFolder, readyFolder] = await checkHierarchy();
  check(expectedRawETag === undefined || rawFolder.eTag === expectedRawETag, 'GRAPH_FOLDER_REVISION_CHANGED');
  if (mode === 'hierarchy') return { originals: new Map<string, Uint8Array>(), prepared: new Map<string, Uint8Array>() };
  check(!inventory || (rawFolder.eTag === inventory.rawFolder.etag && readyFolder.eTag === inventory.folder.etag),
    'GRAPH_READY_FOLDER_STALE');
  const exactFile = (item: Item, approved: Artifact, parent: string) => item.id === approved.id &&
    item.name === approved.name && item.eTag === approved.etag && item.size === approved.size && item.file && !item.folder &&
    item.parentReference?.id === parent && item.parentReference.driveId === d.drive;

  async function load(parent: string, approved: Artifact[]) {
    const verify = async () => {
      const observed = await children(parent);
      check(observed.length === approved.length && approved.every(file => observed.some(item => exactFile(item, file, parent))),
        'GRAPH_INVENTORY_MISMATCH');
    };
    const payload = new Map<string, Uint8Array>();
    await verify();
    if (mode === 'metadata') return payload;
    for (const file of approved) {
      check(exactFile(await read(file.id), file, parent), 'GRAPH_FILE_IDENTITY_STALE');
      const bytes = await reader.bytes(itemPath(file.id) + '/content', file.size, origins, transport.download);
      check(sha256(bytes) === file.sha256, 'GRAPH_FILE_DIGEST_MISMATCH');
      check(exactFile(await read(file.id), file, parent), 'GRAPH_FILE_IDENTITY_STALE');
      payload.set(file.name, bytes);
    }
    await verify();
    return payload;
  }

  if (preparedDigests) {
    check(!inventory && mode === 'full', 'GRAPH_READY_INVENTORY_BINDING_INVALID');
    const files = await children(ready.id);
    check(files.length === preparedDigests.size, 'GRAPH_INVENTORY_MISMATCH');
    const artifacts = files.map(file => {
      const digest = preparedDigests.get(file.name);
      check(digest && typeof file.eTag === 'string' && file.eTag && typeof file.size === 'number' &&
        Number.isSafeInteger(file.size) && file.size > 0 && file.file && !file.folder, 'GRAPH_INVENTORY_MISMATCH');
      return { id: file.id, name: file.name, etag: file.eTag, size: file.size, sha256: digest, parent: ready.id };
    });
    check(new Set(artifacts.map(file => file.name)).size === artifacts.length, 'GRAPH_INVENTORY_MISMATCH');
    inventory = {
      rawFolder: { ...raw, name: job, etag: rawFolder.eTag! },
      folder: { ...ready, name: job, etag: readyFolder.eTag! },
      artifacts,
    };
  }
  const originalBytes = await load(raw.id, originals);
  const preparedBytes = await load(ready.id, inventory?.artifacts ?? []);
  const [rawAfter, readyAfter] = await checkHierarchy();
  check(rawFolder.eTag === rawAfter.eTag && readyFolder.eTag === readyAfter.eTag, 'GRAPH_FOLDER_REVISION_CHANGED');
  return { originals: originalBytes, prepared: preparedBytes, ...(preparedDigests && { inventory }) };
}

function approvedEntries(bytes: string, authority: Authority, databaseId: string): Target[] {
  check(sha.test(authority.digest) && sha256(bytes) === authority.digest &&
    authority.decision && authority.operator, 'APPROVAL_DIGEST_MISMATCH');
  const entries: Target[] = JSON.parse(bytes);
  check(Array.isArray(entries) && entries.length === 2, 'EXACTLY_TWO_TARGETS_REQUIRED');
  const companies = new Set<string>();
  const identities = new Set<string>();
  const categories = new Set<string>();
  for (const { setup, companyFolders, artifacts, downloadOrigins, manifestDigest, rowDigest, ctaDigest } of entries) {
    preparedArticleKey(setup.company, setup.job);
    check(setup.company !== 'synthetic' && !companies.has(setup.company) && setup.databaseId === databaseId &&
      databaseId && setup.operator && setup.editor && setup.decision && /^[a-f0-9]{40}$/.test(setup.sourceSha) &&
      Number.isFinite(setup.evaluatedAt), 'TARGET_MAPPING_MISSING_OR_CONFLICTING');
    companies.add(setup.company);
    const d = setup.destination;
    check(d.site === sharePoint.site && d.drive === sharePoint.drive && d.tenant && d.team && d.channel &&
      d.mode === 'workflows-webhook', 'GRAPH_OR_TEAMS_MAPPING_MISMATCH');
    const origin = new URL(d.wpOrigin);
    const endpoint = new URL(d.wpEndpoint);
    check(origin.origin === d.wpOrigin && endpoint.origin === origin.origin &&
      !endpoint.username && !endpoint.password && !endpoint.hash && !endpoint.search &&
      Number.isSafeInteger(d.category) && d.category > 1 &&
      [d.databaseFingerprint, d.uploadsFingerprint, manifestDigest, rowDigest, ctaDigest].every(value => sha.test(value)),
    'WP_OR_READY_MAPPING_INVALID');
    check(origin.protocol === 'https:' || (d.wpOrigin === stagingOrigin && d.wpEndpoint === stagingEndpoint),
      'WP_HTTPS_REQUIRED');
    for (const category of [d.wpOrigin, d.databaseFingerprint].map(scope => scope + '/' + d.category)) {
      check(!categories.has(category), 'WP_CATEGORY_COLLISION');
      categories.add(category);
    }
    check(setup.raw.parent === companyFolders[lanes[0]] && setup.ready.parent === companyFolders[lanes[1]] &&
      d.archiveParent === companyFolders[lanes[2]], 'COMPANY_PARENT_MAPPING_MISMATCH');
    for (const id of [...lanes.map(lane => companyFolders[lane]), setup.raw.id, setup.ready.id,
      ...setup.originals.map(file => file.id), ...artifacts.map(file => file.id)]) {
      check(id && !identities.has(id), 'GRAPH_IDENTITY_COLLISION');
      identities.add(id);
    }
    check(setup.originals.length > 0 && setup.originals.length <= 16 && artifacts.length >= 4 && artifacts.length <= 5,
      'FILE_MAPPING_INCOMPLETE');
    for (const files of [setup.originals, artifacts]) {
      const names = new Set<string>();
      for (const file of files) {
        check(file.name && !/[\\/\x00-\x1f]/.test(file.name) && !names.has(file.name.toLowerCase()) &&
          file.etag && sha.test(file.sha256) && Number.isSafeInteger(file.size) &&
          file.size > 0 && file.size <= maxFileBytes, 'FILE_MAPPING_INVALID');
        names.add(file.name.toLowerCase());
      }
    }
    check(downloadOrigins.every(origin => new URL(origin).origin === origin && origin.startsWith('https://')),
      'GRAPH_DOWNLOAD_ORIGIN_UNAPPROVED');
  }
  return entries;
}

async function verifyGraph(target: Target, deps: Dependencies, download: typeof fetch) {
  const { setup, companyFolders, artifacts } = target;
  const d = setup.destination;
  const binding = await deps.graph(structuredClone(d), 'files');
  check(binding.tenant === d.tenant, 'GRAPH_TENANT_MISMATCH');
  const graph = new GraphRead(binding.request);
  const drive = '/v1.0/drives/' + segment(d.drive);
  const itemPath = (id: string) => drive + '/items/' + segment(id);
  const read = (id: string) => graph.object<Item>(itemPath(id));
  const children = (id: string) => graph.list<Item>(itemPath(id) + '/children');
  const exact = (item: Item, id: string, name: string, parent: string, kind: 'folder' | 'file') =>
    item.id === id && item.name === name && item.eTag && item.parentReference?.id === parent &&
    item.parentReference.driveId === d.drive && item[kind] && !item[kind === 'folder' ? 'file' : 'folder'];
  async function folder(id: string, name: string, parent: string) {
    const item = await read(id);
    check(exact(item, id, name, parent, 'folder'), 'GRAPH_FOLDER_IDENTITY_MISMATCH');
    return item;
  }
  async function unique(parent: string, name: string, id?: string) {
    const matches = (await children(parent)).filter(item => item.name?.toLowerCase() === name.toLowerCase() || item.id === id);
    check(id ? matches.length === 1 && exact(matches[0], id, name, parent, 'folder') : matches.length === 0,
      'GRAPH_FOLDER_MISSING_OR_COLLISION');
  }
  const observedDrive = await graph.object<{ id: string }>('/v1.0/sites/' + segment(d.site) + '/drive');
  check(observedDrive.id === d.drive, 'GRAPH_SITE_DRIVE_MISMATCH');
  const root = await graph.object<Item>(drive + '/root:/automated-workflow/promosie-artikels');
  check(root.id === sharePoint.root && root.name === 'promosie-artikels' && root.folder && root.eTag &&
    root.parentReference?.driveId === d.drive, 'GRAPH_ROOT_MISMATCH');
  for (const lane of lanes) {
    await folder(sharePoint.lanes[lane], lane, root.id);
    await unique(sharePoint.lanes[lane], setup.company, companyFolders[lane]);
    await folder(companyFolders[lane], setup.company, sharePoint.lanes[lane]);
  }
  await unique(setup.raw.parent, setup.job, setup.raw.id);
  await unique(setup.ready.parent, setup.job, setup.ready.id);
  await unique(d.archiveParent, setup.job);
  const raw = await folder(setup.raw.id, setup.job, setup.raw.parent);
  const ready = await folder(setup.ready.id, setup.job, setup.ready.parent);
  async function inventory(parent: string, approved: Artifact[]) {
    const items = await children(parent);
    check(items.length === approved.length, 'GRAPH_INVENTORY_MISMATCH');
    const payload = new Map<string, Uint8Array>();
    const matches = (item: Item, file: Artifact) =>
      exact(item, file.id, file.name, parent, 'file') && item.eTag === file.etag && item.size === file.size;
    for (const file of approved) {
      check(items.some(item => matches(item, file)) && matches(await read(file.id), file), 'GRAPH_FILE_IDENTITY_STALE');
      const bytes = await graph.bytes(itemPath(file.id) + '/content', file.size, target.downloadOrigins, download);
      check(sha256(bytes) === file.sha256, 'GRAPH_FILE_DIGEST_MISMATCH');
      check(matches(await read(file.id), file), 'GRAPH_FILE_IDENTITY_STALE');
      payload.set(file.name, bytes);
    }
    const final = await children(parent);
    check(final.length === approved.length && approved.every(file => final.some(item => matches(item, file))),
      'GRAPH_INVENTORY_CHANGED');
    return payload;
  }
  check(setup.originals.every(file => file.parent === raw.id), 'RAW_PARENT_MAPPING_MISMATCH');
  const originals = await inventory(raw.id, setup.originals);
  const prepared = await inventory(ready.id, artifacts);
  check(raw.eTag === (await folder(raw.id, setup.job, raw.parentReference!.id)).eTag &&
    ready.eTag === (await folder(ready.id, setup.job, ready.parentReference!.id)).eTag, 'GRAPH_FOLDER_REVISION_CHANGED');
  await unique(d.archiveParent, setup.job);
  return { originals, prepared, folders: [raw, ready].map(item =>
    ({ id: item.id, parent: item.parentReference!.id, revision: /^[a-z0-9{},"._-]{1,160}$/i.test(item.eTag) ? item.eTag : sha256(item.eTag) })) };
}

async function approvedReady(target: Pick<Target, 'setup' | 'manifestDigest' | 'rowDigest'>, key: string, deps: Pick<Dependencies, 'readyRow' | 'producer'>, provenance?: MachineReleaseProvenance) {
  const { setup, manifestDigest, rowDigest } = target;
  const [row, journal] = await Promise.all([deps.readyRow(key), deps.producer(key)]);
  check(row && journal && row.state === 'ready', 'NOT_PREPARED');
  check(row.job_key === key && row.manifest_digest === manifestDigest && sha256(row.manifest) === manifestDigest &&
    sha256(JSON.stringify({ job_key: row.job_key, intake_digest: row.intake_digest, state: row.state,
      manifest: row.manifest, manifest_digest: row.manifest_digest, evidence: row.evidence })) === rowDigest && journal.key === key &&
    journal.setupDigest === sha256(JSON.stringify(setup)) && journal.manifest === row.manifest &&
    journal.intakeDigest === row.intake_digest && journal.decision.action === 'approve' &&
    matchesReleaseActor(journal.decision, setup.editor, provenance) && journal.decision.reason.trim() &&
    row.evidence === JSON.stringify({ decision: journal.decision, manifestDigest }), 'READY_PROVENANCE_MISMATCH');
  return { row, journal };
}

async function verifyReady(target: Pick<Target, 'setup' | 'ctaDigest'>, approved: Awaited<ReturnType<typeof approvedReady>>,
  snap: Pick<Awaited<ReturnType<typeof verifyGraph>>, 'originals' | 'prepared'>, route?: PackageRoute) {
  const { setup } = target;
  const { row, journal } = approved;
  const d = setup.destination;
  const journey = new LocalArticleJourney({} as Env, {
    company_slug: setup.company, company_name: setup.company, wp_site_url: d.wpOrigin, novamira_mcp_url: d.wpEndpoint,
    default_category_id: d.category, wp_auth_header: '', style_notes: null,
  }, setup.job, {
    location: async () => 'ready', put: unavailable, putInExistingFolder: unavailable, move: unavailable,
    async read(path, name) {
      const bytes = (path.startsWith(lanes[0] + '/') ? snap.originals : snap.prepared).get(name);
      check(bytes, 'READY_FILE_MISSING');
      return bytes;
    },
  }, { graphToken: unavailable, extract: unavailable, format: unavailable, createDraft: unavailable,
    attachImage: unavailable, writePromotion: unavailable, notify: unavailable },
  { findDraft: unavailable, verifyDraft: unavailable, authorize: unavailable, schedule: unavailable,
    observe: unavailable, verifyPublished: unavailable }, setup.inputs, route && { route });
  const { manifest, article, image } = await journey.verifyReleasedPackage('ready', row);
  const decision = journal.decision;
  check(JSON.stringify(manifest) === row.manifest &&
    isDeepStrictEqual(manifest.approval, manifestApproval(decision)) &&
        matchesReviewedReadyPin(setup, decision.reviewedEditorial) &&
    decision.binding.companyId === setup.company && decision.binding.jobId === setup.job &&
    decision.binding.revision === setup.editorialRevision && decision.binding.reportHash === manifest.report.sha256 &&
    isDeepStrictEqual(manifest.originals, setup.originals.map(({ id, name, etag, sha256 }) => ({ id, name, etag, sha256 }))) &&
    manifest.publication.requested === (setup.plannedPublishAt ?? null) &&
    manifest.publication.exception === evaluatePublication(setup.plannedPublishAt, setup.evaluatedAt).exception,
  'READY_EDITORIAL_APPROVAL_MISMATCH');
  check(article.name === setup.job + '.txt' && manifest.report.name === 'preparation.json' &&
    snap.prepared.size === (image ? 5 : 4), 'READY_INVENTORY_MISMATCH');
  if (image) {
    check(image.name.startsWith(setup.job + '.featured.') && 'sourceId' in manifest.featured &&
      'sourceId' in setup.featured && manifest.featured.sourceId === setup.featured.sourceId, 'READY_MEDIA_MISMATCH');
    validateImage(image.bytes, image.name);
  } else {
    check('waiver' in setup.featured && setup.featured.waiver.trim() && isDeepStrictEqual(setup.featured, manifest.featured),
      'READY_MEDIA_MISMATCH');
  }
  const promo = parseAdvertorial(article.text).promotion;
  check(promo.kind === 'structured' && (promo.value.image !== 'featured' || image), 'READY_CTA_INVALID');
  const { heading, body, url, buttonLabel, image: policy, closingText } = promo.value;
  check(sha256(JSON.stringify([heading, body, url, buttonLabel, policy, closingText])) === target.ctaDigest, 'READY_CTA_MISMATCH');
  return { manifest, article };
}

/** The common routed preflight also independently authenticates this journal and its route pin. */
export async function verifyRoutedReadyPackage(setup: ReadySetup,
  evidence: Pick<Target, 'manifestDigest' | 'rowDigest' | 'ctaDigest'>,
  row: ReadyRow, journal: ProducerCheckpoint, route: PackageRoute,
  snapshot: Pick<Awaited<ReturnType<typeof verifyGraph>>, 'originals' | 'prepared'>,
  provenance?: MachineReleaseProvenance) {
  const target = { setup, ...evidence };
  const approved = await approvedReady(target, preparedArticleKey(setup.company, setup.job),
    { readyRow: async () => row, producer: async () => journal }, provenance);
  return verifyReady(target, approved, snapshot, route);
}

/** A SELECT-only reader for an already-open isolated pilot database. */
export function readStagingReadyRow(db: D1Database, key: string) {
  return db.prepare(`SELECT job_key, intake_digest, state, manifest, manifest_digest, evidence
    FROM local_article_journeys WHERE job_key = ?`).bind(key).first<ReadyRow>();
}

type Finding = { guard: string; code: string; httpStatus?: number };
export async function preflightStagingPair(bytes: string, input: Authority, deps: Dependencies, download = fetch) {
  const authority = structuredClone(input);
  const result = { status: 'BLOCKED' as 'BLOCKED' | 'PASS', writes: 'WRITES_DISABLED' as const,
    approvalDigest: sha256(bytes), issues: [] as Finding[],
    companies: [] as { key: string; producerSourceSha: string; folders: Awaited<ReturnType<typeof verifyGraph>>['folders']; issues: Finding[] }[] };
  async function inspect<T>(issues: Finding[], guard: string, run: () => Promise<T>) {
    try { return await run(); }
    catch (error) {
      issues.push(error instanceof StagingPreflightError ? { guard, code: error.code, httpStatus: error.status }
        : { guard, code: guard + '_EVIDENCE_UNAVAILABLE' });
      return undefined;
    }
  }
  const targets = await inspect(result.issues, 'AUTHORITY', async () => {
    const entries = approvedEntries(bytes, authority, deps.databaseId);
    check(await deps.verifyAuthority(bytes, structuredClone(authority)), 'OWNER_APPROVAL_REQUIRED');
    return entries;
  });
  if (!targets) return result;
  const localDestinations = targets.map(({ setup }) => setup.destination).filter(target => target.wpOrigin === stagingOrigin);
  // Share the admission decision across both jobs so conflicting local targets cannot admit one credential.
  const loopbackRead = localDestinations.length
    ? inspect(result.issues, 'WORDPRESS', () => admitLoopback(bytes, authority, deps.loopback, localDestinations))
    : undefined;
  result.companies = await Promise.all(targets.map(async target => {
    const { setup, manifestDigest } = target;
    const key = preparedArticleKey(setup.company, setup.job);
    const issues: Finding[] = [];
    const d = setup.destination;
    const [snapshot, approved] = await Promise.all([
      inspect(issues, 'GRAPH', () => verifyGraph(target, deps, download)),
      inspect(issues, 'READY', () => approvedReady(target, key, deps)),
      inspect(issues, 'WORDPRESS', async () => {
        const read = d.wpOrigin === stagingOrigin ? await loopbackRead : deps.wordpress;
        if (!read) return;
        const wp = await read(structuredClone(d), key, manifestDigest);
        check(wp.origin === d.wpOrigin && wp.endpoint === d.wpEndpoint && wp.category === d.category &&
          wp.database === d.databaseFingerprint && wp.uploads === d.uploadsFingerprint, 'WP_DESTINATION_MISMATCH');
        check(wp.permitted === true, 'WP_READ_PERMISSION_MISSING');
        check(wp.draftOnly === true, 'WP_DRAFT_ONLY_UNCONFIRMED');
        check(wp.acf === true, 'WP_ACF_SCHEMA_MISMATCH');
        check(wp.draft === null, 'WP_EXISTING_DRAFT_REQUIRES_RECONCILIATION');
      }),
      inspect(issues, 'TEAMS', async () => {
        const binding = await deps.graph(structuredClone(d), 'teams');
        check(binding.tenant === d.tenant, 'TEAMS_TENANT_MISMATCH');
        const graph = new GraphRead(binding.request);
        const channel = '/v1.0/teams/' + segment(d.team) + '/channels/' + segment(d.channel);
        const observed = await graph.object<{ id: string }>(channel);
        check(observed.id === d.channel, 'TEAMS_CHANNEL_MISMATCH');
        const messages = await graph.list<{ id: string; channelIdentity?: { teamId: string; channelId: string } }>(channel + '/messages');
        check(messages.every(item => item.channelIdentity?.teamId === d.team &&
          item.channelIdentity.channelId === d.channel), 'TEAMS_MESSAGE_SCOPE_MISMATCH');
      }),
    ]);
    if (snapshot && approved) await inspect(issues, 'READY', () => verifyReady(target, approved, snapshot));
    if (!snapshot) issues.push({ guard: 'READY', code: 'READY_GRAPH_PREREQUISITE_UNVERIFIED' });
    return { key, producerSourceSha: setup.sourceSha, folders: snapshot?.folders ?? [], issues: issues.sort((a, b) => a.guard.localeCompare(b.guard) || a.code.localeCompare(b.code)) };
  }));
  if (!result.issues.length && result.companies.every(company => !company.issues.length)) result.status = 'PASS';
  return result;
}
