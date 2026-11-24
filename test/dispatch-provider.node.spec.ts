import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createDispatchComposition, type DispatchCompositionOptions } from '../src/dispatch-provider';
import type { Entry } from '../src/ready-dispatch';
import type { ReadySetup } from '../src/trusted-ready';
import type { SignedReceipt } from '../src/trusted-ready-provider';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const signer = generateKeyPairSync('ed25519');
const execution = generateKeyPairSync('ed25519');
const evidence = generateKeyPairSync('ed25519');
const producer = generateKeyPairSync('ed25519');
const editor = generateKeyPairSync('ed25519');

function receipt(payload: unknown, privateKey = signer.privateKey): SignedReceipt {
  const text = JSON.stringify(payload);
  return { payload: text, signature: sign(null, Buffer.from(text), privateKey).toString('base64') };
}

function entry(company: 'company-1' | 'company-2'): Entry {
  const job = `e2e-20261123-${company}`;
  const setup = {
    decision: `setup-${company}`, sourceSha: 'a'.repeat(40), operator: 'fixture-operator', databaseId: 'fixture-d1',
    company, job, raw: { id: `${company}-raw`, parent: `${company}-raw-lane` },
    ready: { id: `${company}-ready`, parent: `${company}-ready-lane` }, originals: [],
    featured: { waiver: 'Fixture waiver' }, editorialRevision: 'fixture-revision', evaluatedAt: 1,
    editor: 'fixture-editor', language: 'en', inputs: { cta: { authority: 'fixture', lines: [] } },
    destination: { tenant: 'tenant', site: 'site', drive: `${company}-drive`, archiveParent: `${company}-archive`,
      wpOrigin: 'https://staging.example.test', wpEndpoint: 'https://staging.example.test/wp-json/mcp/novamira',
      category: company === 'company-1' ? 7 : 8, databaseFingerprint: 'fixture-database',
      uploadsFingerprint: 'fixture-uploads', team: 'fixture-team', channel: `${company}-channel`,
      mode: 'workflows-webhook' as const },
  } as ReadySetup;
  return { setup, manifestDigest: 'b'.repeat(64), rowDigest: 'c'.repeat(64), ctaDigest: 'd'.repeat(64),
    teamsCredentialReference: `${company}-webhook-reference` };
}

function options(overrides: Partial<DispatchCompositionOptions> = {}): DispatchCompositionOptions {
  const entries = [entry('company-1'), entry('company-2')];
  const approval = JSON.stringify(entries);
  const approvalDigest = digest(approval);
  const keys = entries.map(value => `package:${value.setup.company}:${value.setup.job}`);
  const sourceSha = 'a'.repeat(40);
  const approvalReceipt = receipt({ kind: 'article-watcher-dispatch-approval-v1', databaseId: 'fixture-d1',
    sourceSha: 'a'.repeat(40), approvalDigest, operator: 'fixture-operator', approval });
  const executionReceipt = receipt({ kind: 'article-watcher-dispatch-execution-v1', id: 'fixture-attempt',
    operator: 'fixture-operator', sourceSha, approvalDigest, keys,
    validFrom: 1, expiresAt: 10_000, effects: ['draft', 'media', 'promotion', 'teams', 'archive'] }, execution.privateKey);
  return {
    approval, approvalReceipt, executionReceipt,
    approvalKey: signer.publicKey, executionKey: execution.publicKey, evidenceKey: evidence.publicKey,
    producerKey: producer.publicKey, editorKey: editor.publicKey, directory: '/private/dispatch',
    db: { prepare: (sql: string) => ({ bind: () => ({ first: async () => null }) }) } as unknown as D1Database,
    databaseId: 'fixture-d1', sourceSha, now: () => 5_000,
    currentAuthority: vi.fn(async (context: { attempt: { id: string; operator: string }; approvalDigest: string;
      key?: string; effect?: string; entry?: Entry }) => {
      const permissions = ['sharepoint:read', 'wordpress:read', 'teams:read',
        ...(context.effect === 'draft' ? ['wordpress:draft'] : []),
        ...(context.effect === 'media' ? ['wordpress:media'] : []),
        ...(context.effect === 'promotion' ? ['wordpress:promotion'] : []),
        ...(context.effect === 'teams' ? ['teams:send'] : []),
        ...(context.effect === 'archive' ? ['sharepoint:move'] : [])];
      const scoped = context.entry;
      return receipt({ kind: 'article-watcher-dispatch-current-authority-v1', databaseId: 'fixture-d1',
        sourceSha, approvalDigest: context.approvalDigest, attemptId: context.attempt.id, operator: context.attempt.operator,
        ...(context.key ? { key: context.key } : {}), ...(context.effect ? { effect: context.effect } : {}),
        ...(scoped ? { entryDigest: digest(scoped), databaseFingerprint: scoped.setup.destination.databaseFingerprint,
          uploadsFingerprint: scoped.setup.destination.uploadsFingerprint, workflowSha256: 'e'.repeat(64),
          teamsCredentialReference: scoped.teamsCredentialReference, tenant: scoped.setup.destination.tenant,
          team: scoped.setup.destination.team, channel: scoped.setup.destination.channel } : {}),
        issuedAt: 4_999, expiresAt: 5_500, scannerExcluded: true, operatorGrant: true, editorGrant: true, permissions,
      }, evidence.privateKey);
    }),
    graph: vi.fn(() => ({ graph: async () => Response.json({}), transferOrigins: ['https://files.example.test'],
      transfer: async () => Response.json({}) })),
    wordpressTeams: vi.fn(() => ({ request: async () => Response.json({}),
      resolveWorkflowWebhook: async () => ({ url: 'https://flow.example.test/hook', tenantId: 'tenant',
        teamId: 'fixture-team', channelId: 'fixture-channel' }) })),
    workflowSha256: () => 'e'.repeat(64),
    ...overrides,
  };
}

it('rejects an approval receipt that does not pin the exact approved EntryJSON bytes', () => {
  const value = options();
  value.approvalReceipt = receipt({ kind: 'article-watcher-dispatch-approval-v1', databaseId: value.databaseId,
    sourceSha: value.sourceSha, approvalDigest: digest(value.approval), operator: 'fixture-operator',
    approval: value.approval + ' ' });

  expect(() => createDispatchComposition(value)).toThrow('DISPATCH_APPROVAL_BINDING_INVALID');
  expect(value.currentAuthority).not.toHaveBeenCalled();
  expect(value.graph).not.toHaveBeenCalled();
  expect(value.wordpressTeams).not.toHaveBeenCalled();
});

it('rejects a swapped company pair before reading journals or binding providers', () => {
  const entries = [entry('company-2'), entry('company-1')];
  const approval = JSON.stringify(entries);
  const value = options({ approval, approvalReceipt: receipt({ kind: 'article-watcher-dispatch-approval-v1',
    databaseId: 'fixture-d1', sourceSha: 'a'.repeat(40), approvalDigest: digest(approval),
    operator: 'fixture-operator', approval }) });

  expect(() => createDispatchComposition(value)).toThrow('DISPATCH_PAIR_INVALID');
  expect(value.currentAuthority).not.toHaveBeenCalled();
  expect(value.graph).not.toHaveBeenCalled();
  expect(value.wordpressTeams).not.toHaveBeenCalled();
});

it('rejects a forged execution receipt before creating a dispatch run', () => {
  const value = options();
  value.executionReceipt = { ...value.executionReceipt, signature: 'invalid' };

  expect(() => createDispatchComposition(value)).toThrow('RECEIPT_SIGNATURE_INVALID');
  expect(value.currentAuthority).not.toHaveBeenCalled();
});

it('rejects stale current authority before any provider transport is created', async () => {
  const value = options({ currentAuthority: vi.fn(async () => receipt({
    kind: 'article-watcher-dispatch-current-authority-v1', databaseId: 'fixture-d1',
    sourceSha: 'f'.repeat(40), approvalDigest: digest(options().approval), attemptId: 'fixture-attempt',
    operator: 'fixture-operator', issuedAt: 1, expiresAt: 2, scannerExcluded: true, operatorGrant: true,
    editorGrant: true, permissions: ['sharepoint:read', 'wordpress:read', 'teams:read'],
  }, evidence.privateKey)) });
  const composition = createDispatchComposition(value);

  await expect(composition.run()).rejects.toThrow('CURRENT_AUTHORITY_INVALID');
  expect(value.graph).not.toHaveBeenCalled();
  expect(value.wordpressTeams).not.toHaveBeenCalled();
});

it('requires fresh read-only owner authority to replay a terminal pair after expiry', async () => {
  const base = options();
  const attempt = JSON.parse(base.executionReceipt.payload) as { expiresAt: number };
  base.executionReceipt = receipt({ ...attempt, expiresAt: 1_500 }, execution.privateKey);
  base.db = { prepare(sql: string) {
    return { bind: () => ({ first: async () => sql.includes('article_jobs') ? { status: 'archived' } : { state: 'awaiting_editor' } }) };
  } } as unknown as D1Database;
  const composition = createDispatchComposition(base);

  await expect(composition.run()).rejects.toThrow('READ_ONLY_AUTHORIZATION_REQUIRED');
  expect(base.graph).not.toHaveBeenCalled();
  expect(base.wordpressTeams).not.toHaveBeenCalled();
});

it('rejects an expired nonterminal execution before provider binding', async () => {
  const base = options();
  const payload = JSON.parse(base.executionReceipt.payload) as { expiresAt: number };
  base.executionReceipt = receipt({ ...payload, expiresAt: 1_500 }, execution.privateKey);
  const composition = createDispatchComposition(base);

  await expect(composition.run()).rejects.toThrow('EXECUTION_AUTHORIZATION_EXPIRED');
  expect(base.graph).not.toHaveBeenCalled();
  expect(base.wordpressTeams).not.toHaveBeenCalled();
});

it('rejects independently signed approval and execution receipts for different source commits before I/O', () => {
  const sourceSha = 'f'.repeat(40);
  const value = options({ sourceSha });
  value.executionReceipt = receipt({ ...JSON.parse(value.executionReceipt.payload), sourceSha }, execution.privateKey);
  const prepare = vi.spyOn(value.db, 'prepare');
  expect(() => createDispatchComposition(value)).toThrow('DISPATCH_APPROVAL_BINDING_INVALID');
  expect(prepare).not.toHaveBeenCalled();
  expect(value.currentAuthority).not.toHaveBeenCalled();
  expect(value.graph).not.toHaveBeenCalled();
  expect(value.wordpressTeams).not.toHaveBeenCalled();
});
