import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from './external-e2e-adapters';
import { openLocalDatabase } from './external-e2e-database';
import { digest, requireEvidence } from './notification-recovery-scope';
import { readRecoverySnapshot } from './notification-recovery-state';

const runtimePath = 'd1/miniflare-D1DatabaseObject';

export async function privateDirectory(path: string, exact = false) {
  const stat = await lstat(path);
  requireEvidence(stat.isDirectory() && stat.uid === process.getuid?.() && await realpath(path) === path &&
    (exact ? (stat.mode & 0o777) === 0o700 : !(stat.mode & 0o002)), 'Unexpected private recovery directory');
}

async function readFile(path: string, limit: number, privateMode = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requireEvidence(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 &&
      stat.size <= limit && !(stat.mode & (privateMode ? 0o077 : 0o022)), 'Unexpected recovery file type, owner or size');
    const bytes = await file.readFile();
    requireEvidence(bytes.length === stat.size, 'Recovery file changed during read');
    return { bytes, inode: String(stat.dev) + ':' + String(stat.ino) };
  } finally {
    await file.close();
  }
}

export async function readPrivateJson(path: string) {
  requireEvidence(await realpath(path) === path, 'Recovery JSON must use its exact private path');
  return JSON.parse((await readFile(path, 128 * 1024, true)).bytes.toString('utf8'));
}

export async function requireNoRunner(directory: string) {
  await lstat(join(directory, 'runner.lock')).then(
    () => { throw new Error('Another runner holds the private D1 lock'); },
    (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; },
  );
}

async function databaseFiles(directory: string) {
  const path = join(directory, runtimePath);
  await privateDirectory(directory, true);
  // Miniflare can create group-writable subdirectories beneath the 0700 root.
  await privateDirectory(path);
  const names = (await readdir(path)).filter(name => !name.endsWith('-shm')).sort();
  const databases = names.filter(name => /^[a-f0-9]{64}\.sqlite$/.test(name));
  requireEvidence(databases.length === 1 && names.includes('metadata.sqlite') &&
    names.every(name => [databases[0], 'metadata.sqlite'].some(base => name === base || name === base + '-wal')),
  'Unexpected private D1 database filename or inventory');
  const files = await Promise.all(names.map(async name => ({ name, ...await readFile(join(path, name), 32 * 1024 * 1024) })));
  const checksum = digest(files.map(({ name, bytes }) => ({ name, sha256: sha256(bytes) })));
  return { files, checksum, identity: digest({ directory, file: databases[0], inode: files.find(file => file.name === databases[0])!.inode }) };
}

async function writeDatabaseCopy(directory: string, files: Awaited<ReturnType<typeof databaseFiles>>['files'], durable = false) {
  const path = join(directory, runtimePath);
  await mkdir(path, { recursive: true, mode: 0o700 });
  await Promise.all(files.map(({ name, bytes }) => writeFile(join(path, name), bytes, { flag: 'wx', mode: 0o600, flush: durable })));
}

// Miniflare may write runtime files even for SELECTs. Verification opens a
// disposable clone, never the original persistence directory or its backup.
export async function snapshotDatabase(directory: string, locked = false) {
  if (!locked) await requireNoRunner(directory);
  const copy = await databaseFiles(directory);
  const second = await databaseFiles(directory);
  requireEvidence(copy.checksum === second.checksum && copy.identity === second.identity,
    'D1 database or WAL changed during snapshot');
  if (!locked) await requireNoRunner(directory);
  const temporary = await mkdtemp(join(tmpdir(), 'article-watcher-readback-'));
  try {
    await writeDatabaseCopy(temporary, copy.files);
    const { db, close } = await openLocalDatabase(temporary, true);
    try {
      return { ...copy, snapshot: await readRecoverySnapshot(db) };
    } finally {
      await close();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function verifyPrivateBackup(path: string, copy: Awaited<ReturnType<typeof snapshotDatabase>>, expected: string, held: boolean) {
  const created = held && copy.checksum === expected && await mkdir(path, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    return false;
  });
  if (created) {
    await writeDatabaseCopy(path, copy.files, true);
    for (const directory of [join(path, runtimePath), join(path, 'd1'), path, join(path, '..')]) {
      const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await handle.sync(); } finally { await handle.close(); }
    }
  }
  requireEvidence((await databaseFiles(path)).checksum === expected, 'Private backup SHA-256 does not match the approved D1 snapshot');
}
