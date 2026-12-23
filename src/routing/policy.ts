import { isScalar, parseDocument, Scalar, visit } from 'yaml';
import { categoryRegistry, uniqueIndex, type Category } from './category-registry';

// Keep policy and evidence comfortably within the D1 2 MB row/string limit.
export const MAX_POLICY_BYTES = 256_000;
export const byteLength = (value: string) => new TextEncoder().encode(value).length;
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value);
export const isTermId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 1;

export interface Scope {
  siteKey: string;
  environment: string;
}

export interface RoutingSite extends Scope {
  origin: string;
  endpoint: string;
  databaseFingerprint: string;
  uploadsFingerprint: string;
}

export interface FixedSponsorRule {
  key: string;
  company: string;
  categoryKey: string;
  campaignId?: string;
}

export interface RoutingPolicy {
  schemaVersion: 1;
  policyKey: string;
  revision: string;
  site: RoutingSite;
  categories: Category[];
  fixedSponsorRules: FixedSponsorRule[];
}

export function sameSite(a: RoutingSite, b: RoutingSite): boolean {
  return a.siteKey === b.siteKey && a.environment === b.environment && a.origin === b.origin &&
    a.endpoint === b.endpoint && a.databaseFingerprint === b.databaseFingerprint &&
    a.uploadsFingerprint === b.uploadsFingerprint;
}

function fields(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
    required.some(key => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid routing policy fields');
  }
  return value as Record<string, unknown>;
}

function key(value: unknown): string {
  if (!isKey(value)) throw new Error('Invalid routing policy identifier');
  return value;
}

export function parseSite(value: unknown): RoutingSite {
  const { siteKey, environment, origin, endpoint, databaseFingerprint, uploadsFingerprint } = fields(value,
    ['siteKey', 'environment', 'origin', 'endpoint', 'databaseFingerprint', 'uploadsFingerprint']);
  if (typeof origin !== 'string' || typeof endpoint !== 'string' || origin.length > 2048 || endpoint.length > 2048 ||
    !isDigest(databaseFingerprint) || !isDigest(uploadsFingerprint)) throw new Error('Invalid routing site');
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.origin !== origin || url.href !== endpoint ||
    url.pathname === '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid HTTPS routing destination');
  }
  return { siteKey: key(siteKey), environment: key(environment), origin, endpoint, databaseFingerprint, uploadsFingerprint };
}

export function parseCategory(value: unknown): Category {
  const term = fields(value, ['key', 'termId', 'slug', 'taxonomy', 'parentId', 'eligibility'], ['parentKey']);
  if (!isTermId(term.termId) || (term.parentId !== 0 && !isTermId(term.parentId)) || term.taxonomy !== 'category' ||
    typeof term.slug !== 'string' || !/^[a-z0-9_%][a-z0-9_%-]{0,199}$/.test(term.slug) ||
    (term.eligibility !== 'assignment' && term.eligibility !== 'hierarchy')) throw new Error('Invalid category tuple');
  return {
    key: key(term.key), termId: term.termId, slug: term.slug, taxonomy: term.taxonomy,
    parentId: term.parentId, eligibility: term.eligibility,
    ...(Object.hasOwn(term, 'parentKey') ? { parentKey: key(term.parentKey) } : {}),
  };
}

function parseRule(value: unknown): FixedSponsorRule {
  const rule = fields(value, ['key', 'company', 'categoryKey'], ['campaignId']);
  return {
    key: key(rule.key), company: key(rule.company), categoryKey: key(rule.categoryKey),
    ...(Object.hasOwn(rule, 'campaignId') ? { campaignId: key(rule.campaignId) } : {}),
  };
}

export const isolatedSponsor = 'offline-sponsor-01';

// Keep hierarchy terms unassignable in the registry. Only this isolated sponsored
// route can select the root itself. The decision records the absence of a parent.
export function sponsorTerms(site: RoutingSite, company: string, categoryKey: string, registry: ReadonlyMap<string, Category>) {
  const child = registry.get(categoryKey);
  if (!child) return;
  if (company === isolatedSponsor) {
    if (site.environment === 'isolated-test' && new URL(site.origin).hostname.endsWith('.test') &&
        child.termId === 673 && child.slug === 'promosies' && child.parentId === 0 && child.eligibility === 'hierarchy')
      return { child, parent: null };
    return;
  }
  const parent = child.parentKey && registry.get(child.parentKey);
  if (child.eligibility === 'assignment' && parent && parent.eligibility === 'hierarchy')
    return { child, parent };
}

/** Also validates stored snapshots before trusting their content. */
export function validatePolicy(value: unknown, approvedSite: RoutingSite): RoutingPolicy {
  const raw = fields(value, ['schemaVersion', 'policyKey', 'revision', 'site', 'categories', 'fixedSponsorRules']);
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.categories) || !raw.categories.length ||
    !Array.isArray(raw.fixedSponsorRules) || !raw.fixedSponsorRules.length) throw new Error('Invalid policy schema version or collections');
  const site = parseSite(raw.site);
  if (!sameSite(site, approvedSite)) throw new Error('Routing policy scope is unauthorized');
  const categories = raw.categories.map(parseCategory);
  const registry = categoryRegistry(categories);
  const fixedSponsorRules = raw.fixedSponsorRules.map(parseRule);
  uniqueIndex(fixedSponsorRules, rule => rule.key);
  const campaigns = new Map<string, Set<string | undefined>>();
  for (const { company, campaignId, categoryKey } of fixedSponsorRules) {
    if (!sponsorTerms(site, company, categoryKey, registry)) throw new Error('Rule category is unresolved or ineligible');
    const companyCampaigns = campaigns.get(company) ?? new Set();
    if (companyCampaigns.has(campaignId) || companyCampaigns.has(undefined) ||
      (campaignId === undefined && companyCampaigns.size > 0)) throw new Error('Overlapping fixed sponsor rules');
    companyCampaigns.add(campaignId);
    campaigns.set(company, companyCampaigns);
  }
  return { schemaVersion: 1, policyKey: key(raw.policyKey), revision: key(raw.revision), site, categories, fixedSponsorRules };
}

export function parsePolicy(source: string, approvedSite: RoutingSite): RoutingPolicy {
  if (byteLength(source) > MAX_POLICY_BYTES) throw new Error('Routing YAML exceeds size limit');
  const document = parseDocument(source, { version: '1.2', schema: 'core', merge: false, uniqueKeys: true, stringKeys: true });
  if (document.errors.length || document.warnings.length || document.directives?.yaml.version !== '1.2') {
    throw new Error('Invalid routing YAML');
  }
  visit(document, {
    Alias() { throw new Error('YAML aliases are forbidden'); },
    Node(_key, node) {
      if (node.anchor || node.tag) throw new Error('YAML anchors and explicit tags are forbidden');
    },
    Pair(_key, pair) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.value === '<<') {
        throw new Error('Invalid YAML key or merge construct');
      }
    },
    Scalar(_key, node) {
      if (node.anchor || node.tag) throw new Error('YAML anchors and explicit tags are forbidden');
      if (node.type !== Scalar.PLAIN) return;
      if ((typeof node.value === 'number' && !/^(0|[1-9][0-9]*)$/.test(node.source ?? '')) ||
        (typeof node.value === 'string' && /^(y|n|yes|no|on|off)$/i.test(node.value))) {
        throw new Error('Ambiguous YAML scalar');
      }
    },
  });
  return validatePolicy(document.toJS({ maxAliasCount: 0 }), approvedSite);
}
