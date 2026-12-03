import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createWorkersAiBudget } from '../src/workers-ai-budget';

const account = 'a'.repeat(32);

it('serializes reservations, preserves uncertain usage across restart and renews at UTC midnight', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vaw-ai-budget-'));
  let current = Date.parse('2026-12-02T14:00:00Z');
  const options = { directory, dailyNeurons: 400, reserveForOtherUsage: 9000, now: () => current,
    async readAccountUsage() { return { account, plan: 'free' as const, observedAt: current, neurons: 500 }; } };
  try {
    const reserve = createWorkersAiBudget(options);
    const results = await Promise.allSettled([reserve(account, 300), reserve(account, 300)]);
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    await expect(createWorkersAiBudget(options)(account, 101)).rejects.toMatchObject({ code: 'budget_exhausted' });
    current = Date.parse('2026-12-03T00:00:00Z');
    await expect(createWorkersAiBudget(options)(account, 400)).resolves.toHaveProperty('assertCurrent');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('holds paid plans, missing, cross-account and stale usage evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vaw-ai-budget-'));
  const current = Date.parse('2026-12-02T14:00:00Z');
  const base = { directory, dailyNeurons: 1000, reserveForOtherUsage: 0, now: () => current };
  const evidence = { account, plan: 'free' as const, observedAt: current, neurons: 1 };
  try {
    for (const [usage, code] of [
      [{ ...evidence, plan: 'paid' }, 'budget_paid_plan_unverified'],
      [{ ...evidence, account: 'b'.repeat(32) }, 'budget_account_usage_unavailable'],
      [{ ...evidence, observedAt: current - 61_000 }, 'budget_account_usage_unavailable'],
    ] as const) {
      await expect(createWorkersAiBudget({ ...base, async readAccountUsage() { return usage; } })(account, 1))
        .rejects.toMatchObject({ code });
    }
    await expect(createWorkersAiBudget({ ...base, async readAccountUsage() { throw new Error(); } })(account, 1))
      .rejects.toMatchObject({ code: 'budget_account_usage_unavailable' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('preserves a higher observed charge and expires an unsubmitted reservation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vaw-ai-budget-'));
  let current = Date.parse('2026-12-02T14:00:00Z');
  const reserve = createWorkersAiBudget({ directory, dailyNeurons: 100, reserveForOtherUsage: 0, now: () => current,
    async readAccountUsage() { return { account, plan: 'free', observedAt: current, neurons: 0 }; } });
  try {
    const reservation = await reserve(account, 25);
    await reservation.recordUsage({ model: '@cf/openai/gpt-oss-20b', elapsedMs: 300, estimatedNeurons: 80 });
    await expect(reserve(account, 21)).rejects.toMatchObject({ code: 'budget_exhausted' });
    current += 60_001;
    expect(() => reservation.assertCurrent()).toThrow('Workers AI inference deferred');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
