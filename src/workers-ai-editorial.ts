import { TransformIssue } from './editorial-transform';
import type { FolderEditorialDependencies } from './folder-editorial';

const models = {
  '@cf/openai/gpt-oss-120b': { input: 31818, output: 68182, gpt: true },
  '@cf/google/gemma-4-26b-a4b-it': { input: 9091, output: 27273, gpt: false },
  '@cf/openai/gpt-oss-20b': { input: 18182, output: 27273, gpt: true },
} as const;
const outputTokens = 4096;
const maxBytes = 64 * 1024;
const deadlineMs = 90_000;
const promptRevision = 'voelgoed-editorial-4';
const languageProfiles = {
  af: 'Use natural South African Afrikaans for Voelgoed readers. Avoid Dutch forms and literal English translations.',
  en: 'Use accessible South African English with natural phrasing and clear editorial structure.',
};
const examples = {
  af: 'Voorbeeld: “Ons maak keramiek,” sê Noor. Die demonstrasie kos R80. ' +
    'Geskik: Keramiekdemonstrasie. Behou die aanhaling met Noor as spreker en die pryssin onveranderd in die teks. ' +
    'Gebruik Lees meer en die enkele fokusfrase keramiekdemonstrasie. ' +
    'Ongeskik: Bespreek nou jou keramiekles vir R80. Die bron bied geen les of bespreking aan nie.',
  en: 'Example: “I grow herbs,” says Imani. The garden tour costs R70. ' +
    'Good: A tour of the herb garden. Keep the quotation attributed to Imani and the exact price sentence in the body. ' +
    'Use Learn more and the single focus phrase herb garden tour. ' +
    'Bad: Book a gardening lesson for R70. The source offers neither a lesson nor bookings.',
};

export interface InferenceUsage {
  model: string;
  providerModel?: string;
  elapsedMs: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  estimatedNeurons?: number;
}

export interface InferenceReservation {
  assertCurrent(): void;
  recordUsage(usage: InferenceUsage): Promise<void>;
}

export interface WorkersAiOptions {
  account: string;
  token: string;
  model: keyof typeof models;
  transport?: typeof fetch;
  reserve(account: string, neurons: number): Promise<void | InferenceReservation>;
}

function fail(code: string, retryable = false): never {
  throw new TransformIssue(code, 'Workers AI editorial request could not be completed.', retryable);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('model_invalid_envelope');
  return value as Record<string, unknown>;
}

async function readBounded(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) fail('model_invalid_envelope');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let result = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return result + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) fail('model_oversized_response');
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parse(value: string): unknown {
  try { return JSON.parse(value); }
  catch { return fail('model_invalid_json'); }
}

export function createWorkersAiEditorial(options: WorkersAiOptions):
  Required<Pick<FolderEditorialDependencies, 'modelRevision' | 'deadlineMs' | 'admit' | 'strictCommercialClaims'>> {
  const { account, token, model, transport = fetch, reserve } = options;
  if (!/^[a-f0-9]{32}$/.test(account) || !token.trim()) fail('model_configuration');
  if (!Object.hasOwn(models, model)) fail('model_unsupported');
  const rates = models[model];
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/ai';
  const url = base + (rates.gpt ? '/v1/chat/completions' : '/run/' + model);
  const reasoningEffort = model === '@cf/openai/gpt-oss-120b' ? 'medium' : 'low';
  return {
    strictCommercialClaims: true,
    modelRevision: JSON.stringify({ account, model, adapter: model === '@cf/openai/gpt-oss-20b' ? 2 : 1, promptRevision, languageProfiles, examples, reasoningEffort, outputTokens, deadlineMs }),
    deadlineMs,
    async admit(request) {
      const messages = [
        { role: 'system', content: request.prompt + ' ' + languageProfiles[request.profile.language] +
          ' Write a source-faithful article. Improve style without adding facts. For a short source, use one short ' +
          'section, a concise headline and summary, a neutral CTA and one SEO focus phrase. Do not pad. ' +
          'Voelgoed is the publisher. Never use it as the advertiser name or in SEO unless evidence explicitly authorizes it. ' +
          'Do not invent price scope, service inclusions, qualifications, expertise, guarantees, outcomes, newness, ' +
          'popularity, staff roles, availability, bookings or urgency. Keep ambiguous commercial wording or flag it. ' +
          'Put monetary amounts only in complete verbatim evidence sentences. Use a neutral CTA when capabilities are unknown. ' +
          examples[request.profile.language] + ' ' +
          'Keep facts, prices, offers, deadlines and quotes unchanged. Flag material uncertainty. ' +
          'Every refs array must contain unique integer zero-based indexes into sources. The first source is index 0. ' +
          'Provide at least one reference in the top-level refs and each section refs array. ' +
          'Each section needs a nonempty heading and at least one nonempty plain-text paragraph. ' +
          'Cite article or campaign evidence for facts, never instructions alone. Copy protected literals verbatim, ' +
          'including currency spelling, case, spacing, and the entire quotation with its original quote marks and punctuation. ' +
          'Keep original prices and quotations in the section paragraphs. Do not add prices, offers, guarantees, or quotations.' },
        { role: 'user', content: JSON.stringify({ profile: request.profile, sources: request.sources }) },
      ];
      const response_format = { type: 'json_schema', json_schema: { name: 'editorial_proposal_v2', strict: true, schema: request.schema } };
      const body = JSON.stringify({ messages, response_format, stream: false, ...(rates.gpt
        ? { model, max_completion_tokens: outputTokens, reasoning_effort: reasoningEffort }
        : { max_completion_tokens: outputTokens, chat_template_kwargs: { enable_thinking: false } }) });
      const bytes = Buffer.byteLength(body);
      if (bytes > maxBytes) fail('model_oversized_request');
      // UTF-8 bytes plus framing provide a conservative input estimate. The completion
      // ceiling covers visible and reasoning tokens for GPT-OSS.
      const neurons = Math.ceil(((bytes + 1024) * rates.input + outputTokens * rates.output) / 1_000_000);
      const reservation = await reserve(account, neurons);
      let used = false;
      return async (_request, signal) => {
        if (used || signal.aborted) fail('model_reservation_unavailable');
        reservation?.assertCurrent();
        const start = performance.now();
        used = true;
        let response: Response;
        try {
          response = await transport(url, { method: 'POST', redirect: 'error', signal, body,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
        } catch {
          return fail(signal.aborted ? 'model_timeout' : 'model_outcome_uncertain', true);
        }
        if (!response.ok) {
          let codes: Set<number> = new Set();
          try {
            const error = object(parse(await readBounded(response)));
            if (Array.isArray(error.errors)) codes = new Set(error.errors.map(item => item?.code));
          } catch { /* Fall back to the HTTP status. */ }
          if (codes.has(3036)) fail('budget_exhausted');
          if (codes.has(5035)) fail('model_unsupported');
          if (codes.has(3040)) fail('model_capacity', true);
          if (response.status === 401 || response.status === 403) fail('model_authentication');
          if (response.status === 404 || response.status === 410) fail('model_unsupported');
          if (response.status === 429) fail('model_rate_limited', true);
          if (response.status === 503) fail('model_capacity', true);
          if (response.status >= 500) fail('model_provider_failure', true);
          fail('model_configuration');
        }
        let envelope: Record<string, unknown>;
        try { envelope = object(parse(await readBounded(response))); }
        catch (error) {
          if (error instanceof TransformIssue) throw error;
          return fail(signal.aborted ? 'model_timeout' : 'model_outcome_uncertain', true);
        }
        if (!rates.gpt && envelope.success !== true) fail('model_invalid_envelope');
        const result = rates.gpt ? envelope : object(envelope.result);
        if (!Array.isArray(result.choices) || result.choices.length !== 1) fail('model_invalid_envelope');
        const choice = object(result.choices[0]);
        if (choice.finish_reason === 'length') fail('model_truncated');
        const message = object(choice.message);
        const tools = message.tool_calls;
        if (choice.finish_reason !== 'stop' || typeof message.content !== 'string' ||
            (tools != null && (!Array.isArray(tools) || tools.length > 0)) || message.function_call || message.refusal)
          fail('model_invalid_envelope');
        object(parse(message.content));
        if (reservation) {
          const raw = result.usage as Record<string, unknown> | undefined;
          const details = raw?.completion_tokens_details as Record<string, unknown> | undefined;
          const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
            ? value : undefined;
          const inputTokens = tokens(raw?.prompt_tokens);
          const outputTokens = tokens(raw?.completion_tokens);
          const reasoningTokens = tokens(details?.reasoning_tokens);
          const providerModel = typeof result.model === 'string' && /^[a-z0-9@/._:-]{1,128}$/i.test(result.model)
            ? result.model : undefined;
          const estimatedNeurons = inputTokens === undefined || outputTokens === undefined ? undefined :
            Math.ceil((inputTokens * rates.input + Math.max(outputTokens, reasoningTokens ?? 0) * rates.output) / 1_000_000);
          try {
            await reservation.recordUsage({
              model, providerModel, elapsedMs: Math.ceil(performance.now() - start),
              inputTokens, outputTokens, reasoningTokens, estimatedNeurons,
            });
          } catch { fail('model_usage_evidence_unavailable'); }
        }
        return message.content;
      };
    },
  };
}
