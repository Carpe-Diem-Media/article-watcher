import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isSupportedArticleFile } from './pipeline-utils';
import { isClientInstructions } from './editorial-source-revision';
import type { ApprovedFolderEditorial, FolderEditorialDecision, FolderEditorialProposal } from './folder-editorial';
import type { Binding } from './editorial-transform';
import { canonicalJson } from './routing/canonical';
import { parseAdvertorial } from './article-content';
import { parsePromotionCtaLines } from './promo-cta';
import type { ReadySetup } from './trusted-ready';

export type ReviewedSeo = ApprovedFolderEditorial['candidate']['seo'];
export interface ReviewedReadyPin {
  binding: Binding;
  articleSourceId: string;
  seo: ReviewedSeo;
  machineDraft?: true;
}

/** The human binding uses a different hash domain from the release binding. */
export type ReviewedReadyEvidence = {
  seo: ReviewedSeo;
  publication: ApprovedFolderEditorial['candidate']['publication'];
} & ({ version: 1; human: FolderEditorialDecision } |
  { version: 2; machine: { binding: Binding; actor: string; grantDigest: string } });

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function reviewedOriginalRoles(setup: ReadySetup) {
  const selected = setup.featured;
  const articles = setup.originals.filter(file =>
    !isClientInstructions(file.name) && isSupportedArticleFile(file.name));
  const instructions = setup.originals.filter(file => isClientInstructions(file.name));
  const image = 'sourceId' in selected && setup.originals.find(file =>
    file.id === selected.sourceId && /\.(jpe?g|png|webp)$/i.test(file.name));
  if (!setup.reviewedEditorial || articles.length !== 1 || articles[0].id !== setup.reviewedEditorial.articleSourceId ||
      instructions.length > 1 || !image || setup.originals.length !== 2 + instructions.length)
    throw new Error('Reviewed READY original roles do not match the approved inventory');
  return { article: articles[0], image, instructions };
}

/** Match the independently revalidated, durably approved proposal to this setup. */
export function reviewedReadyCandidate(setup: ReadySetup, proposal: FolderEditorialProposal,
  machine?: Extract<ReviewedReadyEvidence, { version: 2 }>['machine']) {
  const pin = setup.reviewedEditorial;
  const { binding, candidate, report } = proposal;
  const decision = (proposal as Partial<ApprovedFolderEditorial>).decision;
  const { image } = reviewedOriginalRoles(setup);
  const originals = setup.originals.map(({ id, name, etag, sha256, size, parent }) =>
    ({ id, name, etag, sha256, size, parent }));
  if (!pin || setup.admissionMode !== 'route-aware-v2' || proposal.state !== 'review_required' ||
      !isDeepStrictEqual(binding, pin.binding) ||
      (machine ? !pin.machineDraft || !!decision || !isDeepStrictEqual(machine.binding, binding) || machine.actor === setup.editor :
        !!pin.machineDraft || !decision || !isDeepStrictEqual(decision.binding, binding) ||
          decision.actor !== setup.editor || decision.action !== 'approve') ||
      binding.companyId !== setup.company || binding.jobId !== setup.job ||
      binding.revision !== report.revision ||
      (report.response.version !== 2 && (!machine || (report.response.version !== 3 && report.response.version !== 4))) || report.response.uncertainties.length ||
      binding.candidateHash !== digest(canonicalJson(candidate)) || binding.reportHash !== digest(canonicalJson(report)) ||
      !isDeepStrictEqual(candidate.seo, pin.seo) || !isDeepStrictEqual(report.response.seo, pin.seo) ||
      !isDeepStrictEqual(parseAdvertorial(candidate.article).promotion, parsePromotionCtaLines(setup.inputs.cta?.lines ?? [])) ||
      candidate.publication.plannedPublishAt !== setup.plannedPublishAt || report.featuredSourceId !== image.id ||
      report.originals.length !== originals.length ||
      new Set(report.originals.map(file => file.id)).size !== originals.length || report.originals.some(({ drive, ...file }) =>
        drive !== setup.destination.drive || !originals.some(original => isDeepStrictEqual(file, original))))
    throw new Error('Reviewed editorial proposal does not match the approved READY setup');
  const fields = { seo: structuredClone(candidate.seo), publication: structuredClone(candidate.publication) };
  const evidence: ReviewedReadyEvidence = machine ? { version: 2, machine: structuredClone(machine), ...fields } :
    { version: 1, human: structuredClone(decision!), ...fields };
  return { evidence, article: candidate.article, report: canonicalJson(report) };
}

function validEvidenceShape(evidence: ReviewedReadyEvidence) {
  if (!evidence || typeof evidence !== 'object') return false;
  if (evidence.version === 1)
    return !('machine' in evidence) && !!evidence.human?.binding && evidence.human.action === 'approve';
  if (evidence.version === 2)
    return !('human' in evidence) && !!evidence.machine?.binding &&
      typeof evidence.machine.actor === 'string' && !!evidence.machine.actor.trim() &&
      /^[a-f0-9]{64}$/.test(evidence.machine.grantDigest);
  return false;
}

export function verifyReviewedReadyBytes(evidence: ReviewedReadyEvidence, article: string, report: string) {
  if (!validEvidenceShape(evidence)) throw new Error('Invalid reviewed editorial evidence');
  const binding = evidence.version === 2 ? evidence.machine.binding : evidence.human.binding;
  if (binding.candidateHash !== digest(canonicalJson({ article, seo: evidence.seo, publication: evidence.publication })) ||
      binding.reportHash !== digest(report))
    throw new Error('Reviewed editorial byte evidence changed');
}

export function matchesReviewedReadyPin(setup: ReadySetup, evidence: ReviewedReadyEvidence | undefined) {
  if (!setup.reviewedEditorial) return evidence === undefined;
  if (!evidence || !validEvidenceShape(evidence) || (setup.reviewedEditorial.machineDraft ? evidence.version !== 2 :
      evidence.version !== 1 || evidence.human?.action !== 'approve' || evidence.human.actor !== setup.editor)) return false;
  const binding = evidence.version === 2 ? evidence.machine.binding : evidence.human.binding;
  return isDeepStrictEqual(binding, setup.reviewedEditorial.binding) &&
    isDeepStrictEqual(evidence.seo, setup.reviewedEditorial.seo) &&
    evidence.publication.plannedPublishAt === setup.plannedPublishAt;
}
