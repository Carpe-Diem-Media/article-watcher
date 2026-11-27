import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createAuthorityAdapter } from './routed-authority-adapter.mjs';
import { routedProviders } from './routed-providers.mjs';
import { bindTestPair, openTrialDatabase, testBindings, verifyCertifiedSource } from './test-pair-operator.mjs';

const sourceSha = '7a302831b541de0b523205bff1ece858fa88dcbe';
const review = Object.freeze({
  commit: 'd4c3e2fbc7ace6d3b7be6c7af5644b30132eb9ca', path: 'ops/vaw-39/test-routing-policy.yaml',
  sourceDigest: '9f0030ad30f41ceeb708057a2461a857eae54bb3f1c96eb5ae2a99c03f92191e',
});
const policyDigest = '0f3b4755de6c308ab9c12e0da2693988c44ac9adf4b718e7965aa8fc7c395808';
const revision = 'vaw-39-test-1';
const ownerDecision = '9406c8a9-951d-4ff5-8d35-8adfad3c81f8';
const roles = ['owner', 'source', 'policyReviewer', 'policyOperator', 'observer', 'reviewer', 'editor', 'producer', 'acceptance'];
const policyRoles = { draft:'policyOperator', validate:'policyOperator', approve:'policyReviewer', activate:'policyOperator' };
const sha = value => createHash('sha256').update(value).digest('hex');
const requireIt = (ok, code) => { if (!ok) throw Error(code); };
const rootPath = join(homedir(), '.local/state/article-watcher/vaw-39-provision.R8wLYp/repair-shared.mjs');
const { root, src } = await import(rootPath);
const gitFile = (commit, path) => execFileSync('git', ['show', commit + ':' + path], { cwd: root });
const { canonicalJson, policyIdentity } = await import(src + 'routing/canonical.ts');
const { parsePolicy } = await import(src + 'routing/policy.ts');
const { canonicalEditorialRevision } = await import(src + 'editorial-source-revision.ts');
const { createRoutedStagingAuthority } = await import(src + 'routed-staging-authority.ts');
const { RoutingPolicies } = await import(src + 'routing/lifecycle.ts');
const { PolicyStore } = await import(src + 'routing/store.ts');
const { previewRoute } = await import(src + 'routing/preview.ts');
const { createRoutedWordPressReader } = await import(src + 'routed-wordpress-read.ts');
const { createRoutedTrustedReadyGraphStorage } = await import(src + 'trusted-ready-graph.ts');
const { getGraphToken } = await import(src + 'index.ts');
const { readJsonBounded } = await import(src + 'dispatch-wordpress-teams.ts');

const { connection, pairs, allocation } = testBindings();
const site = { siteKey:'voelgoed-staging', environment:'staging', origin:new URL(connection.endpoint).origin,
  endpoint:connection.endpoint, databaseFingerprint:connection.databaseFingerprint, uploadsFingerprint:connection.uploadsFingerprint };
const scope = { siteKey:site.siteKey, environment:site.environment };
const policyYaml = gitFile(review.commit, review.path).toString('utf8');
requireIt(sha(policyYaml) === review.sourceDigest, 'VAW39_POLICY_PROVENANCE_DRIFT');
const policy = parsePolicy(policyYaml, site);
requireIt((await policyIdentity(policy)).digest === policyDigest && policy.revision === revision &&
  policy.fixedSponsorRules.length === pairs.length && pairs.every(p => policy.fixedSponsorRules.some(r =>
    r.company === p.company && r.categoryKey === p.slug)), 'VAW39_POLICY_BINDING_DRIFT');

/** Returns exact unsigned subjects. The operator cannot use these as grants. */
export function policyRequests(custody, references) {
  return Object.fromEntries(Object.entries(policyRoles).map(([action, role]) => {
    const actor = custody?.[role]?.actor, reference = references?.[action];
    requireIt(typeof actor === 'string' && actor.trim() && typeof reference === 'string' && reference.trim(),
      'VAW39_POLICY_ACTOR_OR_DECISION_MISSING');
    return [action, { grant: { action, operationId:'vaw-39-test-' + action + '-1', actor, reference,
      scope: structuredClone(scope), revision, digest:policyDigest },
      ...(action === 'activate' && { expected:null }), review: structuredClone(review) }];
  }));
}

function namespace(pair, downloadOrigins) {
  return { layout:'company-first-v1',rootId:connection.root,companyId:pair.companyId,
    lanes: pair.lanes,downloadOrigins };
}

export async function intakeSubjects() {
  return Promise.all(pairs.map(async pair => {
    const originals = await Promise.all(pair.originals.map(async file => {
      const bytes = await readFile(join(root, 'examples/vaw-39', pair.company, file.name));
      requireIt(bytes.length === file.size && sha(bytes) === file.sha256, 'VAW39_LOCAL_TEST_ASSET_DRIFT');
      return { id:file.id, name:file.name, bytes };
    }));
    const featured = { sourceId:pair.originals[1].id };
    const submission = { companyId:pair.company,jobId:pair.job,article:originals[0],media:[originals[1]],featured };
    const editorialRevision = canonicalEditorialRevision(submission);
    const location = { tenant:connection.tenant,site:connection.site,drive:connection.drive,
      companyLane:{id:pair.companyId,parent:connection.root},raw:pair.raw,ready:pair.ready,
      archive:{id:pair.lanes['02-drafts-created'],parent:pair.companyId} };
    return { company:pair.company,job:pair.job,sourceRevision:editorialRevision,location,
      originals:pair.originals.map(({id,parent,etag,sha256})=>({id,parent,etag,sha256})),
      destination:structuredClone(site),profile:'sponsored',admissionMode:'route-aware-v2',
      ctaLines:new TextDecoder().decode(originals[0].bytes).split(/\r?\n/).filter(line=>line.startsWith('CTA ')),
      featured };
  }));
}

async function packageInputs(trust) {
  const subjects = await intakeSubjects();
  return pairs.map((pair,index) => {
    const settings = trust.jobs?.[pair.company];
    requireIt(settings && typeof settings.setupDecision === 'string' && settings.setupDecision.trim() &&
      typeof settings.intakeDecision === 'string' && settings.intakeDecision.trim() &&
      Number.isSafeInteger(settings.evaluatedAt) && settings.evaluatedAt > 0 &&
      Array.isArray(settings.downloadOrigins) && settings.downloadOrigins.length > 0, 'VAW39_JOB_AUTHORITY_BINDING_MISSING');
    const { ctaLines, featured, ...intake } = subjects[index];
    const setup = { admissionMode:'route-aware-v2',sourceSha,databaseId:allocation.databaseId,
      company:pair.company,job:pair.job,operator:trust.operator,editor:trust.custody.editor.actor,
      decision:settings.setupDecision,evaluatedAt:settings.evaluatedAt,raw:pair.raw,ready:pair.ready,originals:pair.originals,
      featured,language:'af',editorialRevision:intake.sourceRevision, inputs:{cta:{authority:ownerDecision,lines:ctaLines}},
      destination:{ tenant:connection.tenant,site:connection.site,drive:connection.drive,team:connection.team,channel:connection.channel,
        mode:'workflows-webhook',archiveParent:pair.lanes['02-drafts-created'],wpOrigin:site.origin,wpEndpoint:site.endpoint,
        category:pair.termId,databaseFingerprint:site.databaseFingerprint,uploadsFingerprint:site.uploadsFingerprint }};
    const binding = { ...intake, reference:settings.intakeDecision,authorityRevision:'vaw-39-intake-1' };
    return { setup, namespace:namespace(pair,settings.downloadOrigins), binding };
  });
}

/**
 * The operator supplies the reviewed trust inputs from independent custody.
 * Opening this host performs no policy or provider mutation.
 */
export async function openPrivateRoutedHost(trust) {
  verifyCertifiedSource();
  requireIt(trust && roles.every(role => trust.custody?.[role]?.actor?.trim() && trust.custody[role]?.decision?.trim()) &&
    typeof trust.readProof === 'function' && typeof trust.readSnapshot === 'function' &&
    typeof trust.signReviewerPass === 'function' && typeof trust.principal === 'string' && trust.principal.trim() &&
    typeof trust.operator === 'string' && trust.operator.trim() &&
    trust.acceptanceKey?.type === 'private' && /^[a-f0-9]{40}$/.test(trust.reviewedBundleCommit),
    'VAW39_INDEPENDENT_CUSTODY_OR_REVIEW_MISSING');
  const { keys, acceptancePublicKey, readProof, readSnapshot, policyReferences, custody } = trust;
  const now = Date.now;
  const authorityAdapter = createAuthorityAdapter({ canonicalJson,sourceSha,databaseId:allocation.databaseId,keys,readSnapshot,now });
  let hostReviewRef;
  let hostReviewExpiresAt = 0;
  const current = refs => hostReviewRef && now() < hostReviewExpiresAt
    ? authorityAdapter.areCurrent([hostReviewRef,...refs]) : Promise.resolve(false);
  const authority = createRoutedStagingAuthority({ keys,acceptanceKey:acceptancePublicKey,sourceSha,databaseId:allocation.databaseId,
    now,isCurrent:(purpose,digest)=>current([{purpose,digest}]) });
  authority.bindAcceptanceSigner(trust.acceptanceKey);
  const grants = policyRequests(custody,policyReferences);
  const jobs = await packageInputs(trust);
  const sourceFiles = ['routed-host.mjs','routed-authority-adapter.mjs','routed-providers.mjs','test-pair-operator.mjs'];
  for (const name of sourceFiles) requireIt(sha(await readFile(new URL(name,import.meta.url))) ===
    sha(gitFile(trust.reviewedBundleCommit,'ops/vaw-39/private-host/' + name)), 'VAW39_REVIEWED_HOST_SOURCE_DRIFT');
  const caPath = join(homedir(),'.config/article-watcher/vaw-47/remediation/localhost.pem');
  const localTlsCaSha256 = sha(await readFile(caPath));
  const hostClaim = { bundleCommit:trust.reviewedBundleCommit,ownerDecision,policyReview:review,localTlsCaSha256,
    policyDigest,grants,site,allocation,connection,custody,principal:trust.principal,operator:trust.operator,jobs,
    roleKeys:Object.fromEntries(Object.entries({...keys,acceptance:acceptancePublicKey}).map(([role,key])=>
      [role,sha(key.export({type:'spki',format:'der'}))])) };
  const prove = async (purpose, claim, role) => {
    const proof = await readProof(purpose,structuredClone(claim));
    const refs = hostReviewRef ? [hostReviewRef] : [];
    requireIt(now() < hostReviewExpiresAt && await authorityAdapter.verifyAll([{purpose,claim,proof,role}],refs),
      'VAW39_SCOPED_AUTHORITY_DENIED');
    return sha(proof.payload);
  };
  const hostProof = await readProof('hostReview',structuredClone(hostClaim));
  requireIt(await authorityAdapter.verify('hostReview',{claim:hostClaim,proof:hostProof},'reviewer'),
    'VAW39_SCOPED_HOST_REVIEW_DENIED');
  hostReviewRef = {purpose:'hostReview',digest:sha(hostProof.payload)};
  hostReviewExpiresAt = JSON.parse(hostProof.payload).expiresAt;
  const assertReviewed = async () => requireIt(await current([]),'VAW39_SCOPED_HOST_REVIEW_DENIED');
  const env = trust.env ?? process.env;
  requireIt(process.env.NODE_EXTRA_CA_CERTS === caPath && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
    'VAW39_PINNED_LOCAL_TLS_REQUIRED');
  requireIt(env.MS_TENANT_ID === connection.tenant && env.MS_CLIENT_ID === connection.appId &&
    env.MS_CLIENT_SECRET && env.ARTICLE_WATCHER_STAGING_WP_AUTH && env.TEAMS_WEBHOOK_URL,
    'VAW39_APPROVED_PROVIDER_CONNECTION_MISSING');
  // Connect before stage calls. The provider adapter never refreshes credentials after a final mutation guard.
  let appAccessToken;
  try { appAccessToken = await getGraphToken(env); }
  catch { throw Error('VAW39_GRAPH_TOKEN_UNAVAILABLE'); }
  const providers = routedProviders({ appAccessToken,connection,env,assertCurrent:assertReviewed,readJsonBounded });
  const wp = createRoutedWordPressReader(site,providers.wordpress,{
    principal:trust.principal,
    async verify(input) {
      const { response, ...observation } = input;
      const readAuthority = await prove('wordpressRead',observation,'observer');
      return { readAuthority };
    },
  });
  const recentTaxonomy = new Map();
  const readTaxonomy = { async read(request) {
    requireIt(request.termIds.length === policy.categories.length && policy.categories.every(t=>request.termIds.includes(t.termId)),
      'VAW39_TAXONOMY_SCOPE_DENIED');
    const observed = await wp.taxonomy.read(request);
    requireIt(recentTaxonomy.size < 16,'VAW39_TAXONOMY_READ_LIMIT');
    recentTaxonomy.set(request.readId,{ request:structuredClone(request),observed:structuredClone(observed) });
    return observed;
  } };
  const authorizeTaxonomyRead = async evidence => {
    const expected = recentTaxonomy.get(evidence.readId);
    recentTaxonomy.delete(evidence.readId);
    return Boolean(expected && Object.entries({...expected.request,...expected.observed}).every(([key,value])=>
      isDeepStrictEqual(value,evidence[key])) && await current([{purpose:'wordpressRead',digest:evidence.readAuthority}]));
  };
  async function policyClaim(request) {
    const action = request.grant.action, role = policyRoles[action];
    requireIt(role && isDeepStrictEqual(request,grants[action]),'VAW39_POLICY_CLAIM_DRIFT');
    const purpose = 'policy:' + action;
    return { purpose,claim:request,role,proof:await readProof(purpose,structuredClone(request)) };
  }
  const trial = await openTrialDatabase();
  try {
    const policies = new RoutingPolicies(new PolicyStore(trial.db,scope),site,{
      readTaxonomy,authorizeTaxonomyRead,
      async authorize(request) { return now() < hostReviewExpiresAt && authorityAdapter.verifyAll([await policyClaim(request)],[hostReviewRef]); },
      async authorizeActivation({activation,approval}) {
        return now() < hostReviewExpiresAt && authorityAdapter.verifyAll(await Promise.all([policyClaim(activation),policyClaim(approval)]),[hostReviewRef]);
      },
    });
    const exactJob = (company,job) => jobs.find(x=>x.setup.company===company&&x.setup.job===job);
    const fileTransport = (j,mode) => providers.files(j.setup,j.namespace,mode);
    const readGraph = j => {
      const transport = fileTransport(j,'read');
      return { tenant:connection.tenant,request:transport.graph,download:transport.transfer };
    };
    const intake = {
      async lookup(company,job) {
        const j = exactJob(company,job);
        if (!j) return {kind: jobs.some(x=>x.setup.company===company)?'unauthorized_intake':'unknown_company'};
        try { await prove('intake',j.binding,'source'); return {kind:'approved',binding:structuredClone(j.binding)}; }
        catch { return {kind:'unauthorized_intake'}; }
      },
      async readSource(binding) {
        const j = exactJob(binding.company,binding.job);
        requireIt(j&&isDeepStrictEqual(binding,j.binding),'VAW39_INTAKE_SCOPE_DENIED');
        const check = () => prove('intake',j.binding,'source');
        await check();
        const transport = fileTransport(j,'read');
        const drive = 'https://graph.microsoft.com/v1.0/drives/' + encodeURIComponent(connection.drive);
        // Intake authenticates the current RAW namespace. Certified preparation and
        // dispatch check READY and archive state independently, including after the move.
        const hierarchy = async () => {
          const folders = [
            [drive + '/root:/automated-workflow/promosie-artikels', j.namespace.rootId, 'promosie-artikels', null],
            [drive + '/items/' + encodeURIComponent(j.namespace.companyId), j.namespace.companyId, j.setup.company, j.namespace.rootId],
            [drive + '/items/' + encodeURIComponent(j.setup.raw.parent), j.setup.raw.parent, '00-raw-unedited', j.namespace.companyId],
          ];
          for (const [url,id,name,parent] of folders) {
            const response = await transport.graph(url,{method:'GET'});
            requireIt(response.ok,'VAW39_RAW_NAMESPACE_UNAVAILABLE');
            const item = await readJsonBounded(response);
            requireIt(item.id===id && item.name===name && item.folder && !item.file && item.eTag &&
              item.parentReference?.driveId===connection.drive && (!parent || item.parentReference?.id===parent),
              'VAW39_RAW_NAMESPACE_DRIFT');
          }
        };
        await hierarchy();
        const storage = createRoutedTrustedReadyGraphStorage(j.setup,transport,check,hierarchy);
        const metadata = await storage.originals(j.setup);
        requireIt(metadata.length===j.setup.originals.length && j.setup.originals.every(x=>metadata.some(m=>
          ['id','name','etag','parent','size'].every(k=>m[k]===x[k]))),'VAW39_RAW_INVENTORY_DRIFT');
        const originals = await Promise.all(j.setup.originals.map(async file=>({id:file.id,name:file.name,
          bytes:await storage.readOriginal(j.setup,file.id,file.size)})));
        return {location:structuredClone(j.binding.location),originals:metadata,
          submission:{companyId:j.setup.company,jobId:j.setup.job,article:originals[0],media:[originals[1]],
            featured:structuredClone(j.setup.featured)}};
      },
    };
    const byAdmission = admission => {
      const j = exactJob(admission.setup.company,admission.setup.job);
      requireIt(j && isDeepStrictEqual(j.setup,admission.setup) && isDeepStrictEqual(j.namespace,admission.namespace),
        'VAW39_TEST_PAIR_BINDING_DRIFT');
      return j;
    };
    const host = { authority,db:trial.db,policies:()=>policies,intake:()=>intake,
      graph:admission=>readGraph(byAdmission(admission)),wordpress:()=>wp,
      durablePass:{ directory:allocation.passDirectory,acceptanceKey:trust.acceptanceKey,
        sign:trust.signReviewerPass,areCurrent:current } };
    return Object.freeze({
      close:trial.close,
      grants:structuredClone(grants),
      jobBindings:structuredClone(jobs),
      async policyAction(action) {
        await assertReviewed();
        requireIt(Object.hasOwn(grants,action),'VAW39_POLICY_ACTION_DENIED');
        const { grant } = grants[action];
        if (action === 'draft') return policies.createDraft(policyYaml,review,grant);
        if (action === 'activate') return policies.activate(grant,null);
        return policies[action](grant);
      },
      async preview(company,job) {
        const j = exactJob(company,job);
        requireIt(j,'VAW39_INTAKE_SCOPE_DENIED');
        return previewRoute({company,job,sourceRevision:j.setup.editorialRevision},policies,intake);
      },
      bind(admissions) {
        admissions.forEach(byAdmission);
        const stages = bindTestPair({host,admissions,producerDirectory:allocation.producerDirectory,
          producerKey:keys.producer,dispatch:{directory:allocation.dispatchDirectory,
            graph:j=>fileTransport(byAdmission(j),'dispatch'),wordpressTeams:()=>providers.wordpressTeams}});
        return Object.freeze({ ...stages, async prepare(admission,options) {
          await assertReviewed();
          return stages.prepare(admission,{...options,transport:fileTransport(byAdmission(admission),'prepare')});
        } });
      },
    });
  } catch(error) { await trial.close(); throw error; }
}

export const provenance = Object.freeze({ ...review, policyDigest,revision,siteKey:site.siteKey,environment:site.environment });
