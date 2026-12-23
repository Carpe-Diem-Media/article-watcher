import { machineSourceDigest } from './folder-editorial';
import { createRoutedPassStore } from './routed-pass-store';
import type { DiscoveredJob } from './routed-job-discovery';
import { machineTestJob } from './standing-approval';
import { isDigest } from './routing/policy';

type Folder = { id: string; name: string };
type Selection = { job: string; folder: string; inventoryRevision: string; sourceDigest: string };

/** One owner record, one RAW baseline and at most one selected job. Caller holds the standing lock. */
export async function openMachineArrival(directory: string, scope: string, hashes: Record<string, string>,
  assertPrepare: () => Promise<void>) {
  const store = createRoutedPassStore(directory);
  let baseline = await store.readStaged(scope, 'arrivalBaseline') as Folder[] | undefined;
  const saved = await store.readStaged(scope, 'arrivalSelection') as Selection | undefined;
  if (baseline !== undefined || saved !== undefined) {
    // Never start a different watch after timeout, ambiguous arrival or an interrupted selection.
    if (!Array.isArray(baseline) || !saved || typeof saved.job !== 'string' || !machineTestJob.test(saved.job) ||
        !saved.folder || !isDigest(saved.inventoryRevision) || !isDigest(saved.sourceDigest) ||
        baseline.some(item => item.id === saved.folder || item.name.toLowerCase() === saved.job))
      throw new Error('MACHINE_ARRIVAL_UNSETTLED');
  }

  let observed: Folder | undefined;
  async function select(folders: readonly Folder[]) {
    if (!baseline) {
      await assertPrepare();
      if (!await store.create(scope, 'arrivalBaseline', folders)) throw new Error('MACHINE_ARRIVAL_UNSETTLED');
      baseline = [...folders];
      return null;
    }
    const previous = baseline;
    const incoming = folders.filter(folder => machineTestJob.test(folder.name.toLowerCase()) &&
      !previous.some(item => item.id === folder.id || item.name.toLowerCase() === folder.name.toLowerCase()));
    if (incoming.length > 1) throw new Error('MACHINE_ARRIVAL_AMBIGUOUS');
    const next = incoming[0];
    if (observed && (observed.id !== next?.id || observed.name !== next.name))
      throw new Error('MACHINE_ARRIVAL_REPLACED');
    if (!next) return null;
    if (!machineTestJob.test(next.name)) throw new Error('DISCOVERY_JOB_FOLDER_INVALID');
    observed = next;
    return next.name;
  }

  async function selection(candidate: DiscoveredJob): Promise<Selection> {
    if (saved && candidate.folder.id !== saved.folder) throw new Error('MACHINE_DRAFT_TEST_INVENTORY_CHANGED');
    if (candidate.originals.length !== Object.keys(hashes).length ||
        candidate.originals.some(file => !Object.hasOwn(hashes, file.name)))
      throw new Error('DISCOVERY_RAW_INVENTORY_INVALID');
    const files = candidate.originals.map(({ id, name }) => ({ id, name, sha256: hashes[name] }));
    return { job: candidate.job, folder: candidate.folder.id, inventoryRevision: candidate.inventoryRevision,
      sourceDigest: await machineSourceDigest(candidate.folder.id, files) };
  }

  async function bind(candidate: DiscoveredJob, checkDeadline: () => void) {
    const value = await selection(candidate);
    await assertPrepare();
    checkDeadline();
    if (candidate.folder.id !== observed?.id || candidate.job !== observed.name ||
        !await store.create(scope, 'arrivalSelection', value)) throw new Error('MACHINE_ARRIVAL_UNSETTLED');
    return value;
  }

  return { saved, select, bind, selection };
}
