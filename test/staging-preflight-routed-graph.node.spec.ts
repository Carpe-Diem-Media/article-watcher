import { expect, it } from 'vitest';
import { verifyRoutedGraph, type RoutedGraphNamespace } from '../src/staging-preflight';
import { sharePoint } from '../src/external-e2e-adapters';
import type { ReadySetup } from '../src/trusted-ready';

const json = (value: unknown) => Response.json(value);

function fixture(change?: (items: Map<string, any>, children: Map<string, any[]>) => void) {
  const job = 'e2e-routed-test';
  const ids = { rawCompany: 'co-raw', readyCompany: 'co-ready', archiveCompany: 'co-archive', raw: 'raw-job', ready: 'ready-job' };
  const setup = {
    admissionMode: 'route-aware-v2', company: 'Example Co', job,
    raw: { id: ids.raw, parent: ids.rawCompany }, ready: { id: ids.ready, parent: ids.readyCompany }, originals: [],
    destination: { tenant: 'tenant', site: 'site', drive: 'drive', archiveParent: ids.archiveCompany },
  } as unknown as ReadySetup;
  const namespace: RoutedGraphNamespace = { rootId: sharePoint.root, lanes: { ...sharePoint.lanes }, downloadOrigins: ['https://files.example'] };
  const items = new Map<string, any>();
  const children = new Map<string, any[]>();
  const folder = (id: string, name: string, parent: string) => {
    items.set(id, { id, name, eTag: 'r1', folder: {}, parentReference: { id: parent, driveId: 'drive' } });
    children.set(id, []);
  };
  items.set(sharePoint.root, { id: sharePoint.root, name: 'promosie-artikels', eTag: 'root-r1', folder: {}, parentReference: { driveId: 'drive' } });
  children.set(sharePoint.root, []);
  for (const [lane, laneId] of Object.entries(sharePoint.lanes)) {
    folder(laneId, lane, sharePoint.root);
    children.get(sharePoint.root)!.push(items.get(laneId));
  }
  for (const [lane, companyId] of [[sharePoint.lanes['00-raw-unedited'], ids.rawCompany],
    [sharePoint.lanes['01-ready-for-wp'], ids.readyCompany], [sharePoint.lanes['02-drafts-created'], ids.archiveCompany]]) {
    folder(companyId, 'Example Co', lane);
    children.get(lane)!.push(items.get(companyId));
  }
  folder(ids.raw, job, ids.rawCompany);
  folder(ids.ready, job, ids.readyCompany);
  children.get(ids.rawCompany)!.push(items.get(ids.raw));
  children.get(ids.readyCompany)!.push(items.get(ids.ready));
  change?.(items, children);
  const request: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/sites/site/drive')) return json({ id: 'drive' });
    if (url.pathname.endsWith('/root:/automated-workflow/promosie-artikels')) return json(items.get(sharePoint.root));
    if (url.pathname.endsWith('/children')) return json({ value: children.get(decodeURIComponent(url.pathname.split('/').at(-2)!)) ?? [] });
    const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
    const value = items.get(id);
    if (!value) return Response.json({}, { status: 404 });
    return json(value);
  };
  return { setup, namespace, transport: { tenant: 'tenant', request, download: async () => { throw new Error('Unexpected transfer'); } } };
}

it('verifies a correctly bound empty READY package', async () => {
  const f = fixture();
  await expect(verifyRoutedGraph(f.setup, f.namespace, null, f.transport)).resolves.toEqual({
    originals: new Map(), prepared: new Map(),
  });
});

it.each(['wrong-parent', 'foreign-parent'])('rejects a folder with a %s binding', async mode => {
  const rawId = 'raw-job';
  const readyParent = 'co-ready';
  const f = fixture(items => {
    items.get(rawId).parentReference.id = mode === 'wrong-parent' ? 'other' : readyParent;
  });
  await expect(verifyRoutedGraph(f.setup, f.namespace, null, f.transport)).rejects.toThrow('GRAPH_FOLDER_IDENTITY_MISMATCH');
});

it('rejects a case alias sibling for a company folder', async () => {
  const f = fixture((_items, children) => children.get(sharePoint.lanes['00-raw-unedited'])!.push({
    id: 'alias', name: 'example co', folder: {}, parentReference: { id: sharePoint.lanes['00-raw-unedited'], driveId: 'drive' },
  }));
  await expect(verifyRoutedGraph(f.setup, f.namespace, null, f.transport)).rejects.toThrow('GRAPH_FOLDER_MISSING_OR_COLLISION');
});

it('rejects pagination that escapes the requested collection', async () => {
  const f = fixture();
  const request: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/children')) return json({ value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/drives/foreign/items/x/children' });
    return f.transport.request(input);
  };
  await expect(verifyRoutedGraph(f.setup, f.namespace, null, { ...f.transport, request })).rejects.toThrow('GRAPH_PAGINATION_INCOMPLETE');
});

it('rejects a transport bound to another tenant before reading Graph', async () => {
  const f = fixture();
  await expect(verifyRoutedGraph(f.setup, f.namespace, null, { ...f.transport, tenant: 'other-tenant' }))
    .rejects.toThrow('ROUTED_GRAPH_BINDING_INVALID');
});

it('rejects an occupied READY folder', async () => {
  const f = fixture((_items, children) => children.get('ready-job')!.push({
    id: 'unexpected', name: 'unexpected.txt', file: {}, eTag: 'r1', size: 1,
    parentReference: { id: 'ready-job', driveId: 'drive' },
  }));
  await expect(verifyRoutedGraph(f.setup, f.namespace, null, f.transport)).rejects.toThrow('GRAPH_INVENTORY_MISMATCH');
});
