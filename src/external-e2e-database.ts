import { URL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const localDatabaseId = 'local-e2e';
// Persistence path for this binding in the pinned Miniflare version. Admission checks it before opening D1.
export const localDatabaseObject = ['d1', 'miniflare-D1DatabaseObject',
  '72a1933207364f3aa7e313641673a6c2f57558a16dd8da7e5ea525540a6f5807.sqlite'] as const;

export async function openLocalDatabase(directory: string, existingOnly = false) {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response(null, { status: 404 }); } }',
    compatibilityDate: '2026-11-18',
    d1Databases: { watcher_state: localDatabaseId },
    resourcePersistencePath: directory,
  }));
  try {
    const db = await runtime.getD1Database('watcher_state') as unknown as D1Database;
    const initialized = await db.prepare("SELECT name FROM sqlite_master WHERE name = 'external_run' AND type = 'table'").first();
    if (!initialized) {
      if (existingOnly) throw new Error('Existing private D1 checkpoint required');
      const paths = ['../migrations/0001_article_claims.sql', '../migrations/0002_article_pipeline.sql',
        '../migrations/0003_article_promotion.sql', '../test/fixtures/e2e/local-schema.sql'];
      const migrations = await Promise.all(paths.map(path => readFile(new URL(path, import.meta.url), 'utf8')));
      const statements = migrations.flatMap(sql => sql.replace(/^--.*$/gm, '').trim()
        .split(/;\s*(?=(?:CREATE|ALTER|$))/).filter(Boolean));
      await db.batch([
        db.prepare('CREATE TABLE processed_files (file_id TEXT PRIMARY KEY, etag TEXT, status TEXT, wp_post_id INTEGER, processed_at TEXT)'),
        ...statements.map(statement => db.prepare(statement)),
        db.prepare('CREATE TABLE external_run (id INTEGER PRIMARY KEY CHECK (id = 1), binding TEXT NOT NULL, ready_id TEXT, message_url TEXT)'),
        db.prepare('CREATE TABLE external_created_company_folders (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL)'),
      ]);
    }
    if (!existingOnly) await db.prepare(`CREATE TABLE IF NOT EXISTS external_originals (
      job_key TEXT PRIMARY KEY, folder_id TEXT NOT NULL, files TEXT NOT NULL
    )`).run();
    return { db, close: () => runtime.dispose() };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
