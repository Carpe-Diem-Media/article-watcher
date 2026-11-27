import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, candidate, priorPath, approvedAt] = process.argv.slice(2);
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const sourceSha = git('rev-parse', 'HEAD').trim();
assert.equal(sourceSha, '7402e775c952086493a4b38b08888c3d6c461e57');
assert.equal(git('status', '--porcelain', '--untracked-files=no').trim(), '');
const ts = createRequire(resolve(root, 'package.json'))('typescript');
const source = pathToFileURL(resolve(root, 'src') + '/');
const privateFile = name => pathToFileURL(resolve(candidate, name));
const sha = value => createHash('sha256').update(value).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const src = name => new URL(name, source);
registerHooks({
  resolve(specifier, context, next) {
    // Resolve the review copy's repository reference to the certified checkout.
    if (context.parentURL === privateFile('supervised-targets.mjs').href &&
        specifier.endsWith('/src/external-e2e-adapters.ts')) return next(src('external-e2e-adapters.ts').href, context);
    if (specifier.startsWith('.') && context.parentURL?.startsWith(source.href)) {
      const typed = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(typed)) return next(typed.href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith(source.href) || !url.endsWith('.ts')) return next(url, context);
    return { shortCircuit: true, format: 'module', source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
    }).outputText };
  },
});
const { supervisedTargets } = await import(privateFile('supervised-targets.mjs'));
const { openSupervisedBinding } = await import(privateFile('supervised-binding.mjs'));
const { canonicalEditorialRevision } = await import(src('editorial-source-revision.ts'));
const { openFreshRoutedDatabase } = await import(src('external-e2e-database.ts'));
const { readSupervisedApproval } = await import(src('supervised-approval.ts'));
const { parsePolicy } = await import(src('routing/policy.ts'));
const { policyIdentity } = await import(src('routing/canonical.ts'));

const { allocation, pairs } = supervisedTargets();
const prior = read(priorPath);
const record = structuredClone(prior);
const ownerReference = 'https://app.plane.so/symphony-development/browse/VAW-39#comment-e316ed56-9fb5-48b1-93c8-ca3a2d9ea01a';
const approvalPath = resolve(candidate, 'approval.json');
assert.notEqual(allocation.databaseId, prior.databaseId);
assert.deepEqual(pairs.map(x => [x.company, x.job, x.termId, x.parentId]), [
  ['onderwys-test-1', 'vaw-39-onderwys-test-003', 646, 633],
  ['vakansie-test-2', 'vaw-39-vakansie-test-002', 581, 630],
]);
record.databaseId = allocation.databaseId;
record.bindingDigest = sha(readFileSync(privateFile('supervised-binding.mjs')));
assert.ok(Number.isFinite(Date.parse(approvedAt)));
record.owner = { ...record.owner, reference: ownerReference, approvedAt };
for (const job of record.jobs) job.setup.databaseId = allocation.databaseId;
const [onderwys, vakansie] = record.jobs;
const [replacement, retained] = pairs;
assert.deepEqual(vakansie, { ...prior.jobs[1], setup: { ...prior.jobs[1].setup, databaseId: allocation.databaseId } });
for (const key of ['raw', 'ready', 'originals']) assert.deepEqual(retained[key], vakansie.setup[key]);
assert.deepEqual(replacement.lanes, onderwys.namespace.lanes);
const oldIds = new Set([onderwys.setup.raw.id, onderwys.setup.ready.id, ...onderwys.setup.originals.map(x => x.id)]);
assert.ok([replacement.raw.id, replacement.ready.id, ...replacement.originals.map(x => x.id)].every(id => !oldIds.has(id)));
const [article, image] = replacement.originals.map(f => {
  const bytes = readFileSync(resolve(root, 'examples/vaw-39/onderwys-test-1', f.name));
  assert.equal(sha(bytes), f.sha256);
  assert.equal(bytes.length, f.size);
  return { id: f.id, name: f.name, bytes };
});
for (const [index, original] of replacement.originals.entries())
  assert.deepEqual([original.name, original.size, original.sha256],
    [onderwys.setup.originals[index].name, onderwys.setup.originals[index].size, onderwys.setup.originals[index].sha256]);
const featured = { sourceId: image.id };
const revision = canonicalEditorialRevision({ companyId: replacement.company, jobId: replacement.job,
  article, media: [image], featured, plannedPublishAt: onderwys.setup.plannedPublishAt });
Object.assign(onderwys.setup, { job: replacement.job, raw: replacement.raw, ready: replacement.ready,
  originals: replacement.originals, editorialRevision: revision, featured, decision: ownerReference });
Object.assign(onderwys.intake, { job: replacement.job, sourceRevision: revision,
  reference: ownerReference, originals: replacement.originals.map(({ id, parent, etag, sha256 }) => ({ id, parent, etag, sha256 })) });
Object.assign(onderwys.intake.location, { raw: replacement.raw, ready: replacement.ready });
assert.ok(!JSON.stringify(record).includes('vaw-39-onderwys-test-001'));
assert.ok([...oldIds].every(id => !JSON.stringify(record).includes(id)));

const yaml = git('show', record.policy.commit + ':' + record.policy.path);
assert.equal(sha(yaml), record.policy.sourceDigest);
const policy = parsePolicy(yaml, record.policy.site);
assert.equal(policy.revision, 'vaw-39-test-1');
assert.equal((await policyIdentity(policy)).digest, record.policy.digest);
for (const pair of pairs) {
  const rule = policy.fixedSponsorRules.find(x => x.company === pair.company);
  const child = policy.categories.find(x => x.key === rule.categoryKey);
  const parent = policy.categories.find(x => x.key === child.parentKey);
  assert.deepEqual([child.slug, child.termId, parent.slug, parent.termId],
    [pair.slug, pair.termId, pair.parentSlug, pair.parentId]);
}

assert.ok(!process.env.MS_CLIENT_SECRET, 'Run this fixture without staging credentials');
globalThis.fetch = () => assert.fail('Unexpected network request');
const assertCurrent = async () => {};
const approval = { mode: record.mode, path: approvalPath, sourceSha, databaseId: allocation.databaseId };
const obsolete = structuredClone(record);
obsolete.jobs[0] = { ...prior.jobs[0], setup: { ...prior.jobs[0].setup, databaseId: allocation.databaseId } };
await assert.rejects(openSupervisedBinding({ approval, record: obsolete, assertCurrent }), { message: 'VAW39_SUPERVISED_JOB_DRIFT' });
await assert.rejects(openSupervisedBinding({ approval, record, assertCurrent }), { message: 'VAW39_SUPERVISED_CONNECTION_MISSING' });

const bytes = JSON.stringify(record, null, 2) + '\n';
const digest = sha(bytes);
writeFileSync(approvalPath, bytes, { mode: 0o600, flag: 'wx' });
assert.deepEqual(await readSupervisedApproval({ ...approval, digest }), record);
const fresh = await openFreshRoutedDatabase(allocation.databaseDirectory);
try {
  for (const table of ['local_article_journeys', 'article_jobs', 'article_claims', 'routing_active_policy', 'routing_job_pins'])
    assert.equal((await fresh.db.prepare('SELECT count(*) AS count FROM ' + table).first()).count, 0);
} finally { await fresh.close(); }
writeFileSync(resolve(candidate, 'STOP'), 'Held for independent acceptance of replacement scope.\n', { mode: 0o600, flag: 'wx' });
await assert.rejects(readSupervisedApproval({ ...approval, digest }), { message: 'SUPERVISED_OWNER_APPROVAL_DENIED' });
console.log(JSON.stringify({ status: 'PASS', sourceSha, allocation: allocation.databaseId,
  approvalDigest: digest, replacementRevision: revision, policyRevision: policy.revision,
  obsoleteJobRejected: true, replacementReachedCredentialGate: true, vakansieScopeUnchanged: true, emptyD1: true, stopEnforced: true }));
