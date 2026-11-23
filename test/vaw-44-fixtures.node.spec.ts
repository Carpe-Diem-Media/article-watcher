import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EditorialPreparation } from '../src/editorial-preparation';
import { parseAdvertorial } from '../src/article-content';
import { preparedArticleKey } from '../src/article-pipeline';

const root = new URL('./fixtures/vaw-44/', import.meta.url);
const inventory = JSON.parse(readFileSync(new URL('inventory.json', root), 'utf8')) as {
  company: string; job: string; files: { name: string; size: number; sha256: string }[];
}[];

describe('VAW-44 synthetic TXT fixtures', () => {
  it('prepares both distinct originals with their explicitly selected JPEGs', () => {
    const keys = new Set<string>();
    const hashes = new Set<string>();
    for (const [index, entry] of inventory.entries()) {
      const n = index + 1;
      expect(entry.company).toBe(`company-${n}`);
      expect(entry.job).toBe(`e2e-20261123-company-${n}`);
      const files = entry.files.map(file => {
        const bytes = Uint8Array.from(readFileSync(new URL(`${entry.company}/${file.name}`, root)));
        expect(bytes.length).toBe(file.size);
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
        hashes.add(file.sha256);
        return { id: `${entry.company}:${file.name}`, name: file.name, bytes };
      });
      const article = files.find(file => file.name === `article-${n}.txt`)!;
      const image = files.find(file => file.name === `image-${n}.jpg`)!;
      expect([...image.bytes.subarray(0, 3)]).toEqual([255, 216, 255]);
      const preparation = new EditorialPreparation([entry.company]);
      preparation.receive({ companyId: entry.company, jobId: entry.job, article,
        media: [image], featured: { sourceId: image.id } });
      const result = preparation.prepare(entry.job, Date.parse('2026-11-23T12:00:00Z'));
      expect(result.status).toBe('ready');
      if (result.status !== 'ready') throw new Error(JSON.stringify(result));
      expect(result.canonical.name).toBe(`${entry.job}.txt`);
      expect(result.canonical.featured?.name).toBe(`${entry.job}.featured.jpg`);
      expect(result.original.article).toEqual(article);
      expect(result.original.media).toEqual([image]);
      expect(parseAdvertorial(result.canonical.text).promotion).toMatchObject({
        kind: 'structured', value: { url: `https://example.com/company-${n}` },
      });
      keys.add(preparedArticleKey(entry.company, entry.job));
    }
    expect(keys.size).toBe(2);
    expect(hashes.size).toBe(4);
  });
});
