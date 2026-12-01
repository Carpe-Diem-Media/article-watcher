/**
 * Article Watcher v0.4.0 — strict source-to-ACF promotional CTA contract.
 *
 * Promotional details must be supplied explicitly in the source advertorial's
 * numbered "Oproep tot aksie" block. Never infer an advertiser's offer, URL,
 * CTA label, or image ownership from AI output or arbitrary body text.
 */
export interface PromotionSpec {
  heading: string;
  body: string;
  url: string;
  buttonLabel: string;
  closingText: string;
  /** "featured" reuses the already-imported native featured-image attachment. */
  image: 'featured' | 'none';
  placement: 'auto';
}

export type PromotionParse =
  | { kind: 'unstructured'; legacyClosingText: string }
  | { kind: 'structured'; value: PromotionSpec };

export class SourcePromotionError extends Error {
  constructor(message: string) { super(message); this.name = 'SourcePromotionError'; }
}

const LABELS = {
  'cta opskrif': 'heading',
  'cta teks': 'body',
  'cta bestemming': 'url',
  'cta knoppie': 'buttonLabel',
  'cta slot': 'closingText',
  'cta beeld': 'image',
} as const;

const MAX = { heading: 180, body: 1500, url: 2048, buttonLabel: 65, closingText: 300 };

/** Only publicly routed HTTPS destinations; reject credentials, fragments-only, IP literals and unsafe characters. */
export function isSafePromotionUrl(input: string): boolean {
  if (!input || input.length > MAX.url || /[\s<>"'`\\\u0000-\u001f]/.test(input)) return false;
  let url: URL;
  try { url = new URL(input); } catch { return false; }
  if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.username || url.password) return false;
  if (url.hostname === 'localhost' || url.hostname.endsWith('.local') || url.hostname.endsWith('.internal')) return false;
  // No literal IPv4/IPv6 destination in campaign links; domain names only.
  if (/^\d+(?:\.\d+){3}$/.test(url.hostname) || url.hostname.startsWith('[')) return false;
  return url.port === '' || url.port === '443';
}

/** Canonical editorial input must not rely on URL repair or a DNS root dot. */
export function isCanonicalPromotionUrl(url: string): boolean {
  return isSafePromotionUrl(url) && /^https:\/\/[^/]/i.test(url) && !new URL(url).hostname.endsWith('.');
}

/**
 * Parse either a legacy, plain closing paragraph or ALL mandatory named keys.
 * A partial or malformed structured block is an editorial error, not a guessed CTA.
 */
export function parsePromotionCtaLines(lines: string[]): PromotionParse {
  const source = lines.map(line => line.trim()).filter(Boolean);
  const extracted: Partial<Record<keyof PromotionSpec, string>> = {};
  let sawLabel = false;
  for (const line of source) {
    const match = line.match(/^(CTA [^:：]+)\s*[:：]\s*(.*)$/iu);
    if (!match) {
      if (/^CTA\b/i.test(line)) throw new SourcePromotionError('CTA field must use Label: value format');
      continue;
    }
    sawLabel = true;
    const label = match[1].trim().replace(/\s+/g, ' ').toLowerCase() as keyof typeof LABELS;
    const key = LABELS[label];
    if (!key) throw new SourcePromotionError(`Unrecognised promotional field: ${match[1].slice(0, 80)}`);
    if (Object.hasOwn(extracted, key)) throw new SourcePromotionError(`Duplicate promotional field: ${match[1]}`);
    extracted[key] = match[2].trim();
  }
  if (!sawLabel) return { kind: 'unstructured', legacyClosingText: source.join(' ').trim() };
  if (source.some(line => !/^CTA [^:：]+\s*[:：]/iu.test(line))) {
    throw new SourcePromotionError('Structured CTA must contain only labelled CTA fields, one per line');
  }
  for (const key of ['heading', 'body', 'url', 'buttonLabel', 'closingText'] as const) {
    const value = extracted[key];
    if (!value || value.length > MAX[key] || /[<>\u0000-\u001f]/u.test(value)) {
      throw new SourcePromotionError(`Missing or invalid CTA ${key}`);
    }
  }
  if (!isSafePromotionUrl(extracted.url!)) throw new SourcePromotionError('CTA destination must be a valid public HTTPS URL');
  const image = (extracted.image || 'none').toLowerCase();
  if (image !== 'featured' && image !== 'none') {
    throw new SourcePromotionError('CTA beeld must be featured or none');
  }
  return {
    kind: 'structured',
    value: {
      heading: extracted.heading!, body: extracted.body!, url: extracted.url!,
      buttonLabel: extracted.buttonLabel!, closingText: extracted.closingText!,
      image, placement: 'auto',
    },
  };
}
