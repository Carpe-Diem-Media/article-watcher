import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { EditorialPreparation } from './editorial-preparation';
import { copyTransformInputs, limits, type TransformOptions } from './editorial-transform';
import { sha256 } from './external-e2e-adapters';
import { MAX_IMAGE_BYTES } from './pipeline-utils';

const companyId = 'synthetic';
const maxOriginalBytes = 3 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const safeName = /^(?![ .])(?!.*[ .]$)[^\\/:*?"<>|#%\p{Cc}\p{Cf}\p{Cs}]{1,128}$/u;
const label = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value === value.trim() && !/[<>\p{Cc}\p{Cf}\p{Cs}]/u.test(value);

function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

async function readBounded(path: string, limit: number, description: string) {
  // Read once from one descriptor. All validation and uploads use this in-memory snapshot.
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > limit)
        throw new Error('Invalid input size or file type');
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== stat.size) throw new Error('Input size changed while reading');
      return buffer.subarray(0, length);
    } finally {
      await file.close();
    }
  } catch {
    throw new Error('Cannot snapshot ' + description);
  }
}

async function original(directory: string, value: unknown, extension: RegExp, limit: number) {
  if (!record(value, ['name', 'sha256']) || typeof value.name !== 'string' ||
      !safeName.test(value.name) || !extension.test(value.name) ||
      typeof value.sha256 !== 'string' || !hashPattern.test(value.sha256))
    throw new Error('Invalid supplied original name, type or digest');
  const bytes = await readBounded(join(directory, value.name), limit, 'a supplied original');
  if (sha256(bytes) !== value.sha256) throw new Error('Supplied original hash differs from authorized input');
  return { name: value.name, bytes };
}

export async function loadStagingInput(path: string, jobId: string, expectedDigest: unknown, now: number) {
  const bytes = await readBounded(path, limits.responseBytes + 16_384, 'the staging input manifest');
  const inputSha256 = sha256(bytes);
  if (inputSha256 !== expectedDigest) throw new Error('Staging manifest differs from the authorized input digest');
  const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!record(input, ['version', 'jobId', 'article', 'image', 'language', 'editor', 'cta', 'proposal']) ||
      input.version !== 1 || input.jobId !== jobId || !label(input.editor) ||
      (input.language !== 'af' && input.language !== 'en') ||
      !record(input.cta, ['authority', 'lines']) || !label(input.cta.authority) ||
      !Array.isArray(input.cta.lines) || !input.cta.lines.every((line): line is string => typeof line === 'string') ||
      !record(input.proposal, ['version', 'kind', 'blocks', 'diagnostics']) || input.proposal.kind !== 'proposal')
    throw new Error('Invalid staging input manifest or editorial authority');
  const editor = input.editor;
  const [article, image] = await Promise.all([
    original(dirname(path), input.article, /\.docx$/i, maxOriginalBytes),
    original(dirname(path), input.image, /\.(?:jpe?g|png|webp)$/i, MAX_IMAGE_BYTES),
  ]);
  const proposal = JSON.stringify(input.proposal);
  const sourceHash = sha256(article.bytes);
  const inputs = copyTransformInputs({ cta: { authority: input.cta.authority, lines: input.cta.lines } });
  const options: TransformOptions = {
    profiles: { [companyId]: input.language },
    authorize: decision => decision.actor === editor && decision.companyId === companyId && decision.jobId === jobId,
    async propose(request) {
      if (request.identity.jobId !== jobId || request.identity.companyId !== companyId ||
          request.sourceHash !== sourceHash)
        throw new Error('Supplied editorial proposal is bound to a different source');
      return proposal;
    },
  };

  // Use the same parser and span validator as the actual journey before any external write.
  // Local probe IDs are disposable. The actual journey records the Graph IDs and eTags.
  const preparation = new EditorialPreparation([companyId], options);
  preparation.receive({
    companyId, jobId, article: { ...article, id: 'input-article' },
    media: [{ ...image, id: 'input-image' }], featured: { sourceId: 'input-image' },
  });
  const result = await preparation.transform(jobId, now, inputs);
  const review = result.editorial?.review;
  if (!review) throw new Error('Supplied input did not pass editorial validation' +
    ('reason' in result ? ' (' + result.reason.code + ')' : ' (reviewable proposal required)'));

  return { sources: [article, image], inputSha256, options, inputs, editor, candidateHash: review.binding.candidateHash };
}
