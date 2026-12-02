import { createHash } from 'node:crypto';
import { folderEditorialSchema } from '../src/folder-editorial';
import { assembleResearchEditorialContext } from '../src/voelgoed-editorial';
import { isEditorialInputLine } from '../src/editorial-transform';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export function evaluationRequestEvidence(body: string) {
  const request = JSON.parse(body);
  const data = JSON.parse(request.messages[1].content);
  const policy = request.messages[0].content as string;
  const lastLine = policy.split('\n').at(-1);
  const example = lastLine?.startsWith('{"id":"VEI-') ? JSON.parse(lastLine) : undefined;
  const selection = assembleResearchEditorialContext({ prompt: '', profile: data.profile, sources: data.sources });
  return { requestSha256: digest(body), model: request.model, reasoning: request.reasoning_effort,
    language: data.profile.language, template: 'promotional-article', templateVersion: '0.1.1',
    example: example ? { id: example.id, version: example.version, renderedSha256: digest(lastLine!) } : null,
    exampleIncluded: !!example, exampleOmittedForSize: !example && selection.system !== selection.systemWithoutExample, sourceCount: data.sources.length };
}

// Diagnostics only. The real preparation result still determines acceptance.
export function explainSyntheticResponse(raw: string, sourceCount: number) {
  const issues: { field: string; expected: string; returned: string }[] = [];
  const type = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  function check(condition: unknown, field: string, expected: string, returned: string) {
    if (!condition) issues.push({ field, expected, returned });
  }
  function fields(value: unknown, path: string, required: string[]) {
    if (!value || type(value) !== 'object') {
      check(false, path, 'object', type(value));
      return {};
    }
    const record = value as Record<string, unknown>;
    for (const key of required) check(Object.hasOwn(record, key), path + '.' + key, 'required property', 'missing');
    for (const key of Object.keys(record)) check(required.includes(key), path + '.' + key, 'no extra property', 'unexpected');
    return record;
  }
  const line = (value: unknown, field: string) =>
    check(isEditorialInputLine(value), field, 'valid nonempty text line', type(value));
  const lines = (value: unknown, field: string, nonempty: boolean) => {
    check(Array.isArray(value) && value.length <= 32 && (!nonempty || value.length > 0),
      field, 'bounded text array', Array.isArray(value) ? 'length ' + value.length : type(value));
    if (Array.isArray(value)) value.slice(0, 32).forEach((item, index) => line(item, field + '.' + index));
  };
  const refs = (value: unknown, field: string) =>
    check(Array.isArray(value) && value.length > 0 && value.length <= 32 && new Set(value).size === value.length &&
      value.every(index => Number.isSafeInteger(index) && index >= 0 && index < sourceCount),
    field, 'unique zero-based current-source indexes', Array.isArray(value) ? JSON.stringify(value.slice(0, 32)) : type(value));
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return [{ field: '$', expected: 'JSON', returned: 'malformed JSON' }]; }
  const root = fields(parsed, '$', folderEditorialSchema.required);
  check(root.version === 2, '$.version', '2', typeof root.version === 'number' ? String(root.version) : type(root.version));
  line(root.headline, '$.headline');
  line(root.summary, '$.summary');
  refs(root.refs, '$.refs');
  lines(root.uncertainties, '$.uncertainties', false);
  check(Array.isArray(root.sections) && root.sections.length > 0 && root.sections.length <= 24,
    '$.sections', '1–24 sections', Array.isArray(root.sections) ? 'length ' + root.sections.length : type(root.sections));
  if (Array.isArray(root.sections)) root.sections.slice(0, 24).forEach((section, index) => {
    const path = '$.sections.' + index;
    const record = fields(section, path, folderEditorialSchema.properties.sections.items.required);
    line(record.heading, path + '.heading');
    lines(record.paragraphs, path + '.paragraphs', true);
    refs(record.refs, path + '.refs');
  });
  for (const key of ['cta', 'seo'] as const) {
    const required = folderEditorialSchema.properties[key].required;
    const record = fields(root[key], '$.' + key, required);
    for (const field of required) line(record[field], '$.' + key + '.' + field);
  }
  return issues.slice(0, 64);
}
