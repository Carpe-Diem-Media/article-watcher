import { byteLength, isTermId, sameSite, type RoutingPolicy, type RoutingSite } from './policy';

interface ObservedTerm {
  termId: number;
  slug: string;
  taxonomy: string;
  parentId: number;
}

export interface TaxonomySnapshot {
  site: RoutingSite;
  observedAt: string;
  readAuthority: string;
  terms: readonly ObservedTerm[];
}

export interface TaxonomyReader {
  // Read exact IDs, including empty terms, from the attested installation.
  read(site: RoutingSite, exactTermIds: readonly number[]): Promise<TaxonomySnapshot>;
}

export type AuthorizeTaxonomyRead = (evidence: {
  site: RoutingSite; readAuthority: string; observedAt: string; termIds: readonly number[];
}) => Promise<boolean>;

export type TaxonomyVerification =
  | { kind: 'verified'; evidence: { observedAt: string; readAuthority: string } }
  | { kind: 'hold'; code: 'invalid_taxonomy' | 'taxonomy_drift' };

export async function verifyTaxonomy(
  policy: RoutingPolicy, reader: TaxonomyReader, authorize: AuthorizeTaxonomyRead,
): Promise<TaxonomyVerification> {
  const invalid = { kind: 'hold', code: 'invalid_taxonomy' } as const;
  const termIds = policy.categories.map(term => term.termId);
  try {
    const { site, terms, observedAt, readAuthority } = structuredClone(
      await reader.read(structuredClone(policy.site), [...termIds]),
    );
    if (!sameSite(site, policy.site) || typeof observedAt !== 'string' ||
      new Date(observedAt).toISOString() !== observedAt ||
      typeof readAuthority !== 'string' || !readAuthority.trim() || byteLength(readAuthority) > 1024 ||
      !Array.isArray(terms) || terms.length !== termIds.length ||
      !(await authorize({ site: structuredClone(site), observedAt, readAuthority, termIds: [...termIds] }))) return invalid;
    const observed = new Map<number, ObservedTerm>();
    for (const term of terms) {
      if (!term || !isTermId(term.termId) || observed.has(term.termId) ||
        typeof term.slug !== 'string' || !term.slug || typeof term.taxonomy !== 'string' || !term.taxonomy ||
        (term.parentId !== 0 && !isTermId(term.parentId))) return invalid;
      observed.set(term.termId, term);
    }
    if (termIds.some(id => !observed.has(id))) return invalid;
    for (const expected of policy.categories) {
      const term = observed.get(expected.termId)!;
      if (term.slug !== expected.slug || term.taxonomy !== expected.taxonomy || term.parentId !== expected.parentId) {
        return { kind: 'hold', code: 'taxonomy_drift' };
      }
    }
    return { kind: 'verified', evidence: { observedAt, readAuthority } };
  } catch {
    return invalid;
  }
}
