import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = homedir();
const state = join(home, '.local/state/article-watcher/vaw-39-provision.R8wLYp');
const { root: repo, src } = await import(pathToFileURL(join(state, 'repair-shared.mjs')));
const main = '7a302831b541de0b523205bff1ece858fa88dcbe';
const tree = 'e01127648d6fa5e4a359ae1a0122afb26c924907';
const endpoint = 'https://localhost:10443/wp-json/mcp/novamira';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const failUnless = (test, code) => { if (!test) throw new Error(code); };
export function verifyCertifiedSource() {
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  failUnless(git('rev-parse', 'HEAD') === main && git('rev-parse', 'HEAD^{tree}') === tree &&
    git('diff', 'HEAD', '--name-only', '--', 'src', 'scripts', 'migrations', 'package.json', 'package-lock.json') === '',
    'CERTIFIED_VAW39_SOURCE_DRIFT');
}
verifyCertifiedSource();
const { sharePoint, teamsChannel } = await import(src + 'external-e2e-adapters.ts');
const { openLocalDatabase } = await import(src + 'external-e2e-database.ts');
const { createRoutedPreparationStage } = await import(src + 'routed-preparation-operator.ts');
const { createRoutedStagingPreflight, createRoutedEditorialHandoff, routedPassScope } = await import(src + 'routed-staging-preflight.ts');
const { readFileProducerRecord } = await import(src + 'trusted-ready-provider.ts');
const saved = read(join(home, '.config/article-watcher/targets.json'));
const provisioned = read(join(state, 'evidence.json'));
const workflow = read(join(state, 'teams-verified-binding-recheck.private.json'));
const tenant = saved.entra.tenantId;
failUnless(saved.site === sharePoint.site && provisioned.drive === saved.drive && saved.drive === sharePoint.drive &&
  provisioned.root === saved.root && saved.root === sharePoint.root &&
  workflow.tenant === tenant && workflow.team === teamsChannel.teamId && workflow.channel === teamsChannel.channelId &&
  workflow.workflowDigest === saved.teams.webhookSha256 && workflow.existing_workflow_exact_recipient_verified === true &&
  [saved.verification.database, saved.verification.uploads].every(x => /^[a-f0-9]{64}$/.test(x)),
  'VAW39_APPROVED_DESTINATION_DRIFT');

function folder(name, parent) {
  const matching = provisioned.record.filter(x => x.op === 'folder' && x.name === name && x.parent === parent);
  failUnless(matching.length === 1 && matching[0].id, 'VAW39_PROVISIONED_FOLDER_MISSING');
  return matching[0].id;
}
const pairs = [
  ['onderwys-test-1', 'vaw-39-onderwys-test-001', 'aanlyn-onderwys', 646, 'leefstyl', 633],
  ['vakansie-test-2', 'vaw-39-vakansie-test-002', 'vakansie-vennoot', 581, 'vennote', 630],
].map(([company, job, slug, termId, parentSlug, parentId]) => {
  const companyId = folder(company, saved.root);
  const lanes = Object.fromEntries(['00-raw-unedited', '01-ready-for-wp', '02-drafts-created'].map(lane => [lane, folder(lane, companyId)]));
  const raw = { id: folder(job, lanes['00-raw-unedited']), parent: lanes['00-raw-unedited'] };
  const ready = { id: folder(job, lanes['01-ready-for-wp']), parent: lanes['01-ready-for-wp'] };
  const originals = ['artikel-test.txt', 'featured-test.png'].map(name => {
    const matches = provisioned.record.filter(x => x.op === 'upload' && x.company === company && x.name === name && x.parent === raw.id);
    failUnless(matches.length === 1, 'VAW39_PROVISIONED_UPLOAD_MISSING');
    const { id, etag, parent, bytes: size, sha256 } = matches[0];
    const local = readFileSync(join(repo, 'examples/vaw-39', company, name));
    failUnless(id && etag && size === local.length && sha256 === createHash('sha256').update(local).digest('hex'),
      'VAW39_LOCAL_TEST_ASSET_DRIFT');
    return { id, name, etag, parent, size, sha256 };
  });
  return { company, job, slug, termId, parentSlug, parentId, raw, ready, originals, companyId, lanes };
});
export function checkedPair() {
  return pairs.map(({ company, job, slug, termId, parentSlug, parentId }) => ({ company, job, slug, termId, parentSlug, parentId }));
}
const allocation = read(new URL('./trial-allocation.private.json', import.meta.url));
export async function openTrialDatabase() {
  verifyCertifiedSource();
  return openLocalDatabase(allocation.databaseDirectory, true);
}

export function bindTestPair({ host, admissions, producerDirectory, producerKey, dispatch }) {
  verifyCertifiedSource();
  admissions = structuredClone(admissions);
  failUnless(host.authority.sourceSha === main && host.authority.databaseId === allocation.databaseId &&
    host.durablePass?.directory === allocation.passDirectory && producerDirectory === allocation.producerDirectory &&
    dispatch?.directory === allocation.dispatchDirectory && admissions.length === 2,
    'VAW39_REVIEWED_ROUTED_HOST_REQUIRED');
  for (const [index, { setup, route, namespace }] of admissions.entries()) {
    const p = pairs[index], d = setup.destination, selected = route.decision;
    failUnless(setup.company === p.company && setup.job === p.job && setup.sourceSha === main &&
      setup.databaseId === host.authority.databaseId && setup.admissionMode === 'route-aware-v2' &&
      isDeepStrictEqual(setup.raw, p.raw) && isDeepStrictEqual(setup.ready, p.ready) &&
      setup.originals.length === p.originals.length && p.originals.every((expected, position) =>
        Object.entries(expected).every(([key, value]) => setup.originals[position][key] === value)) &&
      setup.featured.sourceId === p.originals[1].id &&
      namespace.rootId === saved.root && namespace.companyId === p.companyId && isDeepStrictEqual(namespace.lanes, p.lanes) &&
      d.tenant === tenant && d.site === saved.site && d.drive === saved.drive &&
      d.archiveParent === p.lanes['02-drafts-created'] && d.wpEndpoint === endpoint &&
      d.databaseFingerprint === saved.verification.database && d.uploadsFingerprint === saved.verification.uploads &&
      d.team === teamsChannel.teamId && d.channel === teamsChannel.channelId && d.mode === 'workflows-webhook' &&
      d.category === p.termId && selected.child.termId === p.termId && selected.child.slug === p.slug &&
      selected.parent.termId === p.parentId && selected.parent.slug === p.parentSlug,
      'VAW39_TEST_PAIR_BINDING_DRIFT');
  }
  const byKey = new Map(admissions.map(x => ['package:' + x.setup.company + ':' + x.setup.job, x]));
  const exactJob = candidate => {
    const expected = byKey.get('package:' + candidate.setup.company + ':' + candidate.setup.job);
    failUnless(expected && ['setup', 'route', 'namespace'].every(k => isDeepStrictEqual(expected[k], candidate[k])),
      'VAW39_TEST_PAIR_BINDING_DRIFT');
  };
  const pairScope = routedPassScope(admissions);
  const boundHost = { ...host, async journal(key) {
    const expected = byKey.get(key);
    failUnless(expected, 'VAW39_TEST_PAIR_BINDING_DRIFT');
    return (await readFileProducerRecord(producerDirectory, expected.setup, producerKey))?.checkpoint ?? null;
  } };
  const preflight = createRoutedStagingPreflight(boundHost);
  return Object.freeze({
    qualify(input) {
      input.jobs.forEach(exactJob);
      failUnless(routedPassScope(input.jobs) === pairScope, 'VAW39_TEST_PAIR_BINDING_DRIFT');
      return preflight.qualify(input);
    },
    recordQualification(input) {
      input.jobs.forEach(exactJob);
      failUnless(routedPassScope(input.jobs) === pairScope, 'VAW39_TEST_PAIR_BINDING_DRIFT');
      return preflight.recordQualification(input);
    },
    prepare(admission, options) {
      exactJob(admission);
      return createRoutedPreparationStage({ ...options, admission, host: boundHost, scope: pairScope,
        directory: producerDirectory, producerKey })();
    },
    recordReady(input) {
      input.qualification.jobs.forEach(exactJob);
      failUnless(routedPassScope(input.qualification.jobs) === pairScope, 'VAW39_TEST_PAIR_BINDING_DRIFT');
      return preflight.recordReady(input);
    },
    handoff(request, signEffect) {
      exactJob(request.renewal.job);
      failUnless(request.renewal.scope === pairScope && request.webhookSha256 === workflow.workflowDigest,
        'VAW39_TEST_PAIR_BINDING_DRIFT');
      return createRoutedEditorialHandoff({ ...boundHost, directory: dispatch.directory,
        dispatchGraph: dispatch.graph, dispatchWordPressTeams: dispatch.wordpressTeams })(request, signEffect);
    },
  });
}

/** Local binding metadata. Provider credentials stay outside this object. */
export function testBindings() {
  return structuredClone({ allocation, pairs, connection: {
    tenant, site: saved.site, drive: saved.drive, root: saved.root, endpoint,
    team: teamsChannel.teamId, channel: teamsChannel.channelId, appId: saved.entra.clientId,
    databaseFingerprint: saved.verification.database, uploadsFingerprint: saved.verification.uploads,
    webhookSha256: workflow.workflowDigest, workflowReference: 'vaw-39-existing-teams-workflow',
  } });
}
