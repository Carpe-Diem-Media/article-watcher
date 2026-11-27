/** Private VAW-39 composition. Load only via the reviewed supervised launcher. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const source = new URL('../../../projects/current/article-watcher/src/', import.meta.url);
const sha = value => createHash('sha256').update(value).digest('hex');
const requireBinding = (condition, code) => { if (!condition) throw new Error(code); };

export async function openSupervisedBinding({ approval, record, assertCurrent, credentials, toolEnvironment, verifiedAllocation, tools, recoveryEffects }) {
  requireBinding(fileURLToPath(new URL('../', source)) === tools.applicationRoot + '/',
    'RECOVERY_BINDING_APPLICATION_CHECKOUT');
  requireBinding(Array.isArray(recoveryEffects) && !recoveryEffects.includes('teams'),
    'RECOVERY_GRAPH_SEND_AUTHORITY_REQUIRED');
  const targetModule = new URL('./supervised-targets.mjs', import.meta.url);
  requireBinding(sha(await readFile(targetModule)) === '712c8775d41644334b1629ba720923cd789d3a101eb431683661d8f0c1bb5cfd',
    'VAW39_SUPERVISED_TARGET_SOURCE_DRIFT');
  const { supervisedTargets } = await import(targetModule);
  const { allocation, pairs, connection } = supervisedTargets();
  requireBinding(isDeepStrictEqual(allocation, verifiedAllocation), 'RECOVERY_PHYSICAL_ALLOCATION_CHANGED');

  requireBinding(approval.databaseId === allocation.databaseId &&
    record.teams.credentialReference === connection.workflowReference &&
    record.teams.webhookSha256 === connection.webhookSha256, 'VAW39_SUPERVISED_ALLOCATION_OR_TEAMS_DRIFT');
  const site = record.policy.site;
  requireBinding(site.siteKey === 'voelgoed-staging' && site.environment === 'staging' &&
    site.endpoint === connection.endpoint && site.databaseFingerprint === connection.databaseFingerprint &&
    site.uploadsFingerprint === connection.uploadsFingerprint, 'VAW39_SUPERVISED_WORDPRESS_DRIFT');
  for (const { setup, namespace } of record.jobs) {
    const pair = pairs.find(pair => pair.company === setup.company && pair.job === setup.job);
    requireBinding(pair && pair.termId === setup.destination.category &&
      isDeepStrictEqual(pair.raw, setup.raw) && isDeepStrictEqual(pair.ready, setup.ready) &&
      isDeepStrictEqual(pair.originals, setup.originals) && isDeepStrictEqual(pair.lanes, namespace.lanes) &&
      namespace.companyId === pair.companyId && namespace.rootId === connection.root &&
      ['tenant', 'site', 'drive', 'team', 'channel'].every(key => setup.destination[key] === connection[key]),
      'VAW39_SUPERVISED_JOB_DRIFT');
  }

  const env = credentials ?? process.env;
  requireBinding(env.MS_TENANT_ID === connection.tenant && env.MS_CLIENT_ID === connection.appId &&
    env.MS_CLIENT_SECRET && env.ARTICLE_WATCHER_STAGING_WP_AUTH &&
    env.NODE_EXTRA_CA_CERTS && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'VAW39_SUPERVISED_CONNECTION_MISSING');

  // This local module supplies the already-established staging isolation and scanner
  // checks independently of the operator invoking the mutation stages.
  const observerModule = new URL('./supervised-staging-observer.mjs', import.meta.url);
  requireBinding(sha(await readFile(observerModule)) === 'cd945f9c6a853860122066a628c786290cea706c4a661e412ff774d6e8a740dd',
    'VAW39_SUPERVISED_OBSERVER_SOURCE_DRIFT');
  const { observeStaging } = await import(observerModule);
  const providerModule = new URL('./routed-providers.mjs', import.meta.url);
  requireBinding(sha(await readFile(providerModule)) === '2fe482df2b90de92f895c1435ca8b33f66c30ccb416d3fe01b38a548b213e0d4',
    'VAW39_SUPERVISED_PROVIDER_SOURCE_DRIFT');
  const { routedProviders } = await import(providerModule);
  requireBinding(typeof observeStaging === 'function', 'VAW39_SUPERVISED_CURRENT_OBSERVERS_MISSING');
  const { getGraphToken } = await import(new URL('index.ts', source));
  const { readJsonBounded } = await import(new URL('dispatch-wordpress-teams.ts', source));
  const { createRoutedWordPressReader } = await import(new URL('routed-wordpress-read.ts', source));
  const { createRoutedTrustedReadyGraphStorage } = await import(new URL('trusted-ready-graph.ts', source));
  const { preflightWordPress } = await import(new URL('external-e2e-wordpress.ts', source));
  const { openLocalDatabase } = await import(new URL('external-e2e-database.ts', source));

  await assertCurrent();
  const appAccessToken = await getGraphToken(env);
  const providers = routedProviders({ appAccessToken, connection, env, assertCurrent, readJsonBounded, recoveryOnly: true });
  let wordpressPrincipal;
  const principalReference = 'approved-staging-novamira-connection';
  const wordpress = createRoutedWordPressReader(site, providers.wordpress, {
    principal: principalReference,
    async verify(observed) {
      await assertCurrent();
      if (!wordpressPrincipal || observed.observedPrincipal !== wordpressPrincipal || observed.principal !== principalReference) return null;
      return { readAuthority: sha(JSON.stringify([observed.operation, observed.nonce, observed.observedPrincipal,
        observed.sessionId, observed.observedAt, observed.responseDigest])) };
    },
  });
  const taxonomyReads = new Map();
  const approvedJob = job => {
    const found = record.jobs.find(candidate => isDeepStrictEqual(candidate.setup, job.setup) &&
      isDeepStrictEqual(candidate.namespace, job.namespace));
    requireBinding(found, 'VAW39_SUPERVISED_JOB_DRIFT');
    return found;
  };
  const files = (job, mode) => {
    const { setup, namespace } = approvedJob(job);
    return providers.files(setup, namespace, mode);
  };
  const verifyStaging = async (phase, setups) => {
    await assertCurrent();
    requireBinding(setups.length > 0 && setups.every(setup => record.jobs.some(job => isDeepStrictEqual(job.setup, setup))),
      'VAW39_SUPERVISED_JOB_DRIFT');
    const addressed = await lookup(new URL(site.origin).hostname, { all: true });
    requireBinding(addressed.length > 0 && addressed.every(({ address }) => ['127.0.0.1', '::1'].includes(address)),
      'VAW39_SUPERVISED_LOOPBACK_DRIFT');
    const observedPrincipal = await observeStaging({ phase, setups: structuredClone(setups), site: structuredClone(site),
      wordpress: providers.wordpress, assertCurrent, toolEnvironment, tools });
    requireBinding(!wordpressPrincipal || wordpressPrincipal === observedPrincipal, 'VAW39_SUPERVISED_WORDPRESS_PRINCIPAL_DRIFT');
    wordpressPrincipal = observedPrincipal;
    if (phase === 'preparation-mutation') return;
    for (const setup of setups) {
      const observed = await preflightWordPress({
        wp_site_url: site.origin, novamira_mcp_url: site.endpoint,
        default_category_id: setup.destination.category, wp_auth_header: '', request_redirect: 'error',
      }, { origin: site.origin, request: providers.wordpress.request });
      requireBinding(observed.database === site.databaseFingerprint && observed.uploads === site.uploadsFingerprint,
        'VAW39_SUPERVISED_WORDPRESS_DRIFT');
    }
    await assertCurrent();
  };
  await assertCurrent();
  const trial = await openLocalDatabase(allocation.databaseDirectory, true);
  try { await assertCurrent(); }
  catch (error) { await trial.close(); throw error; }
  return {
    databaseId: allocation.databaseId, ...trial, now: Date.now,
    passDirectory: allocation.passDirectory, producerDirectory: allocation.producerDirectory,
    dispatchDirectory: allocation.dispatchDirectory,
    verifyStaging, wordpress: () => wordpress,
    graph(job) {
      const transport = files(job, 'read');
      return { tenant: connection.tenant, request: transport.graph, download: transport.transfer };
    },
    preparationGraph: job => files(job, 'prepare'),
    dispatchGraph: job => files(job, 'dispatch'),
    dispatchWordPressTeams: () => providers.wordpressTeams,
    readTaxonomy: { async read(request) {
      const observed = await wordpress.taxonomy.read(request);
      requireBinding(taxonomyReads.size < 16, 'VAW39_SUPERVISED_TAXONOMY_READ_LIMIT');
      taxonomyReads.set(request.readId, structuredClone({ ...request, ...observed }));
      return observed;
    } },
    async authorizeTaxonomyRead({ completedAt: _completedAt, ...evidence }) {
      const observed = taxonomyReads.get(evidence.readId);
      taxonomyReads.delete(evidence.readId);
      await assertCurrent();
      return isDeepStrictEqual(observed, evidence);
    },
    async readSource(binding) {
      const job = record.jobs.find(candidate => isDeepStrictEqual(candidate.intake, binding));
      requireBinding(job, 'VAW39_SUPERVISED_SOURCE_DRIFT');
      const { setup, namespace } = job;
      const transport = files(job, 'read');
      const hierarchy = async () => {
        const drive = 'https://graph.microsoft.com/v1.0/drives/' + encodeURIComponent(connection.drive);
        const folders = [
          [drive + '/root:/automated-workflow/promosie-artikels', namespace.rootId, 'promosie-artikels', null],
          [drive + '/items/' + encodeURIComponent(namespace.companyId), namespace.companyId, setup.company, namespace.rootId],
          [drive + '/items/' + encodeURIComponent(setup.raw.parent), setup.raw.parent, '00-raw-unedited', namespace.companyId],
        ];
        for (const [url, id, name, parent] of folders) {
          const response = await transport.graph(url, { method: 'GET', signal: AbortSignal.timeout(15_000) });
          requireBinding(response.ok, 'VAW39_SUPERVISED_RAW_HIERARCHY_UNAVAILABLE');
          const item = await readJsonBounded(response);
          requireBinding(item.id === id && item.name === name && item.folder && !item.file && item.eTag &&
            item.parentReference?.driveId === connection.drive && (!parent || item.parentReference?.id === parent),
          'VAW39_SUPERVISED_RAW_HIERARCHY_DRIFT');
        }
      };
      await hierarchy();
      const storage = createRoutedTrustedReadyGraphStorage(setup, transport, assertCurrent, hierarchy);
      const originals = await storage.originals(setup);
      const [article, ...media] = await Promise.all(setup.originals.map(async file => ({
        id: file.id, name: file.name, bytes: await storage.readOriginal(setup, file.id, file.size),
      })));
      return { location: structuredClone(binding.location), originals,
        submission: { companyId: setup.company, jobId: setup.job, article, media, featured: structuredClone(setup.featured) } };
    },
  };
}
