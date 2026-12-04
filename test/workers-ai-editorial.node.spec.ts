import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { folderEditorialSchema } from '../src/folder-editorial';
import { createWorkersAiEditorial, workersAiEditorialModel } from '../src/workers-ai-editorial';

const account = 'a'.repeat(32);
const request = { version: 2 as const, prompt: 'Copy every article paragraph exactly.',
  schema: folderEditorialSchema, profile: { language: 'en' as const, houseStyle: 'Clear prose' },
  sources: [{ kind: 'article' as const, text: 'Original paragraph.' }] };

it('reserves before transport, sends the exact body-preserving prompt and records usage once', async () => {
  const reservation = { assertCurrent: vi.fn(), recordUsage: vi.fn(async () => {}) };
  const reserve = vi.fn(async () => reservation);
  const transport = vi.fn<typeof fetch>(async () => Response.json({ model: workersAiEditorialModel,
    choices: [{ finish_reason: 'stop', message: { content: '{"version":2}' } }],
    usage: { prompt_tokens: 31, completion_tokens: 78 } }));
  const adapter = createWorkersAiEditorial({ account, token: 'synthetic-fixture-value', model: workersAiEditorialModel, reserve, transport });
  const infer = await adapter.admit(request, { company: 'fixture', job: 'fixture', revision: 'a'.repeat(64), claim: 'b'.repeat(64) });
  expect(reserve).toHaveBeenCalledWith(account, expect.any(Number));
  expect(transport).not.toHaveBeenCalled();
  await expect(infer(request, new AbortController().signal)).resolves.toBe('{"version":2}');
  expect(reservation.assertCurrent).toHaveBeenCalledOnce();
  expect(transport.mock.calls[0][0]).toBe('https://api.cloudflare.com/client/v4/accounts/' + account + '/ai/v1/chat/completions');
  expect(JSON.parse(transport.mock.calls[0][1]!.body as string)).toMatchObject({
    reasoning_effort: 'medium', model: workersAiEditorialModel,
    messages: [{ role: 'system', content: request.prompt }, { role: 'user', content: expect.stringContaining('Original paragraph.') }],
    response_format: { type: 'json_schema' },
  });
  expect(reservation.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 31, outputTokens: 78 }));
  await expect(infer(request, new AbortController().signal)).rejects.toMatchObject({ code: 'model_reservation_unavailable' });
  expect(transport).toHaveBeenCalledOnce();
});

it('holds an uncertain request and cannot reuse its reservation', async () => {
  const transport = vi.fn<typeof fetch>(async () => { throw Error('fixture lost response'); });
  const adapter = createWorkersAiEditorial({ account, token: 'synthetic-fixture-value', model: workersAiEditorialModel, transport,
    reserve: async () => ({ assertCurrent() {}, async recordUsage() {} }) });
  const infer = await adapter.admit(request, { company: 'fixture', job: 'fixture', revision: 'a'.repeat(64), claim: 'b'.repeat(64) });
  await expect(infer(request, new AbortController().signal)).rejects.toMatchObject({ code: 'model_outcome_uncertain' });
  await expect(infer(request, new AbortController().signal)).rejects.toMatchObject({ code: 'model_reservation_unavailable' });
  expect(transport).toHaveBeenCalledOnce();
});

it('rechecks the reservation after the asynchronous authority check and refuses stale admission', async () => {
  const transport = vi.fn<typeof fetch>();
  const events: string[] = [];
  const adapter = createWorkersAiEditorial({ account, token: 'synthetic-fixture-value', model: workersAiEditorialModel, transport,
    beforeSubmit: async () => { events.push('authority'); },
    reserve: async () => ({
      assertCurrent() { events.push('reservation'); throw Error('Expired reservation'); },
      async recordUsage() {},
    }),
  });
  const infer = await adapter.admit(request, { company: 'fixture', job: 'fixture', revision: 'a'.repeat(64), claim: 'b'.repeat(64) });
  await expect(infer(request, new AbortController().signal)).rejects.toThrow('Expired reservation');
  expect(events).toEqual(['authority', 'reservation']);
  expect(transport).not.toHaveBeenCalled();
});

const truncatedContent = JSON.parse(readFileSync(new URL('./fixtures/vaw61-truncated-content.json', import.meta.url), 'utf8')) as string;

it.each([
  { name: 'truncation', finish: 'length', message: { content: truncatedContent }, code: 'model_truncated' },
  { name: 'refusal', finish: 'stop', message: { content: null, refusal: 'Fixture refusal' }, code: 'model_invalid_envelope' },
  { name: 'invalid JSON', finish: 'stop', message: { content: '{' }, code: 'model_invalid_json' },
])('records usage once before rejecting $name', async ({ finish, message, code }) => {
  const recordUsage = vi.fn(async () => {});
  const transport = vi.fn<typeof fetch>(async () => Response.json({
    model: workersAiEditorialModel,
    choices: [{ finish_reason: finish, message }],
    // Synthetic usage. The historical truncation did not retain provider counts.
    usage: { prompt_tokens: 270, completion_tokens: 4096, completion_tokens_details: { reasoning_tokens: 100 } },
  }));
  const adapter = createWorkersAiEditorial({ account, token: 'synthetic-fixture-value', model: workersAiEditorialModel,
    reserve: async () => ({ assertCurrent() {}, recordUsage }), transport });
  const infer = await adapter.admit(request, { company: 'fixture', job: 'fixture', revision: 'a'.repeat(64), claim: 'b'.repeat(64) });
  await expect(infer(request, new AbortController().signal)).rejects.toMatchObject({ code });
  expect(recordUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    inputTokens: 270, outputTokens: 4096, reasoningTokens: 100, elapsedMs: expect.any(Number),
  }));
  await expect(infer(request, new AbortController().signal)).rejects.toMatchObject({ code: 'model_reservation_unavailable' });
  expect(transport).toHaveBeenCalledOnce();
  expect(recordUsage).toHaveBeenCalledOnce();
});

it('keeps explicit medium identical to the certified default and makes low distinct', async () => {
  const transport = vi.fn<typeof fetch>(async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: '{"version":2}' } }],
  }));
  const options = { account, token: 'synthetic-fixture-value', model: workersAiEditorialModel, transport,
    reserve: vi.fn(async (_account: string, _neurons: number) => ({ assertCurrent() {}, async recordUsage() {} })) };
  const legacy = createWorkersAiEditorial(options);
  const medium = createWorkersAiEditorial({ ...options, reasoningEffort: 'medium' });
  const low = createWorkersAiEditorial({ ...options, reasoningEffort: 'low' });
  expect(legacy.revision).toBe(JSON.stringify({ account, model: workersAiEditorialModel,
    adapter: 'workers-ai-exact-body-v1', reasoningEffort: 'medium', outputTokens: 4096, deadlineMs: 90_000 }));
  expect(medium.revision).toBe(legacy.revision);
  expect(low.revision).not.toBe(legacy.revision);
  expect(JSON.parse(low.revision).reasoningEffort).toBe('low');
  for (const adapter of [legacy, medium, low]) {
    const infer = await adapter.admit(request, { company: 'fixture', job: 'fixture', revision: 'a'.repeat(64), claim: 'b'.repeat(64) });
    await infer(request, AbortSignal.timeout(1000));
  }
  const bodies = transport.mock.calls.map(([, init]) => String(init?.body));
  expect(bodies[1]).toBe(bodies[0]);
  expect(bodies[2]).toBe(bodies[0].replace('"reasoning_effort":"medium"', '"reasoning_effort":"low"'));
  expect(options.reserve.mock.calls[2]).toEqual(options.reserve.mock.calls[0]);
});

it.each([null, 'high', '', 'unknown', 0, undefined])('denies invalid explicit reasoning effort %j before effects', reasoningEffort => {
  const reserve = vi.fn();
  const transport = vi.fn<typeof fetch>();
  expect(() => createWorkersAiEditorial({ account, token: 'synthetic-fixture-value', model: workersAiEditorialModel,
    reasoningEffort: reasoningEffort as never, reserve, transport })).toThrow(expect.objectContaining({ code: 'model_configuration' }));
  expect(reserve).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});
