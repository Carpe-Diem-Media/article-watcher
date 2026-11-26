/** Private local evidence files. A conflicting or interrupted slot requires independent disposition. */
import { closeSync, constants, fsyncSync, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { canonicalJson } from './routing/canonical';
import { requireRouted, routedStagingReceiptDigest } from './routed-staging-authority';

const maxBytes = 2 * 1024 * 1024;

export function createRoutedPassStore(directory: string) {
  function path(scope: string, phase: 'initialPass' | 'finalPass') {
    requireRouted(/^[a-f0-9]{64}$/.test(scope), 'ROUTED_PASS_SCOPE_INVALID');
    requireRouted(isAbsolute(directory) && realpathSync(directory) === directory, 'ROUTED_PASS_DIRECTORY_INVALID');
    const info = lstatSync(directory);
    requireRouted(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700,
      'ROUTED_PASS_DIRECTORY_INVALID');
    return join(directory, `${scope}.${phase}.json`);
  }

  async function syncDirectory() {
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }

  async function readFile(location: string): Promise<unknown> {
    const handle = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    if (!handle) return undefined;
    try {
      const info = await handle.stat();
      requireRouted(info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() &&
        (info.mode & 0o777) === 0o600 && info.size <= maxBytes, 'ROUTED_PASS_FILE_INVALID');
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      requireRouted(bytesRead === info.size, 'ROUTED_PASS_FILE_INVALID');
      const bytes = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
      const value = JSON.parse(bytes);
      requireRouted(canonicalJson(value) === bytes, 'ROUTED_PASS_FILE_INVALID');
      // An exact concurrent reader may observe the complete bytes before the writer's sync finishes.
      // Sync the same inode and directory before accepting them as durable.
      await handle.sync();
      await syncDirectory();
      return value;
    } finally { await handle.close(); }
  }

  return {
    async read(scope: string, phase: 'initialPass' | 'finalPass') {
      const location = path(scope, phase);
      const value = await readFile(location);
      const acceptance = await readFile(location + '.accepted') as { recordDigest: string; acceptedAt: number } | undefined;
      if (value === undefined && acceptance === undefined) return undefined;
      requireRouted(value !== undefined && acceptance && Object.keys(acceptance).length === 2 &&
        acceptance.recordDigest === routedStagingReceiptDigest(value) && Number.isSafeInteger(acceptance.acceptedAt),
        'ROUTED_PASS_UNSETTLED');
      return { value, acceptedAt: acceptance.acceptedAt };
    },

    readStaged(scope: string, phase: 'initialPass' | 'finalPass') {
      return readFile(path(scope, phase));
    },

    // No host callback or asynchronous filesystem yield follows the last read-only guard.
    // This seal commits local evidence only. It cannot lock independent stores.
    seal(scope: string, phase: 'initialPass' | 'finalPass', value: unknown, acceptedAt: number) {
      const location = path(scope, phase) + '.accepted';
      const handle = openSync(location, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeFileSync(handle, canonicalJson({ recordDigest: routedStagingReceiptDigest(value), acceptedAt }));
        fsyncSync(handle);
      } finally { closeSync(handle); }
      const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(parent); } finally { closeSync(parent); }
    },

    async create(scope: string, phase: 'initialPass' | 'finalPass', value: unknown) {
      const bytes = canonicalJson(value);
      requireRouted(Buffer.byteLength(bytes) <= maxBytes, 'ROUTED_PASS_FILE_INVALID');
      const location = path(scope, phase);
      const handle = await open(location,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      if (!handle) return false;
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      await syncDirectory();
      return true;
    },
  };
}
