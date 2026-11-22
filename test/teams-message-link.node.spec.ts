import { expect, it } from 'vitest';
import { isApprovedTeamsMessageLink } from '../src/teams-message-link';

const destination = {
  teamId: '00000000-0000-4000-8000-000000000011',
  channelId: '19:abcdef@thread.tacv2',
  tenantId: '00000000-0000-4000-8000-000000000022',
};
const { teamId, channelId, tenantId } = destination;
const encoded = encodeURIComponent(channelId);
const messageId = '1234567890123';
const link = (host = 'teams.microsoft.com', channel = encoded, query = 'groupId=' + teamId) =>
  'https://' + host + '/l/message/' + channel + '/' + messageId + '?' + query;

it.each(['teams.microsoft.com', 'teams.cloud.microsoft'])('accepts %s in either channel encoding', (host) => {
  for (const channel of [channelId, encoded, encoded.replace(/%[0-9A-F]{2}/g, part => part.toLowerCase())]) {
    expect(isApprovedTeamsMessageLink(link(host, channel), destination)).toBe(true);
  }
});

it('accepts the native copied link with the approved tenant and optional Teams fields', () => {
  const query = 'tenantId=' + tenantId + '&groupId=' + teamId + '&parentMessageId=' + messageId +
    '&teamName=Editorial%20Team&channelName=automated-workflow&createdTime=' + messageId;
  expect(isApprovedTeamsMessageLink(link('teams.cloud.microsoft', channelId, query), destination)).toBe(true);
  expect(isApprovedTeamsMessageLink(link('TEAMS.CLOUD.MICROSOFT', channelId, query), destination)).toBe(true);
});

it.each([
  ['wrong team', link(undefined, encoded, 'groupId=' + tenantId)],
  ['wrong channel', link(undefined, channelId + '-other')],
  ['wrong tenant', link(undefined, encoded, 'groupId=' + teamId + '&tenantId=' + teamId)],
  ['empty tenant', link(undefined, encoded, 'groupId=' + teamId + '&tenantId=')],
  ['missing group', link(undefined, encoded, 'tenantId=' + tenantId)],
  ['empty group', link(undefined, encoded, 'groupId=')],
  ['duplicate group', link() + '&groupId=' + teamId],
  ['encoded duplicate group name', link() + '&%67roupId=' + tenantId],
  ['duplicate tenant', link() + '&tenantId=' + tenantId + '&tenantId=' + tenantId],
  ['other host', link('example.org')],
  ['suffix spoof', link('teams.cloud.microsoft.example.org')],
  ['subdomain spoof', link('chat.teams.microsoft.com')],
  ['insecure scheme', link().replace('https:', 'http:')],
  ['credentials', link('user:pass@teams.microsoft.com')],
  ['empty userinfo', link('@teams.microsoft.com')],
  ['unusual port', link('teams.microsoft.com:444')],
  ['fragment', link() + '#message'],
  ['empty fragment', link() + '#'],
  ['wrong path', link().replace('/l/message/', '/l/chat/')],
  ['normalizable extra path', link().replace('/l/message/', '/l/ignored/../message/')],
  ['normalizable encoded path', link().replace('/l/message/', '/l/ignored/%2e%2e/message/')],
  ['extra segment', link().replace('?', '/extra?')],
  ['encoded slash', link(undefined, encoded + '%2fother')],
  ['double encoding', link(undefined, encodeURIComponent(encoded))],
  ['malformed channel escape', link(undefined, channelId + '%XZ')],
  ['invalid UTF-8 escape', link(undefined, channelId + '%FF')],
  ['malformed query escape', link() + '&teamName=%'],
  ['nonnumeric message', link().replace(messageId, 'latest')],
  ['no message ID', link().replace(messageId, '')],
  ['embedded tab', link().replace('teams', 'te\tams')],
  ['relative URL', '/l/message/' + encoded + '/' + messageId + '?groupId=' + teamId],
])('rejects %s', (_case, value) => {
  expect(isApprovedTeamsMessageLink(value, destination)).toBe(false);
});
