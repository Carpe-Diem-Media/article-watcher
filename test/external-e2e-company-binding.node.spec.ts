import { expect, it, vi } from 'vitest';
import { GraphPackageStore, sharePoint } from '../src/external-e2e-adapters';

const lanes = ['00-raw-unedited', '01-ready-for-wp', '02-drafts-created'] as const;

function storeFixture(jobId: string, companySlug: 'company-1' | 'company-2', ids: Record<string, string>) {
  const request = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = url.pathname.split('/items/')[1];
    for (const lane of lanes) {
      const companyId = ids[lane];
      if (path === `${sharePoint.lanes[lane]}:/${companySlug}`)
        return Response.json({ id: companyId, name: companySlug, folder: {}, eTag: 'company',
          parentReference: { id: sharePoint.lanes[lane], driveId: sharePoint.drive } });
      if (path === `${companyId}:/${jobId}`)
        return Response.json({ id: `${lane}-job`, name: jobId, folder: {}, eTag: 'job',
          parentReference: { id: companyId, driveId: sharePoint.drive } });
    }
    throw new Error(`Unexpected path ${path}`);
  });
  const store = new GraphPackageStore(jobId, 'fixture-token', request, { companySlug });
  return { store, request };
}

it('keeps the synthetic package path as the default', async () => {
  const request = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname.split('/items/')[1];
    if (path === `${sharePoint.lanes['01-ready-for-wp']}:/synthetic`)
      return Response.json({ id: 'legacy-company', name: 'synthetic', folder: {}, eTag: 'company',
        parentReference: { id: sharePoint.lanes['01-ready-for-wp'], driveId: sharePoint.drive } });
    if (path === 'legacy-company:/e2e-123')
      return Response.json({ id: 'legacy-job', name: 'e2e-123', folder: {}, eTag: 'job',
        parentReference: { id: 'legacy-company', driveId: sharePoint.drive } });
    throw new Error(`Unexpected path ${path}`);
  });
  const store = new GraphPackageStore('e2e-123', 'fixture-token', request);
  expect(await store.packageId('01-ready-for-wp/synthetic/e2e-123')).toBe('legacy-job');
  expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname)).toContain(
    `/v1.0/drives/${encodeURIComponent(sharePoint.drive)}/items/${sharePoint.lanes['01-ready-for-wp']}:/synthetic`);
});

it.each(['e2e-20261123-company-1', 'e2e-20261123-company-2'])(
  'rejects reserved job %s without an explicit company before I/O', jobId => {
    const request = vi.fn();
    expect(() => new GraphPackageStore(jobId, 'fixture-token', request)).toThrow();
    expect(request).not.toHaveBeenCalled();
  });

it.each([
  ['company-1', 'e2e-20261123-company-2'],
  ['company-2', 'e2e-20261123-company-1'],
  ['other', 'e2e-20261123-company-1'],
] as const)('rejects invalid binding %s/%s before I/O', (companySlug, jobId) => {
  const request = vi.fn();
  // Exercise the runtime boundary with a value outside the TypeScript allowlist.
  // @ts-expect-error Intentional invalid company input.
  expect(() => new GraphPackageStore(jobId, 'fixture-token', request, { companySlug })).toThrow();
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ['company-1', 'e2e-20261123-company-1'],
  ['company-2', 'e2e-20261123-company-2'],
] as const)('uses %s for package and archive folder lookup', async (companySlug, jobId) => {
  const ids = {
    '00-raw-unedited': `${companySlug}-raw`,
    '01-ready-for-wp': `${companySlug}-ready`,
    '02-drafts-created': `${companySlug}-archive`,
  };
  const { store, request } = storeFixture(jobId, companySlug, ids);
  const ready = `01-ready-for-wp/${companySlug}/${jobId}`;
  const archive = `02-drafts-created/${companySlug}/${jobId}`;
  expect(await store.packageId(ready)).toBe('01-ready-for-wp-job');
  expect(await store.existingArchiveParentId()).toBe(ids['02-drafts-created']);
  expect(await store.packageId(archive)).toBe('02-drafts-created-job');
  expect(request.mock.calls.some(([input]) => String(input).includes(companySlug))).toBe(true);
  expect(request.mock.calls.some(([input]) => String(input).includes('/synthetic'))).toBe(false);
});

it('rejects a cross-company package path before I/O', async () => {
  const request = vi.fn();
  const store = new GraphPackageStore('e2e-20261123-company-1', 'fixture-token', request,
    { companySlug: 'company-1' });
  await expect(store.packageId('01-ready-for-wp/company-2/e2e-20261123-company-1')).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it.each(['company-1', 'company-2'] as const)('moves the same folder and replays without mutation for %s', async companySlug => {
  const job = `e2e-20261123-${companySlug}`;
  let archived = false;
  let collision = true;
  let patches = 0;
  const item = (id: string, name: string, parent: string) => ({ id, name, eTag: 'revision', folder: {},
    parentReference: { id: parent, driveId: sharePoint.drive } });
  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.split('/items/')[1];
    for (const lane of lanes) {
      if (path === `${sharePoint.lanes[lane]}:/${companySlug}`)
        return Response.json(item(`${companySlug}-${lane}`, companySlug, sharePoint.lanes[lane]));
    }
    const readyParent = `${companySlug}-01-ready-for-wp`;
    const archiveParent = `${companySlug}-02-drafts-created`;
    if (path === `${readyParent}:/${job}`)
      return archived ? new Response(null, { status: 404 }) : Response.json(item('prepared-id', job, readyParent));
    if (path === `${archiveParent}:/${job}`)
      return archived || collision ? Response.json(item(archived ? 'prepared-id' : 'collision-id', job, archiveParent)) :
        new Response(null, { status: 404 });
    if (path === 'prepared-id' && init?.method === 'PATCH') {
      expect(new Headers(init.headers).get('If-Match')).toBe('revision');
      expect(JSON.parse(String(init.body))).toEqual({ parentReference: { id: archiveParent } });
      patches++;
      archived = true;
      return Response.json(item('prepared-id', job, archiveParent));
    }
    throw new Error('Unexpected mocked Graph request');
  });
  const store = new GraphPackageStore(job, 'fixture-token', request, { companySlug });
  const ready = `01-ready-for-wp/${companySlug}/${job}`;
  const archive = `02-drafts-created/${companySlug}/${job}`;
  const expected = { id: 'prepared-id', eTag: 'revision', parentId: `${companySlug}-02-drafts-created` };
  await expect(store.move(ready, archive, expected)).rejects.toThrow('ambiguous');
  expect(patches).toBe(0);
  collision = false;
  await expect(store.move(ready, archive, { ...expected, id: 'replacement' })).rejects.toThrow('identity changed');
  await expect(store.move(ready, archive, { ...expected, eTag: 'stale' })).rejects.toThrow('identity changed');
  await expect(store.move(ready, archive, { ...expected, parentId: 'other-company' })).rejects.toThrow('collision');
  expect(patches).toBe(0);
  await store.move(ready, archive, expected);
  expect(patches).toBe(1);
  await store.move(ready, archive, expected);
  expect(patches).toBe(1);
  await expect(store.move(ready, archive, { ...expected, id: 'replacement' })).rejects.toThrow('identity');
  expect(patches).toBe(1);
});
