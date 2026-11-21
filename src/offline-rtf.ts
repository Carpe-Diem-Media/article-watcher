import { extractRtfText } from './article-content';

export class OfflineRtfIssue extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const quoteAndDash: ReadonlyMap<string, string> = new Map([
  ['endash', '–'], ['emdash', '—'], ['lquote', '‘'], ['rquote', '’'],
  ['ldblquote', '“'], ['rdblquote', '”'],
]);

function controlText(word: string, parameter: string | undefined, source: string, offset: number) {
  if (parameter === undefined) {
    if (word === 'par' || word === 'line') return '\n';
    if (word === 'plain' || word === 'pard') return '';
    const punctuation = quoteAndDash.get(word);
    if (punctuation !== undefined) return punctuation;
  }
  if (['b', 'i', 'ul'].includes(word) && (parameter === undefined || /^[01]$/.test(parameter))) return '';
  if (word === 'ulnone' && parameter === undefined) return '';
  if (word === 'u' && parameter !== undefined && source[offset] === '?') {
    const unit = Number(parameter);
    if (unit >= -32768 && unit <= 32767) {
      const character = String.fromCharCode(unit);
      if (!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(character)) return character;
    }
  }
  throw new OfflineRtfIssue('rtf_unsupported', 'Unsupported RTF control or Unicode fallback. Supply a supported RTF or UTF-8 text copy.');
}

/** Validate the RTF grammar and compare its text with the existing extractor's output. */
export function extractOfflineRtf(bytes: Uint8Array): string {
  if (bytes.some(byte => byte > 0x7e || (byte < 0x20 && byte !== 0x0a && byte !== 0x0d))) {
    throw new OfflineRtfIssue('rtf_encoding', 'RTF must use ASCII bytes with Windows-1252 hex or Unicode escapes for non-ASCII text.');
  }
  const source = new TextDecoder().decode(bytes);
  const header = /^\{\\rtf1\\ansi(?![A-Za-z0-9-])(?:\\ansicpg1252(?![0-9]))?(?:\\uc1(?![0-9]))? ?/.exec(source);
  if (!header) {
    throw new OfflineRtfIssue('rtf_unsupported', 'Expected an RTF 1 ANSI header with optional Windows-1252 and one Unicode fallback.');
  }

  const token = /([{}])|\\(?:'([0-9a-fA-F]{2})|([{}\\])|([a-zA-Z]+)(-?\d+)? ?)|([\r\n]+)|([^{}\\\r\n]+)/y;
  const windows1252 = new TextDecoder('windows-1252');
  const chunks: string[] = [];
  let depth = 1;
  token.lastIndex = header[0].length;
  while (depth > 0 && token.lastIndex < source.length) {
    const match = token.exec(source);
    if (!match) {
      throw new OfflineRtfIssue('rtf_unsupported', 'Unsupported RTF escape or destination. Supply a supported RTF or UTF-8 text copy.');
    }
    const [, group, hex, escaped, word, parameter, , literal] = match;
    if (group) {
      depth += group === '{' ? 1 : -1;
    } else if (hex) {
      const character = windows1252.decode(Uint8Array.of(Number.parseInt(hex, 16)));
      if (/[\p{Cc}\uFFFD]/u.test(character)) {
        throw new OfflineRtfIssue('rtf_encoding', 'RTF contains a non-printable Windows-1252 escape.');
      }
      chunks.push(character);
    } else if (word) {
      chunks.push(controlText(word, parameter, source, token.lastIndex));
      if (word === 'u') token.lastIndex += 1;
    } else if (escaped || literal) {
      chunks.push(escaped ?? literal);
    }
  }
  if (depth !== 0 || /[^\r\n ]/.test(source.slice(token.lastIndex))) {
    throw new OfflineRtfIssue('rtf_malformed', 'RTF must contain one balanced document with no trailing content.');
  }

  const expected = chunks.join('').trim();
  if (!expected || expected.length > 100_000) {
    throw new OfflineRtfIssue('rtf_fidelity', 'Extracted RTF text is empty or exceeds 100,000 characters.');
  }
  const extracted = extractRtfText(source);
  if (extracted !== expected) {
    throw new OfflineRtfIssue('rtf_fidelity', 'The RTF extractor would change text or paragraph boundaries. Supply a UTF-8 text copy.');
  }
  return extracted;
}
