import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFreshRoutedDatabase, openLocalDatabase } from '../src/external-e2e-database';

const allocations: string[] = [];
afterEach(async () => { for (const path of allocations.splice(0)) await rm(path, { recursive: true, force: true }); });

it('initializes a fresh isolated D1 with the local journey schema and routing migrations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'article-watcher-routed-d1-'));
  allocations.push(directory);
  const { db, close } = await openFreshRoutedDatabase(directory);
  try {
    const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const names = new Set(tables.results.map(row => row.name));
    for (const name of ['local_article_journeys', 'routing_policy_versions', 'routing_policy_audit',
      'routing_active_policy', 'routing_job_owners', 'routing_job_pins', 'routing_job_replacements']) {
      expect(names.has(name), `missing ${name}`).toBe(true);
    }
    const triggers = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all<{ name: string }>();
    expect(triggers.results.map(row => row.name)).toContain('routing_pin_guard');
  } finally {
    await close();
  }
});

it('refuses to apply routed migrations to an existing allocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'article-watcher-existing-d1-'));
  allocations.push(directory);
  const sentinel = join(directory, 'existing-allocation');
  await writeFile(sentinel, 'preserve');
  await expect(openFreshRoutedDatabase(directory)).rejects.toThrow('FRESH_ROUTED_D1_DIRECTORY_REQUIRED');
  expect(await readFile(sentinel, 'utf8')).toBe('preserve');
});

it('keeps the historical fresh D1 initializer on migrations 0001–0003', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'article-watcher-legacy-d1-'));
  allocations.push(directory);
  const { db, close } = await openLocalDatabase(directory);
  try {
    const routed = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'routing_policy_versions'").first();
    expect(routed).toBeNull();
  } finally {
    await close();
  }
});
