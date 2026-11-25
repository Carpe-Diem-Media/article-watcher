import { describe, expect, it } from 'vitest';
import { automaticPilotDecision, assertAutomaticPilotPair } from '../src/automatic-staging-pilot';
import { sharePoint, teamsChannel } from '../src/external-e2e-adapters';
import type { ReadySetup } from '../src/trusted-ready';

function pair() {
  return [1, 2].map(n => ({
    company: 'company-' + n, job: 'e2e-20261123-company-' + n, databaseId: 'pilot',
    sourceSha: 'a'.repeat(40), decision: 'automatic-staging-pilot-v1', editor: 'article-watcher-staging-auto',
    operator: 'JC Schoeman',
    evaluatedAt: 1234,
    raw: { id: 'raw-' + n, parent: 'raw-parent-' + n },
    ready: { id: 'ready-' + n, parent: 'ready-parent-' + n },
    originals: [{ id: 'article-' + n }, { id: 'image-' + n }],
    destination: {
      tenant: 'tenant', site: sharePoint.site, drive: sharePoint.drive, archiveParent: 'archive-parent-' + n,
      wpOrigin: 'https://localhost:10443', wpEndpoint: 'https://localhost:10443/wp-json/mcp/novamira',
      category: 714 + n, databaseFingerprint: 'b'.repeat(64), uploadsFingerprint: 'c'.repeat(64),
      team: teamsChannel.teamId, channel: teamsChannel.channelId, mode: 'workflows-webhook',
    },
  })) as ReadySetup[];
}

describe('automatic staging pilot admission', () => {
  it('allows the exact ordered pair and rejects changed targets and shared Graph identities', () => {
    expect(() => assertAutomaticPilotPair(pair(), 'pilot')).not.toThrow();
    const wrong = pair();
    wrong[1].destination.wpEndpoint = 'https://production.example/wp-json/mcp/novamira';
    expect(() => assertAutomaticPilotPair(wrong, 'pilot')).toThrow();
    const shared = pair();
    shared[1].ready.id = shared[0].ready.id;
    expect(() => assertAutomaticPilotPair(shared, 'pilot')).toThrow();
  });

  it('records an automatic decision only for a byte-matching candidate', () => {
    const setup = pair()[0];
    const digest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const candidate = { article: '', report: '', binding: {
      companyId: setup.company, jobId: setup.job, revision: setup.editorialRevision,
      attempt: 1, candidateHash: digest, reportHash: digest,
    } };
    expect(automaticPilotDecision(setup, candidate)).toMatchObject({
      actor: 'article-watcher-staging-auto', action: 'approve', binding: candidate.binding,
    });
    expect(() => automaticPilotDecision(setup, { ...candidate, article: 'changed' })).toThrow();
  });
});
