import { isClientInstructions } from './editorial-source-revision';
export { isClientInstructions } from './editorial-source-revision';
import { preparedArticleKey, validJobSegment } from './article-pipeline';
import { canonicalJson, sha256 } from './routing/canonical';
import { isSupportedArticleFile } from './pipeline-utils';
import { GraphRead, type Item } from './staging-preflight';
import type { ReadySetup } from './trusted-ready';

export class StandingGrantDenied extends Error {
  constructor() { super('STANDING_GRANT_DENIED'); }
}

export interface DiscoveryCompany {
  company: string;
  companyId: string;
  rawParentId: string;
}

export interface RoutedDiscoverySource {
  tenant: string;
  request: typeof fetch;
  /** Additional reviewed lanes from the private binding. These confer no job authority. */
  companies?: readonly DiscoveryCompany[];
}

type Entry = { id: string; name: string; parent: string; drive: string; etag: string };
type Original = Entry & { size: number };
export type DiscoveredJob = {
  company: string;
  job: string;
  key: string;
  state: 'discovered';
  folder: Entry;
  originals: Original[];
  inventoryRevision: string;
  mediaSelection: 'waiver_required' | 'selection_required' | 'ambiguous';
};



const rawLane = '00-raw-unedited';
const maxCompanies = 100;
const maxCandidates = 1000;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9!_-]{1,256}$/.test(id);
const validTag = (tag: unknown): tag is string => typeof tag === 'string' && tag.length <= 1024 &&
  !!tag.trim() && !/[\x00-\x1f\x7f]/.test(tag);

export class DiscoveryNamespaceError extends Error {
  constructor() { super('DISCOVERY_NAMESPACE_MISMATCH'); }
}

function requireNamespace(value: unknown): asserts value {
  if (!value) throw new DiscoveryNamespaceError();
}

export function matchesDiscoveredSource(candidate: DiscoveredJob, setup: ReadySetup) {
  return candidate.folder.id === setup.raw.id && candidate.folder.parent === setup.raw.parent &&
    candidate.originals.length === setup.originals.length && setup.originals.every(expected =>
      candidate.originals.some(file => file.id === expected.id && file.name === expected.name &&
        file.parent === expected.parent && file.etag === expected.etag && file.size === expected.size));
}

export function bindDiscoveryCompanies(tenant: string, rootId: string, approved: readonly DiscoveryCompany[],
  source: RoutedDiscoverySource | undefined): DiscoveryCompany[] {
  requireNamespace(source && source.tenant === tenant && typeof source.request === 'function' && validId(rootId) &&
    (source.companies === undefined || Array.isArray(source.companies)));
  const companies = new Map<string, DiscoveryCompany>();
  for (const company of source.companies ?? []) {
    requireNamespace(company && typeof company.company === 'string' && validJobSegment(company.company) && !companies.has(company.company));
    companies.set(company.company, company);
  }
  for (const company of approved) {
    const configured = companies.get(company.company);
    requireNamespace(!configured || configured.companyId === company.companyId &&
      configured.rawParentId === company.rawParentId);
    companies.set(company.company, company);
  }
  requireNamespace(companies.size <= maxCompanies);
  const configuredIds = new Set([rootId]);
  for (const { companyId, rawParentId } of companies.values()) {
    requireNamespace(validId(companyId) && validId(rawParentId) && companyId !== rawParentId &&
      !configuredIds.has(companyId) && !configuredIds.has(rawParentId));
    configuredIds.add(companyId);
    configuredIds.add(rawParentId);
  }
  return structuredClone([...companies.values()]);
}

export function createRoutedNamespaceRead(target: Pick<ReadySetup['destination'], 'tenant' | 'site' | 'drive'>,
  rootId: string, graph: GraphRead) {
  const drive = '/v1.0/drives/' + encodeURIComponent(target.drive);
  const path = (id: string) => drive + '/items/' + encodeURIComponent(id);
  const children = (id: string, reader = graph) => reader.list<Item>(path(id) + '/children');
  const belongs = (item: Item, parent: string) =>
    item.parentReference?.id === parent && item.parentReference.driveId === target.drive;
  const isFolder = (item: Item) => item.folder && !item.file;
  const exact = (item: Item, id: string, name: string, parent: string) =>
    item.id === id && item.name === name && validTag(item.eTag) && belongs(item, parent) && isFolder(item);
  async function boundFolder(items: Item[], id: string, name: string, parent: string, reader: GraphRead) {
    const matches = items.filter(item => item.id === id || (typeof item.name === 'string' && item.name.toLowerCase() === name));
    requireNamespace(matches.length === 1 && exact(matches[0], id, name, parent));
    const observed = await reader.object<Item>(path(id));
    requireNamespace(exact(observed, id, name, parent) && observed.eTag === matches[0].eTag);
  }

  async function readRoot() {
    requireNamespace((await graph.object<{ id: string }>('/v1.0/sites/' + encodeURIComponent(target.site) + '/drive')).id === target.drive);
    const root = await graph.object<Item>(drive + '/root:/automated-workflow/promosie-artikels');
    requireNamespace(root.id === rootId && root.name === 'promosie-artikels' && isFolder(root) &&
      validTag(root.eTag) && root.parentReference?.driveId === target.drive);
    const rootChildren = await children(rootId);
    requireNamespace(rootChildren.every(item => belongs(item, rootId) && validId(item.id) && typeof item.name === 'string'));
    return rootChildren;
  }

  async function verifyCompany(rootChildren: Item[], { company, companyId, rawParentId }: DiscoveryCompany, reader = graph) {
    await boundFolder(rootChildren, companyId, company, rootId, reader);
    await boundFolder(await children(companyId, reader), rawParentId, rawLane, companyId, reader);
  }

  return { path, children, belongs, isFolder, exact, readRoot, verifyCompany };
}

export async function discoverRoutedJobs(target: Pick<ReadySetup['destination'], 'tenant' | 'site' | 'drive'>,
  rootId: string, configured: readonly DiscoveryCompany[], source: RoutedDiscoverySource,
  assertCompanyCurrent?: (company: string) => Promise<void>, mode?: 'editorial-proposal',
  selectedJob?: string | ((folders: readonly { id: string; name: string }[]) => Promise<string | null>),
  expectedWatchFiles?: readonly string[]) {
  requireNamespace(source.tenant === target.tenant);
  const companyNames = new Set(configured.map(item => item.company));
  const configuredIds = new Set([rootId, ...configured.flatMap(item => [item.companyId, item.rawParentId])]);
  const graph = new GraphRead(source.request);
  const { path, children, belongs, isFolder, exact, readRoot, verifyCompany } = createRoutedNamespaceRead(target, rootId, graph);
  const entry = (item: Item, parent: string): Entry => ({
    id: item.id, name: item.name, etag: item.eTag, parent, drive: target.drive,
  });
  const rootChildren = await readRoot();

  const unboundCompanies = rootChildren.filter(item => isFolder(item) && !companyNames.has(item.name.toLowerCase()))
    .map(item => entry(item, rootId));
  const candidates: DiscoveredJob[] = [];
  const observedIds = new Set<string>();
  const held = new Map<string, { company: string; job: string; key: string | null; folderIds: string[]; reason: string }>();
  for (const { company, companyId, rawParentId } of configured) {
    const reader = assertCompanyCurrent ? new GraphRead(async (input, init) => {
      await assertCompanyCurrent(company);
      return source.request(input, init);
    }) : graph;
    const start = candidates.length;
    try {
      await verifyCompany(rootChildren, { company, companyId, rawParentId }, reader);
      const listRaw = async () => {
        const items = await children(rawParentId, reader);
        const folders = items.filter(item => item.folder || !item.file);
        requireNamespace(candidates.length + held.size + folders.length <= maxCandidates);
        const counts = new Map<string, number>();
        for (const item of items) {
          const name = typeof item.name === 'string' ? item.name.toLowerCase() : '';
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
        if (typeof selectedJob !== 'function') return { folders, counts, selection: selectedJob };
        requireNamespace(configured.length === 1 && folders.every(item => validId(item.id) && !configuredIds.has(item.id) &&
          typeof item.name === 'string' && exact(item, item.id, item.name, rawParentId)));
        const selection = await selectedJob(folders.map(({ id, name }) => ({ id, name })));
        requireNamespace(selection === null || typeof selection === 'string' && validJobSegment(selection));
        return { folders, counts, selection };
      };
      const { folders, counts, selection } = await listRaw();
      if (selection === null) continue;
      for (const folder of folders) {
        const job = typeof folder.name === 'string' ? folder.name : '';
        const canonical = job.toLowerCase();
        if (selection !== undefined && canonical !== selection) continue;
        const key = validJobSegment(canonical) ? preparedArticleKey(company, canonical) : null;
        function hold(reason: string) {
          const identity = key ?? JSON.stringify([company, folder.id]);
          const prior = held.get(identity);
          if (prior) prior.folderIds.push(folder.id);
          else held.set(identity, { company, job, key, folderIds: [folder.id], reason });
        }
        if (!validJobSegment(job) || !validId(folder.id) || configuredIds.has(folder.id) ||
            counts.get(canonical) !== 1 || !exact(folder, folder.id, job, rawParentId)) {
          hold('DISCOVERY_JOB_FOLDER_INVALID');
          continue;
        }
        const files = await children(folder.id, reader);
        const current = await reader.object<Item>(path(folder.id));
        if (!exact(current, folder.id, job, rawParentId) || current.eTag !== folder.eTag) {
          hold('DISCOVERY_JOB_FOLDER_CHANGED');
          continue;
        }
        const isInstructions = (name: string) => mode === 'editorial-proposal' && isClientInstructions(name);
        const content = files.filter(file => typeof file.name !== 'string' || !isInstructions(file.name));
        const partialWatch = expectedWatchFiles && (files.length < expectedWatchFiles.length || files.some(file => file.size === 0)) &&
          files.length <= expectedWatchFiles.length && files.every(item => validId(item.id) && !configuredIds.has(item.id) &&
            item.id !== folder.id && item.file && !item.folder && belongs(item, folder.id) && validTag(item.eTag) &&
            typeof item.name === 'string' && expectedWatchFiles.includes(item.name) &&
            Number.isSafeInteger(item.size) && item.size! >= 0 && item.size! <= 4 * 1024 * 1024) &&
          new Set(files.map(item => item.name)).size === files.length;
        if (partialWatch) {
          hold('DISCOVERY_RAW_INVENTORY_PARTIAL');
          continue;
        }
        if (files.length < 1 || files.length > 16 || files.some(item => !validId(item.id) || configuredIds.has(item.id) ||
            !item.file || item.folder || !belongs(item, folder.id) || !validTag(item.eTag) ||
            typeof item.name !== 'string' || !item.name || /[\\/\x00-\x1f]/.test(item.name) ||
            !Number.isSafeInteger(item.size) || item.size! <= 0 || item.size! > 4 * 1024 * 1024) ||
            new Set(files.map(item => item.name.toLowerCase())).size !== files.length ||
            content.filter(item => isSupportedArticleFile(item.name)).length !== 1 ||
            content.some(item => !isSupportedArticleFile(item.name) && !/\.(jpe?g|png|webp)$/i.test(item.name))) {
          hold('DISCOVERY_RAW_INVENTORY_INVALID');
          continue;
        }
        const originals = files.map(item => ({ ...entry(item, folder.id), size: item.size! }))
          .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        for (const id of [folder.id, ...originals.map(file => file.id)]) {
          requireNamespace(!observedIds.has(id));
          observedIds.add(id);
        }
        const observed = { company, job, key: preparedArticleKey(company, job), folder: entry(folder, rawParentId), originals };
        const mediaSelection = content.length === 1 ? 'waiver_required' : content.length === 2 ? 'selection_required' : 'ambiguous';
        const inventoryRevision = await sha256(canonicalJson(observed));
        // Close arrival admission with a fresh parent listing after the selected inventory reads.
        if (typeof selectedJob === 'function' && !expectedWatchFiles) {
          const fresh = await listRaw();
          if (fresh.selection !== job || fresh.counts.get(canonical) !== 1 ||
              !fresh.folders.some(item => item.id === folder.id && item.name === job && item.eTag === folder.eTag))
            throw new Error('MACHINE_DRAFT_TEST_INVENTORY_CHANGED');
        }
        candidates.push({ ...observed, state: 'discovered', mediaSelection, inventoryRevision });
      }
    } catch (error) {
      if (!(error instanceof StandingGrantDenied)) throw error;
      candidates.length = start;
      const folder = rootChildren.find(item => item.id === companyId);
      if (folder) unboundCompanies.push(entry(folder, rootId));
    }
  }
  return { unboundCompanies, candidates, held: [...held.values()] };
}
