import { appendFile, lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const privateDir = dirname(fileURLToPath(import.meta.url));
const trace = join(privateDir, 'trace');
await appendFile(trace, 'import\n');

export async function openStandingBinding({ record, assertCurrent }) {
  const { rootId, target, companies, policy, evidence } = record;
  const { count, override } = JSON.parse(await readFile(join(privateDir, 'scenario.json'), 'utf8'));
  if (!(await lstat(join(privateDir, 'standing.lock'))).isDirectory()) throw Error();
  if (override) return { databaseId: record.databaseId, ...evidence, ...override, async close() {} };
  const workspace = join(privateDir, 'repo');
  const { openFreshRoutedDatabase, openLocalDatabase } = await import(pathToFileURL(join(workspace, 'src/external-e2e-database.ts')));
  const directory = join(privateDir, 'db');
  const fresh = !(await lstat(join(privateDir, 'opened')).catch(() => null));
  const allocation = await (fresh ? openFreshRoutedDatabase(directory) : openLocalDatabase(directory, true));
  await appendFile(join(privateDir, 'opened'), '');
  const folder = (id, name, parent) => ({ id, name, parentReference: { id: parent, driveId: target.drive }, eTag: 'tag', folder: {} });
  const root = folder(rootId, 'promosie-artikels', 'drive-root');
  const items = [root];
  for (const [index, company] of companies.entries()) {
    items.push(folder(company.companyId, company.company, rootId), folder(company.rawParentId, '00-raw-unedited', company.companyId));
    for (let job = 0; job < count[index]; job++) {
      const id = company.company + '-job-' + job;
      items.push(folder(id, 'job-' + job, company.rawParentId),
        { ...folder(id + '-file', 'article.txt', id), folder: undefined, file: {}, size: 1 });
    }
  }
  return {
    ...evidence, databaseId: record.databaseId, db: allocation.db, close: () => allocation.close(),
    async verifyStaging() { await appendFile(trace, 'orchestrate\n'); },
    discoveryGraph: { tenant: target.tenant, async request(url) {
      await assertCurrent();
      const path = new URL(url).pathname;
      if (path.endsWith('/drive')) return Response.json({ id: target.drive });
      if (path.includes('/root:')) return Response.json(root);
      const [id, children] = path.split('/items/')[1].split('/');
      return Response.json(children ? { value: items.filter(item => item.parentReference.id === id) } : items.find(item => item.id === id));
    } },
    readTaxonomy: { async read(request) {
      await assertCurrent();
      return { site: policy.site, readId: request.readId, observedAt: request.startedAt, readAuthority: 'fixture',
        terms: [
          { termId: 82002, slug: 'sponsor-fixture-feature', taxonomy: 'category', parentId: 82001 },
          { termId: 82001, slug: 'sponsor-fixture-group', taxonomy: 'category', parentId: 0 },
        ] };
    } },
    async authorizeTaxonomyRead() { return true; },
    async readCandidate(candidate, scope, assertIntake) {
      await assertIntake();
      await appendFile(trace, 'candidate\n');
      return { observed: { submission: { article: { name: 'article.txt' }, media: [] },
        location: { ready: { parent: scope.readyParentId }, archive: { id: scope.archiveParentId, parent: scope.companyId } } },
      setup: { destination: {} }, namespace: {} };
    },
  };
}
