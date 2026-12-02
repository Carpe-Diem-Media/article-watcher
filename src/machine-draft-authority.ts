import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, sha256 } from './routing/canonical';
import { parseAdvertorial } from './article-content';
import { copyTransformInputs } from './editorial-transform';
import { isCanonicalPromotionUrl, parsePromotionCtaLines } from './promo-cta';
import type { FolderEditorialProposal } from './folder-editorial';
import type { PackageRoute } from './routing/route-package';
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
  if (setup.admissionMode !== 'route-aware-v2' || setup.reviewedEditorial || setup.plannedPublishAt !== undefined ||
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
