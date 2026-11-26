import { describe, expect, it } from 'vitest';
import { createRoutedWordPressReader } from '../src/routed-wordpress-read';
import { verifyTaxonomy } from '../src/routing/taxonomy';
import { parsePolicy } from '../src/routing/policy';
import { site as fixtureSite, yaml } from './support/routing-fixture';
import type { RoutingSite } from '../src/routing/policy';

const site: RoutingSite = { siteKey: 'news', environment: 'staging', origin: 'https://example.test',
  endpoint: 'https://example.test/wp-json/mcp/novamira', databaseFingerprint: 'a'.repeat(64), uploadsFingerprint: 'b'.repeat(64) };

const verifier = { principal: 'staging-reader', async verify(input: { responseDigest: string }) {
  return { readAuthority: `test-signed:${input.responseDigest}` };
} };

function transport(answer: Record<string, unknown>, seen: RequestInit[], approved = site) {
  return { request: async (url: string, init: RequestInit) => {
    expect(url).toBe(approved.endpoint);
    seen.push(init);
    const body = JSON.parse(String(init.body));
    if (body.method === 'initialize') return new Response('{}', { headers: { 'mcp-session-id': 'fresh-session' } });
    const code = String(body.params.arguments.parameters.code);
    const embedded = [...code.matchAll(/base64_decode\('([A-Za-z0-9+/=]+)'\)/g)]
      .map(match => JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')));
    const nonce = embedded.find(value => value && typeof value === 'object' && 'nonce' in value)?.nonce ??
      embedded.find(value => typeof value === 'string');
    return Response.json({ result: { structuredContent: { result: { observedAtSeconds: Math.floor(Date.now() / 1000), nonce, ...answer } } } });
  } };
}

describe('routed WordPress reader', () => {
  it('uses only the pinned HTTPS endpoint and reads requested taxonomy IDs', async () => {
    const calls: RequestInit[] = [];
    const reader = createRoutedWordPressReader(site, transport({ siteOrigin: `${site.origin}/`, environment: 'staging',
      databaseFingerprint: site.databaseFingerprint, uploadsFingerprint: site.uploadsFingerprint,
      observedPrincipal: '23', completeReadCapability: true,
      terms: [{ termId: 82002, slug: 'arts', taxonomy: 'category', parentId: 82001 }] }, calls), verifier);
    const snapshot = await reader.taxonomy.read({ site, termIds: [82002], readId: 'read-1', startedAt: new Date().toISOString() });
    expect(snapshot.terms).toEqual([{ termId: 82002, slug: 'arts', taxonomy: 'category', parentId: 82001 }]);
    expect(snapshot.readId).toBe('read-1');
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.redirect === 'error')).toBe(true);
    expect(calls[1].headers).toMatchObject({ 'Mcp-Session-Id': 'fresh-session' });
    expect(String(calls[1].body)).toContain('get_term');
  });

  it('refuses mismatched fingerprints and incomplete exact-key inventories', async () => {
    const calls: RequestInit[] = [];
    const taxonomyReader = createRoutedWordPressReader(site, transport({ siteOrigin: `${site.origin}/`, environment: 'staging',
      databaseFingerprint: 'c'.repeat(64), uploadsFingerprint: site.uploadsFingerprint, observedPrincipal: '23',
      completeReadCapability: true, terms: [] }, calls), verifier);
    await expect(taxonomyReader.taxonomy.read({ site, termIds: [82002], readId: 'read-2',
      startedAt: new Date().toISOString() })).rejects.toThrow(/binding or capability changed/);

    const draftReader = createRoutedWordPressReader(site, transport({ siteOrigin: `${site.origin}/`, environment: 'staging',
      observedPrincipal: '23', completeReadCapability: true, databaseFingerprint: site.databaseFingerprint,
      uploadsFingerprint: site.uploadsFingerprint, matches: [], complete: false }, []), verifier);
    await expect(draftReader.inspectDraft({ site, packageKey: 'package:article:42', manifestDigest: 'd'.repeat(64),
      categoryIds: [82002], title: 'Title', excerpt: 'Excerpt', content: '<p>Body</p>', focusKeyword: 'keyword',
      description: 'Description' })).rejects.toThrow(/inventory is incomplete/);
  });

  it('returns BoundProviders-compatible routed observations with separate category and content checks', async () => {
    const calls: RequestInit[] = [];
    const reader = createRoutedWordPressReader(site, transport({ siteOrigin: `${site.origin}/`, environment: 'staging',
      observedPrincipal: '23', completeReadCapability: true, databaseFingerprint: site.databaseFingerprint,
      uploadsFingerprint: site.uploadsFingerprint, complete: true, matches: [{ postId: 123,
        packageKey: 'package:article:42', manifestDigest: 'd'.repeat(64), status: 'draft', categoryIds: [82002],
        title: 'Title', excerpt: 'Excerpt', content: '<p>Body</p>', focusKeyword: 'keyword', description: 'Description',
        attachmentId: null, attachment: null }] }, calls), verifier);
    const expected = { site, packageKey: 'package:article:42', manifestDigest: 'd'.repeat(64), categoryIds: [82002],
      title: 'Title', excerpt: 'Excerpt', content: '<p>Body</p>', focusKeyword: 'keyword', description: 'Description' };
    const observation = await reader.bindRouteDraftExpectation(expected).inspectRoute();
    expect(observation.matches).toEqual([expect.objectContaining({ postId: 123, packageKey: expected.packageKey,
      manifestDigest: expected.manifestDigest, contentVerified: true, categoryVerified: true,
      mediaVerified: false, promotionVerified: false })]);
    const phpCode = JSON.parse(String(calls[1].body)).params.arguments.parameters.code as string;
    expect(phpCode).toContain('_article_watcher_source_file_id');
    expect(phpCode).toContain('_article_watcher_source_etag');
    expect(phpCode).toContain('LIMIT 101');
    expect(phpCode).not.toContain('_article_watcher_package_key');
  });
});

const backend = { siteOrigin: site.origin, environment: 'staging', databaseFingerprint: site.databaseFingerprint,
  uploadsFingerprint: site.uploadsFingerprint, observedPrincipal: '23', completeReadCapability: true };

it('rejects alternate endpoints and a transport reporting a redirect', async () => {
  expect(() => createRoutedWordPressReader({ ...site, endpoint: site.origin + '/wp-json/wrong' },
    transport({}, []), verifier)).toThrow(/endpoint/);
  const response = new Response('{}');
  Object.defineProperty(response, 'redirected', { value: true });
  const reader = createRoutedWordPressReader(site, { request: async () => response }, verifier);
  await expect(reader.taxonomy.read({ site, termIds: [42], readId: 'request', startedAt: new Date().toISOString() }))
    .rejects.toThrow(/redirected/);
});

it.each([
  { observedAtSeconds: 1 },
  { nonce: 'replayed-observation' },
  { completeReadCapability: false },
  { environment: 'production' },
])('rejects unavailable current WordPress authority %j', async override => {
  const reader = createRoutedWordPressReader(site, transport({ ...backend, ...override, terms: [] }, []), verifier);
  await expect(reader.taxonomy.read({ site, termIds: [42], readId: 'request', startedAt: new Date().toISOString() }))
    .rejects.toThrow(/binding or capability/);
});

it('verifies exact child and parent tuples through the existing taxonomy verifier, including empty terms', async () => {
  const policy = parsePolicy(yaml, fixtureSite);
  const terms = policy.categories.map(({ termId, slug, taxonomy, parentId }) => ({ termId, slug, taxonomy, parentId }));
  const response = { ...backend, siteOrigin: fixtureSite.origin, environment: fixtureSite.environment };
  const check = (observed: typeof terms) => verifyTaxonomy(policy, createRoutedWordPressReader(fixtureSite,
    transport({ ...response, terms: observed }, [], fixtureSite), verifier).taxonomy, async evidence =>
    evidence.readAuthority.startsWith('test-signed:'));
  expect(await check(terms)).toMatchObject({ kind: 'verified' });
  expect(await check(terms.map(term => term.parentId > 0 ? { ...term, parentId: 0 } : term)))
    .toEqual({ kind: 'hold', code: 'taxonomy_drift' });
  expect(await check(terms.map(term => term.parentId === 0 ? { ...term, slug: 'changed-parent' } : term)))
    .toEqual({ kind: 'hold', code: 'taxonomy_drift' });
  expect(await check([terms[0], terms[0]])).toEqual({ kind: 'hold', code: 'invalid_taxonomy' });
  expect(await check([])).toEqual({ kind: 'hold', code: 'invalid_taxonomy' });
});

it('preserves conflicting draft identities and treats missing featured evidence as uncertain', async () => {
  const expected = { site, packageKey: 'package:article:42', manifestDigest: 'd'.repeat(64), categoryIds: [82002],
    title: 'Title', excerpt: 'Excerpt', content: '<p>Body</p>', focusKeyword: 'keyword', description: 'Description',
    attachmentSourceId: 'raw-media', attachmentSourceETag: 'e-tag', attachmentSha256: 'a'.repeat(64) };
  const { site: _site, ...fields } = expected;
  const draft = { ...fields, postId: 123, status: 'draft', categoryIds: [82002, 82001], attachmentId: null };
  const reader = createRoutedWordPressReader(site, transport({ ...backend, complete: true,
    matches: [draft, { ...draft, postId: 125, manifestDigest: 'e'.repeat(64) }] }, []), verifier);
  expect(await reader.inspectDraft(expected)).toMatchObject({ matches: [
    { postId: 123, categoryVerified: false, mediaVerified: false },
    { postId: 125, manifestDigest: 'e'.repeat(64) },
  ] });
});
