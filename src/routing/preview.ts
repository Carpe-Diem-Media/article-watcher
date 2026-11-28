import { canonicalJson, sha256 } from './canonical';
import { categoryRegistry, type Category } from './category-registry';
import { bindingIdentity, isCurrentIntake, verifyIntake, type IntakeDependencies, type PreviewRequest } from './intake';
import type { RoutingPolicies } from './lifecycle';
import { resolveFixedSponsor } from './fixed-sponsor';
import { isKey, sameSite, type RoutingSite } from './policy';

export interface RouteDecision extends PreviewRequest {
  profile: 'sponsored';
  admissionMode: 'route-aware-v2';
  campaignId?: string;
  policy: { key: string; revision: string; digest: string };
  ruleKey: string;
  site: RoutingSite;
  child: Category;
  parent: Category;
}

type HoldCode = 'unknown_company' | 'unauthorized_intake' | 'missing_active_policy' | 'missing_matching_rule' |
  'ambiguous_rules' | 'invalid_campaign_evidence' | 'invalid_taxonomy' | 'taxonomy_drift' | 'invalid_policy_authority';

export type RoutePreview =
  | { kind: 'resolved'; decision: RouteDecision; categoryIds: [number]; decisionId: string; decisionDigest: string; activeFence: string; intakeAuthorityDigest: string }
  | { kind: 'hold'; stage: 'route_preview'; company?: string; job?: string; code: HoldCode };

/** Read-only decision preview. No job checkpoint, pin, or provider mutation is created. */
export async function previewRoute(
  input: PreviewRequest, policies: RoutingPolicies, intake: IntakeDependencies,
): Promise<RoutePreview> {
  const company = input?.company;
  const job = input?.job;
  const hold = (code: HoldCode): RoutePreview => ({
    kind: 'hold', stage: 'route_preview', code,
    ...(isKey(company) && { company }), ...(isKey(job) && { job }),
  });
  const verified = await verifyIntake(input, intake);
  if (verified.kind === 'hold') return hold(verified.code);
  const { binding } = verified;
  try {
    const active = await policies.readActive();
    if (!active) return hold('missing_active_policy');
    const { policy, version } = active;
    if (!sameSite(binding.destination, policy.site)) return hold('unauthorized_intake');

    const campaignId = binding.campaign?.id;
    const match = resolveFixedSponsor(policy, binding.company, campaignId);
    if (match.kind === 'hold') return hold(match.code);
    const taxonomy = await policies.checkTaxonomy(policy);
    if (taxonomy.kind === 'hold') return hold(taxonomy.code);

    const registry = categoryRegistry(policy.categories);
    const child = registry.get(match.rule.categoryKey);
    const parent = child?.parentKey && registry.get(child.parentKey);
    if (child?.eligibility !== 'assignment' || !parent || parent.eligibility !== 'hierarchy') {
      return hold('invalid_taxonomy');
    }
    const decision: RouteDecision = {
      company: binding.company, job: binding.job, sourceRevision: binding.sourceRevision,
      profile: binding.profile, admissionMode: binding.admissionMode, ...(campaignId && { campaignId }),
      policy: { key: policy.policyKey, revision: version.revision, digest: version.digest },
      ruleKey: match.rule.key, site: policy.site, child, parent,
    };
    const decisionDigest = await sha256(canonicalJson(decision));
    const decisionId = await sha256(canonicalJson([binding.company, binding.job, decisionDigest]));
    const intakeAuthorityDigest = await sha256(bindingIdentity(binding));
    await policies.assertActiveAuthority(version);
    if (!(await isCurrentIntake(binding, intake))) return hold('unauthorized_intake');
    // The final local fence keeps a replaced or revoked policy out of this advisory result.
    if (await policies.matchesActivePointer(version)) {
      return { kind: 'resolved', categoryIds: [child.termId], decision, decisionId, decisionDigest, activeFence: version.fence, intakeAuthorityDigest };
    }
  } catch (error) {
    if (intake.propagateDependencyErrors) throw error;
    // Withhold the decision when active policy evidence or readback cannot be verified.
  }
  return hold('invalid_policy_authority');
}
