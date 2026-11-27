import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = homedir();
const state = join(home, '.local/state/article-watcher/vaw-39-provision.R8wLYp');
const source = new URL('../../../projects/current/article-watcher/src/', import.meta.url);
const repo = fileURLToPath(new URL('../', source));
const { sharePoint, teamsChannel } = await import(new URL('external-e2e-adapters.ts', source));
const endpoint = 'https://localhost:10443/wp-json/mcp/novamira';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const failUnless = (test, code) => { if (!test) throw new Error(code); };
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

const replacementBytes = readFileSync(new URL('./replacement-provisioning.json', import.meta.url));
failUnless(createHash('sha256').update(replacementBytes).digest('hex') === '727aed0e783581e35de71c05df1f3418244f3aa31148adf0c54e072bec813a48',
  'VAW39_REPLACEMENT_EVIDENCE_DRIFT');
const replacement = JSON.parse(replacementBytes);
failUnless(replacement.drive === provisioned.drive && replacement.root === provisioned.root,
  'VAW39_REPLACEMENT_DESTINATION_DRIFT');
const records = [...provisioned.record, ...replacement.record];

function folder(name, parent) {
  const matching = records.filter(x => x.op === 'folder' && x.name === name && x.parent === parent);
  failUnless(matching.length === 1 && matching[0].id, 'VAW39_PROVISIONED_FOLDER_MISSING');
  return matching[0].id;
}
const pairs = [
  ['onderwys-test-1', 'vaw-39-onderwys-test-003', 'aanlyn-onderwys', 646, 'leefstyl', 633],
  ['vakansie-test-2', 'vaw-39-vakansie-test-002', 'vakansie-vennoot', 581, 'vennote', 630],
].map(([company, job, slug, termId, parentSlug, parentId]) => {
  const companyId = folder(company, saved.root);
  const lanes = Object.fromEntries(['00-raw-unedited', '01-ready-for-wp', '02-drafts-created'].map(lane => [lane, folder(lane, companyId)]));
  const raw = { id: folder(job, lanes['00-raw-unedited']), parent: lanes['00-raw-unedited'] };
  const ready = { id: folder(job, lanes['01-ready-for-wp']), parent: lanes['01-ready-for-wp'] };
  const originals = ['artikel-test.txt', 'featured-test.png'].map(name => {
    const matches = records.filter(x => x.op === 'upload' && x.company === company && x.name === name && x.parent === raw.id);
    failUnless(matches.length === 1, 'VAW39_PROVISIONED_UPLOAD_MISSING');
    const { id, etag, parent, bytes: size, sha256 } = matches[0];
    const local = readFileSync(join(repo, 'examples/vaw-39', company, name));
    failUnless(id && etag && size === local.length && sha256 === createHash('sha256').update(local).digest('hex'),
      'VAW39_LOCAL_TEST_ASSET_DRIFT');
    return { id, name, etag, parent, size, sha256 };
  });
  return { company, job, slug, termId, parentSlug, parentId, raw, ready, originals, companyId, lanes };
});
const allocation = read(new URL('./trial-allocation.private.json', import.meta.url));
/** Local binding metadata. Provider credentials stay outside this object. */
export function supervisedTargets() {
  return structuredClone({ allocation, pairs, connection: {
    tenant, site: saved.site, drive: saved.drive, root: saved.root, endpoint,
    team: teamsChannel.teamId, channel: teamsChannel.channelId, appId: saved.entra.clientId,
    databaseFingerprint: saved.verification.database, uploadsFingerprint: saved.verification.uploads,
    webhookSha256: workflow.workflowDigest, workflowReference: 'vaw-39-existing-teams-workflow',
  } });
}
