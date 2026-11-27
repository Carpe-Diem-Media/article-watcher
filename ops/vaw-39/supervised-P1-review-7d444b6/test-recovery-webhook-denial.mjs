import assert from 'node:assert/strict';
import { test } from 'node:test';
import { routedProviders } from './routed-providers.mjs';

test('recovery cannot resolve or POST to a workflow webhook', async () => {
  let calls = 0;
  let webhookReads = 0;
  const connection = {
    tenant: 'tenant', team: 'team', channel: 'channel', workflowReference: 'reference',
    endpoint: 'https://localhost:10443/wp-json/mcp/novamira',
  };
  const env = { get TEAMS_WEBHOOK_URL() { webhookReads++; throw new Error('webhook credential accessed'); } };
  const { wordpressTeams } = routedProviders({
    connection, env, recoveryOnly: true, assertCurrent: async () => {},
    request: async () => { calls++; throw new Error('transport invoked'); },
  });
  await assert.rejects(wordpressTeams.resolveWorkflowWebhook('reference', {
    tenantId: 'tenant', teamId: 'team', channelId: 'channel',
  }), /VAW39_/);
  await assert.rejects(wordpressTeams.request('https://example.invalid/workflow', { method: 'POST' }), /VAW39_/);
  assert.equal(webhookReads, 0);
  assert.equal(calls, 0);
});

test('production recovery binding denies a Teams effect before credential or provider access', async () => {
  const { openSupervisedBinding } = await import('./supervised-binding.mjs');
  const { fileURLToPath } = await import('node:url');
  const applicationRoot = fileURLToPath(new URL('../../../projects/current/article-watcher', new URL('./supervised-binding.mjs', import.meta.url)));
  const credentials = new Proxy({}, {
    get() { assert.fail('provider credentials were accessed before authority denial'); },
  });
  for (const recoveryEffects of [undefined, ['teams'], ['promotion', 'teams', 'archive']]) {
    await assert.rejects(openSupervisedBinding({ tools: { applicationRoot }, credentials, recoveryEffects }),
      /RECOVERY_GRAPH_SEND_AUTHORITY_REQUIRED/);
  }
});
