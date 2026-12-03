import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createFolderEditorialPreparation, legacyMachineEditorialValidationRevision, historicalExtractiveValidationRevision,
  type FolderEditorialDependencies, type FolderEditorialProposal } from '../src/folder-editorial';
import { canonicalJson, sha256 } from '../src/routing/canonical';
import { rawImage } from '../src/synthetic-e2e-fixture';

const encoder = new TextEncoder();
const article = 'We repair bicycles. “Bring your bike,” says Mia. The workshop costs R250.';
const destination = 'https://example.org/workshop';
const now = Date.parse('2026-12-01T10:00:00Z');
const evidencePath = new URL('./fixtures/vaw-59-v4-evidence.json', import.meta.url);

async function fixture(run: (f: ReturnType<typeof setup>) => Promise<void>, articleText = article) {
  const directory = await mkdtemp(join(tmpdir(), 'mg67-03-'));
  try { await run(setup(directory, articleText)); } finally { await rm(directory, { recursive: true, force: true }); }
}

function setup(directory: string, articleText: string) {
  const drive = 'drive';
  const folder = (id: string, name: string, parent: string) =>
    ({ id, name, eTag: 'folder-v1', folder: {}, parentReference: { id: parent, driveId: drive } });
  const root = folder('root', 'promosie-artikels', 'base');
  const company = folder('company', 'sponsor', root.id);
  const lane = folder('raw', '00-raw-unedited', company.id);
  const jobFolder = folder('job', 'repair-workshop', lane.id);
  const files = [
    { id: 'source', name: 'Article.txt', bytes: encoder.encode(articleText), eTag: 'source-v1' },
    { id: 'photo', name: 'Photo.png', bytes: Uint8Array.from(rawImage), eTag: 'photo-v1' },
  ];
  const graph = vi.fn<typeof fetch>(async input => {
    const path = new URL(String(input)).pathname;
    const part = path.split('/').at(-1);
    const listed = files.map(file => ({ id: file.id, name: file.name, size: file.bytes.length,
      eTag: file.eTag, file: {}, parentReference: { id: jobFolder.id, driveId: drive } }));
    const children: Record<string, unknown[]> = { root: [company], company: [lane], raw: [jobFolder], job: listed };
    if (path.endsWith('/sites/site/drive')) return Response.json({ id: drive });
    if (path.includes('/root:')) return Response.json(root);
    if (part === 'children') return Response.json({ value: children[path.split('/').at(-2)!] });
    if (part === 'content') return new Response(files.find(file => file.id === path.split('/').at(-2))!.bytes);
    const found = [root, company, lane, jobFolder].find(item => item.id === part);
    if (found) return Response.json(found);
    throw new Error('Unexpected fixture read');
  });
  const propose = vi.fn<FolderEditorialDependencies['propose']>();
  const deps: FolderEditorialDependencies = {
    directory,
    discover: { target: { tenant: 'tenant', site: 'site', drive }, rootId: root.id,
      companies: [{ company: 'sponsor', companyId: company.id, rawParentId: lane.id }], graph: { tenant: 'tenant', request: graph } },
    assertCurrent: async () => {}, downloadOrigins: [], download: async () => { throw new Error('Unexpected transfer'); },
    authority: async () => ({ language: 'en', houseStyle: 'Clear prose', configurationRevision: 'profile-v1', destination,
      campaign: { status: 'verified', facts: [], protectedLiterals: articleText === article ? ['Mia', 'R250'] : [] } }),
    propose, authorizeReview: async () => true,
  };
  const open = (mode?: FolderEditorialDependencies['mode']) => createFolderEditorialPreparation({ ...deps, mode });
  const discover = async () => (await open().discover()).candidates[0];
  return { deps, files, graph, propose, open, discover, directory };
}


// These are the exact journal bytes produced offline by the machine preparer
// on certified base 24a2d42, using the synthetic article and fixed clock above.
it.each(['accepted', 'held'] as const)('replays %s historical machine v2 evidence without inference', state =>
  fixture(async ({ open, discover, propose, directory }) => {
    const bytes = await readFile(new URL('./fixtures/vaw-60-legacy-' + state + '.json', import.meta.url), 'utf8');
    const persisted = JSON.parse(bytes) as Record<string, string>;
    for (const [name, bytes] of Object.entries(persisted))
      await writeFile(join(directory, name), bytes, { mode: 0o600 });
    const record = JSON.parse(Object.entries(persisted).find(([name]) => name.endsWith('.editorialProposal.json'))![1]);
    const historical = open(legacyMachineEditorialValidationRevision);
    const job = await discover();
    expect(await historical.prepare(job, { now })).toEqual(record);
    if (state === 'accepted') {
      const proposal = record as FolderEditorialProposal;
      expect(proposal.report.response.version).toBe(2);
      expect(proposal.binding.revision).toBe('59bfb2f57511d6928ac80f7f52c8266205f7a6a085008fe6aa0d48627b66a10e');
      expect(proposal.binding.candidateHash).toBe(await sha256(canonicalJson(proposal.candidate)));
      expect(proposal.binding.reportHash).toBe(await sha256(canonicalJson(proposal.report)));
      expect(await historical.loadMachineDraft(job, proposal.binding, now)).toEqual(proposal);
    } else {
      expect(record).toEqual({ state: 'held', code: 'unsupported_protected_claim' });
      expect(await historical.prepare(job, { now })).toEqual(record);
    }
    expect(propose).not.toHaveBeenCalled();
    expect((await readdir(directory)).sort()).toEqual(Object.keys(persisted).sort());
    for (const [name, bytes] of Object.entries(persisted))
      expect(await readFile(join(directory, name), 'utf8')).toBe(bytes);
  }));

it('refuses new inference with the historical machine protocol', () =>
  fixture(async ({ open, discover, propose, directory }) => {
    const historical = open(legacyMachineEditorialValidationRevision);
    expect(await historical.prepare(await discover(), { now }))
      .toEqual({ state: 'held', code: 'legacy_machine_protocol_read_only' });
    expect(propose).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  }));

// Captured on 7cb049b using the exact sanitized v4 source and response. The
// second case changes only section coverage/citations to exercise its next hold.
it.each(['invalid_paragraph_coverage', 'unsupported_metadata_span'] as const)(
  'replays the baseline v4 hold (%s) without inference', async code => {
    const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    await fixture(async ({ open, discover, propose, directory }) => {
      const journal = evidence.journals[code] as Record<string, string>;
      for (const [name, bytes] of Object.entries(journal))
        await writeFile(join(directory, name), bytes, { mode: 0o600 });
      const machine = open(historicalExtractiveValidationRevision);
      const job = await discover();
      expect(await machine.prepare(job, { now })).toEqual({ state: 'held', code });
      expect(propose).not.toHaveBeenCalled();
      expect((await readdir(directory)).sort()).toEqual(Object.keys(journal).sort());
      for (const [name, bytes] of Object.entries(journal))
        expect(await readFile(join(directory, name), 'utf8')).toBe(bytes);
    }, evidence.source);
  });
