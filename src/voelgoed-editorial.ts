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
