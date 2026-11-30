import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { canonicalJson, sha256 } from '../src/routing/canonical';
import { readStandingApproval, standingMode, type StandingApproval } from '../src/standing-approval';
import { ownerDigest } from '../src/supervised-approval';

it('authenticates the protected staging record and rejects identity, digest, expiry and withdrawal changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'standing-approval-'));
  try {
    const path = join(directory, 'approval.json');
    const sourceSha = 'a'.repeat(40);
    const digest = 'a'.repeat(64);
    const target = { tenant: 'tenant', site: 'site', drive: 'drive' };
    const validFrom = Date.now() - 10_000;
    const validUntil = Date.now() + 60_000;
    const actor = 'fixture-owner';
    const rootId = 'root';
    const origin = 'https://wordpress.example';
    const companies = await Promise.all(['first', 'second'].map(async company => {
      const namespace = { ...target, rootId, companyId: company + '-company', rawParentId: company + '-raw',
        readyParentId: company + '-ready', archiveParentId: company + '-archive' };
      const payload = { issuer: actor, company, reference: company + '-intake', revision: 'r1',
        namespace, validFrom, validUntil, stages: ['admission', 'qualification', 'preparation'] as const,
        destinations: { wordpress: origin, team: 'team', channel: 'channel' } };
      return { ...namespace, company, enabled: true, downloadOrigins: ['https://fixture.sharepoint.com'],
        standingGrant: { payload, digest: await sha256(canonicalJson(payload)) },
        handoff: { reference: company + '-handoff', validFrom, validUntil } };
    }));
    const record: StandingApproval = {
      mode: standingMode, sourceSha, bindingDigest: digest, databaseId: 'isolated-db', operator: 'operator',
      owner: { kind: 'direct', actor, reference: 'fixture-decision', approvedAt: new Date(validFrom).toISOString() },
      target, rootId, team: 'team', channel: 'channel', validFrom, validUntil,
      policy: { commit: sourceSha, path: 'routing.yaml', sourceDigest: digest, digest, revision: 'r1',
        site: { siteKey: 'staging', environment: 'staging', origin, endpoint: origin + '/wp-json/',
          databaseFingerprint: digest, uploadsFingerprint: digest } },
      teams: { credentialReference: 'workflow', webhookSha256: digest },
      companies: [companies[0], companies[1]],
    };
    const write = async (value: StandingApproval) => {
      const bytes = JSON.stringify(value);
      await writeFile(path, bytes, { mode: 0o600 });
      return { path, digest: ownerDigest(bytes), sourceSha, databaseId: record.databaseId };
    };
    const pin = await write(record);
    await expect(readStandingApproval(pin)).resolves.toEqual(record);
    await expect(readStandingApproval({ ...pin, sourceSha: 'b'.repeat(40) })).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await expect(readStandingApproval({ ...pin, databaseId: 'other-db' })).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await expect(readStandingApproval({ ...pin, digest })).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await expect(readStandingApproval(await write({ ...record, validUntil: Date.now() - 1 }))).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
    await write(record);
    for (const marker of ['STOP', 'WITHDRAWN']) {
      await writeFile(join(directory, marker), '');
      await expect(readStandingApproval(pin)).rejects.toThrow('STANDING_OWNER_APPROVAL_DENIED');
      await rm(join(directory, marker));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
