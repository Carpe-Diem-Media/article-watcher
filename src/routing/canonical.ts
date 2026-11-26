import canonicalize from 'canonicalize';
import type { RoutingPolicy } from './policy';

export function canonicalJson(value: unknown): string {
  const json = canonicalize(value);
  if (json === undefined) throw new Error('Canonical JSON requires a JSON value');
  return json;
}

export async function sha256(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : Uint8Array.from(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function keyedOrder<T extends { key: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

export async function policyIdentity(policy: RoutingPolicy): Promise<{ payload: string; digest: string }> {
  const payload = canonicalJson({
    ...policy, categories: keyedOrder(policy.categories), fixedSponsorRules: keyedOrder(policy.fixedSponsorRules),
  });
  return { payload, digest: await sha256(payload) };
}
