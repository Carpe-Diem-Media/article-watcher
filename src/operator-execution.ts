/**
 * Independently invoked operator stages for the two-company pilot.
 *
 * Each stage reads a credential-free config and an operator-owned wrapper outside this repository.
 * The wrapper supplies public keys, signing callbacks, human decision callbacks and provider transports.
 * This module never reads credentials, never constructs a live transport and never chains stages.
 */
import { createHash, type KeyObject } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { openLocalDatabase } from './external-e2e-database';
import { createDispatchComposition, isTerminalReplay, type DispatchCompositionOptions } from './dispatch-provider';
import { preparedArticleKey } from './article-pipeline';
import { preflightStagingPair } from './staging-preflight';
import { composeTrustedReady, type createReadyAuthority, type SignedReceipt } from './trusted-ready-provider';
import type { ReadySetup } from './trusted-ready';
import type { TrustedReadyGraphTransport } from './trusted-ready-graph';

export const OPERATOR_CONFIG_SCHEMA = 'article-watcher-operator-config-v1';
export const OPERATOR_RESULT_SCHEMA = 'article-watcher-operator-result-v1';
/** The locked pilot destination. No HTTP transport exception is accepted. */
export const PILOT_WORDPRESS_ENDPOINT = 'https://localhost:10443/wp-json/mcp/novamira';

const COMPANIES = ['company-1', 'company-2'] as const;
const STAGES = ['inventory', 'prepare', 'preflight', 'dispatch', 'verify'] as const;
const CONFIG_KEYS = ['schema', 'databaseId', 'sourceSha', 'stateDirectory', 'wordpressEndpoint', 'setups', 'wrapper', 'receipts'];
const RECEIPT_KEYS = ['grants', 'approval', 'approvalReceipt', 'executionReceipt', 'readOnlyReceipt', 'preflightAuthority',
  'recoveries', 'ownershipRecoveries', 'recoveryEvidence'];

export type OperatorStage = (typeof STAGES)[number];
type Company = (typeof COMPANIES)[number];
export type OperatorStatus = 'PASS' | 'HELD' | 'FAIL' | 'BLOCKED';

export interface OperatorConfig {
  schema: typeof OPERATOR_CONFIG_SCHEMA;
  databaseId: string;
  sourceSha: string;
  /** Private directory holding the local D1 state (`d1/`), producer journal and dispatch locks. */
  stateDirectory: string;
  wordpressEndpoint: typeof PILOT_WORDPRESS_ENDPOINT;
  /** JSON array with exactly the company-1 then company-2 READY setups. */
  setups: string;
  /** Absolute path to the operator-owned wrapper. It must live outside this repository. */
  wrapper: string;
  /** Absolute paths to signed receipts or exact approval bytes. Credentials are never accepted here. */
  receipts: {
    grants?: Partial<Record<Company, string>>;
    approval?: string;
    approvalReceipt?: string;
    executionReceipt?: string;
    readOnlyReceipt?: string;
    preflightAuthority?: string;
    recoveries?: string;
    ownershipRecoveries?: string;
    recoveryEvidence?: string;
  };
}

/** Everything the wrapper injects. Members are required only by the stages that use them. */
export interface OperatorProviders {
  now?(): number;
  keys: { authority: KeyObject; editor: KeyObject; producer: KeyObject; approval: KeyObject;
    execution: KeyObject; evidence: KeyObject; recovery?: KeyObject };
  signCheckpoint?: Parameters<typeof composeTrustedReady>[0]['signCheckpoint'];
  /** Human editorial callback. It is the only source of editorial decisions; nothing is approved automatically. */
  requestDecision?: Parameters<typeof createReadyAuthority>[0]['requestDecision'];
  producerTransport?(setup: ReadySetup): TrustedReadyGraphTransport;
  dispatch?: {
    currentAuthority: DispatchCompositionOptions['currentAuthority'];
    graph: DispatchCompositionOptions['graph'];
    wordpressTeams: DispatchCompositionOptions['wordpressTeams'];
    workflowSha256: DispatchCompositionOptions['workflowSha256'];
  };
  preflight?: { dependencies: Parameters<typeof preflightStagingPair>[2]; download?: typeof fetch };
}

export interface OperatorContext {
  stage: OperatorStage;
  config: OperatorConfig;
  setups: [ReadySetup, ReadySetup];
  db: D1Database;
}

export interface OperatorOptions {
  /** Loads the wrapper module. Defaults to importing the absolute path. */
  importWrapper?(path: string): Promise<Record<string, unknown>>;
}

export interface OperatorIssue { code: string }
export interface OperatorCompanyResult {
  company: Company; status: string; code?: string; manifestDigest?: string; rowDigest?: string; destinationDigest?: string;
}
export interface OperatorResult {
  schema: typeof OPERATOR_RESULT_SCHEMA;
  stage: string;
  status: OperatorStatus;
  companies: OperatorCompanyResult[];
  issues: OperatorIssue[];
}

/** Missing or invalid configuration and authority. These stop a stage before any provider is touched. */
class Blocked extends Error {}
function block(code: string): never { throw new Blocked(code); }

/** Key members each stage uses. Inventory is the only stage that needs no public key. */
const STAGE_KEYS: Record<OperatorStage, string[]> = {
  inventory: [],
  prepare: ['authority', 'editor', 'producer'],
  preflight: ['authority'],
  dispatch: ['approval', 'execution', 'evidence', 'producer', 'editor'],
  verify: ['approval', 'execution', 'evidence', 'producer', 'editor'],
};
const required = <T>(value: T | undefined, code: string): T => value ?? block(code);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Only recognized composition codes leave this module. Free-text provider errors use a generic fallback. */
const KNOWN_CODES: ReadonlySet<string> = new Set([
  'AUTHORITY_BINDING_INVALID', 'AUTHORITY_SCOPE_INVALID', 'AUTHORITY_STALE', 'COMPOSITION_BINDING_INVALID',
  'CROSS_COMPANY_ALIAS', 'CURRENT_AUTHORITY_INVALID', 'CURRENT_AUTHORITY_MAX_AGE_INVALID',
  'DISPATCH_APPROVAL_BINDING_INVALID', 'DISPATCH_APPROVAL_INVALID', 'DISPATCH_AUTHORITY_CHANGED',
  'DISPATCH_CLAIM_INVALID', 'DISPATCH_COMPOSITION_INVALID', 'DISPATCH_ENTRY_CHANGED', 'DISPATCH_OWNERSHIP_BUSY',
  'DISPATCH_PAIR_INVALID', 'DISPATCH_PROVIDER_FAILURE', 'DISPATCH_RESULTS_HELD', 'DISPATCH_SIGNING_KEYS_INVALID',
  'DISPATCH_WORDPRESS_PAIR_BINDING_INVALID', 'EDITOR_BINDING_INVALID', 'EDITOR_JOURNAL_CONFLICT',
  'EXECUTION_AUTHORIZATION_EXPIRED', 'EXECUTION_AUTHORIZATION_INVALID', 'EXECUTION_AUTHORIZATION_NOT_YET_VALID',
  'HISTORICAL_DECISION_ONLY', 'IMMUTABLE_CHECKPOINT_CONFLICT', 'IMPORT_MEDIA_CHECKPOINT_INVALID',
  'INDEPENDENT_TRUST_KEYS_REQUIRED', 'JOURNAL_BINDING_INVALID', 'JOURNAL_READBACK_CONFLICT',
  'JOURNAL_SIGNER_CONFLICT', 'OWNERSHIP_CHANGED_DURING_RECOVERY', 'OWNERSHIP_HELD_EXPLICIT_RECOVERY_REQUIRED',
  'OWNERSHIP_LOST', 'OWNERSHIP_RECOVERY_IN_PROGRESS', 'PAIR_AUTHORITY_REQUIRED', 'PAIR_BINDING_INVALID',
  'PREVIOUS_WRITER_STILL_RUNNING', 'PRIVATE_DIRECTORY_REQUIRED', 'PRIVATE_FILE_INVALID',
  'PRODUCER_EDITOR_PROOF_INVALID', 'PRODUCER_JOURNAL_BINDING_INVALID', 'PRODUCER_JOURNAL_INVALID',
  'PRODUCER_KEY_MUST_BE_INDEPENDENT', 'PRODUCER_SCOPE_INVALID', 'READ_ONLY_AUTHORIZATION_INVALID',
  'READ_ONLY_AUTHORIZATION_REQUIRED', 'READY_ARTICLE_MISSING', 'READY_IMAGE_PROVENANCE_INVALID',
  'RECEIPT_PAYLOAD_INVALID', 'RECEIPT_SIGNATURE_INVALID', 'RECOVERY_AUTHORIZATION_INVALID',
  'RECOVERY_AUTHORIZATION_REQUIRED', 'RECOVERY_BINDING_INVALID', 'RECOVERY_FOLDER_LOCATION_INVALID',
  'RECOVERY_HISTORY_INVALID', 'RECOVERY_INSPECTION_UNAVAILABLE', 'RECOVERY_MANIFEST_INVALID',
  'RECOVERY_MEDIA_BINDING_INVALID', 'RECOVERY_MEDIA_WAIVER_INVALID', 'RECOVERY_OUTCOME_UNVERIFIED',
  'RECOVERY_PACKAGE_BINDING_INVALID', 'RECOVERY_PACKAGE_INCOMPLETE', 'RECOVERY_PACKAGE_INVENTORY_INVALID',
  'RECOVERY_RAW_CONTENT_INVALID', 'RECOVERY_RAW_INVENTORY_INVALID', 'RECOVERY_READBACK_AMBIGUOUS',
  'RECOVERY_READBACK_CHANGED', 'RECOVERY_READ_ONLY', 'SESSION_KEY_INVALID', 'SETUP_CHANGED',
]);

function codeOf(error: unknown, fallback = 'UNEXPECTED_FAILURE') {
  const message = error instanceof Error ? error.message : '';
  return KNOWN_CODES.has(message) ? message : fallback;
}

const companyOf = (setup: ReadySetup): Company =>
  COMPANIES.find(company => company === setup.company) ?? block('COMPANY_BINDING_INVALID');

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], code: string) {
  if (Object.keys(value).some(key => !allowed.includes(key))) block(code);
}

function absolutePath(value: unknown, code: string) {
  if (typeof value !== 'string' || !isAbsolute(value)) block(code);
  return value;
}

async function readJson(path: string, names: { missing: string; invalid: string }): Promise<unknown> {
  const text = await readFile(path, 'utf8').catch(() => block(names.missing));
  try { return JSON.parse(text) as unknown; } catch { return block(names.invalid); }
}

/** Signed receipts are opaque envelopes here. Their signatures are verified inside the composition. */
async function readReceipt(path: string | undefined): Promise<SignedReceipt> {
  const value = await readJson(required(path, 'STAGE_AUTHORITY_MISSING'),
    { missing: 'STAGE_AUTHORITY_MISSING', invalid: 'STAGE_AUTHORITY_INVALID' });
  if (!isRecord(value) || typeof value.payload !== 'string' || typeof value.signature !== 'string')
    block('STAGE_AUTHORITY_INVALID');
  return value as unknown as SignedReceipt;
}

async function readReceiptMap(path: string | undefined): Promise<Record<string, SignedReceipt> | undefined> {
  if (path === undefined) return undefined;
  const value = await readJson(path, { missing: 'STAGE_AUTHORITY_MISSING', invalid: 'STAGE_AUTHORITY_INVALID' });
  if (!isRecord(value)) block('STAGE_AUTHORITY_INVALID');
  return value as Record<string, SignedReceipt>;
}

async function readText(path: string | undefined) {
  return readFile(required(path, 'STAGE_AUTHORITY_MISSING'), 'utf8').catch(() => block('STAGE_AUTHORITY_MISSING'));
}

/** Reject separately signed approvals whose complete ordered setup pair differs from the operator config. */
function assertApprovalBinding(approval: string, setups: [ReadySetup, ReadySetup]) {
  let entries: unknown;
  try { entries = JSON.parse(approval); } catch { return block('APPROVAL_SETUP_MISMATCH'); }
  if (!Array.isArray(entries) || entries.length !== setups.length) block('APPROVAL_SETUP_MISMATCH');
  setups.forEach((setup, index) => {
    const entry = entries[index];
    if (!isRecord(entry) || !isDeepStrictEqual(entry.setup, setup)) block('APPROVAL_SETUP_MISMATCH');
  });
}

async function loadConfig(path: string): Promise<OperatorConfig> {
  const value = await readJson(path, { missing: 'OPERATOR_CONFIG_MISSING', invalid: 'OPERATOR_CONFIG_INVALID' });
  if (!isRecord(value)) block('OPERATOR_CONFIG_INVALID');
  onlyKeys(value, CONFIG_KEYS, 'OPERATOR_CONFIG_INVALID');
  if (value.schema !== OPERATOR_CONFIG_SCHEMA || typeof value.databaseId !== 'string' || !value.databaseId ||
      typeof value.sourceSha !== 'string' || !/^[a-f0-9]{40}$/.test(value.sourceSha) ||
      value.wordpressEndpoint !== PILOT_WORDPRESS_ENDPOINT || !isRecord(value.receipts))
    block('OPERATOR_CONFIG_INVALID');
  const receipts = value.receipts;
  onlyKeys(receipts, RECEIPT_KEYS, 'OPERATOR_CONFIG_INVALID');
  const grants = receipts.grants;
  if (grants !== undefined) {
    if (!isRecord(grants) || Object.keys(grants).some(key => !COMPANIES.includes(key as Company)))
      block('OPERATOR_CONFIG_INVALID');
    Object.values(grants).forEach(path => absolutePath(path, 'OPERATOR_CONFIG_INVALID'));
  }
  for (const [key, path] of Object.entries(receipts)) if (key !== 'grants') absolutePath(path, 'OPERATOR_CONFIG_INVALID');
  return {
    schema: OPERATOR_CONFIG_SCHEMA, databaseId: value.databaseId, sourceSha: value.sourceSha,
    stateDirectory: absolutePath(value.stateDirectory, 'OPERATOR_CONFIG_INVALID'),
    wordpressEndpoint: PILOT_WORDPRESS_ENDPOINT,
    setups: absolutePath(value.setups, 'OPERATOR_CONFIG_INVALID'),
    wrapper: absolutePath(value.wrapper, 'OPERATOR_CONFIG_INVALID'),
    receipts: receipts as OperatorConfig['receipts'],
  };
}

/** Exact pair binding: company-1 then company-2, expected job names, one database and one destination. */
async function loadSetups(config: OperatorConfig): Promise<[ReadySetup, ReadySetup]> {
  const value = await readJson(config.setups, { missing: 'SETUPS_MISSING', invalid: 'SETUPS_INVALID' });
  if (!Array.isArray(value) || value.length !== 2 || !value.every(isRecord)) block('SETUPS_INVALID');
  const setups = value as unknown as [ReadySetup, ReadySetup];
  COMPANIES.forEach((company, index) => {
    const setup = setups[index];
    if (setup.company !== company || setup.job !== `e2e-20261123-${company}`) block('COMPANY_BINDING_INVALID');
  });
  try {
    for (const setup of setups) {
      if (setup.admissionMode !== undefined && setup.admissionMode !== 'legacy-v1') block('ROUTED_PROVIDER_WRITES_DISABLED');
      if (setup.databaseId !== config.databaseId) block('DATABASE_BINDING_INVALID');
      if (setup.sourceSha !== config.sourceSha) block('SOURCE_SHA_MISMATCH');
      if (setup.destination.wpEndpoint !== config.wordpressEndpoint ||
          setup.destination.wpOrigin !== new URL(config.wordpressEndpoint).origin) block('DESTINATION_BINDING_MISMATCH');
    }
    const ids = setups.flatMap(setup => [setup.raw.id, setup.raw.parent, setup.ready.id, setup.ready.parent,
      setup.destination.archiveParent, ...setup.originals.map(file => file.id)]);
    if (new Set(ids).size !== ids.length) block('CROSS_COMPANY_ALIAS');
  } catch (error) {
    // A setup with a missing object is an invalid binding, not an unexpected failure.
    if (error instanceof Blocked) throw error;
    block('SETUPS_INVALID');
  }
  return setups;
}

/** Repository code must not define its own wrapper, because the wrapper anchors operator trust. */
async function assertWrapperLocation(path: string) {
  // Resolve symlinks first, so a link from outside the repository into it cannot pass as an external wrapper.
  const resolved = await realpath(path).catch(() => path);
  const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
  const offset = relative(root, resolved);
  if (offset === '' || (offset.split(sep)[0] !== '..' && !isAbsolute(offset))) block('WRAPPER_LOCATION_INVALID');
}

async function loadWrapper(path: string, options: OperatorOptions) {
  await assertWrapperLocation(path);
  const module = await (options.importWrapper ?? (file => import(pathToFileURL(file).href)))(path)
    .catch(() => block('WRAPPER_UNAVAILABLE'));
  const factory = module.createOperatorProviders;
  if (typeof factory !== 'function') block('WRAPPER_INVALID');
  return factory as (context: OperatorContext) => OperatorProviders | Promise<OperatorProviders>;
}

function summarize(companies: OperatorCompanyResult[]): OperatorStatus {
  if (companies.some(item => item.status === 'FAIL')) return 'FAIL';
  if (companies.some(item => item.status === 'HELD')) return 'HELD';
  return companies.every(item => item.status === 'PREPARED' || item.status === 'ARCHIVED') ? 'PASS' : 'BLOCKED';
}

async function prepareStage(context: OperatorContext, providers: OperatorProviders) {
  const { config, setups, db } = context;
  const keys = required(providers.keys, 'PROVIDER_REQUIRED');
  const transport = required(providers.producerTransport, 'PRODUCER_TRANSPORT_REQUIRED');
  const signCheckpoint = required(providers.signCheckpoint, 'PRODUCER_SIGNER_REQUIRED');
  const requestDecision = required(providers.requestDecision, 'HUMAN_DECISION_CALLBACK_REQUIRED');
  // Every grant is read before any company is prepared, so a missing authority cannot leave one company half-run.
  const grants = await Promise.all(setups.map(setup =>
    readReceipt(config.receipts.grants?.[companyOf(setup)])));
  const pairDigest = digest(setups);
  const companies: OperatorCompanyResult[] = [];
  for (const [index, setup] of setups.entries()) {
    const company = companyOf(setup);
    try {
      const prepared = await composeTrustedReady({
        setup, pair: setups, db, databaseId: config.databaseId, directory: config.stateDirectory,
        producerKey: keys.producer, signCheckpoint, transport: transport(setup),
        authority: { setup, pairDigest, grant: grants[index], authorityKey: keys.authority, editorKey: keys.editor,
          now: providers.now ?? Date.now, requestDecision },
      })();
      companies.push({ company, status: 'PREPARED', manifestDigest: prepared.manifestDigest, rowDigest: prepared.rowDigest });
    } catch (error) {
      companies.push({ company, status: 'FAIL', code: codeOf(error, 'PREPARE_REJECTED') });
    }
  }
  return { status: summarize(companies), companies, issues: [] as OperatorIssue[] };
}

async function preflightStage(config: OperatorConfig, setups: [ReadySetup, ReadySetup], providers: OperatorProviders,
  approval: string) {
  const preflight = required(providers.preflight, 'PREFLIGHT_PROVIDER_REQUIRED');
  // The download function is passed explicitly so the staging default fetch can never run implicitly.
  const download = required(preflight.download, 'PREFLIGHT_TRANSPORT_REQUIRED');
  const authority = await readJson(required(config.receipts.preflightAuthority, 'STAGE_AUTHORITY_MISSING'),
    { missing: 'STAGE_AUTHORITY_MISSING', invalid: 'STAGE_AUTHORITY_INVALID' });
  if (!isRecord(authority)) block('STAGE_AUTHORITY_INVALID');
  const report = await preflightStagingPair(approval, authority as Parameters<typeof preflightStagingPair>[1],
    preflight.dependencies, download);
  // Preflight keys each company by its prepared article key. Map it back to the bound company slot.
  const companies: OperatorCompanyResult[] = report.companies.map(item => {
    const setup = setups.find(bound => preparedArticleKey(bound.company, bound.job) === item.key);
    if (!setup) block('COMPANY_BINDING_INVALID');
    return { company: companyOf(setup), status: item.issues.length ? 'BLOCKED' : 'PASS', code: item.issues[0]?.code };
  });
  return { status: report.status === 'PASS' ? 'PASS' as const : 'BLOCKED' as const, companies,
    issues: report.issues.map(item => ({ code: item.code })) };
}

/**
 * Shared by dispatch and verify. Verify is terminal replay only: its authority refuses every provider effect,
 * and any attempted effect is counted and fails the stage.
 */
async function dispatchStage(stage: 'dispatch' | 'verify', context: OperatorContext, providers: OperatorProviders,
  approval: string) {
  const { config, setups, db } = context;
  const dispatch = required(providers.dispatch, 'DISPATCH_PROVIDER_REQUIRED');
  const keys = required(providers.keys, 'PROVIDER_REQUIRED');
  const readOnly = stage === 'verify';
  const approvalReceipt = await readReceipt(config.receipts.approvalReceipt);
  const executionReceipt = await readReceipt(config.receipts.executionReceipt);
  const readOnlyReceipt = readOnly ? await readReceipt(config.receipts.readOnlyReceipt) : undefined;
  let refusedEffects = 0;
  const currentAuthority: DispatchCompositionOptions['currentAuthority'] = async authorityContext => {
    if (readOnly && authorityContext.effect) {
      refusedEffects++;
      return block('VERIFY_EFFECT_REFUSED');
    }
    return dispatch.currentAuthority(authorityContext);
  };
  // Verify replays only terminal pairs. Running the composition on a pending pair would write a dispatch claim to D1
  // before any refused effect, and that claim would then hold back a real dispatch.
  if (readOnly) for (const setup of setups) {
    if (!await isTerminalReplay(db, preparedArticleKey(setup.company, setup.job))) block('VERIFY_NOT_TERMINAL');
  }
  const composition = createDispatchComposition({
    approval, approvalReceipt, executionReceipt, readOnlyReceipt,
    approvalKey: keys.approval, executionKey: keys.execution, evidenceKey: keys.evidence,
    producerKey: keys.producer, editorKey: keys.editor, directory: config.stateDirectory, db,
    databaseId: config.databaseId, sourceSha: config.sourceSha, now: providers.now ?? Date.now, currentAuthority,
    graph: dispatch.graph, wordpressTeams: dispatch.wordpressTeams, workflowSha256: dispatch.workflowSha256,
    recoveries: await readReceiptMap(config.receipts.recoveries),
    ownershipRecoveries: await readReceiptMap(config.receipts.ownershipRecoveries),
    recoveryEvidence: await readReceiptMap(config.receipts.recoveryEvidence), recoveryKey: keys.recovery,
  });
  if (composition.entries.length !== setups.length) block('DISPATCH_ENTRY_COUNT_INVALID');
  const results = await composition.run();
  const companies: OperatorCompanyResult[] = composition.entries.map((entry, index) => {
    const company = companyOf(entry.setup);
    const outcome = results[index];
    // A rejected entry is never reported as held. Held is reserved for the composition's own held outcome.
    if (outcome.status === 'rejected') return { company, status: 'FAIL', code: codeOf(outcome.reason, 'DISPATCH_ENTRY_REJECTED') };
    return { company, status: outcome.value.outcome === 'archived' ? 'ARCHIVED' : 'HELD' };
  });
  const status = refusedEffects > 0 ? 'FAIL' : summarize(companies);
  const issues = refusedEffects > 0 ? [{ code: 'VERIFY_EFFECT_ATTEMPTED' }] : [];
  return { status, companies, issues };
}

/**
 * Runs exactly one operator stage. Callers invoke `prepare`, review its digests, collect approvals and then
 * invoke `preflight`, `dispatch` or `verify` separately. No stage calls another.
 */
export async function runOperatorStage(stage: string | undefined, configPath: string | undefined,
  options: OperatorOptions = {}): Promise<OperatorResult> {
  const stageName = STAGES.find(name => name === stage);
  const fail = (status: OperatorStatus, code: string): OperatorResult =>
    ({ schema: OPERATOR_RESULT_SCHEMA, stage: stage ?? 'unknown', status, companies: [], issues: [{ code }] });
  if (!stageName || !configPath) return fail('BLOCKED', 'OPERATOR_STAGE_INVALID');
  let opened: Awaited<ReturnType<typeof openLocalDatabase>> | undefined;
  try {
    const config = await loadConfig(configPath);
    const setups = await loadSetups(config);
    if (stageName === 'inventory') {
      // Inventory validates local bindings only. It does not discover remote resources or contact providers.
      const companies: OperatorCompanyResult[] = setups.map(setup => ({
        company: companyOf(setup), status: 'LOCAL_BINDING_VALID', destinationDigest: digest(setup.destination) }));
      return { schema: OPERATOR_RESULT_SCHEMA, stage: stageName, status: 'PASS', companies, issues: [] };
    }
    const requiresApproval = stageName === 'preflight' || stageName === 'dispatch' || stageName === 'verify';
    const approval = requiresApproval ? await readText(config.receipts.approval) : undefined;
    if (approval !== undefined) assertApprovalBinding(approval, setups);
    const createProviders = await loadWrapper(config.wrapper, options);
    // Only prepare may create the local D1 state. Every later stage requires an existing private checkpoint.
    opened = await openLocalDatabase(join(config.stateDirectory, 'd1'), stageName !== 'prepare')
      .catch(() => block('PRIVATE_D1_CHECKPOINT_REQUIRED'));
    const context: OperatorContext = { stage: stageName, config, setups, db: opened.db };
    const providers = await createProviders(context);
    if (!providers || typeof providers !== 'object') block('WRAPPER_INVALID');
    // Each stage fails closed on the keys it uses, before any stage work starts.
    const keys = (providers.keys ?? {}) as Partial<Record<string, unknown>>;
    for (const name of STAGE_KEYS[stageName]) if (!keys[name]) block('PROVIDER_REQUIRED');
    const outcome = stageName === 'prepare' ? await prepareStage(context, providers)
      : stageName === 'preflight' ? await preflightStage(config, setups, providers, approval!)
      : await dispatchStage(stageName, context, providers, approval!);
    return { schema: OPERATOR_RESULT_SCHEMA, stage: stageName, ...outcome };
  } catch (error) {
    return fail(error instanceof Blocked ? 'BLOCKED' : 'FAIL', error instanceof Blocked ? error.message : codeOf(error));
  } finally {
    await opened?.close();
  }
}
