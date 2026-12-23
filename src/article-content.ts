import { parsePromotionCtaLines, type PromotionParse } from "./promo-cta";
/**
 * Article Watcher — deterministic document extraction and advertorial layout.
 *
 * RTF is a nested grammar, not plain text with removable backslashes.
 * A stack records excluded groups so fonts, styles, and embedded binary payloads
 * never reach the article or the AI. This intentionally handles a conservative
 * Word-produced RTF subset and rejects unrecognisable advertorial templates.
 */

/** Text-only RTF group destinations that contain metadata rather than body text. */
const SKIPPED_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'objdata',
  'header', 'headerl', 'headerr', 'footer', 'footerl', 'footerr',
  'themedata', 'themefontlang', 'datastore', 'xmlnstbl', 'xmlopen',
  'listtable', 'listoverridetable', 'revtbl', 'rsidtbl', 'generator',
  'latentstyles', 'colorschememapping', 'shp', 'shpinst', 'shprslt',
  'fldinst', 'filetbl', 'annotation', 'atnauthor', 'atndate',
]);

interface RtfGroup { skip: boolean; uc: number; pendingOptional: boolean }

/** Decode an RTF ANSI hex escape using Windows-1252 (the document code page). */
function ansiByte(hex: string): string {
  return new TextDecoder('windows-1252').decode(Uint8Array.from([parseInt(hex, 16)]));
}

/** Extract body text from nested Word RTF without external executables. */
export function extractRtfText(source: string): string {
  if (!source.startsWith('{\\rtf')) throw new Error('Unsupported input: not an RTF document');
  const stack: RtfGroup[] = [{ skip: false, uc: 1, pendingOptional: false }];
  let output = '';
  let skipFallback = 0;
  let i = 0;

  const append = (str: string) => {
    if (!stack[stack.length - 1].skip) {
      if (skipFallback > 0) { skipFallback -= 1; return; }
      output += str;
    }
  };

  while (i < source.length) {
    const c = source[i];
    if (c === '{') {
      const parent = stack[stack.length - 1];
      stack.push({ skip: parent.skip, uc: parent.uc, pendingOptional: false });
      i += 1;
      continue;
    }
    if (c === '}') {
      if (stack.length > 1) stack.pop();
      skipFallback = 0;
      i += 1;
      continue;
    }
    if (c === '\\') {
      i += 1;
      if (i >= source.length) break;
      const cmd = source[i];
      const group = stack[stack.length - 1];
      if (cmd === "'" && /^[0-9a-f]{2}$/i.test(source.slice(i + 1, i + 3))) {
        append(ansiByte(source.slice(i + 1, i + 3)));
        i += 3;
        continue;
      }
      if (cmd === '*') { group.pendingOptional = true; i += 1; continue; }
      if (!/[a-zA-Z]/.test(cmd)) {
        const special: Record<string, string> = {
          '~': '\u00a0', '-': '\u00ad', '_': '\u2011', '{': '{', '}': '}', '\\': '\\',
        };
        if (special[cmd]) append(special[cmd]);
        i += 1;
        continue;
      }
      const start = i;
      while (i < source.length && /[a-zA-Z]/.test(source[i])) i += 1;
      const command = source.slice(start, i).toLowerCase();
      const numStart = i;
      if (source[i] === '-') i += 1;
      while (i < source.length && /[0-9]/.test(source[i])) i += 1;
      const parameter = source.slice(numStart, i);
      if (source[i] === ' ') i += 1; // RTF control-word delimiter is not text.

      if (group.pendingOptional || SKIPPED_DESTINATIONS.has(command)) {
        group.skip = true;
        group.pendingOptional = false;
      }
      if (group.skip) continue;
      if (command === 'uc' && /^\d+$/.test(parameter)) {
        group.uc = Math.min(Number(parameter), 8);
      } else if (command === 'u' && /^-?\d+$/.test(parameter)) {
        // RTF Unicode escapes are signed 16-bit code units, followed by ANSI fallback.
        output += String.fromCharCode((Number(parameter) + 65536) % 65536);
        skipFallback = group.uc;
      } else if (command === 'par' || command === 'line') {
        output += '\n';
      } else if (command === 'tab' || command === 'cell') {
        output += ' ';
      } else if (command === 'row') {
        output += '\n';
      } else {
        const chars: Record<string, string> = {
          endash: '–', emdash: '—', lquote: '‘', rquote: '’',
          ldblquote: '“', rdblquote: '”', bullet: '•',
        };
        if (chars[command]) append(chars[command]);
      }
      continue;
    }
    // Raw CR/LF separate RTF source lines; paragraph delimiters come from \par.
    if (c !== '\n' && c !== '\r' && c !== '\0') append(c);
    i += 1;
  }
  if (stack.length !== 1) throw new Error('Malformed RTF: unbalanced groups');
  const text = output
    .replace(/[\u00a0\t]+/g, ' ')
    .split('\n').map((line) => line.replace(/ {2,}/g, ' ').trim())
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text || text.length > 100_000) throw new Error('RTF text is empty or unreasonably large');
  return text;
}

export interface AdvertorialSection {
  heading: string;
  paragraphs: string[];
}

export interface ParsedAdvertorial {
  headline: string;
  summary: string;
  sections: AdvertorialSection[];
  callToAction: string;
  promotion: PromotionParse;
  seoKeywords: string[];
}

const instruction = (line: string): boolean =>
  /^\s*(?:[👇↓]|\.{8,}|Teks\s*\d+|\[(?:\d+\s*woorde?|Oproep tot aksie|Sleutelwoorde).*?\]|The THEME or MAIN IDEA|Focus on the WHAT, WHO, WHY and HOW|Attract attention, be SPECIFIC|What people should DO and WHY|RELEVANT KEYWORDS)/i.test(line);

/**
 * Parse a numbered Afrikaans advertorial into an ordered, variable-length body.
 *
 * The document template requires a title, summary, one or more numbered
 * Subopskrif sections, and one CTA; optional SEO / campaign sections follow.
 * Numbering is validated to prevent an incomplete/misordered source from being
 * silently imported as an apparently complete WordPress draft.
 */
export class AdvertorialContentError extends Error {}

export function advertorialLine(text: string) {
  return text.trim().replace(/^#{1,6}\s+/, '').replace(/^\*\*(.+)\*\*$/, '$1');
}

export function parseAdvertorial(text: string): ParsedAdvertorial {
  type Kind = 'headline' | 'summary' | 'section' | 'cta' | 'keywords' | 'hashtags' | 'targeting';
  interface SourceBlock { number: number; kind: Kind; subNumber?: number; lines: string[] }

  const all = text.replace(/\r/g, '').split('\n').map(advertorialLine);
  const blocks: SourceBlock[] = [];
  let current: SourceBlock | undefined;
  for (const line of all) {
    const header = line.match(/^(\d{1,3})\s*[–-]\s*(Opskrif|Samevatting van artikel|Subopskrif\s+\d+(?:\s*\([^)]*\))?|Oproep tot aksie|Google sleutelwoorde[^\n]*|Hashtags[^\n]*|Teikenmark[^\n]*)\s*$/i);
    if (header) {
      const number = Number(header[1]);
      const title = header[2].toLowerCase();
      const sub = title.match(/^subopskrif\s+(\d+)/);
      const kind: Kind = sub ? 'section' : title.startsWith('opskrif') ? 'headline'
        : title.startsWith('samevatting') ? 'summary'
        : title.startsWith('oproep') ? 'cta'
        : title.startsWith('google') ? 'keywords'
        : title.startsWith('hashtags') ? 'hashtags' : 'targeting';
      if (blocks.some((block) => block.number === number) ||
          (current && number <= current.number)) {
        throw new AdvertorialContentError('Unsupported advertorial template: duplicate or out-of-order numbered heading');
      }
      current = { number, kind, subNumber: sub ? Number(sub[1]) : undefined, lines: [] };
      blocks.push(current);
      continue;
    }
    // An unknown numbered template section may be additional article content.
    // Reject it explicitly rather than accidentally appending it to the CTA.
    if (current && /^\d{1,3}\s*[–-]\s*[A-Za-zÀ-ÿ]/.test(line)) {
      throw new AdvertorialContentError('Unsupported advertorial template: unrecognised numbered heading');
    }
    if (current && line && !instruction(line)) current.lines.push(line);
  }

  const fail = (): never => {
    throw new AdvertorialContentError('Unsupported or incomplete Afrikaans advertorial template: required ordered title, summary, body sections and CTA missing');
  };
  if (blocks.length < 4 || blocks[0].number !== 1 || blocks[0].kind !== 'headline' ||
      blocks[1].number !== 2 || blocks[1].kind !== 'summary') fail();
  const ctaIndex = blocks.findIndex((block) => block.kind === 'cta');
  if (ctaIndex < 3 || blocks.filter((block) => block.kind === 'cta').length !== 1) fail();

  const bodyBlocks = blocks.slice(2, ctaIndex);
  if (bodyBlocks.length > 24) throw new AdvertorialContentError('Unsupported advertorial template: too many body sections (max 24)');
  for (let i = 0; i < bodyBlocks.length; i++) {
    const block = bodyBlocks[i];
    if (block.kind !== 'section' || block.number !== i + 3 || block.subNumber !== i + 1) fail();
  }
  const ctaBlock = blocks[ctaIndex];
  if (ctaBlock.number !== bodyBlocks.length + 3) fail();
  if (blocks.slice(ctaIndex + 1).some((block) =>
    !['keywords', 'hashtags', 'targeting'].includes(block.kind))) fail();

  const headline = blocks[0].lines[0] || '';
  const summary = blocks[1].lines.join(' ').trim();
  const sections: AdvertorialSection[] = bodyBlocks.map((block) => ({
    heading: block.lines[0] || '',
    paragraphs: block.lines.slice(1),
  }));
  const promotion = parsePromotionCtaLines(ctaBlock.lines);
  const callToAction = promotion.kind === 'unstructured'
    ? promotion.legacyClosingText
    : promotion.value.closingText;
  const keywords = blocks.find((block) => block.kind === 'keywords');
  const seoKeywords = (keywords?.lines || [])
    .filter((line) => line.startsWith('#'))
    .map((line) => line.replace(/^#+/, '').trim());

  if (!headline || !summary || !callToAction ||
      sections.some((section) => !section.heading || section.paragraphs.length === 0)) fail();
  return { headline, summary, sections, callToAction, promotion, seoKeywords };
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c] || c));

/** Editorial text never passes through the numbered promotional template parser. */
export function editorialParagraphHtml(text: string) {
  return text.split(/\r\n?|\n/).filter(Boolean)
    .map(line => `<!-- wp:paragraph --><p>${escapeHtml(line)}</p><!-- /wp:paragraph -->`).join('\n\n');
}

/** Linkify only CTA text, never trust advertiser-provided HTML or model-generated markup. */
function linkifyCta(input: string): string {
  const regexp = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)+(?:co\.za|com|net|org|org\.za)(?:\/[^\s,;]*)?|[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi;
  let out = '';
  let last = 0;
  for (const match of input.matchAll(regexp)) {
    const value = match[0];
    const pos = match.index;
    if (pos < last) continue;
    out += escapeHtml(input.slice(last, pos));
    const clean = value.replace(/[.,;:]$/, '');
    const tail = value.slice(clean.length);
    const href = clean.includes('@') ? `mailto:${clean}` : /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
    out += `<a href="${escapeHtml(href)}">${escapeHtml(clean)}</a>${escapeHtml(tail)}`;
    last = pos + value.length;
  }
  return out + escapeHtml(input.slice(last));
}

export interface EditorialSuggestions {
  title: string;
  excerpt: string;
  /** Exactly one heading per input section, in the same order. */
  headings: string[];
  focus_keyword: string;
}

/** Construct the full article without relying on the AI to return long JSON or HTML. */
export function buildArticleHtml(parsed: ParsedAdvertorial, suggestions?: EditorialSuggestions): string {
  const headings = suggestions?.headings || parsed.sections.map((s) => s.heading);
  const blocks: string[] = [];
  parsed.sections.forEach((section, i) => {
    blocks.push(`<!-- wp:heading --><h2 class="wp-block-heading">${escapeHtml(headings[i])}</h2><!-- /wp:heading -->`);
    for (const paragraph of section.paragraphs) {
      blocks.push(`<!-- wp:paragraph --><p>${escapeHtml(paragraph)}</p><!-- /wp:paragraph -->`);
    }
  });
  // Structured promotional copy is owned by post-local ACF, not a duplicate
  // immutable Gutenberg paragraph. The preview-only ACF renderer supplies the
  // closing link from the same row as the 60% card. Legacy free-text articles
  // continue to receive their original one-off imported closing paragraph.
  if (parsed.promotion.kind === 'unstructured') {
    blocks.push(`<!-- wp:paragraph --><p><strong>${linkifyCta(parsed.callToAction)}</strong></p><!-- /wp:paragraph -->`);
  }
  return blocks.join('\n\n');
}
