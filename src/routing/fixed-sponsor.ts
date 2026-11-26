import type { FixedSponsorRule, RoutingPolicy } from './policy';

export function resolveFixedSponsor(
  policy: RoutingPolicy, company: string, campaignId?: string,
): { kind: 'match'; rule: FixedSponsorRule } | {
  kind: 'hold'; code: 'missing_matching_rule' | 'invalid_campaign_evidence' | 'ambiguous_rules';
} {
  const companyRules = policy.fixedSponsorRules.filter(rule => rule.company === company);
  if (!companyRules.length) return { kind: 'hold', code: 'missing_matching_rule' };
  const matches = companyRules.filter(rule => rule.campaignId === undefined || rule.campaignId === campaignId);
  if (!matches.length) return { kind: 'hold', code: 'invalid_campaign_evidence' };
  if (matches.length !== 1) return { kind: 'hold', code: 'ambiguous_rules' };
  return { kind: 'match', rule: matches[0] };
}
