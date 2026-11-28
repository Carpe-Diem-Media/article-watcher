import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openApprovedSupervisedBinding } from '../scripts/supervised-operator.mjs';
import { ownerDigest, supervisedBatchMode, type SupervisedApproval } from '../src/supervised-approval';
import type { RoutedGraphNamespace } from '../src/staging-preflight';
import { createPinnedRouteFixture } from './support/pinned-route-fixture';

async function withApproval(
  overrides: Partial<Record<keyof RoutedGraphNamespace, unknown>>,
  verify: (open: () => Promise<unknown>, directory: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'supervised-namespace-'));
  try {
    const db = { prepare() { throw new Error('Approval fixture must not open D1'); } } as unknown as D1Database;
    const { setup, intake } = await createPinnedRouteFixture({ slot: 'first', db });
    const admitted = await intake.lookup(setup.company, setup.job);
    if (admitted.kind !== 'approved') throw new Error('Fixture intake was denied');
    const { binding } = admitted;
    const namespace: RoutedGraphNamespace = {
      layout: 'company-first-v1', rootId: binding.location.companyLane.parent, companyId: binding.location.companyLane.id,
      lanes: { '00-raw-unedited': setup.raw.parent, '01-ready-for-wp': setup.ready.parent,
        '02-drafts-created': setup.destination.archiveParent },
      downloadOrigins: ['https://fixture.sharepoint.com', 'https://fixture.up.1drv.com'],
    };
    const modulePath = join(directory, 'binding.mjs');
    const marker = join(directory, 'binding-open');
    const moduleBytes = `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, 'imported');
      export function openSupervisedBinding() { return 'synthetic binding'; }`;
    await writeFile(modulePath, moduleBytes, { mode: 0o600 });
    const record: SupervisedApproval = {
      mode: supervisedBatchMode, databaseId: setup.databaseId, sourceSha: setup.sourceSha, operator: setup.operator,
      bindingDigest: ownerDigest(moduleBytes),
      owner: { kind: 'direct', actor: 'fixture-owner', reference: 'fixture-approval', approvedAt: '2026-11-28T00:00:00Z' },
      policy: { commit: '4'.repeat(40), path: 'policy.yaml', sourceDigest: '5'.repeat(64), digest: '6'.repeat(64),
        revision: 'fixture-revision', site: binding.destination },
      jobs: [{ setup, intake: binding, namespace: { ...namespace, ...overrides } as RoutedGraphNamespace }],
      teams: { credentialReference: 'fixture-teams', webhookSha256: '7'.repeat(64) },
    };
    const path = join(directory, 'approval.json');
    const bytes = JSON.stringify(record);
    await writeFile(path, bytes, { mode: 0o600 });
    await verify(() => openApprovedSupervisedBinding({
      mode: record.mode, databaseId: record.databaseId, sourceSha: record.sourceSha, path, digest: ownerDigest(bytes),
    }, modulePath), directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it('opens the synthetic binding for a canonical approved namespace', async () => {
  await withApproval({}, async (open, directory) => {
    await expect(open()).resolves.toBe('synthetic binding');
    expect(await readdir(directory)).toContain('binding-open');
  });
});

it.each([
  ['missing layout', { layout: undefined }],
  ['wrong layout', { layout: 'job-first-v1' }],
  ['missing downloadOrigins', { downloadOrigins: undefined }],
  ['empty downloadOrigins', { downloadOrigins: [] }],
  ['non-array downloadOrigins', { downloadOrigins: 'https://fixture.sharepoint.com' }],
  ['malformed origin', { downloadOrigins: ['not a URL'] }],
  ['unapproved origin', { downloadOrigins: ['https://unexpected.example'] }],
  ['noncanonical origin', { downloadOrigins: ['https://fixture.sharepoint.com/'] }],
  ['insecure origin', { downloadOrigins: ['http://fixture.sharepoint.com'] }],
  ['origin with a port', { downloadOrigins: ['https://fixture.sharepoint.com:8443'] }],
  ['origin with credentials', { downloadOrigins: ['https://user@fixture.sharepoint.com'] }],
  ['duplicate origins', { downloadOrigins: ['https://fixture.sharepoint.com', 'https://fixture.sharepoint.com'] }],
  ['oversized origin list', { downloadOrigins: Array.from({ length: 17 }, (_, i) => `https://fixture-${i}.sharepoint.com`) }],
  ['oversized origin', { downloadOrigins: ['https://' + 'x.'.repeat(125) + 'sharepoint.com'] }],
  ['missing lane', { lanes: { '00-raw-unedited': 'raw-lane', '01-ready-for-wp': 'ready-lane' } }],
  ['missing company ID', { companyId: undefined }],
] as const)('rejects %s before binding import', async (_name, overrides) => {
  await withApproval(overrides, async (open, directory) => {
    await expect(open()).rejects.toThrow('SUPERVISED_OWNER_APPROVAL_DENIED');
    expect(await readdir(directory)).not.toContain('binding-open');
  });
});
