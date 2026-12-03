import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, sha256 } from './routing/canonical';
import { parseAdvertorial } from './article-content';
import { copyTransformInputs } from './editorial-transform';
import { isCanonicalPromotionUrl, parsePromotionCtaLines } from './promo-cta';
import { createFolderEditorialPreparation, historicalExtractiveValidationRevision, historicalMetadataValidationRevision, legacyMachineEditorialValidationRevision, machineEditorialValidationRevision, type FolderEditorialDependencies, type FolderEditorialProposal } from './folder-editorial';
import { reviewedReadyCandidate } from './reviewed-ready';
import type { PackageRoute } from './routing/route-package';
import type { MachineReleaseProvenance } from './local-article-journey';
import type { Binding } from './editorial-transform';
import type { DiscoveredJob } from './routed-job-discovery';
import type { ReadySetup } from './trusted-ready';

const draftEffects = ['prepare', 'draft', 'media', 'promotion', 'teams', 'archive'] as const;
type DraftEffect = typeof draftEffects[number];

/** Proposed authority. No production caller adopts this grant. */
export interface MachineDraftGrant {
  kind: 'owner-authorized-ai-draft-only';
  reference: string;
  ownerActor: string;
  machineActor: string;
  company: string;
  job: string;
  bindingDigest: string;
  effects: readonly DraftEffect[];
  validFrom: number;
  validUntil: number;
}

interface DraftOperation {
  actor: string;
  company: string;
  job: string;
  bindingDigest: string;
  effect: string;
  now: number;
}

/** Bind wording to the destination resolved by the trusted caller. */
export function bindMachineDraftCopy(
  proposal: FolderEditorialProposal,
  trusted: { reference: string; destination: string },
) {
  const { cta, seo } = proposal.report.response;
  if (!isCanonicalPromotionUrl(trusted.destination) || proposal.report.response.uncertainties.length ||
      !isDeepStrictEqual(seo, proposal.candidate.seo))
    throw new Error('AI_DRAFT_COPY_INVALID');
  const inputs = copyTransformInputs({ cta: { authority: trusted.reference, lines: [
    'CTA Opskrif: ' + cta.heading,
    'CTA Teks: ' + cta.body,
    'CTA Bestemming: ' + trusted.destination,
    'CTA Knoppie: ' + cta.buttonLabel,
    'CTA Slot: ' + cta.closingText,
    'CTA Beeld: featured',
  ] } });
  if (!isDeepStrictEqual(parsePromotionCtaLines(inputs.cta!.lines), parseAdvertorial(proposal.candidate.article).promotion))
    throw new Error('AI_DRAFT_COPY_INVALID');
  return { inputs, seo: structuredClone(seo) };
}

/** Pin inputs and output in one digest without recording any editorial decision. */
export async function machineDraftBindingDigest(
  setup: ReadySetup,
  route: PackageRoute,
  proposal: FolderEditorialProposal,
  modelRevision: string,
  validationRevision: string,
): Promise<string> {
  if (setup.admissionMode !== 'route-aware-v2' || (setup.reviewedEditorial && !setup.reviewedEditorial.machineDraft) ||
      proposal.state !== 'review_required' || proposal.report.response.uncertainties.length ||
      proposal.binding.companyId !== setup.company || proposal.binding.jobId !== setup.job ||
      proposal.binding.candidateHash !== await sha256(canonicalJson(proposal.candidate)) ||
      proposal.binding.reportHash !== await sha256(canonicalJson(proposal.report)) ||
      !modelRevision.trim() || !validationRevision.trim())
    throw new Error('AI_DRAFT_BINDING_INVALID');
  return sha256(canonicalJson({
    kind: 'owner-authorized-ai-draft-only', setup, route, proposal: proposal.binding, modelRevision, validationRevision,
  }));
}

/** The caller must supply a current, independently authenticated grant reader. */
export async function assertMachineDraftAuthority(
  expected: MachineDraftGrant,
  operation: DraftOperation,
  readCurrent: (reference: string) => Promise<MachineDraftGrant | null>,
): Promise<void> {
  const grant = structuredClone(expected);
  const { actor, effect, bindingDigest, company, job, now } = operation;
  if (grant.kind !== 'owner-authorized-ai-draft-only' || !grant.reference.trim() || !grant.ownerActor.trim() ||
      !grant.machineActor.trim() || grant.ownerActor === grant.machineActor || actor !== grant.machineActor ||
      company !== grant.company || job !== grant.job ||
      !/^[a-f0-9]{64}$/.test(bindingDigest) || bindingDigest !== grant.bindingDigest ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(grant.validFrom) ||
      !Number.isSafeInteger(grant.validUntil) || now < grant.validFrom || now >= grant.validUntil ||
      !grant.effects.every(item => draftEffects.includes(item)) || !grant.effects.some(item => item === effect) ||
      !isDeepStrictEqual(await readCurrent(grant.reference), grant))
    throw new Error('AI_DRAFT_AUTHORITY_DENIED');
}

export interface StandingMachineDraftPolicy {
  reference: string;
  ownerActor: string;
  machineActor: string;
  company: string;
  rootId: string;
  companyId: string;
  rawParentId: string;
  destination: ReadySetup['destination'];
  promotionDestination: string;
  editorial: Omit<Awaited<ReturnType<FolderEditorialDependencies['authority']>>, 'destination'>;
  modelRevision: string;
  validationRevision: string;
  effects: readonly DraftEffect[];
  validFrom: number;
  validUntil: number;
}

type StandingPolicyReader = () => Promise<StandingMachineDraftPolicy | null>;

async function assertStandingPolicy(policy: StandingMachineDraftPolicy, readCurrent: StandingPolicyReader,
  now: () => number, effect: string) {
  const current = await readCurrent();
  const time = now();
  if (!isDeepStrictEqual(current, policy) || !policy.reference.trim() || !policy.ownerActor.trim() ||
      !policy.machineActor.trim() || policy.ownerActor === policy.machineActor ||
      !Number.isSafeInteger(time) || !Number.isSafeInteger(policy.validFrom) ||
      !Number.isSafeInteger(policy.validUntil) || time < policy.validFrom || time >= policy.validUntil ||
      !policy.effects.every(item => draftEffects.includes(item)) || !policy.effects.some(item => item === effect))
    throw new Error('AI_DRAFT_AUTHORITY_DENIED');
}

/** Compose the existing read-only discovery and proposal loader from protected standing settings. */
export function createStandingMachineEditorial(
  policy: StandingMachineDraftPolicy, readCurrent: StandingPolicyReader, now: () => number,
  deps: Omit<FolderEditorialDependencies, 'assertCurrent' | 'authority' | 'authorizeReview' | 'mode' | 'propose' | 'admit'> & {
    model: { revision: string } & (
      { propose: NonNullable<FolderEditorialDependencies['propose']>; admit?: never } |
      { admit: NonNullable<FolderEditorialDependencies['admit']>; propose?: never });
  },
) {
  const standing = structuredClone(policy);
  const { target, companies } = deps.discover;
  const { revision: modelRevision, propose, admit } = deps.model;
  if (modelRevision !== standing.modelRevision || (standing.validationRevision !== machineEditorialValidationRevision &&
      standing.validationRevision !== legacyMachineEditorialValidationRevision &&
      standing.validationRevision !== historicalMetadataValidationRevision &&
      standing.validationRevision !== historicalExtractiveValidationRevision))
    throw new Error('AI_DRAFT_EXECUTION_REVISION_MISMATCH');
  if (deps.discover.rootId !== standing.rootId || companies.length !== 1 ||
      companies[0].company !== standing.company || companies[0].companyId !== standing.companyId ||
      companies[0].rawParentId !== standing.rawParentId || target.tenant !== standing.destination.tenant ||
      target.site !== standing.destination.site || target.drive !== standing.destination.drive)
    throw new Error('AI_DRAFT_AUTHORITY_DENIED');
  const assertCurrent = async (company: string) => {
    if (company !== standing.company) throw new Error('AI_DRAFT_AUTHORITY_DENIED');
    await assertStandingPolicy(standing, readCurrent, now, 'prepare');
  };
  const editorial = createFolderEditorialPreparation({
    ...deps, assertCurrent, mode: standing.validationRevision,
    async authority(job) {
      await assertCurrent(job.company);
      return { ...structuredClone(standing.editorial), destination: standing.promotionDestination,
        configurationRevision: await sha256(canonicalJson(standing)) };
    },
    ...(admit ? { async admit(request, context) {
      await assertCurrent(standing.company);
      const infer = await admit(request, context);
      return async (currentRequest, signal) => {
        await assertCurrent(standing.company);
        signal.throwIfAborted();
        return infer(currentRequest, signal);
      };
    } } : { async propose(request, signal) {
      await assertCurrent(standing.company);
      signal.throwIfAborted();
      return propose!(request, signal);
    } }),
    authorizeReview: async () => false,
  });
  return { ...editorial, async deriveRelease(setup: ReadySetup, route: PackageRoute, job: DiscoveredJob, binding: Binding) {
    const proposal = await editorial.loadMachineDraft(job, binding, setup.evaluatedAt);
    return deriveMachineDraftRelease(standing, setup, route, proposal, readCurrent, now);
  } };
}

/** Derives job evidence from an authenticated standing policy, never an owner decision. */
async function deriveMachineDraftRelease(
  policy: StandingMachineDraftPolicy,
  setup: ReadySetup,
  route: PackageRoute,
  proposal: FolderEditorialProposal,
  readCurrent: () => Promise<StandingMachineDraftPolicy | null>,
  now: () => number,
) {
  const standing = structuredClone(policy);
  const pinnedSetup = structuredClone(setup);
  if (standing.company !== setup.company || standing.rawParentId !== setup.raw.parent ||
      standing.machineActor === setup.editor || !isDeepStrictEqual(standing.destination, setup.destination) ||
      route.decision.company !== setup.company || route.decision.job !== setup.job ||
      route.decision.sourceRevision !== setup.editorialRevision || route.decision.child.termId !== setup.destination.category)
    throw new Error('AI_DRAFT_AUTHORITY_DENIED');
  const copy = bindMachineDraftCopy(proposal, { reference: standing.reference, destination: standing.promotionDestination });
  if (!isDeepStrictEqual(copy.inputs.cta, setup.inputs.cta) ||
      !isDeepStrictEqual(copy.seo, setup.reviewedEditorial?.seo))
    throw new Error('AI_DRAFT_COPY_INVALID');
  const bindingDigest = await machineDraftBindingDigest(setup, route, proposal, standing.modelRevision, standing.validationRevision);
  const { reference, ownerActor, machineActor, company, effects, validFrom, validUntil } = standing;
  const grant: MachineDraftGrant = { kind: 'owner-authorized-ai-draft-only', reference, ownerActor, machineActor,
    company, job: setup.job, effects, validFrom, validUntil, bindingDigest };
  const approvalDigest = await sha256(canonicalJson({ standing, bindingDigest }));
  const assertCurrent = async (effect: string = 'prepare') => {
    const current = await readCurrent();
    await assertMachineDraftAuthority(grant, { actor: machineActor, effect, bindingDigest, company,
      job: setup.job, now: now() }, async () => isDeepStrictEqual(current, standing) ? grant : null);
  };
  await assertCurrent();
  reviewedReadyCandidate(setup, proposal, { binding: proposal.binding, actor: machineActor, grantDigest: approvalDigest });
  const provenance: MachineReleaseProvenance = { kind: grant.kind, ownerActor, machineActor, approvalReference: reference, approvalDigest };
  const pinnedRoute = structuredClone(route);
  return { provenance,
    assertCurrent,
    async assertDispatchCurrent(actual: ReadySetup, actualRoute: PackageRoute, persisted: MachineReleaseProvenance, effect?: string) {
      if (!isDeepStrictEqual(actual, pinnedSetup) || !isDeepStrictEqual(actualRoute, pinnedRoute) ||
          !isDeepStrictEqual(persisted, provenance)) throw new Error('AI_DRAFT_BINDING_INVALID');
      await assertCurrent(effect);
    },
  };
}
