import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rmdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { TransformIssue } from './editorial-transform';
import type { InferenceReservation } from './workers-ai-editorial';
import { createRoutedPassStore } from './routed-pass-store';

interface AccountUsage {
  account: string;
  plan: 'free' | 'paid';
  observedAt: number;
  neurons: number;
}

interface BudgetOptions {
  directory: string;
  dailyNeurons: number;
  reserveForOtherUsage: number;
  readAccountUsage(account: string): Promise<AccountUsage>;
  now?: () => number;
}

const dayMs = 86_400_000;
const freeAllowance = 10_000;
const wholeNeurons = (value: number) => Number.isSafeInteger(value) && value >= 0;

function defer(code: string): never {
  throw new TransformIssue(code, 'Workers AI inference deferred by the budget guard.');
}

export function createWorkersAiBudget(options: BudgetOptions) {
  const { directory, dailyNeurons, reserveForOtherUsage, readAccountUsage, now = Date.now } = options;
  if (!wholeNeurons(dailyNeurons) || dailyNeurons > freeAllowance ||
      !wholeNeurons(reserveForOtherUsage) || reserveForOtherUsage > freeAllowance)
    throw new Error('Invalid Workers AI budget');
  const store = createRoutedPassStore(directory);
  return async function reserve(account: string, neurons: number): Promise<InferenceReservation> {
    if (!/^[a-f0-9]{32}$/.test(account) || !wholeNeurons(neurons) || neurons === 0)
      defer('budget_invalid_reservation');
    let usage: AccountUsage;
    try { usage = await readAccountUsage(account); }
    catch { return defer('budget_account_usage_unavailable'); }
    const current = now();
    const day = Math.floor(current / dayMs);
    if (usage.account !== account || !wholeNeurons(usage.observedAt) ||
        usage.observedAt > current || current - usage.observedAt > 60_000 ||
        Math.floor(usage.observedAt / dayMs) !== day || !wholeNeurons(usage.neurons))
      defer('budget_account_usage_unavailable');
    // A metering snapshot cannot prevent another application on Paid from
    // consuming the allowance between this check and the inference.
    if (usage.plan !== 'free') defer('budget_paid_plan_unverified');
    if ((day + 1) * dayMs - current <= 120_000) defer('budget_utc_reset_pending');

    const info = await lstat(directory);
    if (!isAbsolute(directory) || await realpath(directory) !== directory || !info.isDirectory() ||
        info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700)
      defer('budget_evidence_invalid');
    const prefix = account + day.toString(16).padStart(8, '0');
    const lock = join(directory, prefix + '.inference-lock');
    try { await mkdir(lock, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') defer('budget_reservation_busy');
      throw error;
    }
    const scope = prefix + randomUUID().replaceAll('-', '').slice(0, 24);
    try {
      let reserved = 0;
      for (const name of await readdir(directory)) {
        if (!name.startsWith(prefix) || !/^[a-f0-9]{64}\.inferenceReservation\.json$/.test(name)) continue;
        const entry = await store.readStaged(name.slice(0, 64), 'inferenceReservation') as { neurons: number };
        if (!entry || !wholeNeurons(entry.neurons) || entry.neurons === 0) defer('budget_evidence_invalid');
        const measured = await store.readStaged(name.slice(0, 64), 'inferenceUsage') as
          { estimatedNeurons?: number } | undefined;
        if (measured?.estimatedNeurons !== undefined && !wholeNeurons(measured.estimatedNeurons))
          defer('budget_evidence_invalid');
        reserved += Math.max(entry.neurons, measured?.estimatedNeurons ?? 0);
      }
      // Count all local reservations even if the provider snapshot already
      // includes some. Missing usage or failed calls never release capacity.
      if (reserved + neurons > dailyNeurons ||
          reserved + neurons + usage.neurons + reserveForOtherUsage > freeAllowance)
        defer('budget_exhausted');
      if (!await store.create(scope, 'inferenceReservation', { neurons, observedAt: usage.observedAt,
        accountNeurons: usage.neurons })) defer('budget_reservation_busy');
    } finally {
      await rmdir(lock);
    }
    return {
      id: scope,
      assertCurrent() {
        const submittedAt = now();
        if (submittedAt < current || submittedAt - usage.observedAt > 60_000 ||
            (day + 1) * dayMs - submittedAt <= 120_000)
          defer('budget_reservation_expired');
      },
      async recordUsage(observed) {
        const measured = Object.fromEntries(Object.entries(observed).filter(([, value]) => value !== undefined));
        if (!await store.create(scope, 'inferenceUsage', measured)) defer('budget_evidence_invalid');
      },
    };
  };
}
