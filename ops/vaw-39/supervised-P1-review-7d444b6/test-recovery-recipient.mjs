import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recipientGuard, verifyRecipient } from './recovery-evidence.mjs';
import { sha } from './recovery-grant.mjs';

const now = Date.parse('2026-11-27T18:00:00Z');
const grant = { operator: 'Fixture Operator', owner: { approvedAt: new Date(now - 1000).toISOString() } };
const destination = { tenant: 'fixture-tenant', team: 'fixture-team', channel: 'fixture-channel' };
const record = { jobs: [{ setup: { destination } }],
  teams: { credentialReference: 'fixture-reference', webhookSha256: 'a'.repeat(64) } };
const observed = { ...destination, kind: 'workflow-recipient-observation-v1',
  verifiedBy: grant.operator, verifiedAt: grant.owner.approvedAt, workflowId: 'fixture-workflow',
  workflowReference: record.teams.credentialReference, webhookSha256: record.teams.webhookSha256,
  observedAction: 'post-to-approved-team-channel' };
const evidence = JSON.stringify(observed);

for (const [name, patch, repin] of [
  ['modified bytes', { observedAction: 'changed' }, false],
  ['expired verification', { verifiedAt: '2026-11-27T17:30:00Z' }, true],
  ['incorrect team', { team: 'different' }, true],
  ['incorrect channel', { channel: 'different' }, true],
  ['different workflow', { workflowId: 'different-workflow' }, true],
  ['missing observation', null, false],
  ['matching observation', {}, true],
]) {
  test(name, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vaw39-recipient-'));
    try {
      const path = join(directory, 'recipient.json');
      const bytes = patch && JSON.stringify({ ...observed, ...patch });
      if (bytes) await writeFile(path, bytes, { mode: 0o600 });
      const pin = { path, digest: sha(repin ? bytes : evidence), workflowId: observed.workflowId };
      let sends = 0;
      const send = recipientGuard(() => verifyRecipient(pin, record, grant, now), async () => { sends++; });
      if (name === 'matching observation') await send();
      else await assert.rejects(send, /RECOVERY_RECIPIENT_EVIDENCE/);
      assert.equal(sends, name === 'matching observation' ? 1 : 0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}
