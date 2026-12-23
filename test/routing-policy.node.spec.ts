import { expect, it } from 'vitest';
import { canonicalJson, policyIdentity } from '../src/routing/canonical';
import { parsePolicy } from '../src/routing/policy';
import { verifyTaxonomy, type TaxonomySnapshot } from '../src/routing/taxonomy';
import { resolveFixedSponsor } from '../src/routing/fixed-sponsor';

import { pilotYaml, site, yaml } from './support/routing-fixture';
const secondRule = '  - key: other\n    company: fictional-sponsor-01\n    categoryKey: feature\n    campaignId: campaign-1\n';
const fixture = () => parsePolicy(yaml, site);
const taxonomy = () => ({
  site, readAuthority: 'isolated-taxonomy-read',
  terms: fixture().categories.map(({ termId, slug, taxonomy, parentId }) => ({ termId, slug, taxonomy, parentId, count: 0 })),
});
const verify = (snapshot: ReturnType<typeof taxonomy> & { observedAt?: string } = taxonomy(), authority = true) =>
  verifyTaxonomy(fixture(), {
    read: async ({ readId, startedAt }) => ({ readId, observedAt: startedAt, ...snapshot }),
  }, async () => authority);

it('canonicalizes RFC 8785 UTF-16 property ordering, number serialization and escaping', () => {
  expect(canonicalJson({ '\ufb33': 'hebrew', '😀': 'emoji', '\r': 'carriage', '€': 'euro' }))
    .toBe('{"\\r":"carriage","€":"euro","😀":"emoji","דּ":"hebrew"}');
  expect(canonicalJson([333333333.33333329, 1e30, 4.50, 2e-3, 1e-27, -0, '\n"']))
    .toBe('[333333333.3333333,1e+30,4.5,0.002,1e-27,0,"\\n\\""]');
  expect(() => canonicalJson('\ud800')).toThrow();
  expect(() => canonicalJson(Infinity)).toThrow();
});

it('hashes equivalent key and collection order the same, and policy changes differently', async () => {
  const original = await policyIdentity(fixture());
  const reverse = yaml.replace('schemaVersion: 1\n', '') + 'schemaVersion: 1\n';
  const policy = parsePolicy(reverse, site);
  expect(await policyIdentity({ ...policy, categories: [...policy.categories].reverse() })).toEqual(original);
  expect(original.digest).toBe('36ff75a10b5ef72e387a1fac2df860e687e9591fccde2e8c1054e369cc1eae94');
  expect((await policyIdentity(parsePolicy(yaml.replace('revision-1', 'revision-2'), site))).digest).not.toBe(original.digest);
  expect((await policyIdentity(parsePolicy(yaml.replace('company: fictional-sponsor-01', 'company: another-sponsor'), site))).digest)
    .not.toBe(original.digest);
});

it.each([
  ['malformed', '[not: valid'], ['multiple documents', yaml + '---\n{}'],
  ['duplicate key', yaml + 'schemaVersion: 1\n'], ['unknown key', yaml + 'precedence: 1\n'],
  ['alias', yaml.replace('revision: revision-1', 'revision: *alias')],
  ['anchor', yaml.replace('revision: revision-1', 'revision: &alias revision-1')],
  ['merge', yaml + '<<: {revision: override}\n'], ['YAML 1.1', '%YAML 1.1\n---\n' + yaml],
  ['explicit tag', yaml.replace('schemaVersion: 1', 'schemaVersion: !!int 1')],
  ['ambiguous int', yaml.replace('82002', '0x14052')], ['quoted int', yaml.replace('82002', '"82002"')],
  ['ambiguous plain scalar', yaml.replace('revision-1', 'on')],
  ['schema version', yaml.replace('schemaVersion: 1', 'schemaVersion: 2')],
  ['wrong site', yaml.replace('siteKey: sponsor-routing-fixture', 'siteKey: different')],
  ['wrong environment', yaml.replace('isolated-test', 'production')],
  ['HTTP', yaml.replaceAll('https:', 'http:')],
  ['unknown category', yaml.replace('categoryKey: feature', 'categoryKey: absent')],
  ['duplicate category ID', yaml.replace('termId: 82001', 'termId: 82002')],
  ['duplicate slug', yaml.replace('slug: sponsor-fixture-group', 'slug: sponsor-fixture-feature')],
  ['parent assignment', yaml.replace('categoryKey: feature', 'categoryKey: group')],
  ['ineligible parent', yaml.replace('eligibility: hierarchy', 'eligibility: assignment')],
  ['missing parent reference', yaml.replace('parentKey: group', 'parentKey: absent')],
  ['parent cycle', yaml.replace('parentId: 0', 'parentId: 82002\n    parentKey: feature')],
  ['wide campaign overlap', yaml + secondRule],
  ['duplicate rule identity', yaml + secondRule.replace('key: other', 'key: fictional-sponsor')],
  ['same campaign overlap', yaml + '    campaignId: campaign-1\n' + secondRule],
  ['invalid predicate', yaml + '    campaignId: [campaign-1, campaign-2]\n'],
])('rejects %s', (_name, source) => {
  expect(() => parsePolicy(source, site)).toThrow();
});

it('validates distinct exact campaigns without imposing YAML order', async () => {
  const a = yaml + '    campaignId: campaign-2\n' + secondRule;
  const start = a.indexOf('  - key: fictional-sponsor');
  const b = a.slice(0, start) + secondRule + a.slice(start, -secondRule.length);
  expect(await policyIdentity(parsePolicy(a, site))).toEqual(await policyIdentity(parsePolicy(b, site)));
  expect(resolveFixedSponsor(parsePolicy(a, site), 'fictional-sponsor-01', 'campaign-2'))
    .toMatchObject({ kind: 'match', rule: { key: 'fictional-sponsor' } });
  expect(resolveFixedSponsor(parsePolicy(a, site), 'fictional-sponsor-01'))
    .toEqual({ kind: 'hold', code: 'invalid_campaign_evidence' });
  expect(resolveFixedSponsor(parsePolicy(a, site), 'fictional-sponsor-01', 'other'))
    .toEqual({ kind: 'hold', code: 'invalid_campaign_evidence' });
});

it('verifies empty hierarchy and exact child and parent identities', async () => {
  const result = await verify();
  expect(result).toMatchObject({ kind: 'verified', evidence: { readAuthority: 'isolated-taxonomy-read' } });
});

it.each([
  ['child slug', 82002, { slug: 'wrong' }], ['child taxonomy', 82002, { taxonomy: 'post_tag' }],
  ['child parent', 82002, { parentId: 82003 }], ['parent slug', 82001, { slug: 'wrong' }],
  ['parent taxonomy', 82001, { taxonomy: 'post_tag' }], ['parent ancestry', 82001, { parentId: 82003 }],
])('detects incompatible %s drift', async (_name, id, change) => {
  const snapshot = taxonomy();
  snapshot.terms = snapshot.terms.map(term => term.termId === id ? { ...term, ...change } : term);
  expect(await verify(snapshot)).toEqual({ kind: 'hold', code: 'taxonomy_drift' });
});

it.each([82001, 82002])('rejects missing term %s', async id => {
  const snapshot = taxonomy();
  snapshot.terms = snapshot.terms.filter(term => term.termId !== id);
  expect(await verify(snapshot)).toEqual({ kind: 'hold', code: 'invalid_taxonomy' });
});

it('rejects incomplete, duplicate, unauthorized and wrong installation evidence', async () => {
  const sample = taxonomy();
  for (const snapshot of [
    { ...sample, observedAt: '' }, { ...sample, readAuthority: '' },
    { ...sample, terms: [...sample.terms, sample.terms[0]] },
    { ...sample, terms: [{ ...sample.terms[0], slug: undefined }, sample.terms[1]] },
    { ...sample, site: { ...site, uploadsFingerprint: 'c'.repeat(64) } },
    { ...sample, site: { ...site, origin: 'https://different.test' } },
  ]) expect(await verify(snapshot as typeof sample)).toEqual({ kind: 'hold', code: 'invalid_taxonomy' });
  expect(await verify(sample, false)).toEqual({ kind: 'hold', code: 'invalid_taxonomy' });
});

it('defensively holds for absent and ambiguous rule matches', () => {
  const policy = fixture();
  expect(resolveFixedSponsor(policy, 'another-company')).toEqual({ kind: 'hold', code: 'missing_matching_rule' });
  expect(resolveFixedSponsor({ ...policy, fixedSponsorRules: [...policy.fixedSponsorRules, ...policy.fixedSponsorRules] },
    'fictional-sponsor-01')).toEqual({ kind: 'hold', code: 'ambiguous_rules' });
});

it.each(['2020-01-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z'])('rejects observation outside its read window (%s)', async observedAt => {
  expect(await verify({ ...taxonomy(), observedAt })).toEqual({ kind: 'hold', code: 'invalid_taxonomy' });
});

it('rejects a cached observation from a previous taxonomy request', async () => {
  let cached: TaxonomySnapshot | undefined;
  const reader = {
    read: async ({ readId, startedAt }: { readId: string; startedAt: string }) => {
      cached ??= { ...taxonomy(), readId, observedAt: startedAt };
      return cached;
    },
  };
  expect(await verifyTaxonomy(fixture(), reader, async () => true)).toMatchObject({ kind: 'verified' });
  expect(await verifyTaxonomy(fixture(), reader, async () => true)).toEqual({ kind: 'hold', code: 'invalid_taxonomy' });
});

it('presents the exact current read, approved site, and both tuples for authorization', async () => {
  const sample = taxonomy();
  const { terms } = sample;
  let requestId: string | undefined;
  const result = await verifyTaxonomy(fixture(), {
    read: async request => {
      requestId = request.readId;
      return { ...sample, readId: request.readId, observedAt: request.startedAt };
    },
  }, async evidence => {
    expect(evidence).toMatchObject({
      readId: requestId, site, readAuthority: sample.readAuthority,
      termIds: [82002, 82001],
      terms: terms.map(({ count: _count, ...tuple }) => tuple),
    });
    expect(evidence.observedAt).toBe(evidence.startedAt);
    expect(Date.parse(evidence.completedAt)).toBeGreaterThanOrEqual(Date.parse(evidence.observedAt));
    return true;
  });
  expect(result).toMatchObject({ kind: 'verified', evidence: { readId: requestId } });
});


it('restricts the Promosies root exception to the isolated pilot route and its pinned tuple', () => {
  for (const source of [yaml.replace('company: fictional-sponsor-01', 'company: offline-sponsor-01'),
    pilotYaml.replace('company: offline-sponsor-01', 'company: other'),
    pilotYaml.replace('termId: 673', 'termId: 674'), pilotYaml.replace('slug: promosies', 'slug: another')])
    expect(() => parsePolicy(source, site)).toThrow('ineligible');
  for (const environment of ['staging', 'production'])
    expect(() => parsePolicy(pilotYaml.replace('isolated-test', environment), { ...site, environment })).toThrow('ineligible');
});
