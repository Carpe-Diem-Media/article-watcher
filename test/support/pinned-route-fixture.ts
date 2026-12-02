import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { canonicalEditorialRevision } from '../../src/editorial-preparation';
import { buildArticleHtml, parseAdvertorial } from '../../src/article-content';
import { dispatchReadyPair, type Attempt, type BoundProviders, type Effect, type Entry, type RouteDraftReadback,
  type RouteMediaBinding, type RouteMediaReadback } from '../../src/ready-dispatch';
import { preparedArticleKey } from '../../src/article-pipeline';
import { rawImage, ctaLines } from '../../src/synthetic-e2e-fixture';
import { prepareTrustedReady, type ProducerCheckpoint, type ProducerDependencies, type ProducerSession, type ReadySetup } from '../../src/trusted-ready';
import { RoutePackages, type RoutePackageAuthority } from '../../src/routing/route-package';
import { RoutingPolicies, type PolicyGrant } from '../../src/routing/lifecycle';
import { PolicyStore } from '../../src/routing/store';
import { parsePolicy } from '../../src/routing/policy';
import { policyIdentity } from '../../src/routing/canonical';
import { site, yaml } from './routing-fixture';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const databaseId = 'isolated-vaw-38';

type FixtureAsset = RouteMediaReadback['matches'][number];

export async function createPinnedRouteFixture(options?: {
  slot: 'first' | 'second'; db?: D1Database; testPair?: boolean; initializePolicy?: boolean; batchIndex?: number; batchSize?: number; repeatCompany?: boolean; localJob?: string; invalidContent?: 'article' | 'image'; discoveryMediaCount?: 0 | 2; featuredCtaWithoutMedia?: boolean; instructions?: Uint8Array; plannedPublishAt?: string; articleInput?: { name: string; bytes: Uint8Array; cta: string[] };
}) {
  const runtime = options?.db ? null : new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response(null, { status: 404 }); } }',
    compatibilityDate: '2026-11-18', d1Databases: { watcher_state: 'isolated-vaw-38' },
  }));
  const binding = options?.db ?? await runtime!.getD1Database('watcher_state') as unknown as D1Database;
  const sqlLimits = { statements: 0, bytes: 0, parameters: 0, jsonArguments: 0 };
  // workerd can accept queries above hosted limits. Check the actual SQL sent by
  // this fixture, including dynamically shaped recovery and migration statements.
  const db = {
    prepare(sql: string) {
      const bytes = Buffer.byteLength(sql);
      const parameters = (sql.match(/\?/g) ?? []).length;
      const jsonArguments = Math.max(0, ...[...sql.matchAll(/json_object\(([^()]*)\)/g)]
        .map(match => match[1].split(',').length));
      if (bytes > 100_000 || parameters > 100 || jsonArguments > 32)
        throw new Error('Hosted D1 statement limit exceeded');
      sqlLimits.statements++;
      sqlLimits.bytes = Math.max(sqlLimits.bytes, bytes);
      sqlLimits.parameters = Math.max(sqlLimits.parameters, parameters);
      sqlLimits.jsonArguments = Math.max(sqlLimits.jsonArguments, jsonArguments);
      return binding.prepare(sql);
    },
    batch<T>(statements: D1PreparedStatement[]) { return binding.batch<T>(statements); },
  } as D1Database;
  if (!options?.db) {
    const migrations = await Promise.all([1, 2, 3, 4, 5].map(index =>
      readFile(new URL(`../../migrations/000${index}_${['article_claims','article_pipeline','article_promotion','routing_policies','pinned_routes'][index - 1]}.sql`, import.meta.url), 'utf8')));
    for (const sql of migrations) await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
    const localSchema = await readFile(new URL('../fixtures/e2e/local-schema.sql', import.meta.url), 'utf8');
    await db.batch(unstable_splitSqlQuery(localSchema).map(statement => db.prepare(statement)));
    await db.prepare(`CREATE TABLE processed_files (
      file_id TEXT PRIMARY KEY, etag TEXT NOT NULL, status TEXT NOT NULL, wp_post_id INTEGER, processed_at TEXT NOT NULL
    )`).run();

  }
  const second = options?.slot === 'second';
  const batchIndex = options?.batchIndex;
  const companyIndex = options?.repeatCompany ? 0 : batchIndex;
  const company = companyIndex !== undefined ? 'batch-company-' + companyIndex : options?.testPair
    ? (second ? 'vakansie-test-2' : 'onderwys-test-1')
    : (second ? 'fictional-sponsor-02' : 'fictional-sponsor-01');
  const job = options?.localJob ?? (batchIndex !== undefined ? 'batch-job-' + batchIndex : options?.testPair
    ? (second ? 'vaw-39-vakansie-test-002' : 'vaw-39-onderwys-test-001')
    : (second ? 'fixture-sponsored-002' : 'fixture-sponsored-001'));
  const category = companyIndex !== undefined ? 82002 + companyIndex : second ? 82003 : 82002;
  const suffix = batchIndex !== undefined ? '-batch-' + batchIndex : second ? '-second' : '';
  const companySuffix = companyIndex !== undefined ? '-batch-' + companyIndex : suffix;
  const pairPolicy = options ? yaml.replace('  - key: group', `  - key: second-feature
    termId: 82003
    slug: second-feature
    taxonomy: category
    parentId: 82001
    parentKey: group
    eligibility: assignment
  - key: group`) + `  - key: fictional-sponsor-second
    company: fictional-sponsor-02
    categoryKey: second-feature
` : yaml;
  const extraCompanies = Array.from({ length: (options?.repeatCompany ? 1 : options?.batchSize ?? 1) - 1 },
    (_, index) => index + 1);
  const batchPolicy = yaml.replace('company: fictional-sponsor-01', 'company: batch-company-0')
    .replace('  - key: group', extraCompanies.map(index => `  - key: batch-feature-${index}
    termId: ${82002 + index}
    slug: batch-feature-${index}
    taxonomy: category
    parentId: 82001
    parentKey: group
    eligibility: assignment
`).join('') + '  - key: group') + extraCompanies.map(index => `  - key: batch-rule-${index}
    company: batch-company-${index}
    categoryKey: batch-feature-${index}
`).join('');
  const yamlSource = batchIndex !== undefined ? batchPolicy : options?.testPair ? pairPolicy.replace('company: fictional-sponsor-01', 'company: onderwys-test-1')
    .replace('company: fictional-sponsor-02', 'company: vakansie-test-2') : pairPolicy;
  const tenant = 'fixture-tenant', spSite = 'fixture-sharepoint', drive = 'fixture-drive';
  const raw = { id: 'fixture-raw-sponsored-001' + suffix, parent: 'fixture-company-lane' + companySuffix };
  const ready = { id: 'fixture-ready-sponsored-001' + suffix, parent: 'fixture-ready-lane' + companySuffix };
  const archiveParent = 'fixture-archive-sponsored-001' + companySuffix;
  const approvedCtaLines = options?.articleInput?.cta ?? (options?.discoveryMediaCount === 0 && !options.featuredCtaWithoutMedia
    ? ctaLines.map(line => line === 'CTA beeld: featured' ? 'CTA beeld: none' : line)
    : ctaLines);
  const articleBytes = new TextEncoder().encode([
    '1 - Opskrif', 'Fictional sponsor article', '2 - Samevatting van artikel', 'A short fixture summary.',
    '3 - Subopskrif 1', 'A section', 'Fixture article body.', '4 - Oproep tot aksie', ...(approvedCtaLines.length ? approvedCtaLines : ctaLines),
  ].join('\n'));
  const parsedArticle = parseAdvertorial(new TextDecoder().decode(articleBytes));
  const expectedContent = buildArticleHtml(parsedArticle);
  const imageBytes = options?.invalidContent === 'image' ? Uint8Array.of(1, 2, 3) : Uint8Array.from(rawImage);
  const article = {
    id: 'fixture-article-001' + suffix,
    name: options?.articleInput?.name ?? 'sponsor-article.txt',
    bytes: options?.articleInput?.bytes ??
      (options?.invalidContent === 'article' ? new TextEncoder().encode('Incomplete article') : articleBytes),
  };
  const image = { id: 'fixture-image-001' + suffix, name: 'sponsor-image.png', bytes: imageBytes };
  const media = options?.discoveryMediaCount === 0 ? [] : options?.discoveryMediaCount === 2
    ? [image, { ...image, id: image.id + '-extra', name: 'client alternative.png' }] : [image];
  const instructions = options?.instructions && { id: 'fixture-instructions' + suffix,
    name: 'Client instructions.txt', bytes: options.instructions };
  const originalFiles = [article, ...media, ...(instructions ? [instructions] : [])];
  const originals = originalFiles.map(file => ({
    id: file.id, name: file.name, parent: raw.id, etag: 'fixture-source-etag-' + file.id,
    size: file.bytes.length, sha256: hash(file.bytes),
  }));
  const featured = media.length ? { sourceId: image.id } : { waiver: 'Fixture approval without featured media' };
  const submission = { companyId: company, jobId: job, article, media, featured, plannedPublishAt: options?.plannedPublishAt, ...(instructions && { instructions }) };
  const sourceRevision = canonicalEditorialRevision(submission);
  const companyId = 'fixture-company-folder-' + company;
  const location = {
    tenant, site: spSite, drive,
    companyLane: options ? { id: companyId, parent: 'fixture-routed-root' } :
      { id: raw.parent, parent: 'fixture-company-root' },
    raw, ready, archive: { id: archiveParent, parent: options ? companyId : 'fixture-archive-root' },
  };
  const intakeBinding = {
    company, job, sourceRevision, reference: 'fixture-intake-approval', authorityRevision: 'fixture-intake-v1',
    profile: 'sponsored', location,
    originals: originals.map(({ id, parent, etag, sha256 }) => ({ id, parent, etag, sha256 })),
    destination: site, admissionMode: 'route-aware-v2' as const,
  };
  let intakeDenied = false;
  const intake = {
    lookup: async (askedCompany: string, askedJob: string) => !intakeDenied && askedCompany === company && askedJob === job
      ? { kind: 'approved' as const, binding: structuredClone(intakeBinding) }
      : { kind: 'unauthorized_intake' as const },
    readSource: async () => {
      if (intakeDenied) throw new Error('Fixture intake authority denied');
      return { location: structuredClone(location), originals: intakeBinding.originals.map(({ sha256: _sha, ...file }) => file), submission };
    },
  };

  const store = new PolicyStore(db, { siteKey: site.siteKey, environment: site.environment });
  const policy = parsePolicy(yamlSource, site);
  const observedTaxonomy = policy.categories.map(({ termId, slug, taxonomy, parentId }) => ({ termId, slug, taxonomy, parentId }));
  let taxonomyDrift: 'none' | 'child-parent' | 'parent-identity' = 'none';
  const scope = { siteKey: site.siteKey, environment: site.environment };
  const review = { commit: '4'.repeat(40), path: 'test/fixtures/vaw-37/policy.yaml' };
  const reference = (action: string) => `fixture-${action}-revision-1`;
  const alternate = yamlSource.replace('revision: revision-1', 'revision: revision-2');
  const remapped = options && batchIndex === undefined ? yamlSource.replace('revision: revision-1', 'revision: revision-3')
    .replace('categoryKey: feature', 'categoryKey: second-feature') : undefined;
  const digest = (await policyIdentity(policy)).digest;
  const approvedPolicies = new Map([
    ['revision-1', { digest, source: hash(yamlSource) }],
    ['revision-2', { digest: (await policyIdentity(parsePolicy(alternate, site))).digest, source: hash(alternate) }],
  ]);
  if (remapped) approvedPolicies.set('revision-3', {
    digest: (await policyIdentity(parsePolicy(remapped, site))).digest, source: hash(remapped),
  });
  function permits(request: { grant: PolicyGrant; review: typeof review & { sourceDigest: string } }) {
    const { grant, review: source } = request;
    const expected = approvedPolicies.get(grant.revision);
    return grant.actor === 'fixture-operator' && grant.reference === `fixture-${grant.action}-${grant.revision}` &&
      expected?.digest === grant.digest && expected.source === source.sourceDigest &&
      source.commit === review.commit && source.path === review.path && isDeepStrictEqual(grant.scope, scope);
  }
  const receipts = new Map<string, unknown>();
  let withdrawnApproval = false;
  let routePhase: Parameters<RoutePackageAuthority['authorize']>[0]['phase'] | undefined;
  const hooks: {
    beforeReadyCreate?: (name: string) => Promise<void> | void;
    afterReadyCreate?: (name: string) => Promise<void> | void;
    afterUploadSession?: (name: string) => Promise<void> | void;
    afterMediaUpload?: () => Promise<void> | void;
    beforeMediaAttachment?: () => Promise<void> | void;
    beforeProviderMutation?: (effect: Effect) => Promise<void> | void;
    afterProviderMutation?: (effect: Effect) => Promise<void> | void;
    onTaxonomyRead?: (phase: typeof routePhase) => void;
  } = {};
  const policies = new RoutingPolicies(store, site, {
    authorize: async request => permits(request),
    authorizeActivation: async ({ activation, approval }) => permits(activation) && permits(approval) &&
      !(withdrawnApproval && approval.grant.revision === 'revision-1'),
    readTaxonomy: { read: async request => {
      hooks.onTaxonomyRead?.(routePhase);
      const snapshot = {
        site: structuredClone(site), readId: request.readId, observedAt: request.startedAt,
        readAuthority: 'fixture-taxonomy-reader', terms: request.termIds.map(id => structuredClone(observedTaxonomy.find(term => term.termId === id)!)).map(term =>
          taxonomyDrift === 'child-parent' && term.termId === 82002 ? { ...term, parentId: 82003 } :
            taxonomyDrift === 'parent-identity' && term.termId === 82001 ? { ...term, slug: 'changed-parent' } : term),
      };
      receipts.set(request.readId, structuredClone({ ...request, ...snapshot }));
      return snapshot;
    } },
    authorizeTaxonomyRead: async ({ completedAt: _completedAt, ...evidence }) => {
      const issued = receipts.get(evidence.readId);
      receipts.delete(evidence.readId);
      return isDeepStrictEqual(evidence, issued) && isDeepStrictEqual(evidence.site, site) &&
        evidence.termIds.length === observedTaxonomy.length && observedTaxonomy.every(term => evidence.termIds.includes(term.termId));
    },
  });
  const policyGrant = (action: 'draft' | 'validate' | 'approve' | 'activate', operationId = 'fixture-op-' + action) => ({
    action, operationId, actor: 'fixture-operator', reference: reference(action), scope, revision: 'revision-1', digest,
  });
  if (!options?.db || options.initializePolicy) {
    await policies.createDraft(yamlSource, review, policyGrant('draft'));
    await policies.validate(policyGrant('validate'));
    await policies.approve(policyGrant('approve'));
    await policies.activate(policyGrant('activate'), null);
  }
  const setup: ReadySetup = {
    decision: 'fixture-setup-approval', admissionMode: 'route-aware-v2', sourceSha: 'a'.repeat(40),
    operator: 'fixture-operator', databaseId, company, job, raw, ready, originals, featured,
    ...(options?.plannedPublishAt && { plannedPublishAt: options.plannedPublishAt }),
    editorialRevision: sourceRevision, evaluatedAt: Date.parse('2026-11-25T00:00:00Z'), editor: 'fixture-editor',
    language: 'en', inputs: { cta: { authority: 'fixture-approved', lines: approvedCtaLines } },
    destination: { tenant, site: spSite, drive, archiveParent, wpOrigin: site.origin, wpEndpoint: site.endpoint,
      category, databaseFingerprint: site.databaseFingerprint, uploadsFingerprint: site.uploadsFingerprint,
      team: 'fixture-team', channel: 'fixture-channel', mode: 'workflows-webhook' },
  };
  const approvedSetup = structuredClone(setup);
  let authorityDenied = false;
  let candidateDecision: ProducerCheckpoint['decision'] | undefined;
  const routeAuthority: RoutePackageAuthority = {
    mode: async candidate => isDeepStrictEqual(candidate, approvedSetup) ? 'route-aware-v2' : null,
    authorize: async ({ setup: candidate, checkpoint: claimed, candidateApproval, phase }) => {
      routePhase = phase;
      return !authorityDenied && isDeepStrictEqual(candidate, approvedSetup) &&
      (!candidateApproval || isDeepStrictEqual(candidateApproval, candidateDecision)) &&
      (!claimed || isDeepStrictEqual(claimed.decision, candidateDecision) &&
        (!checkpoint || claimed.manifest === checkpoint.manifest && claimed.intakeDigest === checkpoint.intakeDigest));
    },
  };
  const routing = new RoutePackages(db, policies, intake, routeAuthority);
  const originalBytes = new Map(originalFiles.map(file => [file.id, file.bytes]));
  const readyBytes = new Map<string, Uint8Array>();
  let checkpoint: ProducerCheckpoint | null = null;
  let producerBusy = false;
  let routeBusy = false;
  let folderParent = ready.parent;
  const reviewCandidate = async ({ binding }: { binding: ProducerCheckpoint['decision']['binding'] }) => {
    candidateDecision = { binding: structuredClone(binding), actor: setup.editor,
      reason: 'Approved exact route-bound package', action: 'approve' };
    return structuredClone(candidateDecision);
  };
  const producer: ProducerDependencies = {
    db, databaseId, routing,
    verifySetup: async (candidate: ReadySetup) => {
      if (!isDeepStrictEqual(candidate, approvedSetup)) throw new Error('Fixture setup authority denied');
    },
    review: reviewCandidate,
    storage: {
      folder: async (_setup: ReadySetup, id: string) => {
        if (id === raw.id) return structuredClone(raw);
        if (id === ready.id) return { id, parent: folderParent };
        throw new Error('Unknown fixture folder');
      },
      originals: async () => originals.map(({ id, name, parent, etag, size }) => ({ id, name, parent, etag, size })),
      readOriginal: async (_setup: ReadySetup, id: string) => originalBytes.get(id)!.slice(),
      readyNames: async () => [...readyBytes.keys()],
      readReady: async (_setup: ReadySetup, name: string) => readyBytes.get(name)?.slice() ?? null,
      createReadyFile: async (_setup: ReadySetup, name: string, bytes: Uint8Array, assertOwner: () => Promise<void>) => {
        await hooks.beforeReadyCreate?.(name);
        await assertOwner();
        if (hooks.afterUploadSession) {
          await hooks.afterUploadSession(name);
          await assertOwner();
        }
        if (readyBytes.has(name)) throw new Error('Fixture READY file already exists');
        readyBytes.set(name, bytes.slice());
        await hooks.afterReadyCreate?.(name);
      },
    },
    exclusive: async <T>(_key: string, work: (session: ProducerSession) => Promise<T>) => {
      if (producerBusy) throw new Error('Fixture producer is busy');
      producerBusy = true;
      try { return await work({
        assertOwner: async () => { if (!producerBusy) throw new Error('Producer ownership lost'); },
        read: async () => checkpoint && structuredClone(checkpoint),
        record: async value => { if (checkpoint) throw new Error('Producer checkpoint already exists'); checkpoint = structuredClone(value); },
      }); } finally { producerBusy = false; }
    },
  };

  const effects = { draft: 0, media: 0, promotion: 0, teams: 0, archive: 0 };
  const draftState: { postId: number; packageKey: string; manifestDigest: string; status: string; categoryIds: number[];
    attachmentId: number | null; contentVerified: boolean; mediaVerified: boolean; promotionVerified: boolean }[] = [];
  const cards: { id: string; postId: number }[] = [];
  let editorialGrant: readonly number[] | undefined;
  const articleKey = `package:${company}:${job}`;
  const expectedPost = second ? 88301 : 88201;
  const expectedAttachment = second ? 88302 : 88202;
  const assets: FixtureAsset[] = [];
  let mediaInventoryComplete = true;
  const assetFor = (id: number): FixtureAsset => ({ id, sourceId: image.id, sourceETag: originals[1].etag,
    sha256: hash(imageBytes), parentPostId: null, featured: false });
  const attach = (asset: FixtureAsset) => {
    effects.media++;
    asset.parentPostId = expectedPost;
    asset.featured = true;
    draftState[0].attachmentId = asset.id;
    draftState[0].mediaVerified = true;
    return asset.id;
  };
  const matchesMediaBinding = (binding: RouteMediaBinding) => binding.postId === expectedPost &&
    binding.packageKey === articleKey && binding.manifestDigest === draftState[0]?.manifestDigest &&
    isDeepStrictEqual(binding.site, site) && binding.sourceId === image.id && binding.sourceETag === originals[1].etag &&
    binding.sha256 === hash(imageBytes);
  const provider: BoundProviders & {
    inspectRouteMedia(binding: RouteMediaBinding): Promise<RouteMediaReadback>;
  } = {
    folder: async id => id === raw.id ? { ...raw, name: job, etag: 'raw-folder-etag' } :
      { id: ready.id, parent: folderParent, name: job, etag: 'ready-folder-etag' },
    folders: async parent => parent === ready.parent ? (folderParent === ready.parent ?
      [{ id: ready.id, parent: ready.parent, name: job, etag: 'ready-folder-etag' }] : []) :
      (folderParent === archiveParent ? [{ id: ready.id, parent: archiveParent, name: job, etag: 'ready-folder-etag' }] : []),
    files: async id => id === raw.id ? originals.map(file => ({ ...file, kind: 'file' as const })) :
      [...readyBytes].map(([name, bytes]) => ({ id: 'ready-file:' + suffix + name, parent: id, name, etag: hash(bytes), size: bytes.length, kind: 'file' as const })),
    read: async id => {
      if (id.startsWith('ready-file:')) return readyBytes.get(id.slice('ready-file:'.length + suffix.length))!.slice();
      const original = originals.find(file => file.id === id);
      if (!original) throw new Error('Unknown fixture read');
      return originalBytes.get(id)!.slice();
    },
    wordpress: {
      findDraft: async () => draftState[0]?.postId ?? null,
      verifyDraft: async jobRow => {
        if (!draftState[0] || jobRow.wp_post_id !== expectedPost || !draftState[0].promotionVerified || !draftState[0].mediaVerified)
          throw new Error('Fixture WordPress draft mismatch');
      },
    },
    writes: {
      createDraft: async (client, formatted, key, manifestDigest) => {
        effects.draft++;
        if (draftState.length) throw new Error('Duplicate fixture draft');
        if (client.default_category_id !== category || client.wp_site_url !== site.origin || client.novamira_mcp_url !== site.endpoint ||
          formatted.title !== parsedArticle.headline || formatted.excerpt !== parsedArticle.summary ||
          formatted.content_html !== expectedContent ||
          formatted.focus_keyword !== (parsedArticle.seoKeywords[0] ?? parsedArticle.headline))
          throw new Error('Fixture WordPress request differs from pinned and approved draft');
        draftState.push({ postId: expectedPost, packageKey: key, manifestDigest, status: 'draft', categoryIds: [client.default_category_id],
          attachmentId: null, contentVerified: true, mediaVerified: false, promotionVerified: false });
        return expectedPost;
      },
      attachImage: async () => { throw new Error('Routed fixture requires separate upload and attachment'); },
      writePromotion: async (_client, postId, sourceId, etag, spec, attachmentId) => {
        effects.promotion++;
        if (postId !== expectedPost || sourceId !== articleKey || etag !== draftState[0].manifestDigest ||
          attachmentId !== expectedAttachment || parsedArticle.promotion.kind !== 'structured' ||
          !isDeepStrictEqual(spec, parsedArticle.promotion.value)) throw new Error('Fixture CTA provenance mismatch');
        draftState[0].promotionVerified = true;
      },
      notify: async (_env, _client, name, postId) => {
        effects.teams++;
        if (name !== job + '.txt' || postId !== expectedPost || cards.length) throw new Error('Fixture Teams identity conflict');
        cards.push({ id: second ? 'fixture-card-002' : 'fixture-card-001', postId });
      },
    },
    verifyNotification: async (key, postId) => {
      if (key !== articleKey || cards.length !== 1 || cards[0].postId !== postId) throw new Error('Fixture card readback failed');
      return cards[0].id;
    },
    inspectRoute: async (): Promise<RouteDraftReadback> => ({ site, matches: structuredClone(draftState) }),
    inspectRouteMedia: async binding => ({ binding: structuredClone(binding), complete: mediaInventoryComplete,
      matches: structuredClone(assets) }),
    uploadRouteMedia: async (binding, name, bytes, guard) => {
      await hooks.beforeProviderMutation?.('media');
      await guard();
      if (!matchesMediaBinding(binding) || name !== job + '.featured.png' || hash(bytes) !== binding.sha256 ||
          !mediaInventoryComplete || assets.length || draftState[0]?.attachmentId !== null)
        throw new Error('Fixture conditional upload failed');
      const asset = assetFor(expectedAttachment);
      assets.push(asset);
      await hooks.afterMediaUpload?.();
      return asset.id;
    },
    attachExistingMedia: async (binding, assetId, guard) => {
      await hooks.beforeMediaAttachment?.();
      await guard();
      const asset = assets.find(asset => asset.id === assetId);
      if (!asset || !mediaInventoryComplete || assets.length !== 1 || asset.featured || draftState[0]?.attachmentId !== null ||
          asset.parentPostId !== null && asset.parentPostId !== expectedPost ||
          !matchesMediaBinding(binding) ||
          binding.sourceId !== asset.sourceId || binding.sourceETag !== asset.sourceETag || binding.sha256 !== asset.sha256)
        throw new Error('Fixture existing asset binding changed');
      attach(asset);
      await hooks.afterProviderMutation?.('media');
    },
    inspect: async () => ({ draft: draftState.length ? {
      postId: expectedPost, attachmentId: draftState[0].attachmentId,
      mediaVerified: draftState[0].mediaVerified, promotionVerified: draftState[0].promotionVerified,
    } : null, notification: cards.length ? { count: cards.length, postId: cards[0].postId, messageId: cards[0].id } : { count: 0 } }),
    confirmEditorialCategories: async evidence => evidence.postId === expectedPost && evidence.packageKey === articleKey &&
      evidence.manifestDigest === draftState[0]?.manifestDigest && isDeepStrictEqual(evidence.accepted, [category]) &&
      isDeepStrictEqual(evidence.current, editorialGrant) && isDeepStrictEqual(evidence.current, draftState[0]?.categoryIds),
    move: async (folder, parent) => {
      effects.archive++;
      if (folder.id !== ready.id || folder.parent !== ready.parent || folder.name !== job ||
        folder.etag !== 'ready-folder-etag' || folderParent !== ready.parent || parent !== archiveParent) throw new Error('Fixture archive move conflict');
      folderParent = parent;
    },
  };

  const execution: Omit<Attempt, 'approvalDigest' | 'keys'> = {
    id: 'fixture-attempt' + suffix, operator: setup.operator, sourceSha: 'b'.repeat(40), validFrom: 0,
    expiresAt: Date.parse('2026-11-27T00:00:00Z'), effects: ['draft', 'media', 'promotion', 'teams', 'archive'],
  };
  let approval = '';
  let nowValue = Date.parse('2026-11-25T12:00:00Z');
  let prepared: Awaited<ReturnType<typeof prepareTrustedReady>> | null = null;
  const dispatch = async (overrides: Partial<Parameters<typeof dispatchReadyPair>[2]> = {},
    editEntry?: (entry: Entry) => void) => {
    if (!prepared) throw new Error('Prepare fixture first');
    const entry: Entry = { setup: structuredClone(setup), manifestDigest: prepared.manifestDigest, rowDigest: prepared.rowDigest,
      ctaDigest: hash(JSON.stringify(['Shop', 'See the range.', 'https://example.com/range', 'Browse', 'featured', 'Visit the shop.'])),
      teamsCredentialReference: 'fixture-teams-credential-ref' };
    editEntry?.(entry);
    approval = JSON.stringify([entry]);
    const authorization: Attempt = { ...execution, approvalDigest: hash(approval),
      keys: [preparedArticleKey(entry.setup.company, entry.setup.job)] };
    const dependencies: Parameters<typeof dispatchReadyPair>[2] = {
      db, databaseId, sourceSha: execution.sourceSha, now: () => nowValue,
      routing,
      assertRouteOwner: async key => { if (!routeBusy || key !== articleKey) throw new Error('Route owner assertion failed'); },
      verifyAuthority: async (_approval, attempt) => {
        if (attempt.approvalDigest !== hash(approval)) throw new Error('Fixture dispatch authority denied');
      },
      producer: async key => key === articleKey ? checkpoint && structuredClone(checkpoint) : null,
      bind: async (_entry, guard) => {
        const writeFns = provider.writes;
        return { ...provider, inspectRoute: () => provider.inspectRoute!(), inspect: () => provider.inspect!(),
          inspectRouteMedia: binding => provider.inspectRouteMedia(binding), writes: {
          createDraft: async (...args) => { await hooks.beforeProviderMutation?.('draft'); await guard('draft');
            const result = await writeFns.createDraft(...args); await hooks.afterProviderMutation?.('draft'); return result; },
          writePromotion: async (...args) => { await hooks.beforeProviderMutation?.('promotion'); await guard('promotion');
            const result = await writeFns.writePromotion(...args); await hooks.afterProviderMutation?.('promotion'); return result; },
          notify: async (...args) => { await hooks.beforeProviderMutation?.('teams'); await guard('teams');
            const result = await writeFns.notify(...args); await hooks.afterProviderMutation?.('teams'); return result; },
        }, move: async (...args) => { await hooks.beforeProviderMutation?.('archive'); await guard('archive');
          const result = await provider.move(...args); await hooks.afterProviderMutation?.('archive'); return result; } };
      },
      ...overrides,
    };
    routeBusy = true;
    try { return await dispatchReadyPair(approval, authorization, dependencies); }
    finally { routeBusy = false; }
  };

  return {
    db, setup, intake, policies, routing, sqlLimits, yamlSource, observedTaxonomy,
    prepare: async () => {
      const result = await prepareTrustedReady(setup, producer);
      prepared = result;
      return result;
    },
    dispatch,
    close: async () => { await runtime?.dispose(); },
    producer,
    pinReviewedEditorial(pin: NonNullable<ReadySetup['reviewedEditorial']>,
      load: NonNullable<ProducerDependencies['loadReviewedEditorial']>) {
      setup.reviewedEditorial = structuredClone(pin);
      approvedSetup.reviewedEditorial = structuredClone(pin);
      producer.loadReviewedEditorial = load;
      producer.verifyReviewedRelease = async decision => { candidateDecision = structuredClone(decision); };
      producer.review = async () => { throw new Error('Reviewed proposals must not request a second editorial decision'); };
    },
    pinMachineEditorial(pin: NonNullable<ReadySetup['reviewedEditorial']>, inputs: ReadySetup['inputs'],
      provenance: NonNullable<ProducerDependencies['machineReleaseProvenance']>,
      load: NonNullable<ProducerDependencies['loadMachineEditorial']>, assertCurrent: () => Promise<void>) {
      setup.inputs = structuredClone(inputs);
      setup.reviewedEditorial = structuredClone(pin);
      Object.assign(approvedSetup, structuredClone(setup));
      routeAuthority.machineReleaseProvenance = provenance;
      producer.machineReleaseProvenance = provenance;
      producer.loadMachineEditorial = load;
      producer.assertMachineDraftCurrent = assertCurrent;
      producer.verifyReviewedRelease = async decision => { candidateDecision = structuredClone(decision); };
      producer.review = async () => { throw new Error('Machine release must not request an editor decision'); };
    },
    provider,
    readyBytes,
    getCheckpoint: () => checkpoint && structuredClone(checkpoint),
    setCheckpoint: (value: ProducerCheckpoint | null) => { checkpoint = value && structuredClone(value); },
    hooks,
    effects: () => structuredClone(effects),
    providerState: () => ({ draft: structuredClone(draftState[0] ?? null), cards: cards.length, archived: folderParent === archiveParent }),
    uploads: () => structuredClone(assets),
    makeMediaInventoryIncomplete: () => { mediaInventoryComplete = false; },
    addMatchingMedia: () => { assets.push(assetFor(expectedAttachment + assets.length)); },
    withdrawPolicyApproval: () => { withdrawnApproval = true; },
    expireAttempt: () => { nowValue = execution.expiresAt; },
    editorChangesCategories: (categoryIds: number[], approve = true) => {
      if (!draftState[0]) throw new Error('No draft exists');
      draftState[0].categoryIds = [...categoryIds];
      editorialGrant = approve ? [...categoryIds] : undefined;
    },
    denyRouteAuthority: (denied = true) => { authorityDenied = denied; },
    denyIntake: (denied = true) => { intakeDenied = denied; },
    setTaxonomyDrift: (drift: 'none' | 'child-parent' | 'parent-identity') => { taxonomyDrift = drift; },
    revoke: async () => {
      await policies.revoke({ action: 'revoke', operationId: 'fixture-op-revoke', actor: 'fixture-operator',
        reference: reference('revoke'), scope, revision: 'revision-1', digest }, 'Fixture authorization withdrawn');
    },
    supersede: async (remapFirstSponsor = false) => {
      const revision = remapFirstSponsor ? 'revision-3' : 'revision-2';
      const source = remapFirstSponsor ? remapped : alternate;
      if (!source) throw new Error('Remapping requires the two-sponsor fixture');
      const nextPolicy = parsePolicy(source, site);
      const nextDigest = (await policyIdentity(nextPolicy)).digest;
      const nextGrant = (action: 'draft' | 'validate' | 'approve' | 'activate') => ({
        action, operationId: `fixture-op-${action}-${revision}`, actor: 'fixture-operator',
        reference: `fixture-${action}-${revision}`, scope, revision, digest: nextDigest,
      });
      await policies.createDraft(source, review, nextGrant('draft'));
      await policies.validate(nextGrant('validate'));
      await policies.approve(nextGrant('approve'));
      const prior = await store.pointer();
      if (!prior) throw new Error('No active fixture policy to supersede');
      await policies.activate(nextGrant('activate'), prior);
      return store.pointer();
    },
  };
}
