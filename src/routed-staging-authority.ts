/** Supervised routed receipts. Trust keys come from the independently reviewed host composition. */
import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from './routing/canonical';
import { isDigest, isKey } from './routing/policy';
import { preparedArticleKey } from './article-pipeline';
import type { PackageRoute, RoutePackageAuthority } from './routing/route-package';
import type { RoutedGraphNamespace } from './staging-preflight';
import type { ReadySetup } from './trusted-ready';
import type { SignedReceipt } from './trusted-ready-provider';

const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
export const routedStagingReceiptDigest = (value: unknown) => hash(canonicalJson(value));

const roles = {
  setup: 'owner', campaign: 'source', policyApproval: 'policyReviewer', policyActivation: 'policyOperator',
  observation: 'observer', qualification: 'reviewer', editor: 'editor', producer: 'producer',
  ready: 'reviewer', historical: 'reviewer',
  providerObservation: 'observer', initialPass: 'reviewer', finalPass: 'reviewer', peerDisposition: 'reviewer',
  preparationExecution: 'owner', handoffExecution: 'owner', handoffEffect: 'reviewer', handoffContinuation: 'reviewer',
  preparedEditor: 'editor', preparedProducer: 'producer',
} as const;
type Purpose = keyof typeof roles | 'passAcceptance';
export type RoutedAuthorityRef = { purpose: Purpose; digest: string };
export type RoutedTrust = Readonly<Record<(typeof roles)[keyof typeof roles], KeyObject>>;
export type RoutedAdmission = {
  setup: ReadySetup;
  namespace: RoutedGraphNamespace;
  route: PackageRoute;
  receipts: {
    setup: SignedReceipt;
    campaign?: SignedReceipt;
    policyApproval: SignedReceipt;
    policyActivation: SignedReceipt;
  };
};

export function requireRouted(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}

export function createRoutedStagingAuthority(host: {
  keys: RoutedTrust;
  acceptanceKey?: KeyObject;
  sourceSha: string;
  databaseId: string;
  now(): number;
  /** Check withdrawal against an independent, current authority store. */
  isCurrent(role: Purpose, receiptDigest: string): Promise<boolean>;
}) {
  const { sourceSha, databaseId, now, isCurrent, acceptanceKey } = host;
  const keys = { ...host.keys };
  const publicKeys = [...new Set(Object.values(roles))].map(role => {
    const key = keys[role];
    requireRouted(key?.type === 'public' && key.asymmetricKeyType === 'ed25519', 'ROUTED_TRUST_KEY_INVALID');
    return key.export({ type: 'spki', format: 'der' }).toString('base64');
  });
  if (acceptanceKey) {
    requireRouted(acceptanceKey.type === 'public' && acceptanceKey.asymmetricKeyType === 'ed25519', 'ROUTED_TRUST_KEY_INVALID');
    publicKeys.push(acceptanceKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  }
  requireRouted(new Set(publicKeys).size === publicKeys.length, 'ROUTED_TRUST_ROLES_MUST_BE_DISTINCT');
  requireRouted(/^[a-f0-9]{40}$/.test(sourceSha) && databaseId.trim(), 'ROUTED_HOST_IDENTITY_INVALID');

  function receiptPayload(purpose: Purpose, subject: unknown, issuedAt: number, expiresAt: number) {
    const version = ['providerObservation', 'initialPass', 'finalPass', 'peerDisposition', 'preparedEditor', 'preparedProducer', 'passAcceptance'].includes(purpose) ? 1 : 2;
    return canonicalJson({
      kind: `article-watcher-routed-${purpose}-v${version}`, sourceSha, databaseId, issuedAt, expiresAt, subject,
    });
  }

  async function assertCurrent(purpose: Purpose, digest: string) {
    requireRouted(await isCurrent(purpose, digest) === true, 'ROUTED_AUTHORITY_WITHDRAWN');
  }

  async function authenticate(purpose: Purpose, receipt: SignedReceipt, subject: unknown, acceptedAt?: number) {
    requireRouted(receipt && isDeepStrictEqual(Object.keys(receipt).sort(), ['payload', 'signature']) &&
      typeof receipt.payload === 'string' && Buffer.byteLength(receipt.payload) <= 256_000 &&
      typeof receipt.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(receipt.signature),
    'ROUTED_RECEIPT_INVALID');
    const key = purpose === 'passAcceptance' ? acceptanceKey : keys[roles[purpose]];
    requireRouted(key, 'ROUTED_TRUST_KEY_INVALID');
    const signature = Buffer.from(receipt.signature, 'base64');
    requireRouted(signature.toString('base64') === receipt.signature &&
      verify(null, Buffer.from(receipt.payload), key, signature), 'ROUTED_SIGNATURE_INVALID');
    const payload = JSON.parse(receipt.payload);
    const { issuedAt, expiresAt } = payload;
    const expected = receiptPayload(purpose, subject, issuedAt, expiresAt);
    requireRouted(receipt.payload === expected, 'ROUTED_RECEIPT_BINDING_INVALID');
    const digest = hash(receipt.payload);
    await assertCurrent(purpose, digest);
    const wallTime = now();
    const time = acceptedAt ?? wallTime;
    requireRouted([wallTime, time, issuedAt, expiresAt].every(Number.isSafeInteger) &&
      time <= wallTime && issuedAt <= time && time < expiresAt, 'ROUTED_AUTHORITY_STALE');
    return { digest, issuedAt, expiresAt };
  }

  async function admit(input: RoutedAdmission, acceptedAt?: number) {
    const job = structuredClone(input);
    const { setup, route, namespace, receipts } = job;
    const { decision } = route;
    const { site, policy, child } = decision;
    const d = setup.destination;
    const origin = new URL(d.wpOrigin);
    const key = preparedArticleKey(setup.company, setup.job);
    requireRouted(namespace.layout === 'company-first-v1' && typeof namespace.rootId === 'string' && namespace.rootId.trim() &&
      typeof namespace.companyId === 'string' && namespace.companyId.trim() &&
      namespace.lanes['00-raw-unedited'] === setup.raw.parent && namespace.lanes['01-ready-for-wp'] === setup.ready.parent &&
      namespace.lanes['02-drafts-created'] === d.archiveParent && setup.admissionMode === 'route-aware-v2' && decision.admissionMode === 'route-aware-v2' &&
      decision.profile === 'sponsored' && setup.sourceSha === sourceSha && setup.databaseId === databaseId &&
      isKey(setup.company) && isKey(setup.job) && decision.company === setup.company && decision.job === setup.job &&
      isDigest(setup.editorialRevision) && decision.sourceRevision === setup.editorialRevision &&
      origin.origin === d.wpOrigin && origin.protocol === 'https:' &&
      d.wpEndpoint === d.wpOrigin + '/wp-json/mcp/novamira' && site.origin === d.wpOrigin && site.endpoint === d.wpEndpoint &&
      site.databaseFingerprint === d.databaseFingerprint && site.uploadsFingerprint === d.uploadsFingerprint &&
      [site.databaseFingerprint, site.uploadsFingerprint, policy.digest, route.intakeAuthorityDigest].every(isDigest) &&
      ['staging', 'isolated-test'].includes(site.environment) && isKey(site.siteKey) && isKey(policy.key) && isKey(policy.revision) &&
      child.termId === d.category && Number.isSafeInteger(d.category) && d.category > 1 &&
      route.decisionDigest === routedStagingReceiptDigest(decision) &&
      route.decisionId === routedStagingReceiptDigest([setup.company, setup.job, route.decisionDigest]) &&
      setup.originals.length > 0 &&
      setup.originals.every(file => file.parent === setup.raw.id && file.etag && isDigest(file.sha256)),
    'ROUTED_SETUP_INVALID');
    const binding = { key, setupDigest: routedStagingReceiptDigest(setup), routeDigest: routedStagingReceiptDigest(route),
      namespaceDigest: routedStagingReceiptDigest(namespace), profile: 'sponsored', mode: 'route-aware-v2' };
    const policySubject = { site, policy, fence: route.activeFence };
    const approval = await authenticate('policyApproval', receipts.policyApproval, { site, policy }, acceptedAt);
    await Promise.all([
      authenticate('setup', receipts.setup, binding, acceptedAt),
      authenticate('policyActivation', receipts.policyActivation, { ...policySubject, approvalDigest: approval.digest }, acceptedAt),
      ...(decision.campaignId === undefined
        ? (requireRouted(!receipts.campaign, 'UNEXPECTED_CAMPAIGN_AUTHORITY'), [])
        : [authenticate('campaign', receipts.campaign!, { ...binding, campaignId: decision.campaignId }, acceptedAt)]),
    ]);
    return { ...job, key, binding };
  }

  /** Can authenticate reads through RoutePackages. Every transition and effect is denied. */
  function routeAuthority(input: RoutedAdmission): RoutePackageAuthority {
    const job = structuredClone(input);
    async function bound(setup: ReadySetup) {
      return isDeepStrictEqual(setup, job.setup) && !!await admit(job);
    }
    return {
      async mode(setup) { return await bound(setup) ? 'route-aware-v2' : null; },
      async authorize({ setup, route, phase }) {
        return phase === 'qualification' && isDeepStrictEqual(route, job.route) && await bound(setup);
      },
    };
  }

  function bindAcceptanceSigner(key: KeyObject) {
    requireRouted(acceptanceKey && key?.type === 'private' && key.asymmetricKeyType === 'ed25519' &&
      createPublicKey(key).equals(acceptanceKey), 'ROUTED_ACCEPTANCE_KEY_INVALID');
    return (subject: unknown, acceptedAt: number): SignedReceipt => {
      const payload = receiptPayload('passAcceptance', subject, acceptedAt, acceptedAt + 60_000);
      return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
    };
  }

  return { admit, bindAcceptanceSigner, authenticate, receiptPayload, routeAuthority, now, sourceSha, databaseId };
}
export type RoutedStagingAuthority = ReturnType<typeof createRoutedStagingAuthority>;
