import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { parseAdvertorial } from '../src/article-content';
import { PILOT_WORDPRESS_ENDPOINT, runOperatorStage, type OperatorProviders, type OperatorResult } from '../src/operator-execution';
import { openLocalDatabase } from '../src/external-e2e-database';
import { sharePoint } from '../src/external-e2e-adapters';
import { readStagingReadyRow } from '../src/staging-preflight';
import type { ProducerCheckpoint, ReadySetup } from '../src/trusted-ready';
import { cleanup, composition, fixtureWorld, hash, setupFor, signed } from './support/two-company-fixture';

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const NOW = Date.parse('2026-11-25T00:00:00Z');
const COMPANIES = ['company-1', 'company-2'] as const;
type Company = (typeof COMPANIES)[number];
type Keys = Record<'authority' | 'editor' | 'producer' | 'approval' | 'execution' | 'evidence', ReturnType<typeof generateKeyPairSync>>;

/**
 * A fixture-only operator environment: fictional setups, fixture-signed receipts, and a wrapper that supplies
 * the fixture transports. D1 is opened by the operator itself under the private state directory.
 */
async function environment(options: { setupEndpoint?: string; omitGrant?: Company; badGrantFor?: Company } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vaw50-operator-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, 'state');
  await mkdir(stateDirectory, { mode: 0o700 });
  await chmod(stateDirectory, 0o700);
  const keys = Object.fromEntries(['authority', 'editor', 'producer', 'approval', 'execution', 'evidence']
    .map(name => [name, generateKeyPairSync('ed25519')])) as Keys;
  const fixtures = await Promise.all(COMPANIES.map(company => setupFor(company)));
  const setups = fixtures.map(({ setup }) => {
    setup.destination.wpOrigin = new URL(options.setupEndpoint ?? PILOT_WORDPRESS_ENDPOINT).origin;
    setup.destination.wpEndpoint = options.setupEndpoint ?? PILOT_WORDPRESS_ENDPOINT;
    setup.destination.site = sharePoint.site;
    setup.destination.drive = sharePoint.drive;
    setup.raw.parent = `${setup.company}-raw-company-folder`;
    setup.ready.parent = `${setup.company}-ready-company-folder`;
    setup.destination.archiveParent = `${setup.company}-drafts-company-folder`;
    return setup;
  }) as [ReadySetup, ReadySetup];
  const sources = fixtures.map(({ source }) => source);
  const worlds = setups.map((setup, index) => fixtureWorld(setup, sources[index]));
  const pairDigest = hash(JSON.stringify(setups));

  const paths = {
    setups: join(root, 'setups.json'), approval: join(root, 'approval.json'),
    approvalReceipt: join(root, 'approval-receipt.json'), executionReceipt: join(root, 'execution-receipt.json'),
    readOnlyReceipt: join(root, 'readonly-receipt.json'), preflightAuthority: join(root, 'preflight-authority.json'),
    config: join(root, 'config.json'), wrapper: join(root, 'wrapper.mjs'),
    grants: Object.fromEntries(COMPANIES.map(company => [company, join(root, `grant-${company}.json`)])) as Record<Company, string>,
  };
  await writeFile(paths.setups, JSON.stringify(setups));
  for (const setup of setups) {
    const company = setup.company as Company;
    if (company === options.omitGrant) continue;
    const signer = company === options.badGrantFor ? keys.editor.privateKey : keys.authority.privateKey;
    await writeFile(paths.grants[company], JSON.stringify(signed({ kind: 'ready-grant-v1',
      setupDigest: hash(JSON.stringify(setup)), pairDigest, operator: setup.operator, editor: setup.editor,
      issuedAt: NOW - 1000, expiresAt: NOW + 86_400_000, human: true,
      permissions: ['raw:read', 'ready:create', 'editor:decide'] }, signer)));
  }
  await writeFile(paths.config, JSON.stringify({ schema: 'article-watcher-operator-config-v1', databaseId: 'pilot-d1',
    sourceSha: 'b'.repeat(40), stateDirectory, wordpressEndpoint: PILOT_WORDPRESS_ENDPOINT, setups: paths.setups,
    wrapper: paths.wrapper, receipts: { grants: paths.grants, approval: paths.approval,
      approvalReceipt: paths.approvalReceipt, executionReceipt: paths.executionReceipt,
      readOnlyReceipt: paths.readOnlyReceipt, preflightAuthority: paths.preflightAuthority } }));

  const decisions: Company[] = [];
  const producerRecords = new Map<string, ProducerCheckpoint>();
  const dispatchReads = { currentAuthority: 0, graph: 0, wordpressTeams: 0 };
  const preflightStats = { graph: 0, wordpress: 0, download: 0 };
  let preflightAuthorityChecks = 0;
  const preflightMethods: string[] = [];
  const preflightDownloadMethods: string[] = [];
  const wrapperCalls = { load: 0, createProviders: 0 };
  let enablePreflight = false;
  // Mutable so each test can omit a provider and prove the stage blocks before touching anything.
  const providers: Partial<OperatorProviders> = {
    now: () => NOW,
    keys: { authority: keys.authority.publicKey, editor: keys.editor.publicKey, producer: keys.producer.publicKey,
      approval: keys.approval.publicKey, execution: keys.execution.publicKey, evidence: keys.evidence.publicKey },
    signCheckpoint: async payload => {
      const receipt = signed(payload, keys.producer.privateKey);
      const record = JSON.parse(receipt.payload) as { checkpoint: ProducerCheckpoint };
      producerRecords.set(record.checkpoint.key, record.checkpoint);
      return receipt;
    },
    requestDecision: async candidate => {
      const company = candidate.binding.companyId as Company;
      decisions.push(company);
      const setup = setups.find(item => item.company === company)!;
      return signed({ kind: 'ready-editor-v1', setupDigest: hash(JSON.stringify(setup)),
        issuedAt: NOW - 1000, expiresAt: NOW + 86_400_000, human: true,
        decision: { actor: setup.editor, action: 'approve', reason: 'Reviewed fixed fictional fixture',
          binding: candidate.binding } }, keys.editor.privateKey);
    },
    producerTransport: setup => {
      const world = worlds.find(item => item.setup.company === setup.company)!;
      return { graph: world.producerGraph, transfer: world.producerTransfer, transferOrigins: ['https://files.sharepoint.com'] };
    },
  };
  const buildPreflight = async (db: D1Database) => {
    const approval = await readFile(paths.approval, 'utf8');
    const entries = JSON.parse(approval) as Array<{
      setup: ReadySetup;
      companyFolders: Record<string, string>;
      artifacts: Array<{ id: string; name: string; etag: string; size: number; sha256: string }>;
    }>;
    const items = new Map<string, Record<string, unknown>>();
    const payloads = new Map<string, Uint8Array>();
    const putFolder = (id: string, name: string, parent: string, driveId: string) => {
      items.set(id, { id, name, eTag: `${id}-v1`, folder: {},
        parentReference: { id: parent, driveId } });
    };
    putFolder(sharePoint.root, 'promosie-artikels', 'workflow-root', sharePoint.drive);
    Object.entries(sharePoint.lanes).forEach(([lane, id]) => putFolder(id, lane, sharePoint.root, sharePoint.drive));
    for (const entry of entries) {
      const setup = entry.setup;
      for (const [lane, folderId] of Object.entries(entry.companyFolders))
        putFolder(folderId, setup.company, sharePoint.lanes[lane as keyof typeof sharePoint.lanes], setup.destination.drive);
      putFolder(setup.raw.id, setup.job, setup.raw.parent, setup.destination.drive);
      putFolder(setup.ready.id, setup.job, setup.ready.parent, setup.destination.drive);
      const source = sources.find((_, index) => setups[index].company === setup.company)!;
      setup.originals.forEach((file, index) => {
        const bytes = source[index];
        payloads.set(file.id, bytes);
        items.set(file.id, { id: file.id, name: file.name, eTag: file.etag, size: bytes.length, file: {},
          parentReference: { id: setup.raw.id, driveId: setup.destination.drive } });
      });
      const world = worlds.find(value => value.setup.company === setup.company)!;
      for (const file of entry.artifacts) {
        const prepared = world.readyItems.get(file.id);
        if (!prepared) throw new Error(`Missing fictional prepared artifact ${file.id}`);
        payloads.set(file.id, prepared.bytes);
        items.set(file.id, { id: file.id, name: file.name, eTag: file.etag, size: file.size, file: {},
          parentReference: { id: setup.ready.id, driveId: setup.destination.drive } });
      }
    }
    const request: typeof fetch = async (input, init) => {
      preflightStats.graph++;
      preflightMethods.push(String(init?.method ?? 'GET'));
      const url = new URL(String(input));
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith(`/sites/${sharePoint.site}/drive`)) return Response.json({ id: sharePoint.drive });
      if (path.endsWith('/root:/automated-workflow/promosie-artikels')) return Response.json(items.get(sharePoint.root));
      if (path.includes('/teams/')) {
        const parts = path.split('/');
        const channel = parts[parts.indexOf('channels') + 1];
        return Response.json(parts.at(-1) === 'messages' ? { value: [] } : { id: channel });
      }
      const suffix = path.split('/items/')[1];
      if (suffix?.endsWith('/children')) {
        const parent = suffix.slice(0, -'/children'.length);
        return Response.json({ value: [...items.values()].filter(item =>
          (item.parentReference as { id: string }).id === parent) });
      }
      if (suffix?.endsWith('/content')) {
        const id = suffix.slice(0, -'/content'.length);
        return new Response(null, { status: 302, headers: { location: `https://files.sharepoint.com/${id}?signature=fixture` } });
      }
      if (suffix) return items.has(suffix) ? Response.json(items.get(suffix)) : new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    };
    return {
      dependencies: {
        databaseId: 'pilot-d1',
        verifyAuthority: async (bytes: string, supplied: { signature: string; operator: string; decision: string; digest: string }) => {
          preflightAuthorityChecks++;
          const { signature: suppliedSignature, ...payload } = supplied;
          return bytes === approval && payload.digest === hash(bytes) &&
            verify(null, Buffer.from(JSON.stringify(payload)), keys.authority.publicKey,
              Buffer.from(suppliedSignature, 'base64'));
        },
        graph: async (target: ReadySetup['destination']) => ({ tenant: target.tenant, request }),
        wordpress: async (target: ReadySetup['destination']) => {
          preflightStats.wordpress++;
          return { origin: target.wpOrigin, endpoint: target.wpEndpoint, category: target.category,
            database: target.databaseFingerprint, uploads: target.uploadsFingerprint,
            draftOnly: true, acf: true, permitted: true, draft: null };
        },
        readyRow: key => readStagingReadyRow(db, key),
        producer: async key => producerRecords.get(key) ?? null,
      },
      download: async (input, init) => {
        preflightStats.download++;
        preflightDownloadMethods.push(String(init?.method ?? 'GET'));
        const id = new URL(String(input)).pathname.slice(1);
        const bytes = payloads.get(id);
        return bytes ? new Response(bytes) : new Response(null, { status: 404 });
      },
    };
  };
  const importWrapper = async (path: string) => {
    wrapperCalls.load++;
    if (path !== paths.wrapper) throw new Error('unexpected wrapper path');
    return { createOperatorProviders: async (context: { stage: string; db: D1Database }) => {
      wrapperCalls.createProviders++;
      if (enablePreflight && context.stage === 'preflight')
        providers.preflight = await buildPreflight(context.db);
      return { ...providers };
    } };
  };
  const run = (stage: string, configPath = paths.config, wrapperLoader = importWrapper) =>
    runOperatorStage(stage, configPath, { importWrapper: wrapperLoader });

  // Attaches the dispatch providers built from the prepared pair. Only the fixture signs and serves effects.
  function attachDispatch(entries: unknown[], attemptId = 'attempt-vaw50-operator') {
    // The fixture supplies signing keys and provider transports. The operator owns D1, so db stays unused here.
    const fixture = { worlds, entries, keys, db: undefined, directory: stateDirectory } as unknown as Parameters<typeof composition>[0];
    const built = composition(fixture, undefined, attemptId);
    // Dispatch signing keys are generated by the composition fixture. The operator must trust exactly those keys.
    providers.keys = { ...providers.keys!, approval: built.authorityKeys.approval.publicKey,
      execution: built.authorityKeys.execution.publicKey, evidence: built.authorityKeys.evidence.publicKey };
    providers.dispatch = {
      currentAuthority: async context => {
        dispatchReads.currentAuthority++;
        return built.options.currentAuthority(context);
      },
      graph(entry) {
        dispatchReads.graph++;
        return built.options.graph(entry);
      },
      wordpressTeams(entry) {
        dispatchReads.wordpressTeams++;
        return built.options.wordpressTeams(entry);
      },
      workflowSha256: built.options.workflowSha256,
    };
    return built;
  }

  return { root, stateDirectory, keys, setups, sources, worlds, providers, paths, decisions, run, attachDispatch,
    dispatchReads, preflightStats, preflightMethods, preflightDownloadMethods,
    wrapperCalls,
    get preflightAuthorityChecks() { return preflightAuthorityChecks; },
    enablePreflight: () => { enablePreflight = true; } };
}

/** Runs prepare and assembles the approval the way an operator would from the reported digests. */
async function prepareAndApprove(env: Awaited<ReturnType<typeof environment>>) {
  const prepared = await env.run('prepare');
  expect(prepared.status).toBe('PASS');
  const entries = prepared.companies.map((result, index) => {
    const article = new TextDecoder().decode(env.sources[index][0]);
    const promotion = parseAdvertorial(article).promotion;
    if (promotion.kind !== 'structured') throw new Error('Fixture CTA is not structured');
    const { heading, body, url, buttonLabel, image, closingText } = promotion.value;
    const setup = env.setups[index];
    const world = env.worlds[index];
    return { setup, manifestDigest: result.manifestDigest, rowDigest: result.rowDigest,
      ctaDigest: hash(JSON.stringify([heading, body, url, buttonLabel, image, closingText])),
      teamsCredentialReference: `${setup.company}-workflow-reference`,
      companyFolders: { '00-raw-unedited': setup.raw.parent, '01-ready-for-wp': setup.ready.parent,
        '02-drafts-created': setup.destination.archiveParent },
      downloadOrigins: ['https://files.sharepoint.com'],
      artifacts: [...world.readyItems.values()].map(file => ({ id: file.id, name: file.name, etag: file.eTag,
        size: file.size, sha256: hash(file.bytes) })),
    };
  });
  const built = await writeApproval(env, entries);
  return { built, entries };
}

async function writeApproval(env: Awaited<ReturnType<typeof environment>>, entries: unknown[]) {
  const built = env.attachDispatch(entries);
  await writeFile(env.paths.approval, built.approval);
  await writeFile(env.paths.approvalReceipt, JSON.stringify(built.options.approvalReceipt));
  await writeFile(env.paths.executionReceipt, JSON.stringify(built.options.executionReceipt));
  await writeReadOnlyReceipt(env, built);
  const authority = { operator: 'operator', decision: 'owner-fixture', digest: built.approvalDigest };
  await writeFile(env.paths.preflightAuthority, JSON.stringify({ ...authority,
    signature: sign(null, Buffer.from(JSON.stringify(authority)), env.keys.authority.privateKey).toString('base64') }));
  return built;
}

async function writeReadOnlyReceipt(env: Awaited<ReturnType<typeof environment>>,
  built: ReturnType<Awaited<ReturnType<typeof environment>>['attachDispatch']>, overrides: Record<string, unknown> = {}) {
  const payload = { kind: 'article-watcher-dispatch-readonly-v1', databaseId: 'pilot-d1', sourceSha: 'b'.repeat(40),
    approvalDigest: built.approvalDigest, keys: built.attempt.keys, operator: built.attempt.operator,
    historicalAttemptId: built.attempt.id, issuedAt: NOW - 100, expiresAt: NOW + 50_000, ...overrides };
  await writeFile(env.paths.readOnlyReceipt, JSON.stringify(signed(payload, built.authorityKeys.execution.privateKey)));
}

async function dispatchClaimCount(env: Awaited<ReturnType<typeof environment>>) {
  const { db, close } = await openLocalDatabase(join(env.stateDirectory, 'd1'), true);
  try {
    const row = await db.prepare("SELECT COUNT(*) AS count FROM local_article_events WHERE stage = 'dispatch:claimed'")
      .first<{ count: number }>();
    return row?.count ?? 0;
  } finally {
    await close();
  }
}

const writes = (built: Awaited<ReturnType<typeof prepareAndApprove>>['built'], env: Awaited<ReturnType<typeof environment>>) =>
  JSON.stringify({ states: [...built.transports.states.values()].map(state => ({ writes: state.writes, cards: state.cards.length })),
    archives: env.worlds.map(world => world.archiveMoves()) });

it('runs the five operator stages for both companies and replays with zero duplicate effects', async () => {
  const env = await environment();
  const inventory = await env.run('inventory');
  expect(inventory).toMatchObject({ stage: 'inventory', status: 'PASS', issues: [] });
  expect(inventory.companies).toEqual(COMPANIES.map(company => expect.objectContaining({
    company, status: 'LOCAL_BINDING_VALID', destinationDigest: expect.any(String),
  })));
  // Inventory must not require a prepared READY package, so it never opens the local D1 state.
  expect(existsSync(join(env.stateDirectory, 'd1'))).toBe(false);

  const { built, entries } = await prepareAndApprove(env);
  expect(entries.every(entry => Object.values(entry.companyFolders).every(Boolean))).toBe(true);
  expect(entries.map(entry => entry.artifacts.length)).toEqual([5, 5]);
  expect(entries.every(entry => entry.downloadOrigins.includes('https://files.sharepoint.com'))).toBe(true);
  env.enablePreflight();
  const preflight = await env.run('preflight');
  expect(preflight).toMatchObject({ stage: 'preflight', status: 'PASS', issues: [] });
  expect(preflight.companies).toEqual(COMPANIES.map(company => expect.objectContaining({ company, status: 'PASS' })));
  expect(env.preflightStats.graph).toBeGreaterThan(0);
  expect(env.preflightStats.wordpress).toBe(2);
  expect(env.preflightStats.download).toBe(14);
  expect(env.preflightAuthorityChecks).toBe(1);
  expect(env.preflightMethods.every(method => method === 'GET')).toBe(true);
  expect(env.preflightDownloadMethods).toEqual(Array(14).fill('GET'));
  expect(env.worlds.map(world => world.archiveMoves())).toEqual([0, 0]);
  expect([...built.transports.states.values()].every(state => Object.values(state.writes).every(count => count === 0))).toBe(true);
  const dispatch = await env.run('dispatch');
  expect(dispatch).toMatchObject({ stage: 'dispatch', status: 'PASS' });
  expect(dispatch.companies.map(item => item.status)).toEqual(['ARCHIVED', 'ARCHIVED']);
  expect(env.worlds.map(world => world.archiveMoves())).toEqual([1, 1]);
  const dispatched = writes(built, env);

  const verify = await env.run('verify');
  expect(verify).toMatchObject({ stage: 'verify', status: 'PASS', issues: [] });
  expect(verify.companies.map(item => item.status)).toEqual(['ARCHIVED', 'ARCHIVED']);
  expect(writes(built, env)).toBe(dispatched);
  expect(env.decisions.sort()).toEqual([...COMPANIES]);
}, 120_000);

it('rejects a signed preflight approval whose destination differs from the configured pair before provider reads', async () => {
  const env = await environment();
  const { entries } = await prepareAndApprove(env);
  const conflicting = structuredClone(entries);
  conflicting[0].setup.destination.wpOrigin = 'https://other-destination.example.test';
  conflicting[0].setup.destination.wpEndpoint = 'https://other-destination.example.test/wp-json/mcp/novamira';
  await writeApproval(env, conflicting);
  env.enablePreflight();
  const wrapperCallsBefore = { ...env.wrapperCalls };
  const beforeClaims = await dispatchClaimCount(env);
  const result = await env.run('preflight');
  expect(result).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'APPROVAL_SETUP_MISMATCH' }] });
  expect(env.preflightStats).toEqual({ graph: 0, wordpress: 0, download: 0 });
  expect(env.preflightMethods).toEqual([]);
  expect(env.preflightDownloadMethods).toEqual([]);
  expect(env.preflightAuthorityChecks).toBe(0);
  expect(env.wrapperCalls).toEqual(wrapperCallsBefore);
  expect(await dispatchClaimCount(env)).toBe(beforeClaims);
});

it('rejects a signed dispatch approval whose destination differs from the configured pair before reads or claims', async () => {
  const env = await environment();
  const { entries } = await prepareAndApprove(env);
  const conflicting = structuredClone(entries);
  conflicting[1].setup.destination.category++;
  await writeApproval(env, conflicting);
  const wrapperCallsBefore = { ...env.wrapperCalls };
  const beforeClaims = await dispatchClaimCount(env);
  const result = await env.run('dispatch');
  expect(result).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'APPROVAL_SETUP_MISMATCH' }] });
  expect(env.dispatchReads).toEqual({ currentAuthority: 0, graph: 0, wordpressTeams: 0 });
  expect(env.wrapperCalls).toEqual(wrapperCallsBefore);
  expect(await dispatchClaimCount(env)).toBe(beforeClaims);
});

it.each([
  {
    label: 'forged signature', code: 'RECEIPT_SIGNATURE_INVALID',
    replace: async (env: Awaited<ReturnType<typeof environment>>, built: Awaited<ReturnType<typeof prepareAndApprove>>['built']) => {
    const receipt = JSON.parse(await readFile(env.paths.readOnlyReceipt, 'utf8')) as { signature: string; payload: string };
    receipt.signature = Buffer.from('forged signature').toString('base64');
    await writeFile(env.paths.readOnlyReceipt, JSON.stringify(receipt));
    },
  },
  {
    label: 'expired receipt', code: 'READ_ONLY_AUTHORIZATION_INVALID',
    replace: async (env: Awaited<ReturnType<typeof environment>>, built: Awaited<ReturnType<typeof prepareAndApprove>>['built']) => {
    await writeReadOnlyReceipt(env, built, { issuedAt: NOW - 120_000, expiresAt: NOW - 1 });
    },
  },
  {
    label: 'wrong approval binding', code: 'READ_ONLY_AUTHORIZATION_INVALID',
    replace: async (env: Awaited<ReturnType<typeof environment>>, built: Awaited<ReturnType<typeof prepareAndApprove>>['built']) => {
    await writeReadOnlyReceipt(env, built, { approvalDigest: '0'.repeat(64) });
    },
  },
] as const)('rejects terminal verification with $label before provider reads or claims', async ({ code, replace }) => {
  const env = await environment();
  const { built } = await prepareAndApprove(env);
  expect((await env.run('dispatch')).status).toBe('PASS');
  await replace(env, built);
  const previousReads = { ...env.dispatchReads };
  const previousWrites = writes(built, env);
  const previousClaims = await dispatchClaimCount(env);
  const result = await env.run('verify');
  expect(result.status).not.toBe('PASS');
  expect(result.issues).toContainEqual({ code });
  expect(env.dispatchReads).toEqual(previousReads);
  expect(writes(built, env)).toBe(previousWrites);
  expect(await dispatchClaimCount(env)).toBe(previousClaims);
}, 120_000);

it('replaces unexpected provider diagnostics with a generic stage code', async () => {
  const env = await environment();
  env.providers.requestDecision = async () => { throw new Error('Unexpected provider rejection for fixture-secret-value'); };
  const result = await env.run('prepare');
  const output = JSON.stringify(result);
  expect(result.status).toBe('FAIL');
  expect(output).not.toContain('Unexpected provider rejection');
  expect(output).not.toContain('fixture-secret-value');
  expect(result.companies.every(company => company.code === 'PREPARE_REJECTED')).toBe(true);
});

it('blocks inventory for a wrong WordPress destination without opening D1', async () => {
  const env = await environment({ setupEndpoint: 'https://staging.example.test/wp-json/mcp/novamira' });
  const result = await env.run('inventory');
  expect(result).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'DESTINATION_BINDING_MISMATCH' }] });
  expect(existsSync(join(env.stateDirectory, 'd1'))).toBe(false);
});

it('blocks inventory when the company slots are swapped', async () => {
  const env = await environment();
  const swapped = [env.setups[1], env.setups[0]];
  await writeSetups(env, swapped);
  expect(await env.run('inventory')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'COMPANY_BINDING_INVALID' }] });
});

it('blocks prepare before any human decision when a company grant is missing', async () => {
  const env = await environment({ omitGrant: 'company-2' });
  expect(await env.run('prepare')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'STAGE_AUTHORITY_MISSING' }] });
  expect(env.decisions).toEqual([]);
});

it('fails a company whose grant is signed by the wrong authority and never approves it', async () => {
  const env = await environment({ badGrantFor: 'company-2' });
  const result = await env.run('prepare');
  expect(result.status).toBe('FAIL');
  expect(result.companies.find(item => item.company === 'company-2')).toMatchObject({ status: 'FAIL' });
  expect(result.companies.find(item => item.company === 'company-1')).toMatchObject({ status: 'PREPARED' });
  expect(env.decisions).toEqual(['company-1']);
});

it('blocks prepare when no human decision callback is supplied', async () => {
  const env = await environment();
  delete env.providers.requestDecision;
  expect(await env.run('prepare')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'HUMAN_DECISION_CALLBACK_REQUIRED' }] });
});

it('does not prepare a company when the human editor rejects the candidate', async () => {
  const env = await environment();
  const reject = env.providers.requestDecision!;
  env.providers.requestDecision = async candidate => {
    const receipt = await reject(candidate);
    const value = JSON.parse(receipt.payload) as { decision: { action: string } };
    value.decision.action = 'reject';
    return signed(value, env.keys.editor.privateKey);
  };
  const result = await env.run('prepare');
  expect(result.status).not.toBe('PASS');
  expect(result.companies.some(item => item.status === 'PREPARED')).toBe(false);
});

it('blocks dispatch when the dispatch provider is not injected', async () => {
  const env = await environment();
  await prepareAndApprove(env);
  delete env.providers.dispatch;
  const before = env.worlds.map(world => world.archiveMoves());
  expect(await env.run('dispatch')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'DISPATCH_PROVIDER_REQUIRED' }] });
  expect(env.worlds.map(world => world.archiveMoves())).toEqual(before);
});

it('blocks preflight without an explicit download transport and never falls back to fetch', async () => {
  const env = await environment();
  await prepareAndApprove(env);
  env.providers.preflight = { dependencies: {} as never };
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    expect(await env.run('preflight')).toMatchObject({ status: 'BLOCKED',
      issues: [{ code: 'PREFLIGHT_TRANSPORT_REQUIRED' }] });
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it('blocks verification of a pair that was never dispatched and writes no dispatch claim', async () => {
  const env = await environment();
  const { built } = await prepareAndApprove(env);
  const before = writes(built, env);
  const verify = await env.run('verify');
  expect(verify).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'VERIFY_NOT_TERMINAL' }] });
  expect(writes(built, env)).toBe(before);
  const { db, close } = await openLocalDatabase(join(env.stateDirectory, 'd1'), true);
  try {
    const claims = await db.prepare("SELECT COUNT(*) AS count FROM local_article_events WHERE stage = 'dispatch:claimed'")
      .first<{ count: number }>();
    expect(claims?.count).toBe(0);
  } finally {
    await close();
  }
});

it('blocks inventory when a bound setup names a different source SHA', async () => {
  const env = await environment();
  const setups = JSON.parse(await readFile(env.paths.setups, 'utf8')) as ReadySetup[];
  setups[0].sourceSha = 'c'.repeat(40);
  await writeFile(env.paths.setups, JSON.stringify(setups));
  expect(await env.run('inventory')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'SOURCE_SHA_MISMATCH' }] });
});

it('blocks inventory when a setup is missing a required object', async () => {
  const env = await environment();
  const setups = JSON.parse(await readFile(env.paths.setups, 'utf8')) as Partial<ReadySetup>[];
  delete setups[1].destination;
  await writeFile(env.paths.setups, JSON.stringify(setups));
  expect(await env.run('inventory')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'SETUPS_INVALID' }] });
});

it('blocks a wrapper that returns no provider object', async () => {
  const env = await environment();
  expect(await env.run('prepare', env.paths.config, async () => ({ createOperatorProviders: async () => undefined })))
    .toMatchObject({ status: 'BLOCKED', issues: [{ code: 'WRAPPER_INVALID' }] });
});

it('blocks prepare before any stage work when a required wrapper key is missing', async () => {
  const env = await environment();
  delete env.providers.keys!.authority;
  expect(await env.run('prepare')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'PROVIDER_REQUIRED' }] });
});

it('fails the company with a lost archive response and never repeats the move', async () => {
  const env = await environment();
  const { built } = await prepareAndApprove(env);
  env.worlds[0].loseNextMoveResponse();
  const dispatch = await env.run('dispatch');
  expect(dispatch.status).toBe('FAIL');
  expect(dispatch.companies).toEqual([{ company: 'company-1', status: 'FAIL', code: 'DISPATCH_ENTRY_REJECTED' },
    { company: 'company-2', status: 'ARCHIVED' }]);
  const held = writes(built, env);
  const verify = await env.run('verify');
  expect(verify.status).not.toBe('PASS');
  expect(writes(built, env)).toBe(held);
  expect(env.worlds.map(world => world.archiveMoves())).toEqual([1, 1]);
});

it('blocks verify without a read-only receipt', async () => {
  const env = await environment();
  await prepareAndApprove(env);
  const config = JSON.parse(await readFile(env.paths.config, 'utf8')) as { receipts: Record<string, unknown> };
  delete config.receipts.readOnlyReceipt;
  await writeFile(env.paths.config, JSON.stringify(config));
  expect(await env.run('verify')).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'STAGE_AUTHORITY_MISSING' }] });
});

it('rejects a wrapper located inside the repository', async () => {
  const env = await environment();
  const config = JSON.parse(await readFile(env.paths.config, 'utf8')) as { wrapper: string };
  config.wrapper = fileURLToPath(import.meta.url);
  await writeFile(env.paths.config, JSON.stringify(config));
  expect(await env.run('prepare', env.paths.config, async () => ({ createOperatorProviders: async () => ({}) })))
    .toMatchObject({ status: 'BLOCKED', issues: [{ code: 'WRAPPER_LOCATION_INVALID' }] });
});

it('rejects a wrapper outside the repository that is a symlink into it', async () => {
  const env = await environment();
  const link = join(env.root, 'linked-wrapper.mjs');
  await symlink(fileURLToPath(import.meta.url), link);
  const config = JSON.parse(await readFile(env.paths.config, 'utf8')) as { wrapper: string };
  config.wrapper = link;
  await writeFile(env.paths.config, JSON.stringify(config));
  expect(await env.run('prepare', env.paths.config, async () => ({ createOperatorProviders: async () => ({}) })))
    .toMatchObject({ status: 'BLOCKED', issues: [{ code: 'WRAPPER_LOCATION_INVALID' }] });
});

it('rejects an unknown stage and a missing config without touching the wrapper', async () => {
  const env = await environment();
  expect(await runOperatorStage('publish', env.paths.config)).toMatchObject({ status: 'BLOCKED',
    issues: [{ code: 'OPERATOR_STAGE_INVALID' }] });
  expect(await runOperatorStage('inventory', join(env.root, 'missing.json'))).toMatchObject({ status: 'BLOCKED',
    issues: [{ code: 'OPERATOR_CONFIG_MISSING' }] });
});

it('exposes the operator stage through the CLI with sanitized JSON and an exit status', async () => {
  const env = await environment();
  const run = promisify(execFile);
  const script = fileURLToPath(new URL('../scripts/external-e2e.mjs', import.meta.url));
  const success = await run(process.execPath, [script, '--operator', 'inventory', env.paths.config]);
  expect(JSON.parse(success.stdout) as OperatorResult).toMatchObject({ stage: 'inventory', status: 'PASS' });
  const failure = await run(process.execPath, [script, '--operator', 'inventory'])
    .catch(error => error as { code: number; stdout: string });
  expect(failure.code).toBe(1);
  expect(JSON.parse(failure.stdout) as OperatorResult).toMatchObject({ status: 'BLOCKED', issues: [{ code: 'OPERATOR_STAGE_INVALID' }] });

  await prepareAndApprove(env);
  const authorityPem = env.keys.authority.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  await writeFile(env.paths.wrapper, `import { createPublicKey } from 'node:crypto';
const authority = createPublicKey(${JSON.stringify(authorityPem)});
export async function createOperatorProviders() { return { keys: { authority } }; }
`);
  const preflight = await run(process.execPath, [script, '--operator', 'preflight', env.paths.config])
    .catch(error => error as { code: number; stdout: string });
  expect(preflight.code).toBe(1);
  expect(JSON.parse(preflight.stdout) as OperatorResult).toMatchObject({ stage: 'preflight', status: 'BLOCKED',
    issues: [{ code: 'PREFLIGHT_PROVIDER_REQUIRED' }] });
}, 60_000);

async function writeSetups(env: Awaited<ReturnType<typeof environment>>, setups: ReadySetup[]) {
  await writeFile(env.paths.setups, JSON.stringify(setups));
}
