/** Scan diagnostics without calling SharePoint, WordPress, Workers AI or Cloudflare. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processDeltaChanges, type Env } from '../src/index';

const CLIENT_FOLDER_ID = 'test-client-folder';
const okJson = (value: unknown): Response => Response.json(value);

function testEnv(processedEtag: string | null = null): Env {
  return {
    MS_TENANT_ID: 'offline-test',
    MS_CLIENT_ID: 'offline-client',
    MS_CLIENT_SECRET: 'not-a-secret',
    DRIVE_ID: 'test-drive',
    watcher_state: {
      prepare(sql: string) {
        return {
          bind() { return this; },
          async first() {
            if (sql.includes('FROM clients')) return { company_slug: 'csn', company_name: 'CSN', default_category_id: 673 };
            if (sql.includes('FROM processed_files')) return processedEtag === null ? null : { etag: processedEtag };
            if (sql.includes('FROM article_jobs')) return null;
            throw new Error(`Unexpected D1 query: ${sql}`);
          },
          async all() { if (sql.includes('FROM article_jobs')) return { results: [] }; throw new Error(`Unexpected D1 all: ${sql}`); },
        };
      },
    } as unknown as D1Database,
  } as unknown as Env;
}

function mockGraphReadyFolder(items: unknown[], readyStatus = 200): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('login.microsoftonline.com')) return okJson({ access_token: 'fake' });
    if (url.includes('/items/01LCOY4GWJN6DHJ2ZZWJG32E6AOSE2LG2B/children')) {
      return okJson({ value: [{ id: CLIENT_FOLDER_ID, name: 'CSN', folder: {} }] });
    }
    if (url.includes(`items/${CLIENT_FOLDER_ID}:/02-drafts-created`)) return okJson({id:'arch',name:'02-drafts-created',folder:{}});
    if (url.includes(`items/${CLIENT_FOLDER_ID}:/01-ready-for-wp`)) return okJson({id:'ready',name:'01-ready-for-wp',folder:{}});
    if (url.includes('items/ready/children')) {
      return readyStatus === 200 ? okJson({ value: items }) : new Response('not found', { status: readyStatus });
    }
    if (url.includes(`items/${CLIENT_FOLDER_ID}/children`)) return okJson({ value: [] });
    throw new Error(`Unexpected outbound request: ${url}`);
  }));
}

afterEach(() => vi.unstubAllGlobals());

describe('Structured scan outcomes', () => {
  it('reports an already-processed file as an idle successful scan, not as a processed result', async () => {
    mockGraphReadyFolder([{ id: 'file-a', name: 'article.rtf', file: {}, eTag: 'etag-a', createdDateTime: '2026-11-20T11:00:00Z' }]);
    const summary = await processDeltaChanges(testEnv('etag-a'), { companySlug: 'csn', createdAfterUtc: '2026-11-20T10:00:00Z' });
    expect(summary).toMatchObject({ ok: true, status: 'completed_no_changes', discoveredCount: 1, attemptedCount: 0, processedCount: 0, skippedCount: 1, failedCount: 0, skipReasons: { already_processed: 1 }, results: [] });
  });

  it('reports unsupported legacy .doc and .pdf separately from a pre-activation .rtf', async () => {
    mockGraphReadyFolder([
      { id: 'a', name: 'legacy.doc', file: {}, eTag: 'ea', createdDateTime: '2026-11-20T12:00:00Z' },
      { id: 'b', name: 'scanned.pdf', file: {}, eTag: 'eb', createdDateTime: '2026-11-20T12:00:00Z' },
      { id: 'c', name: 'old.rtf', file: {}, eTag: 'ec', createdDateTime: '2026-11-19T12:00:00Z' },
    ]);
    const summary = await processDeltaChanges(testEnv(), { companySlug: 'csn', createdAfterUtc: '2026-11-20T10:00:00Z' });
    expect(summary).toMatchObject({ ok: true, status: 'completed_no_changes', discoveredCount: 3, skippedCount: 3, skipReasons: { non_article_asset: 2, pre_activation: 1 } });
  });

  it('fails the scan if SharePoint ready-folder lookup returns 404', async () => {
    mockGraphReadyFolder([], 404);
    const summary = await processDeltaChanges(testEnv(), { companySlug: 'csn' });
    expect(summary).toMatchObject({ ok: false, status: 'failed', failedCount: 1, processedCount: 0 });
    expect(String(summary.results[0].error)).toContain('404');
  });

  it('fails the scan if the configured client folder is missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('login.microsoftonline.com')) return okJson({ access_token: 'fake' });
      if (url.includes('/children')) return okJson({ value: [] });
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const summary = await processDeltaChanges(testEnv(), { companySlug: 'csn' });
    expect(summary).toMatchObject({ ok: false, status: 'failed', failedCount: 1 });
    expect(String(summary.results[0].error)).toContain('client folder not found');
  });
});
