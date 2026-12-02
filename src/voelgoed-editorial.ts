import { URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const guidance = JSON.parse(readFileSync(new URL('./voelgoed-editorial/guidance.json', import.meta.url), 'utf8')) as
  typeof import('./voelgoed-editorial/guidance.json');
const examples = JSON.parse(readFileSync(new URL('./voelgoed-editorial/examples.json', import.meta.url), 'utf8')) as
  typeof import('./voelgoed-editorial/examples.json');

const contentType = 'promotional-article';
const template = guidance.templates[contentType];

// Bind exact content as well as editorial revision labels. The folder revision
// independently pins language and sources, which determine example selection.
const digest = createHash('sha256').update(JSON.stringify([guidance, examples])).digest('hex');
export const editorialKnowledgeRevision = [
  'assembly-1', guidance.global.revision, guidance.voice.revision, template.revision,
  guidance.cta.revision, guidance.seo.revision, ...Object.values(guidance.languages).map(item => item.revision),
  ...examples.map(example => example.id + ':' + example.version), digest,
].join('/');

interface EditorialContext {
  prompt: string;
  profile: { language: 'af' | 'en'; houseStyle: string };
  sources: { kind: 'article' | 'instructions' | 'campaign'; text: string }[];
}

export function assembleEditorialContext({ prompt, profile, sources }: EditorialContext) {
  const evidence = sources.filter(source => source.kind !== 'instructions').map(source => source.text).join(' ');
  const tag = /[“”"]|(?:\b(?:R|ZAR|USD)|[$€£])\s*\d/u.test(evidence) ? 'commercial' : evidence.length <= 400 ? 'short' : undefined;
  const example = examples.find(record => record.language === profile.language &&
    record.contentType === contentType && record.approvalStatus === 'provisional-synthetic' && tag !== undefined && record.tags.includes(tag));
  const system = [
    prompt, guidance.global.text, guidance.voice.text, guidance.languages[profile.language].text,
    template.text, guidance.cta.text, guidance.seo.text,
    'Teaching examples are not evidence. Their names, prices and quotations must never appear as facts about the current advertiser.',
    ...(example ? [JSON.stringify(example)] : []),
  ].join('\n');
  // Keep original source order for the proposal protocol's reference indexes.
  const user = JSON.stringify({ profile, sources });
  return { system, user };
}

const runtimeFiles = [
  'brand/factual-rules.md', 'brand/voice.md', 'language/af.md', 'language/en.md',
  'templates/promotional-article.md', 'examples/teaching-examples.json',
] as const;
const manifest = JSON.parse(readFileSync(new URL('./voelgoed-editorial/manifest.json', import.meta.url), 'utf8')) as
  typeof import('./voelgoed-editorial/manifest.json');
const research = new Map(runtimeFiles.map(name => {
  const bytes = readFileSync(new URL('./voelgoed-editorial/' + name, import.meta.url));
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.files_sha256[name])
    throw new Error('Voelgoed editorial research checksum mismatch for ' + name);
  return [name, bytes.toString('utf8')] as const;
}));
const teaching = JSON.parse(research.get('examples/teaching-examples.json')!) as
  typeof import('./voelgoed-editorial/examples/teaching-examples.json');
export const researchEditorialRevision = [
  'research-assembly-1', manifest.bundle, manifest.version, manifest.status,
  ...runtimeFiles.map(name => manifest.files_sha256[name]),
].join('/');

export function assembleResearchEditorialContext({ prompt, profile, sources }: EditorialContext) {
  const evidence = sources.filter(source => source.kind !== 'instructions').map(source => source.text).join(' ');
  const price = /(?:\b(?:R|ZAR|USD)|[$€£])\s*\d/iu.test(evidence);
  const quote = /[“”"]/u.test(evidence);
  const tags = [price ? 'price' : '', quote ? 'quotation' : '', evidence.length <= 400 ? 'short' : ''];
  const candidates = teaching.examples.filter(example => example.status === 'provisional' &&
    example.origin === 'synthetic_original' && example.language === profile.language &&
    example.content_type === 'promotional_article' &&
    !example.source_items.some(item => sources.some(source => source.text === item.text)));
  const score = (example: typeof candidates[number]) => tags.reduce((total, tag) =>
    total + (example.tags.includes(tag) ? (tag === 'short' ? 1 : 2) : 0), 0);
  const example = candidates.filter(item => score(item) > 0)
    .sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))[0];

  const systemWithoutExample = [
    prompt, research.get('brand/factual-rules.md'), research.get('brand/voice.md'),
    research.get(profile.language === 'af' ? 'language/af.md' : 'language/en.md'),
    research.get('templates/promotional-article.md'),
    'The existing response schema prevails. Keep monetary amounts in complete verbatim evidence sentences.',
  ].join('\n');
  const system = example ? [
    systemWithoutExample,
    'Fictional teaching example for structure only. It is not evidence. Its references index only its own source items.',
    JSON.stringify({ id: example.id, version: example.version, source_items: example.source_items,
      preferred_proposal: example.preferred_proposal, editorial_lessons: example.editorial_lessons }),
  ].join('\n') : systemWithoutExample;
  return { system, systemWithoutExample, user: JSON.stringify({ profile, sources }) };
}
