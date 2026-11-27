import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { intakeSubjects, openPrivateRoutedHost, policyRequests, provenance } from './routed-host.mjs';
import { testBindings, openTrialDatabase } from './test-pair-operator.mjs';
import { createAuthorityAdapter,snapshotIncludes,matchesGrantScope } from './routed-authority-adapter.mjs';
import { routedProviders } from './routed-providers.mjs';
const { src } = await import(join(homedir(),'.local/state/article-watcher/vaw-39-provision.R8wLYp/repair-shared.mjs'));
const { canonicalJson,sha256 } = await import(src+'routing/canonical.ts');
const { allocation,connection,pairs } = testBindings();
const inputs = await intakeSubjects();
assert.deepEqual(inputs.map(i=>[i.company,i.job]),pairs.map(p=>[p.company,p.job]));
assert.ok(inputs.every(i=>/^[a-f0-9]{64}$/.test(i.sourceRevision)&&i.originals.length===2));
assert.equal(provenance.revision,'vaw-39-test-1');
const report = await Promise.all(inputs.map(async ({company,job,sourceRevision,originals,...scope})=>({
  company,job,sourceRevision,rawHashes:originals.map(x=>x.sha256),
  unsignedIntakeSubjectDigest:await sha256(canonicalJson({company,job,sourceRevision,originals,...scope})),
})));
if (process.argv[2] === '--save-evidence') await writeFile(new URL('./intake-candidates.private.json',import.meta.url),
  JSON.stringify(inputs,null,2)+'\n',{mode:0o600,flag:'wx'});
const db = await openTrialDatabase();
try {
  const row = await db.db.prepare('SELECT (SELECT count(*) FROM routing_policy_versions) AS policies, (SELECT count(*) FROM routing_active_policy) AS active, (SELECT count(*) FROM local_article_journeys) AS jobs').first();
  assert.deepEqual(row,{policies:0,active:0,jobs:0});
} finally { await db.close(); }
await assert.rejects(openPrivateRoutedHost(),/VAW39_INDEPENDENT_CUSTODY_OR_REVIEW_MISSING/);
assert.throws(()=>policyRequests({},{}),/VAW39_POLICY_ACTOR_OR_DECISION_MISSING/);
const digest = 'a'.repeat(64), refs = [{purpose:'intake',digest}];
assert.equal(snapshotIncludes({current:{[digest]:true},withdrawn:{[digest]:true}},refs),false);
const binding = {sourceSha:'7a302831b541de0b523205bff1ece858fa88dcbe',databaseId:allocation.databaseId,purpose:'intake',role:'source',claim:inputs[0]};
assert.equal(matchesGrantScope({...binding,signerRole:'source',subject:inputs[0],databaseId:'other-allocation'},binding),false);
assert.equal(matchesGrantScope({...binding,signerRole:'source',subject:inputs[1]},binding),false);
// Reuse a historical public key solely as an input to denial tests. It grants no routed authority.
const publicKey = createPublicKey(await readFile(join(homedir(),'.config/article-watcher/vaw-47/pilot-signing/authority.pub.pem')));
const adapter = createAuthorityAdapter({canonicalJson,sourceSha:binding.sourceSha,databaseId:allocation.databaseId,
  keys:{reviewer:publicKey},readSnapshot:async()=>undefined,now:Date.now});
assert.equal(await adapter.areCurrent(refs),false);
assert.equal(await adapter.verify('intake',{claim:inputs[0]},'source'),false);
let calls=0;
const providers=routedProviders({connection,env:{},appAccessToken:'',
  assertCurrent:async()=>{throw Error('Authority unavailable');},
  readJsonBounded:async()=>{throw Error('Unexpected body read');},
  request:async()=>{calls++;throw Error('Unexpected provider request');}});
const p=pairs[0];
const files=providers.files({job:p.job,raw:p.raw,ready:p.ready,originals:p.originals,
  destination:{archiveParent:p.lanes['02-drafts-created']}},
  {rootId:connection.root,companyId:p.companyId,lanes:p.lanes,downloadOrigins:['https://fixture.sharepoint.com']},'read');
await assert.rejects(files.graph('https://graph.microsoft.com/v1.0/me'),/VAW39_PROVIDER_SCOPE_DENIED/);
await assert.rejects(files.graph('https://graph.microsoft.com/v1.0/drives/'+encodeURIComponent(connection.drive)+'/items/'+encodeURIComponent(p.ready.id),{method:'PATCH'}),/VAW39_PROVIDER_SCOPE_DENIED/);
await assert.rejects(files.transfer('https://fixture.sharepoint.com/unsolicited',{method:'PUT'}),/VAW39_PROVIDER_SCOPE_DENIED/);
assert.equal(calls,0);
console.log(JSON.stringify({provenance,intake:report,offlineChecks:{emptyD1:true,missingCustodyDenied:true,missingSnapshotDenied:true,
  withdrawnDigestDenied:true,incorrectAllocationAndJobDenied:true,providerScopeDenied:true,providerCalls:calls}},null,2));
