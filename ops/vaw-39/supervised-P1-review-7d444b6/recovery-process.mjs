/** Provider credentials are not child-process configuration. */
export const teamsKey = 'ARTICLE_WATCHER_TEAMS_READ_TOKEN';
const select = (env, keys) => Object.fromEntries(keys.filter(key => typeof env[key] === 'string' && env[key])
  .map(key => [key, env[key]]));
export const listenerEnvironment = env => select(env, ['PATH']);
export const wranglerEnvironment = env => ({ ...select(env, [
  'PATH', 'HOME', 'XDG_CONFIG_HOME', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID',
]), WRANGLER_SEND_METRICS: 'false', WRANGLER_SEND_ERROR_REPORTS: 'false' });
export const startupEnvironment = (env, caPath) => ({
  ...select(env, ['PATH', 'HOME', 'XDG_CONFIG_HOME']),
  NODE_EXTRA_CA_CERTS: caPath,
});
export async function withCredentials(parsed, token, caPath, work) {
  const credentials = {
    ...select(parsed, ['MS_CLIENT_ID', 'MS_TENANT_ID', 'MS_CLIENT_SECRET', 'ARTICLE_WATCHER_STAGING_WP_AUTH', 'TEAMS_WEBHOOK_URL']),
    [teamsKey]: token, NODE_EXTRA_CA_CERTS: caPath,
  };
  try { return await work(credentials); }
  finally { for (const key of Object.keys(credentials)) delete credentials[key]; }
}
