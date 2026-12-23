import { byteLength, isTermId, sameSite, type RoutingPolicy, type RoutingSite } from './policy';

interface ObservedTerm {
  termId: number;
  slug: string;
  taxonomy: string;
  parentId: number;
}

export interface TaxonomyReadRequest {
  site: RoutingSite;
  termIds: readonly number[];
  readId: string;
  startedAt: string;
}

export interface TaxonomySnapshot {
  site: RoutingSite;
  readId: string;
  observedAt: string;
  readAuthority: string;
  terms: readonly ObservedTerm[];
}

export interface TaxonomyReader {
  /**
   * Observe these exact IDs, including empty terms, for this read. Stamp receipt
   * of the current observation in the caller's UTC clock domain. Cached terms
   * cannot be reissued as the result of a new read.
   */
  read(request: TaxonomyReadRequest): Promise<TaxonomySnapshot>;
}

export type TaxonomyReceipt = Pick<TaxonomySnapshot, 'readId' | 'observedAt' | 'readAuthority'> & {
  startedAt: string;
  completedAt: string;
};

/** Attest current authority and provenance for this exact request and its returned tuples. */
export type AuthorizeTaxonomyRead = (evidence: TaxonomyReadRequest & TaxonomySnapshot & TaxonomyReceipt) => Promise<boolean>;

export type TaxonomyVerification =
  | { kind: 'verified'; evidence: TaxonomyReceipt }
  | { kind: 'hold'; code: 'invalid_taxonomy' | 'taxonomy_drift' };

export async function verifyTaxonomy(
  policy: Pick<RoutingPolicy, 'site' | 'categories'>, reader: TaxonomyReader, authorize: AuthorizeTaxonomyRead, propagateDependencyErrors = false,
): Promise<TaxonomyVerification> {
  const invalid = { kind: 'hold', code: 'invalid_taxonomy' } as const;
  const termIds = policy.categories.map(term => term.termId);
  const request: TaxonomyReadRequest = {
    site: policy.site, termIds, readId: crypto.randomUUID(), startedAt: new Date().toISOString(),
  };
  try {
    const snapshot = await reader.read(structuredClone(request));
    const completedAt = new Date().toISOString();
    const { site, terms, observedAt, readAuthority, readId } = structuredClone(snapshot);
    if (readId !== request.readId || !sameSite(site, policy.site) || typeof observedAt !== 'string' ||
      new Date(observedAt).toISOString() !== observedAt ||
      Date.parse(observedAt) < Date.parse(request.startedAt) || Date.parse(observedAt) > Date.parse(completedAt) ||
      typeof readAuthority !== 'string' || !readAuthority.trim() || byteLength(readAuthority) > 1024 ||
      !Array.isArray(terms) || terms.length !== termIds.length) return invalid;
    const observed = new Map<number, ObservedTerm>();
    for (const term of terms) {
      if (!term || !isTermId(term.termId) || observed.has(term.termId) ||
        typeof term.slug !== 'string' || !term.slug || typeof term.taxonomy !== 'string' || !term.taxonomy ||
        (term.parentId !== 0 && !isTermId(term.parentId))) return invalid;
      const { termId, slug, taxonomy, parentId } = term;
      observed.set(termId, { termId, slug, taxonomy, parentId });
    }
    if (termIds.some(id => !observed.has(id))) return invalid;
    const receipt = { readId, observedAt, readAuthority, startedAt: request.startedAt, completedAt };
    const evidence = { ...request, ...receipt, terms: termIds.map(id => observed.get(id)!) };
    if (await authorize(structuredClone(evidence)) !== true) return invalid;
    for (const expected of policy.categories) {
      const term = observed.get(expected.termId)!;
      if (term.slug !== expected.slug || term.taxonomy !== expected.taxonomy || term.parentId !== expected.parentId) {
        return { kind: 'hold', code: 'taxonomy_drift' };
      }
    }
    return { kind: 'verified', evidence: receipt };
  } catch (error) {
    if (propagateDependencyErrors) throw error;
    return invalid;
  }
}
