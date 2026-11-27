import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { recipientGuard } from './recovery-evidence.mjs';
import { continueHeldDispatch } from './continuation.mjs';
import { classifyPromotion, privateBytes, readRecoveryGrant, requireRecovery as requireMatch, sha } from './recovery-grant.mjs';

const keyOf = ({ company, job }) => `package:${company}:${job}`;
const digest = value => sha(JSON.stringify(value));

/** One entry for the operational launcher and isolated fixtures. No authority is supplied by defaults. */
export async function runRecovery(pin, context) {
  const grant = await readRecoveryGrant(pin, context.expected, context.now);
  const decision = { ...grant.subject, attemptId: grant.attemptId, startsAt: grant.startsAt, expiresAt: grant.expiresAt };
  const assertDecision = async () => {
    await context.assertBaseline();
    await readRecoveryGrant(pin, context.expected, context.now);
  };
  await assertDecision();
  const composed = await context.compose(grant, assertDecision);
  try {
    return await continueHeldDispatch(context.core, composed.dependencies, {
      directory: composed.directory, key: decision.key, peerKey: decision.peerKey, decision, assertDecision, operator: grant.operator,
      observe: composed.observe,
    });
  } finally { await composed.close(); }
}


export function assertRecoveryAttempt(grant, original, bytes, attempt, selected, effect) {
  const { subject } = grant;
  const expected = { id: grant.attemptId, operator: grant.operator, sourceSha: subject.sourceSha,
    approvalDigest: sha(original), keys: [subject.key], validFrom: grant.startsAt,
    expiresAt: grant.expiresAt, effects: subject.effects };
  requireMatch(bytes === original && isDeepStrictEqual(attempt, expected) &&
    (!selected || selected === subject.key) && (!effect || subject.effects.includes(effect)), 'RECOVERY_ATTEMPT_SCOPE');
}

export async function composeRecovery(mod, host, record, approval, git, grant, assertDecision, verifyRecipient) {
  requireMatch(typeof verifyRecipient === 'function', 'RECOVERY_RECIPIENT_REQUIRED');
  const { owner, policy, operator, jobs, teams } = record;
  const subject = grant.subject;
  const db = host.db;
  const provenance = { kind: 'owner-authorized-machine-release', ownerActor: owner.actor,
    approvalReference: owner.reference, approvalDigest: approval.digest };
  const scope = { siteKey: policy.site.siteKey, environment: policy.site.environment };
  const review = { commit: policy.commit, path: policy.path, sourceDigest: policy.sourceDigest };
  const slot = digest([approval.mode, approval.digest, approval.sourceSha, approval.databaseId]);
  const expectedGrant = action => ({ action, actor: operator, reference: owner.reference,
    operationId: digest([slot, action]), scope, revision: policy.revision, digest: policy.digest });
  const policyRequest = request => ['draft', 'validate', 'approve', 'activate'].includes(request.grant.action) &&
    isDeepStrictEqual(request.grant, expectedGrant(request.grant.action)) && isDeepStrictEqual(request.review, review) &&
    (request.grant.action === 'activate' ? request.expected === null : request.expected === undefined);
  const policies = new mod.RoutingPolicies(new mod.PolicyStore(db, scope), policy.site, {
    readTaxonomy: host.readTaxonomy,
    async authorizeTaxonomyRead(read) {
      await assertDecision();
      return mod.sameSite(read.site, policy.site) && await host.authorizeTaxonomyRead(read);
    },
    async authorize(request) { await assertDecision(); return policyRequest(request); },
    async authorizeActivation({ activation, approval: approved }) {
      await assertDecision();
      return activation.grant.action === 'activate' && approved.grant.action === 'approve' &&
        policyRequest(activation) && policyRequest(approved);
    },
  });
  const activePolicy = async () => {
    const active = await policies.readActive();
    requireMatch(active?.version.revision === policy.revision && active.version.digest === subject.policyDigest &&
      active.version.digest === policy.digest && active.version.commit === review.commit &&
      active.version.path === review.path && active.version.sourceDigest === review.sourceDigest, 'RECOVERY_POLICY_DRIFT');
    return active;
  };
  requireMatch(sha(git('show', policy.commit + ':' + policy.path)) === policy.sourceDigest, 'RECOVERY_POLICY_SOURCE');
  const intake = {
    async lookup(company, job) {
      await assertDecision();
      const found = jobs.find(x => x.setup.company === company && x.setup.job === job);
      return found ? { kind: 'approved', binding: structuredClone(found.intake) } : { kind: 'unauthorized_intake' };
    },
    async readSource(binding) {
      await assertDecision();
      requireMatch(jobs.some(x => isDeepStrictEqual(x.intake, binding)), 'RECOVERY_INTAKE_SCOPE');
      return host.readSource(binding);
    },
  };
  const store = mod.createRoutedPassStore(host.passDirectory);
  async function passes(phase, expected) {
    const value = await store.readStaged(slot, phase);
    requireMatch(value?.digest === expected && typeof value.bytes === 'string' && sha(value.bytes) === expected,
      'RECOVERY_PASS_DRIFT');
    const result = JSON.parse(value.bytes);
    requireMatch(Array.isArray(result) && result.length === jobs.length, 'RECOVERY_PASS_SCOPE');
    return result;
  }
  const routes = await passes('initialPass', subject.initialPassDigest);
  const accepted = await passes('finalPass', subject.finalPassDigest);
  const pair = jobs.map((job, i) => ({ ...job, route: routes[i], evidence: accepted[i] }));
  const [job, peer] = pair;
  const { setup, evidence, route } = job;
  requireMatch(keyOf(setup) === subject.key && keyOf(peer.setup) === subject.peerKey &&
    route.decisionDigest === subject.routeDigest && evidence.manifestDigest === subject.manifestDigest &&
    digest({ site: policy.site, teams, jobs: jobs.map(x => ({ destination: x.setup.destination, namespace: x.namespace })) }) ===
      subject.destinationsDigest, 'RECOVERY_ORIGINAL_SCOPE_CHANGED');

  const checkpoint = async (selected, mustBeReady) => {
    const { setup, evidence } = selected;
    const journal = await mod.readSupervisedProducerRecord(host.producerDirectory, setup, provenance);
    const scopeHash = digest({ databaseId: setup.databaseId, company: setup.company, job: setup.job });
    const journalBytes = await privateBytes(join(host.producerDirectory, scopeHash + '.journal'));
    requireMatch(sha(journalBytes) === (selected === job ? subject.journalDigest : subject.peerJournalDigest) &&
      isDeepStrictEqual(JSON.parse(journalBytes), journal) && isDeepStrictEqual(journal?.checkpoint, evidence.checkpoint),
    'RECOVERY_JOURNAL_DRIFT');
    const row = await mod.readStagingReadyRow(db, keyOf(setup));
    requireMatch(row && row.manifest === journal.checkpoint.manifest && row.manifest_digest === evidence.manifestDigest &&
      (mustBeReady ? row.state === 'ready' : ['ready', 'awaiting_editor'].includes(row.state)), 'RECOVERY_READY_ROW_DRIFT');
    return { row, journal: journal.checkpoint };
  };
  const originalEntry = selected => ({
    setup: selected.setup, manifestDigest: selected.evidence.manifestDigest,
    rowDigest: selected.evidence.rowDigest, ctaDigest: selected.evidence.ctaDigest,
    teamsCredentialReference: teams.credentialReference,
  });

  async function fullPackage(selected) {
    const { setup, namespace, evidence, route } = selected;
    const { row, journal } = await checkpoint(selected, true);
    const graph = await mod.verifyRoutedGraph(setup, namespace, evidence.inventory, host.graph(selected), 'full');
    const verified = await mod.verifyRoutedReadyPackage(setup, evidence, row, journal, route, graph, provenance);
    return { canonical: verified.article.text,
      image: 'sourceId' in verified.manifest.featured ? { ...verified.manifest.featured,
        bytes: graph.prepared.get(verified.manifest.featured.name) } : undefined };
  }
  const denyWrite = async () => { throw new Error('RECOVERY_OBSERVATION_READ_ONLY'); };
  const stage = async (phase, setups = jobs.map(x => x.setup)) => {
    await assertDecision();
    await host.verifyStaging(phase, setups);
    await assertDecision();
  };
  const assertWriter = async () => {
    const lockScope = digest({ namespace: 'article-watcher-dispatch-v1', databaseId: approval.databaseId,
      company: setup.company, job: setup.job });
    const bytes = await privateBytes(join(host.dispatchDirectory, 'dispatch-' + lockScope + '.lock'));
    const lock = JSON.parse(bytes);
    requireMatch(sha(bytes) === subject.lockDigest && lock.kind === 'article-watcher-dispatch-owner-v1' &&
      lock.scope === lockScope && lock.pid === subject.writerPid && typeof lock.processIdentity === 'string' &&
      sha(lock.processIdentity) === subject.writerIdentityDigest, 'RECOVERY_WRITER_DRIFT');
    try {
      const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      const stat = await readFile(`/proc/${lock.pid}/stat`, 'utf8');
      requireMatch(boot + ':' + stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] !== lock.processIdentity,
        'PREVIOUS_WRITER_STILL_RUNNING');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };

  function provider(selected, inputs, guard, capture) {
    const transport = host.dispatchWordPressTeams(selected);
    const bounded = capture ? {
      ...transport,
      async request(url, init) {
        requireMatch(init.method === 'GET' || url === selected.setup.destination.wpEndpoint, 'RECOVERY_OBSERVATION_READ_ONLY');
        const response = await transport.request(url, init);
        if (url === selected.setup.destination.wpEndpoint && response.ok) {
          const code = JSON.parse(init.body).params?.arguments?.parameters?.code;
          // The certified read adapter sends the literal presence probe through this transport.
          if (typeof code === 'string' && code.includes("$has_fields = false;") &&
              code.includes("['present' => false, 'verified' => false]")) {
            capture.push(classifyPromotion(mod.extractAbilityResult(await mod.readJsonBounded(response.clone()))));
          }
        }
        return response;
      },
    } : { ...transport, request: (url, init) =>
      init.method === 'POST' && url !== selected.setup.destination.wpEndpoint ?
        recipientGuard(verifyRecipient, transport.request.bind(transport))(url, init) : transport.request(url, init) };
    return mod.createDispatchWordPressTeams(originalEntry(selected),
      { ...inputs, webhookSha256: teams.webhookSha256 }, bounded, guard, policy.site, guard);
  }
  async function observe({ beforeRelease }) {
    if (beforeRelease) await assertWriter();
    await stage('handoff');
    const active = await activePolicy();
    requireMatch((await policies.checkTaxonomy(active.policy)).kind === 'verified', 'RECOVERY_TAXONOMY_DRIFT');
    await passes('initialPass', subject.initialPassDigest);
    await passes('finalPass', subject.finalPassDigest);
    const [inputs, peerInputs] = await Promise.all(pair.map(fullPackage));
    const captures = [];
    const scoped = provider(job, inputs, denyWrite, captures);
    const peerProvider = provider(peer, peerInputs, denyWrite);
    const workflow = await host.dispatchWordPressTeams(job).resolveWorkflowWebhook(teams.credentialReference, {
      tenantId: setup.destination.tenant, teamId: setup.destination.team, channelId: setup.destination.channel,
    });
    requireMatch(sha(workflow.url) === teams.webhookSha256, 'RECOVERY_WORKFLOW_DRIFT');
    const [wp, wpPeer] = await Promise.all([scoped.inspect(), peerProvider.inspect()]);
    const routeObservation = await scoped.inspectRoute();
    const [draft] = routeObservation.matches;
    requireMatch(routeObservation.matches.length === 1 && draft.postId === subject.postId &&
      draft.attachmentId === subject.attachmentId && wp.draft?.postId === draft.postId &&
      wp.draft.attachmentId === draft.attachmentId && !wpPeer.draft && wpPeer.notification.count === 0 &&
      captures.length >= 2 && captures.every(value => value === captures[0]), 'RECOVERY_PROVIDER_DRIFT');
    const featured = JSON.parse(evidence.checkpoint.manifest).featured;
    const mediaBinding = { site: policy.site, packageKey: subject.key, manifestDigest: evidence.manifestDigest,
      postId: draft.postId, sourceId: featured.sourceId, sourceETag: featured.sourceETag, sha256: featured.sha256 };
    const media = await scoped.inspectRouteMedia(mediaBinding);
    requireMatch(media.complete && isDeepStrictEqual(media.binding, mediaBinding) && media.matches.length === 1 &&
      media.matches[0].id === draft.attachmentId && media.matches[0].featured && media.matches[0].parentPostId === draft.postId &&
      media.matches[0].sourceId === featured.sourceId && media.matches[0].sourceETag === featured.sourceETag &&
      media.matches[0].sha256 === featured.sha256, 'RECOVERY_MEDIA_DRIFT');
    const facts = { postId: draft.postId, attachmentId: draft.attachmentId, status: draft.status,
      categoryIds: [...draft.categoryIds], contentVerified: draft.contentVerified, mediaVerified: draft.mediaVerified,
      notificationCount: wp.notification.count, notificationId: wp.notification.messageId ?? null,
      promotion: captures[0], archived: false };
    requireMatch(draft.packageKey === subject.key && draft.manifestDigest === subject.manifestDigest &&
      draft.promotionVerified === (facts.promotion === 'VERIFIED_PRESENT') &&
      wp.draft.promotionVerified === draft.promotionVerified &&
      (!facts.notificationId || wp.notification.postId === draft.postId) &&
      digest({ facts, media: media.matches[0], peer: wpPeer, inventory: pair.map(x => x.evidence.inventory) }) ===
        subject.providerEvidenceDigest, 'RECOVERY_EFFECT_EVIDENCE_CHANGED');
    await assertDecision();
    return facts;
  }

  const routing = new mod.RoutePackages(db, policies, intake, {
    machineReleaseProvenance: provenance,
    async mode(candidate) {
      await assertDecision();
      return isDeepStrictEqual(candidate, setup) ? 'route-aware-v2' : null;
    },
    async authorize(request) {
      await assertDecision();
      await activePolicy();
      return request.phase !== 'reconcile' && isDeepStrictEqual(request.setup, setup) &&
        isDeepStrictEqual(request.route, route) && (!request.checkpoint || isDeepStrictEqual(request.checkpoint, evidence.checkpoint));
    },
  });
  return { directory: host.dispatchDirectory, close: host.close, observe,
    dependencies: {
      originalApproval: JSON.stringify([originalEntry(job)]),
      db, now: host.now, databaseId: approval.databaseId, sourceSha: approval.sourceSha, routing,
      routedHandoff: true, supervisedRelease: provenance,
      async verifyAuthority(bytes, attempt, selected, effect) {
        assertRecoveryAttempt(grant, JSON.stringify([originalEntry(job)]), bytes, attempt, selected, effect);
        await assertDecision();
        await activePolicy();
        if (effect) await stage(effect, [setup]);
        const status = await db.prepare('SELECT status FROM article_jobs WHERE file_id = ?').bind(subject.key).first('status');
        if (status !== 'archived') await mod.verifyRoutedGraph(setup, job.namespace, evidence.inventory, host.graph(job), 'metadata');
        await assertDecision();
      },
      async producer(key) {
        requireMatch(key === subject.key, 'RECOVERY_JOURNAL_SCOPE');
        return (await checkpoint(job, false)).journal;
      },
      async bind(entry, guard, site) {
        requireMatch(isDeepStrictEqual(entry, originalEntry(job)) && mod.sameSite(site, policy.site), 'RECOVERY_BIND_SCOPE');
        const inputs = await fullPackage(job);
        const manifest = JSON.parse(evidence.checkpoint.manifest);
        const graph = mod.createDispatchGraph(entry, host.dispatchGraph(job), guard, {
          transferOrigins: job.namespace.downloadOrigins, articleName: manifest.article.name, imageName: manifest.featured.name,
        });
        return { ...graph, ...provider(job, inputs, guard) };
      },
    },
  };
}
