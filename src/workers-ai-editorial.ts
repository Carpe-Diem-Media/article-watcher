import { createRoutedPassStore } from './routed-pass-store';
import { sha256 } from './routing/canonical';
import { TransformIssue } from './editorial-transform';
import type { FolderEditorialDependencies } from './folder-editorial';

export const workersAiEditorialModel = '@cf/openai/gpt-oss-120b';
export type WorkersAiReasoningEffort = 'medium' | 'low';
const rates = { input: 31818, output: 68182 };
const outputTokens = 4096;
const maxBytes = 64 * 1024;
const deadlineMs = 90_000;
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
  id?: string;
  assertCurrent(): void;
  recordUsage(usage: InferenceUsage): Promise<void>;
}

export interface WorkersAiOptions {
  account: string;
  token: string;
  model: typeof workersAiEditorialModel;
  reasoningEffort?: WorkersAiReasoningEffort;
  transport?: typeof fetch;
  evidenceDirectory?: string;
  beforeSubmit?(): Promise<void>;
  reserve(account: string, neurons: number): Promise<InferenceReservation>;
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
  { revision: string; deadlineMs: number; admit: NonNullable<FolderEditorialDependencies['admit']> } {
  const { account, token, model, transport = fetch, reserve } = options;
  if (!/^[a-f0-9]{32}$/.test(account) || !token.trim()) fail('model_configuration');
  if (model !== workersAiEditorialModel) fail('model_unsupported');
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/ai/v1/chat/completions';
  const reasoningEffort = Object.hasOwn(options, 'reasoningEffort') ? options.reasoningEffort : 'medium';
  if (reasoningEffort !== 'medium' && reasoningEffort !== 'low') fail('model_configuration');
  const revision = JSON.stringify({ account, model, adapter: 'workers-ai-exact-body-v1', reasoningEffort, outputTokens, deadlineMs });
  const evidence = options.evidenceDirectory && createRoutedPassStore(options.evidenceDirectory);
  return {
    revision,
    deadlineMs,
    async admit(request, context) {
      const body = JSON.stringify({
        model, max_completion_tokens: outputTokens, reasoning_effort: reasoningEffort, stream: false,
        messages: [{ role: 'system', content: request.prompt },
          { role: 'user', content: JSON.stringify({ profile: request.profile, sources: request.sources }) }],
        response_format: { type: 'json_schema', json_schema: {
          name: 'editorial_proposal_v' + request.version, strict: true, schema: request.schema,
        } },
      });
      const bytes = Buffer.byteLength(body);
      if (bytes > maxBytes) fail('model_oversized_request');
      // UTF-8 bytes plus framing provide a conservative input estimate. The completion
      // ceiling covers visible and reasoning tokens for GPT-OSS.
      const neurons = Math.ceil(((bytes + 1024) * rates.input + outputTokens * rates.output) / 1_000_000);
      const reservation = await reserve(account, neurons);
      let used = false;
      return async (_request, signal) => {
        if (used || signal.aborted) fail('model_reservation_unavailable');
        if (evidence) {
          if (!reservation.id || !await evidence.create(context.claim, 'inferenceRequest', {
            ...context, model, revision, requestHash: await sha256(body), reservation: reservation.id,
          })) fail('model_usage_evidence_unavailable');
        }
        try { await options.beforeSubmit?.(); }
        catch {
          if (evidence) await evidence.create(context.claim, 'inferenceResponse', { outcome: 'unsubmitted_authority_denied' });
          fail('model_unsubmitted_authority_denied');
        }
        if (used || signal.aborted) fail('model_reservation_unavailable');
        try { reservation.assertCurrent(); }
        catch (error) {
          if (evidence) await evidence.create(context.claim, 'inferenceResponse', { outcome: 'unsubmitted_reservation_expired' });
          throw error;
        }
        const start = performance.now();
        used = true;
        let response: Response;
        try {
          response = await transport(url, { method: 'POST', redirect: 'error', signal, body,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
        } catch {
          if (evidence) await evidence.create(context.claim, 'inferenceResponse', { outcome: 'uncertain' });
          return fail(signal.aborted ? 'model_timeout' : 'model_outcome_uncertain', true);
        }
        if (!response.ok) {
          if (evidence) await evidence.create(context.claim, 'inferenceResponse', { outcome: 'provider_rejected', status: response.status });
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
        try {
          const raw = await readBounded(response);
          try { envelope = object(parse(raw)); }
          catch (error) {
            if (evidence) await evidence.create(context.claim, 'inferenceResponse', {
              outcome: 'invalid_envelope', responseHash: await sha256(raw),
            });
            throw error;
          }
          const choices = envelope.choices;
          const content = Array.isArray(choices) ? choices[0]?.message?.content : undefined;
          if (evidence) await evidence.create(context.claim, 'inferenceResponse', {
            outcome: 'received', responseHash: await sha256(raw),
            ...(typeof content === 'string' && { output: content.replaceAll(token, '[redacted]')
              .replace(/https?:[^\s"<>]+/gi, '[redacted URL]')
              .replace(/(?:authorization|bearer)[^\n,}]+/gi, '[redacted authorization]') }),
          });
        }
        catch (error) {
          if (evidence) await evidence.create(context.claim, 'inferenceResponse', {
            outcome: error instanceof TransformIssue ? error.code : 'uncertain_response',
          });
          if (error instanceof TransformIssue) throw error;
          return fail(signal.aborted ? 'model_timeout' : 'model_outcome_uncertain', true);
        }
        const result = envelope;
        if (!Array.isArray(result.choices) || result.choices.length !== 1) fail('model_invalid_envelope');
        const choice = object(result.choices[0]);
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
        if (choice.finish_reason === 'length') fail('model_truncated');
        const message = object(choice.message);
        const tools = message.tool_calls;
        if (choice.finish_reason !== 'stop' || typeof message.content !== 'string' ||
            (tools != null && (!Array.isArray(tools) || tools.length > 0)) || message.function_call || message.refusal)
          fail('model_invalid_envelope');
        object(parse(message.content));
        return message.content;
      };
    },
  };
}
