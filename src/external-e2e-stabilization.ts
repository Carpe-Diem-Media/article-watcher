import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { GraphPackageStore, StagedOriginal } from './external-e2e-adapters';

const quietMs = 5_000;
const intervalMs = 1_000;
const timeoutMs = 20_000;

export async function stabilizeOriginals(
  directory: string, rawPath: string, uploaded: readonly StagedOriginal[],
  storeWithDeadline: (signal: AbortSignal) => GraphPackageStore,
) {
  const journal = await open(join(directory, 'original-stabilization.jsonl'), 'wx', 0o600);
  const started = performance.now();
  const deadline = started + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const timeout = new Error('SharePoint originals did not stabilize before the deadline');
  const folderId = uploaded[0].parentId;
  const record = async (event: string, evidence: object = {}) => {
    await journal.writeFile(JSON.stringify({ event, elapsedMs: Math.floor(performance.now() - started), ...evidence }) + '\n');
  };
  let consistentSince: number | undefined;
  let previousTags: string[] = [];
  try {
    const store = storeWithDeadline(signal);
    await record('started', { rawPath, quietMs, intervalMs, timeoutMs, uploaded });
    if (uploaded.some(original => original.parentId !== folderId) ||
        new Set(uploaded.map(original => original.id)).size !== uploaded.length)
      throw new Error('Uploaded original identity or parent changed before checkpoint');

    while (performance.now() < deadline && !signal.aborted) {
      const sampleStarted = performance.now();
      if (await store.packageId(rawPath) !== folderId) throw new Error('Original folder identity changed before checkpoint');
      const reads: Awaited<ReturnType<GraphPackageStore['observeFreshOriginal']>>[] = [];
      for (const original of uploaded) reads.push(await store.observeFreshOriginal(original));
      if (await store.packageId(rawPath) !== folderId) throw new Error('Original folder identity changed before checkpoint');
      const tags = reads.map(read => read.eTags[0]);
      const consistent = reads.every(({ eTags }) => eTags.every(tag => tag === eTags[0]));
      await record('observation', { sampleStartedMs: Math.floor(sampleStarted - started), consistent,
        files: uploaded.map((file, index) => ({ ...file, eTags: reads[index].eTags })),
      });
      if (!consistent) {
        consistentSince = undefined;
      } else if (consistentSince === undefined || tags.some((tag, index) => tag !== previousTags[index])) {
        consistentSince = performance.now();
      } else if (sampleStarted - consistentSince >= quietMs && performance.now() < deadline && !signal.aborted) {
        await record('stable', { quietMs, windowMs: Math.floor(sampleStarted - consistentSince) });
        await journal.sync();
        return { folderId, originals: uploaded.map(({ id, name }, index) => ({
          id, name, etag: tags[index], bytes: reads[index].bytes,
        })) };
      }
      previousTags = tags;
      await wait(intervalMs, undefined, { signal });
    }
    throw timeout;
  } catch (error) {
    if (error === timeout || signal.aborted) {
      await record('timeout');
      await journal.sync();
      throw timeout;
    }
    // The journal excludes provider error strings that could contain transfer URLs.
    await record('failed', { reason: error instanceof Error && /^Original |^Uploaded original /.test(error.message)
      ? error.message : 'SharePoint observation or journal failed' });
    await journal.sync();
    throw error;
  } finally {
    await journal.close();
  }
}
