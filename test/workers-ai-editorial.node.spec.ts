import { expect, it, vi } from 'vitest';
import { createWorkersAiEditorial, type WorkersAiOptions } from '../src/workers-ai-editorial';
import { folderEditorialSchema } from '../src/folder-editorial';

const request = { version: 2 as const, prompt: 'Editorial rules', schema: folderEditorialSchema,
  profile: { language: 'af' as const, houseStyle: 'Voelgoed' }, sources: [] };

function fixture(model: WorkersAiOptions['model'], result: unknown) {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(model.includes('/openai/') ? result : { success: true, result }));
  const authorize = vi.fn(async () => {});
  const adapter = createWorkersAiEditorial({
    account: 'a'.repeat(32), token: 'fixture', model, transport, reserve: authorize,
  });
  return { adapter, transport, authorize };
}

it('uses scoped non-streaming chat completions for GPT-OSS', async () => {
  const { adapter, transport, authorize } = fixture('@cf/openai/gpt-oss-120b', {
    choices: [{ message: { content: '{"version":2}' }, finish_reason: 'stop' }],
  });
  const signal = new AbortController().signal;
  const run = await adapter.admit(request);
  expect(await run(request, signal)).toBe('{"version":2}');
  expect(authorize).toHaveBeenCalledOnce();
  const [url, options] = transport.mock.calls[0];
  expect(String(url)).toBe('https://api.cloudflare.com/client/v4/accounts/' + 'a'.repeat(32) + '/ai/v1/chat/completions');
  expect(options).toMatchObject({ redirect: 'error', signal });
  const body = JSON.parse(String(options?.body));
  expect(body).toMatchObject({ stream: false, max_completion_tokens: 4096, reasoning_effort: 'medium' });
  expect(body.messages[0].content).toContain('zero-based indexes into sources');
  expect(body.messages[0].content).toContain('Preserve exact quotations and their speakers');
});

it('accepts the Gemma JSON-mode result and rejects truncated GPT-OSS output', async () => {
  const gemma = fixture('@cf/google/gemma-4-26b-a4b-it', { choices: [{ message: { content: '{"version":2}' }, finish_reason: 'stop' }] });
  const gpt = fixture('@cf/openai/gpt-oss-20b', {
    choices: [{ message: { content: '{"version":2}' }, finish_reason: 'length' }],
  });
  const signal = new AbortController().signal;
  expect(await (await gemma.adapter.admit(request))(request, signal)).toBe('{"version":2}');
  await expect((await gpt.adapter.admit(request))(request, signal)).rejects.toMatchObject({ code: 'model_truncated' });
});

it('makes no request when budget reservation is denied', async () => {
  const { adapter, authorize, transport } = fixture('@cf/openai/gpt-oss-20b', {});
  authorize.mockRejectedValueOnce(new Error('Deferred'));
  await expect(adapter.admit(request)).rejects.toThrow('Deferred');
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  [401, 10000, 'model_authentication', false],
  [404, 0, 'model_unsupported', false],
  [429, 3036, 'budget_exhausted', false],
  [429, 3040, 'model_capacity', true],
  [429, 0, 'model_rate_limited', true],
  [500, 0, 'model_provider_failure', true],
] as const)('classifies HTTP %i and provider code %i without fallback', async (status, code, expected, retry) => {
  const { adapter, transport } = fixture('@cf/openai/gpt-oss-20b', {});
  transport.mockResolvedValueOnce(Response.json({ errors: [{ code }] }, { status }));
  const run = await adapter.admit(request);
  await expect(run(request, new AbortController().signal)).rejects.toMatchObject({ code: expected, failed: retry });
  expect(transport).toHaveBeenCalledOnce();
});

it('rejects malformed and oversized responses and cannot reuse a reservation', async () => {
  const { adapter, transport } = fixture('@cf/openai/gpt-oss-20b', {});
  const signal = new AbortController().signal;
  transport.mockResolvedValueOnce(new Response('x'.repeat(65_537)));
  const run = await adapter.admit(request);
  await expect(run(request, signal)).rejects.toMatchObject({ code: 'model_oversized_response' });
  await expect(run(request, signal)).rejects.toMatchObject({ code: 'model_reservation_unavailable' });
  transport.mockResolvedValueOnce(new Response('not JSON'));
  await expect((await adapter.admit(request))(request, signal)).rejects.toMatchObject({ code: 'model_invalid_json' });
  expect(transport).toHaveBeenCalledTimes(2);
});

it('does not submit a cancelled inference', async () => {
  const { adapter, transport } = fixture('@cf/openai/gpt-oss-20b', {});
  const signal = AbortSignal.abort();
  await expect((await adapter.admit(request))(request, signal)).rejects.toMatchObject({ code: 'model_reservation_unavailable' });
  expect(transport).not.toHaveBeenCalled();
});

it('aborts a timed-out inference and makes no fallback request', async () => {
  const { proposeWithDeadline } = await import('../src/editorial-transform');
  const { adapter, transport } = fixture('@cf/openai/gpt-oss-20b', {});
  const aborted = vi.fn();
  transport.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => {
      aborted();
      reject(new Error('Cancelled'));
    }, { once: true });
  }));
  const run = await adapter.admit(request);
  await expect(proposeWithDeadline({ propose: run, deadlineMs: 15, preserveIssues: true }, request))
    .rejects.toMatchObject({ code: 'model_timeout', failed: true });
  expect(aborted).toHaveBeenCalledOnce();
  expect(transport).toHaveBeenCalledOnce();
});

it('accepts empty tool metadata from GPT-OSS 20B and rejects actual calls', async () => {
  const response = (tool_calls: unknown[]) => ({
    choices: [{ message: { content: '{"version":2}', tool_calls, function_call: null, refusal: null }, finish_reason: 'stop' }],
  });
  const { adapter, transport } = fixture('@cf/openai/gpt-oss-20b', response([]));
  const signal = new AbortController().signal;
  await expect((await adapter.admit(request))(request, signal)).resolves.toBe('{"version":2}');
  transport.mockResolvedValueOnce(Response.json(response([{ type: 'function' }])));
  await expect((await adapter.admit(request))(request, signal)).rejects.toMatchObject({ code: 'model_invalid_envelope' });
});

it('opts into the provisional corpus and leaves the ordinary prompt unchanged', async () => {
  const requestWithPrice = { ...request, sources: [{ kind: 'article' as const, text: 'Die kaartjie kos R250.' }] };
  const { adapter: ordinary } = fixture('@cf/openai/gpt-oss-120b', {});
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    choices: [{ message: { content: '{"version":2}' }, finish_reason: 'stop' }],
  }));
  const research = createWorkersAiEditorial({ account: 'a'.repeat(32), token: 'fixture',
    model: '@cf/openai/gpt-oss-120b', provisionalResearch: true, transport, async reserve() {} });
  expect(ordinary.modelRevision).not.toContain('provisional_not_approved');
  expect(research.modelRevision).toContain('provisional_not_approved');
  const run = await research.admit(requestWithPrice);
  await run(requestWithPrice, new AbortController().signal);
  const { messages, response_format } = JSON.parse(String(transport.mock.calls[0][1]?.body));
  expect(messages[0].content).toContain('VEI-AF-001');
  expect(messages[1].content).not.toContain('Sederateljee');
  expect(response_format.json_schema.schema).toEqual(folderEditorialSchema);
});
