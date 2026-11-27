import { createHash } from 'node:crypto';

const graph = 'https://graph.microsoft.com';
const sha = value => createHash('sha256').update(value).digest('hex');
const enc = encodeURIComponent;
const deny = () => { throw Error('VAW39_PROVIDER_SCOPE_DENIED'); };
function parseBody(body) {
  try { return JSON.parse(String(body)); } catch { deny(); }
}

/** Credentials are read only when an admitted transport actually runs. */
export function routedProviders({ appAccessToken, connection, env, request = fetch, assertCurrent, readJsonBounded, recoveryOnly = false }) {
  const { site, tenant, drive, endpoint, team, channel, webhookSha256, appId } = connection;
  const drivePath = '/v1.0/drives/' + enc(drive);
  const itemPath = id => drivePath + '/items/' + enc(id);
  const channelPath = '/v1.0/teams/' + enc(team) + '/channels/' + enc(channel);
  const origin = new URL(endpoint).origin;
  if (endpoint !== 'https://localhost:10443/wp-json/mcp/novamira') deny();
  function appToken() {
    try {
      const claims = JSON.parse(Buffer.from(appAccessToken.split('.')[1], 'base64url'));
      if (claims.tid !== tenant || (claims.appid ?? claims.azp) !== appId || claims.exp * 1000 <= Date.now() ||
          !['https://graph.microsoft.com', '00000003-0000-0000-c000-000000000000'].includes(claims.aud) ||
          !claims.roles?.includes('Sites.Selected')) deny();
    } catch { deny(); }
    return appAccessToken;
  }
  function teamsToken() {
    const value = env.ARTICLE_WATCHER_TEAMS_READ_TOKEN;
    try {
      const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url'));
      if (claims.tid !== tenant || claims.exp * 1000 <= Date.now() ||
          !['https://graph.microsoft.com', '00000003-0000-0000-c000-000000000000'].includes(claims.aud) ||
          !claims.scp?.split(' ').includes('ChannelMessage.Read.All')) deny();
    } catch { deny(); }
    return value;
  }
  const withAuth = (init, authorization, redirect = 'error') => {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', authorization);
    return { ...init, headers, redirect };
  };
  const wp = async (url, init, read = true) => {
    if (url !== endpoint || init?.method !== 'POST' || init.redirect === 'follow' || !env.ARTICLE_WATCHER_STAGING_WP_AUTH) deny();
    if (read) await assertCurrent();
    return request(url, withAuth(init, env.ARTICLE_WATCHER_STAGING_WP_AUTH));
  };
  function workflow() {
    if (recoveryOnly) deny();
    const url = env.TEAMS_WEBHOOK_URL;
    if (!url || sha(url) !== webhookSha256 || new URL(url).protocol !== 'https:') deny();
    return url;
  }
  function files(setup, namespace, mode) {
    const allowedOrigins = [...namespace.downloadOrigins];
    if (!allowedOrigins.length || allowedOrigins.some(value => {
      const u = new URL(value);
      return u.origin !== value || u.protocol !== 'https:' || u.port ||
        !(/^[a-z0-9.-]+\.sharepoint\.com$/i.test(u.hostname) || /^[a-z0-9-]+\.up\.1drv\.com$/i.test(u.hostname));
    })) deny();
    const offers = new Map();
    const known = new Set([namespace.rootId, namespace.companyId, ...Object.values(namespace.lanes),
      setup.raw.id, setup.ready.id, ...setup.originals.map(x => x.id)]);
    const artifactNames = new Set(['READY', 'manifest.json', 'preparation.json', setup.job + '.txt',
      ...['jpg','jpeg','png','webp'].map(ext => setup.job + '.featured.' + ext)]);
    async function transfer(url, init = {}) {
      const parsed = new URL(url);
      const method = init.method ?? 'GET';
      if (parsed.username || parsed.password || parsed.hash || !allowedOrigins.includes(parsed.origin) ||
          offers.get(parsed.href) !== method || !['GET', 'PUT'].includes(method)) deny();
      offers.delete(parsed.href);
      if (method === 'GET') await assertCurrent();
      const headers = new Headers(init.headers);
      if (headers.has('Authorization') || headers.has('Cookie')) deny();
      return request(parsed.href, { ...init, headers, redirect:'error' });
    }
    function remember(url, method) {
      const u = new URL(url);
      if (u.username || u.password || u.hash || !allowedOrigins.includes(u.origin) || offers.size >= 128) deny();
      offers.set(u.href, method);
    }
    async function graphRequest(url, init = {}) {
      const u = new URL(url);
      const verb = init.method ?? 'GET';
      if (u.origin !== graph || u.username || u.password || u.hash) deny();
      const route = u.pathname;
      const prefix = drivePath + '/items/';
      const target = route.startsWith(prefix)
        ? route.slice(prefix.length).match(/^([^/:]+)(\/children|\/content|:\/([^/]+)(:\/createUploadSession)?)?$/) : null;
      const id = target && decodeURIComponent(target[1]);
      const suffix = target?.[2] ?? '';
      const name = target?.[3] && decodeURIComponent(target[3]);
      const fixed = route === '/v1.0/sites/' + enc(site) + '/drive' ||
        route === drivePath + '/root:/automated-workflow/promosie-artikels';
      if (verb === 'GET') {
        if (!fixed && (!id || !known.has(id) || (name && (id !== setup.ready.id || !artifactNames.has(name) || target[4])))) deny();
      } else if (verb === 'POST') {
        if (mode !== 'prepare' || u.search || id !== setup.ready.id || !artifactNames.has(name) || !target[4] ||
            parseBody(init.body)?.item?.['@microsoft.graph.conflictBehavior'] !== 'fail') deny();
      } else if (verb === 'PATCH') {
        if (mode !== 'dispatch' || u.search || suffix || id !== setup.ready.id ||
            !new Headers(init.headers).get('If-Match')) deny();
        const body = parseBody(init.body);
        if (!body || Object.keys(body).length !== 1 || body.parentReference?.id !== setup.destination.archiveParent) deny();
      } else deny();
      if (verb === 'GET') await assertCurrent();
      const accessToken = appToken();
      const response = await request(url, withAuth(init, 'Bearer ' + accessToken,
        verb === 'GET' && suffix === '/content' ? 'manual' : 'error'));
      if (verb === 'GET' && suffix === '/content' && response.status === 302) remember(response.headers.get('Location'), 'GET');
      if (verb === 'POST' && response.ok) remember((await readJsonBounded(response.clone())).uploadUrl, 'PUT');
      if (verb === 'GET' && suffix === '/children' && response.ok) {
        const body = await readJsonBounded(response.clone());
        // Only learn file IDs under the exact job folders. Discovered IDs never gain write authority.
        if ([setup.raw.id, setup.ready.id].includes(id)) {
          for (const child of body.value ?? []) {
            if (child.file && !child.folder && child.parentReference?.id === id &&
                child.parentReference?.driveId === drive && typeof child.id === 'string') known.add(child.id);
          }
        }
      }
      if (verb === 'GET' && name && response.ok) {
        const item = await readJsonBounded(response.clone());
        if (item.file && item.name === name && item.parentReference?.id === id &&
            item.parentReference?.driveId === drive && typeof item.id === 'string') known.add(item.id);
      }
      return response;
    }
    return { graph: graphRequest, transferOrigins: allowedOrigins, transfer };
  }
  return {
    files,
    wordpress: { request: wp },
    wordpressTeams: {
      async request(url, init) {
        if (url === endpoint) return wp(url, init, false);
        const u = new URL(url);
        if (u.origin === graph && !u.username && !u.password && !u.hash &&
            (init.method ?? 'GET') === 'GET' &&
            [channelPath, channelPath + '/messages'].includes(u.pathname)) {
          await assertCurrent();
          return request(url, withAuth(init, 'Bearer ' + teamsToken()));
        }
        if (u.origin === origin || init.method !== 'POST' || url !== workflow()) deny();
        const headers = new Headers(init.headers);
        if (headers.has('Authorization') || headers.has('Cookie')) deny();
        return request(url, { ...init, headers, redirect:'error' });
      },
      async resolveWorkflowWebhook(reference, target) {
        if (reference !== connection.workflowReference || target.tenantId !== tenant ||
            target.teamId !== team || target.channelId !== channel) deny();
        await assertCurrent();
        return { url: workflow(), ...target };
      },
    },
  };
}
