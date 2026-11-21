/** Node-only DOCX extraction for offline editorial preparation. */
import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import yauzl from 'yauzl';

const MiB = 1024 * 1024;
const limits = {
  archive: 4 * MiB, entries: 128, entry: 8 * MiB, expanded: 32 * MiB,
  xmlPart: 2 * MiB, xmlTotal: 8 * MiB, depth: 64, elements: 150_000,
  attributes: 64, text: 400_000,
};

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';
const mainType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';

export interface DocxDiagnostic {
  code: string;
  detail: string;
  part?: string;
  line?: number;
}

type Token = { kind: 'text'; value: string } | { kind: 'tab' | 'break' };
type Role = 'heading' | 'quotation';
interface Run {
  styleId?: string;
  role?: Role;
  tokens: Token[];
}

interface Paragraph {
  styleId?: string;
  role?: Role;
  runs: Run[];
}

export type DocxExtraction = { extractor: 'offline-docx@1'; diagnostics: DocxDiagnostic[] } & (
  | { outcome: 'failed' }
  | { outcome: 'incomplete'; text?: never; contentSha256?: never; paragraphs: Paragraph[] }
  | { outcome: 'complete' | 'incomplete'; text: string; contentSha256: string; paragraphs: Paragraph[] }
);

class DocxIssue extends Error {
  constructor(readonly diagnostic: DocxDiagnostic) {
    super(diagnostic.detail);
  }
}

function reject(code: string, detail: string, part?: string): never {
  throw new DocxIssue({ code, detail, ...(part && { part }) });
}

function safePath(path: string) {
  return path.length > 0 && !/[\\%:#?\x00-\x20\x7f]/.test(path)
    && path.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

function centralDirectory(archive: Buffer) {
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65_557); offset--) {
    if (archive.readUInt32LE(offset) !== 0x06054b50 || offset + 22 + archive.readUInt16LE(offset + 20) !== archive.length) continue;
    const count = archive.readUInt16LE(offset + 10);
    const start = archive.readUInt32LE(offset + 16);
    const size = archive.readUInt32LE(offset + 12);
    if (archive.readUInt32LE(offset + 4) !== 0 || count !== archive.readUInt16LE(offset + 8) ||
        count === 0xffff || start + size !== offset) break;
    return { start, end: offset, count };
  }
  reject('docx_invalid_zip', 'Save a single-volume DOCX using standard non-ZIP64 ZIP records.');
}

async function readPackage(bytes: Uint8Array) {
  if (bytes.length > limits.archive) reject('docx_archive_limit', 'Use a DOCX archive of at most 4 MiB.');
  const parts = new Map<string, Buffer>();
  const names = new Set<string>();
  let zip;
  try {
    const archive = Buffer.from(bytes);
    const central = centralDirectory(archive);
    zip = await yauzl.fromBufferPromise(archive, { strictFileNames: true });
    if (central.count > limits.entries) reject('docx_entry_count', 'Use at most 128 ZIP entries.');
    let remaining = limits.expanded;
    let centralCursor = central.start;
    const ranges: { start: number; end: number }[] = [];
    for await (const entry of zip.eachEntry()) {
      centralCursor += 46 + entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength;
      const name = entry.fileName;
      const directory = name.endsWith('/');
      const path = directory ? name.slice(0, -1) : name;
      if (!safePath(path) || names.has(path.toLowerCase()) || names.size >= limits.entries) {
        reject('docx_invalid_zip_path', 'Save a DOCX with unique, safe ZIP entry paths.');
      }
      names.add(path.toLowerCase());
      if (entry.isEncrypted() || (entry.generalPurposeBitFlag & ~0x080e) !== 0 || ![0, 8].includes(entry.compressionMethod) ||
          entry.extraFields.some(field => field.id === 1)) {
        reject('docx_unsupported_zip', 'Save an unencrypted DOCX with standard ZIP entries.', name);
      }
      const budget = Math.min(limits.entry, remaining);
      if (entry.uncompressedSize > budget || entry.compressedSize > bytes.length) {
        reject('docx_expansion_limit', 'Reduce the size of the expanded DOCX package.', name);
      }
      const header = await zip.readLocalFileHeaderPromise(entry);
      const start = entry.relativeOffsetOfLocalHeader;
      let end = header.fileDataStart + entry.compressedSize;
      const hasDescriptor = (entry.generalPurposeBitFlag & 8) !== 0;
      if (yauzl.parseExtraFields(header.extraField).some(field => field.id === 1)) {
        reject('docx_unsupported_zip', 'Save an unencrypted DOCX with standard ZIP entries.', name);
      }
      if (header.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
          header.compressionMethod !== entry.compressionMethod || !header.fileName.equals(entry.fileNameRaw) ||
          end > central.start) {
        reject('docx_zip_integrity', 'ZIP local and central entry headers disagree.', name);
      }
      const matches = (crc: number, compressed: number, expanded: number) =>
        crc === entry.crc32 && compressed === entry.compressedSize && expanded === entry.uncompressedSize;
      if (hasDescriptor) {
        if (end + 16 <= central.start && archive.readUInt32LE(end) === 0x08074b50 &&
            matches(archive.readUInt32LE(end + 4), archive.readUInt32LE(end + 8), archive.readUInt32LE(end + 12))) {
          end += 16;
        } else if (end + 12 <= central.start &&
            matches(archive.readUInt32LE(end), archive.readUInt32LE(end + 4), archive.readUInt32LE(end + 8))) {
          end += 12;
        } else {
          reject('docx_zip_integrity', 'ZIP data descriptor disagrees with the central entry.', name);
        }
      } else if (!matches(header.crc32, header.compressedSize, header.uncompressedSize)) {
        reject('docx_zip_integrity', 'ZIP local and central entry sizes or CRC32 disagree.', name);
      }
      if (ranges.some(range => start < range.end && end > range.start)) {
        reject('docx_zip_integrity', 'ZIP local entries overlap.', name);
      }
      ranges.push({ start, end });
      const stream = await zip.openReadStreamPromise(entry, { decodeFileData: false });
      const chunks: Buffer[] = [];
      let count = 0;
      for await (const chunk of stream) {
        count += chunk.length;
        if (count > entry.compressedSize || count > limits.archive) {
          reject('docx_zip_integrity', 'ZIP entry compressed size does not match its data.', name);
        }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks, count);
      if (raw.length !== entry.compressedSize) reject('docx_zip_integrity', 'ZIP entry is truncated.', name);
      let expanded = raw;
      if (entry.compressionMethod === 8) {
        // A zero-byte remaining budget still permits a valid empty stream.
        try {
          const result = inflateRawSync(raw, { maxOutputLength: Math.max(1, budget), info: true }) as unknown as { buffer: typeof raw; engine: { bytesWritten: number } };
          expanded = result.buffer;
          if (result.engine.bytesWritten !== raw.length) {
            reject('docx_zip_integrity', 'ZIP entry contains trailing compressed input.', name);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
            reject('docx_expansion_limit', 'Reduce the size of the expanded DOCX package.', name);
          }
          throw error;
        }
      }
      if (expanded.length > budget) reject('docx_expansion_limit', 'Reduce the size of the expanded DOCX package.', name);
      if (expanded.length !== entry.uncompressedSize || crc32(expanded) !== entry.crc32 ||
          (directory && expanded.length !== 0)) {
        reject('docx_zip_integrity', 'ZIP entry size or CRC32 does not match its content.', name);
      }
      remaining -= expanded.length;
      if (!directory) parts.set(name, expanded);
    }
    if (names.size !== central.count || centralCursor !== central.end) {
      reject('docx_zip_integrity', 'ZIP central directory count or size does not match its entries.');
    }
    let localCursor = 0;
    for (const range of ranges.sort((left, right) => left.start - right.start)) {
      if (range.start !== localCursor) reject('docx_zip_integrity', 'ZIP contains unlisted data between local entries.');
      localCursor = range.end;
    }
    if (localCursor !== central.start) reject('docx_zip_integrity', 'ZIP contains unlisted local data.');
    return parts;
  } catch (error) {
    if (error instanceof DocxIssue) throw error;
    reject('docx_invalid_zip', 'Open the file in Word and save a fresh, valid DOCX.');
  } finally {
    zip?.close();
  }
}

const wAttr = (tag: SaxesTagNS, name: string) =>
  Object.values(tag.attributes).find(attribute => attribute.uri === word && attribute.local === name)?.value;
function attr(tag: SaxesTagNS, name: string) {
  return tag.attributes[name]?.value;
}

function xmlReader(parts: Map<string, Buffer>) {
  let total = 0;
  let elements = 0;
  return (part: string, handlers: {
    open(tag: SaxesTagNS, stack: readonly SaxesTagNS[], line: number): void;
    text?(value: string, tag?: SaxesTagNS): void;
  }) => {
    const bytes = parts.get(part);
    if (!bytes) reject('docx_missing_part', 'Save a DOCX with all required XML parts.', part);
    total += bytes.length;
    if (bytes.length > limits.xmlPart || total > limits.xmlTotal) {
      reject('docx_xml_bytes', 'Reduce the size of the DOCX XML parts.', part);
    }
    let xml: string;
    try {
      const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
      xml = new TextDecoder(utf16 ?? 'utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
      const parser = new SaxesParser({ xmlns: true });
      const stack: SaxesTagNS[] = [];
      let attributes = 0;
      parser.on('xmldecl', ({ encoding, version }) => {
        const declared = encoding?.toLowerCase();
        if (version !== '1.0' || (declared && declared !== (utf16 ?? 'utf-8') && !(utf16 && declared === 'utf-16'))) {
          reject('docx_xml_encoding', 'Save the Word XML as XML 1.0 using UTF-8 or BOM-marked UTF-16.', part);
        }
      });
      parser.on('doctype', () => reject('docx_xml_doctype', 'Remove DTDs and custom entities.', part));
      parser.on('opentagstart', () => {
        attributes = 0;
        elements++;
        if (stack.length >= limits.depth || elements > limits.elements) {
          reject('docx_xml_structure_limit', 'Reduce DOCX XML nesting, elements, or attributes.', part);
        }
      });
      parser.on('attribute', () => {
        if (++attributes > limits.attributes) {
          reject('docx_xml_structure_limit', 'Reduce DOCX XML attributes per element.', part);
        }
      });
      parser.on('opentag', tag => {
        handlers.open(tag, stack, parser.line);
        stack.push(tag);
      });
      parser.on('closetag', () => stack.pop());
      parser.on('text', value => handlers.text?.(value, stack.at(-1)));
      parser.on('cdata', value => handlers.text?.(value, stack.at(-1)));
      parser.write(xml).close();
    } catch (error) {
      if (error instanceof DocxIssue) throw error;
      reject('docx_invalid_xml', 'Save a DOCX with well-formed XML and standard entities.', part);
    }
  };
}

type ReadXml = ReturnType<typeof xmlReader>;

function readRelationships(read: ReadXml, part: string) {
  const ids = new Set<string>();
  const links: { type: string; target: string; external: boolean }[] = [];
  read(part, { open(tag, stack) {
    if (tag.uri !== relationships || tag.local !== (stack.length === 0 ? 'Relationships' : 'Relationship') || stack.length > 1) {
      reject('docx_relationships', 'Save a DOCX with valid package relationships.', part);
    }
    if (!stack.length) return;
    const id = attr(tag, 'Id');
    const type = attr(tag, 'Type');
    const target = attr(tag, 'Target');
    const mode = attr(tag, 'TargetMode');
    if (!id || ids.has(id) || !type || !target || (mode && !['Internal', 'External'].includes(mode))) {
      reject('docx_relationships', 'Resolve missing or duplicate DOCX relationships.', part);
    }
    ids.add(id);
    links.push({ type, target, external: mode === 'External' });
  } });
  return links;
}

function resolvePart(target: string, base = '') {
  const absolute = target.startsWith('/');
  const result = !absolute && base ? base.slice(0, -1).split('/') : [];
  for (const segment of (absolute ? target.slice(1) : target).split('/')) {
    if (segment === '..' && result.length) result.pop();
    else if (segment === '.') continue;
    else if (safePath(segment)) result.push(segment);
    else reject('docx_relationships', 'Use safe internal DOCX part targets.');
  }
  if (!result.length) reject('docx_relationships', 'Use safe internal DOCX part targets.');
  return result.join('/');
}

interface Style {
  name?: string;
  parent?: string;
  role?: Role;
  numbered?: boolean;
  runFormatting?: string;
}

function readStyles(read: ReadXml, part: string) {
  const styles = new Map<string, Style>();
  const defaults: Style = {};
  let defaultId: string | undefined;
  let defaultRunId: string | undefined;
  let style: Style | undefined;
  read(part, { open(tag, stack) {
    if (!stack.length && (tag.uri !== word || tag.local !== 'styles')) {
      reject('docx_invalid_styles', 'Use a valid Word paragraph style part.', part);
    }
    if (tag.uri !== word) return;
    if (stack.length === 1) {
      style = undefined;
      if (tag.local === 'style' && ['paragraph', 'character'].includes(wAttr(tag, 'type') ?? '')) {
        const id = wAttr(tag, 'styleId');
        if (!id || styles.has(id)) reject('docx_invalid_styles', 'Resolve ambiguous Word paragraph styles.', part);
        style = {};
        styles.set(id, style);
        const defaultValue = wAttr(tag, 'default');
        if (defaultValue !== undefined && wordTrue(defaultValue)) {
          if (wAttr(tag, 'type') === 'paragraph') {
            if (defaultId) reject('docx_invalid_styles', 'Resolve multiple default Word paragraph styles.', part);
            defaultId = id;
          } else {
            if (defaultRunId) reject('docx_invalid_styles', 'Resolve multiple default Word character styles.', part);
            defaultRunId = id;
          }
        }
      }
    }
    const owner = stack[1]?.local === 'docDefaults' ? defaults : style;
    if (!owner) return;
    const parent = stack.at(-1);
    if (parent?.uri === word && parent.local === 'rPr' && materialRunFormatting(tag)) {
      owner.runFormatting ??= tag.local;
    }
    if (parent?.local === 'pPr' && tag.local === 'numPr') owner.numbered = true;
    if (!style || owner !== style) return;
    if (parent?.local === 'style' && tag.local === 'name') style.name = wAttr(tag, 'val');
    if (parent?.local === 'style' && tag.local === 'basedOn') style.parent = wAttr(tag, 'val');
    if (parent?.local === 'pPr' && tag.local === 'outlineLvl' && /^[0-8]$/.test(wAttr(tag, 'val') ?? '')) {
      style.role = 'heading';
    }
  } });
  return { styles, defaults, defaultId, defaultRunId };
}

function wordTrue(value?: string) {
  return !['0', 'false', 'off'].includes(value ?? '');
}

const materialToggles = new Set(['vanish', 'webHidden', 'specVanish', 'strike', 'dstrike']);

function materialRunFormatting(tag: SaxesTagNS) {
  const value = wAttr(tag, 'val');
  if (materialToggles.has(tag.local)) return wordTrue(value);
  if (tag.local === 'vertAlign') return value !== 'baseline';
  return tag.local === 'position' && !/^[+-]?0+$/.test(value ?? '');
}

function styleResolver(styles: Map<string, Style>) {
  type Resolved = { role?: Role; material?: string; unresolved?: boolean };
  const cache = new Map<string, Resolved>();
  return (id: string): Resolved => {
    const path = new Map<string, Style>();
    let current: string | undefined = id;
    let resolved: Resolved = {};
    while (current) {
      const known = cache.get(current);
      if (known) {
        resolved = known;
        break;
      }
      const style = styles.get(current);
      if (!style || path.has(current)) {
        resolved = { unresolved: true };
        break;
      }
      path.set(current, style);
      current = style.parent;
    }
    for (const [key, style] of [...path].reverse()) {
      const label = (style.name ?? key).toLowerCase().replaceAll(' ', '');
      const namedRole = /^heading[1-9]$/.test(label) ? 'heading'
        : ['quote', 'intensequote'].includes(label) ? 'quotation' : undefined;
      resolved = {
        ...resolved,
        role: style.role ?? namedRole ?? resolved.role,
        material: style.numbered ? 'style numbering' : style.runFormatting ? 'style run formatting ' + style.runFormatting : resolved.material,
      };
      cache.set(key, resolved);
    }
    return resolved;
  };
}

const paragraphFormatting = new Set('pStyle keepNext keepLines pageBreakBefore widowControl spacing ind jc contextualSpacing snapToGrid suppressLineNumbers suppressAutoHyphens outlineLvl textAlignment bidi adjustRightInd mirrorIndents shading shd framePr pBdr tabs'.split(' '));
const runFormatting = new Set('rStyle rFonts b bCs i iCs color sz szCs u strike dstrike caps smallCaps highlight spacing kern position vertAlign lang rtl cs noProof shd bdr fitText w emboss imprint outline shadow vanish webHidden specVanish'.split(' '));
// Unreferenced numbering, media and custom XML parts carry no main-body text.
const ancillaryRelationships = new Set(['styles', 'settings', 'webSettings', 'fontTable', 'theme', 'numbering', 'image', 'customXml']);
const sectionFormatting = new Set('pgSz pgMar paperSrc cols col docGrid type pgNumType titlePg formProt vAlign textDirection noEndnote bidi rtlGutter lnNumType pgBorders top left bottom right'.split(' '));

function extractMain(read: ReadXml, part: string, styleInfo: ReturnType<typeof readStyles>, diagnostics: DocxDiagnostic[]) {
  const paragraphs: Paragraph[] = [];
  const ignored = new WeakSet<SaxesTagNS>();
  let paragraph: Paragraph;
  let run: Run;
  let body = false;
  let textBytes = 0;
  const flagged = new Set<string>();
  const usableText = new WeakSet<SaxesTagNS>();
  const resolveStyle = styleResolver(styleInfo.styles);
  const note = (structure: string, line: number) => {
    if (flagged.has(structure)) return;
    flagged.add(structure);
    diagnostics.push({
      code: 'unsupported_word_structure', part, line,
      detail: 'Resolve Word structure ' + structure + ' before canonical preparation.',
    });
  };
  const assignRole = (id: string, line: number) => {
    const resolved = resolveStyle(id);
    if (resolved.unresolved) note('unresolved paragraph style or inheritance', line);
    if (resolved.material) note(resolved.material, line);
    paragraph.role = resolved.role;
  };
  const count = (value: string) => {
    textBytes += Buffer.byteLength(value);
    if (textBytes > limits.text) reject('docx_text_limit', 'Use at most 400,000 UTF-8 bytes of extracted text.', part);
  };
  read(part, {
    open(tag, stack, line) {
      const parent = stack.at(-1);
      const name = tag.local;
      if (!parent) {
        if (tag.uri !== word || name !== 'document') reject('docx_invalid_body', 'Use a supported Word main document.', part);
        return;
      }
      if (ignored.has(parent)) {
        ignored.add(tag);
        return;
      }
      if (tag.uri === word) {
        if (stack.length === 1 && name === 'body' && !body) {
          body = true;
          return;
        }
        if (parent.local === 'body' && name === 'p') {
          if (paragraphs.length) count('\n');
          paragraph = { runs: [] };
          if (styleInfo.defaults.numbered || styleInfo.defaults.runFormatting) note('material document style defaults', line);
          if (styleInfo.defaultId) assignRole(styleInfo.defaultId, line);
          paragraphs.push(paragraph);
          return;
        }
        if (parent.local === 'p' && name === 'r') {
          run = { tokens: [] };
          if (styleInfo.defaultRunId) {
            const resolved = resolveStyle(styleInfo.defaultRunId);
            if (resolved.unresolved) note('unresolved default character style', line);
            if (resolved.material) note(resolved.material, line);
            if (resolved.role) run.role = resolved.role;
          }
          paragraph.runs.push(run);
          return;
        }
        if ((parent.local === 'p' && name === 'pPr') ||
            (parent.local === 'r' && name === 'rPr') ||
            (parent.local === 'body' && name === 'sectPr') ||
            (parent.local === 'pPr' && ['rPr', 'sectPr'].includes(name))) return;
        if (parent.local === 'pPr' && paragraphFormatting.has(name)) {
          if (name === 'pStyle') {
            const id = wAttr(tag, 'val');
            if (paragraph.styleId || !id) note('ambiguous paragraph style', line);
            if (id) {
              paragraph.styleId = id;
              assignRole(id, line);
            }
          }
          if (name === 'outlineLvl' && /^[0-8]$/.test(wAttr(tag, 'val') ?? '')) paragraph.role = 'heading';
          return;
        }
        if (parent.local === 'rPr' && runFormatting.has(name)) {
          if (name === 'rStyle') {
            const id = wAttr(tag, 'val');
            const resolved = id && resolveStyle(id);
            if (stack.at(-2)?.local === 'r' && id) {
              if (run.styleId) note('ambiguous character style', line);
              run.styleId = id;
              if (resolved) run.role = resolved.role;
            }
            if (!resolved || resolved.unresolved) note('unresolved character style', line);
            else if (resolved.material) note(resolved.material, line);
          }
          if (materialRunFormatting(tag)) {
            note('run formatting ' + name, line);
          }
          return;
        }
        if (sectionFormatting.has(name) && stack.some(ancestor => ancestor.local === 'sectPr')) return;
        if ((parent.local === 'tabs' && name === 'tab') || (parent.local === 'pBdr' && sectionFormatting.has(name))) return;
        if (parent.local === 'r' && name === 't') {
          usableText.add(tag);
          return;
        }
        if (parent.local === 'r' && ['tab', 'br', 'cr'].includes(name)) {
          const kind = name === 'tab' ? 'tab' : 'break';
          count(kind === 'tab' ? '\t' : '\n');
          run.tokens.push({ kind });
          return;
        }
        if (['proofErr', 'bookmarkStart', 'bookmarkEnd', 'lastRenderedPageBreak'].includes(name)) return;
      }
      note(name, line);
      ignored.add(tag);
    },
    text(value, tag) {
      if (tag && usableText.has(tag)) {
        count(value);
        run.tokens.push({ kind: 'text', value });
      } else if (value.trim() && (!tag || !ignored.has(tag))) {
        reject('docx_invalid_body', 'Resolve text outside recognized Word paragraphs and runs.', part);
      }
    },
  });
  if (!body) reject('docx_missing_body', 'Supply a Word document with a main body.', part);
  return paragraphs;
}

export async function extractOfflineDocx(bytes: Uint8Array): Promise<DocxExtraction> {
  const extractor = 'offline-docx@1';
  const diagnostics: DocxDiagnostic[] = [];
  try {
    const parts = await readPackage(bytes);
    const read = xmlReader(parts);
    const root = readRelationships(read, '_rels/.rels');
    const main = root.filter(link => link.type === office + 'officeDocument');
    if (main.length !== 1 || main[0].external) reject('docx_relationships', 'Supply one internal Word main document.');
    for (const link of root) {
      if (link.external || !parts.has(resolvePart(link.target))) {
        reject('docx_relationships', 'Resolve invalid root package relationships.', '_rels/.rels');
      }
    }
    const part = resolvePart(main[0].target);
    const overrides = new Map<string, string>();
    read('[Content_Types].xml', { open(tag, stack) {
      if (!stack.length && (tag.uri !== contentTypes || tag.local !== 'Types')) {
        reject('docx_content_type', 'Use a valid DOCX content types part.');
      }
      if (stack.length === 1 && tag.uri === contentTypes && tag.local === 'Override') {
        const name = attr(tag, 'PartName');
        const type = attr(tag, 'ContentType');
        if (!name?.startsWith('/') || !type || overrides.has(name)) reject('docx_content_type', 'Resolve invalid DOCX content types.');
        overrides.set(name, type);
      } else if (stack.length && !(stack.length === 1 && tag.uri === contentTypes && tag.local === 'Default')) {
        reject('docx_content_type', 'Use a valid DOCX content types part.');
      }
    } });
    if (overrides.get('/' + part) !== mainType) reject('docx_content_type', 'Supply a standard non-macro DOCX document.');
    const base = part.slice(0, part.lastIndexOf('/') + 1);
    const relPart = base + '_rels/' + part.slice(base.length) + '.rels';
    const links = parts.has(relPart) ? readRelationships(read, relPart) : [];
    const stylesLinks = links.filter(link => link.type === office + 'styles');
    if (stylesLinks.length > 1 || stylesLinks[0]?.external) reject('docx_relationships', 'Resolve conflicting Word style relationships.');
    for (const link of links) {
      if (!link.external && !parts.has(resolvePart(link.target, base))) {
        reject('docx_relationships', 'Resolve a missing related Word part.', relPart);
      }
      const ancillary = link.type === 'http://schemas.microsoft.com/office/2007/relationships/stylesWithEffects' ||
        (link.type.startsWith(office) && ancillaryRelationships.has(link.type.slice(office.length)));
      if (link.external || !ancillary) {
        diagnostics.push({ code: 'unsupported_word_relationship', part: relPart, detail: 'Review unsupported related Word content.' });
      }
    }
    const styles = stylesLinks.length ? readStyles(read, resolvePart(stylesLinks[0].target, base))
      : { styles: new Map<string, Style>(), defaults: {}, defaultId: undefined, defaultRunId: undefined };
    const paragraphs = extractMain(read, part, styles, diagnostics);
    const text = paragraphs.map(({ runs }) => runs.flatMap(run => run.tokens).map(token =>
      token.kind === 'text' ? token.value : token.kind === 'tab' ? '\t' : '\n').join('')).join('\n');
    if (!text.trim()) {
      if (diagnostics.length) return { extractor, outcome: 'incomplete', diagnostics, paragraphs };
      reject('docx_empty_body', 'Supply a Word document with article text.', part);
    }
    return {
      extractor, diagnostics, outcome: diagnostics.length ? 'incomplete' : 'complete',
      paragraphs, text, contentSha256: createHash('sha256').update(text).digest('hex'),
    };
  } catch (error) {
    if (!(error instanceof DocxIssue)) throw error;
    return { extractor, outcome: 'failed', diagnostics: [error.diagnostic] };
  }
}
