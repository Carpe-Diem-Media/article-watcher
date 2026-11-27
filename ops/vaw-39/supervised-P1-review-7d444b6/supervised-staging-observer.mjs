import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listenerEnvironment, wranglerEnvironment } from './recovery-process.mjs';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export async function observeStaging({ site, setups, wordpress, assertCurrent, toolEnvironment = process.env, tools }) {
  await assertCurrent();
  // Reuse the deployed scanner's own explicit disable flag and fail closed.
  await tools.verify();
  const result = await exec(tools.node, [tools.wrangler, 'd1', 'execute', 'watcher_state', '--remote', '--config', fileURLToPath(new URL('wrangler.jsonc', pathToFileURL(tools.applicationRoot + '/'))),
    '--json', '--command',
    "SELECT key, value FROM sync_state WHERE key = 'auto_scan_enabled'"],
  { cwd: tools.applicationRoot, env: wranglerEnvironment(toolEnvironment), timeout: 15_000, maxBuffer: 64 * 1024 }).catch(() => {
    throw new Error('VAW39_SUPERVISED_SCANNER_READ_UNAVAILABLE');
  });
  const scanner = JSON.parse(result.stdout);
  const observed = Array.isArray(scanner) ? scanner.flatMap(group => group.success ? group.results : []) : [];
  if (observed.length !== 1 || observed[0].key !== 'auto_scan_enabled' || observed[0].value !== '0')
    throw new Error('VAW39_SUPERVISED_SCANNER_EXCLUSION_UNVERIFIED');
  const listener = await exec('/usr/bin/ss', ['-H', '-ltn', 'sport', '=', ':' + new URL(site.origin).port],
    { env: listenerEnvironment(process.env), timeout: 5_000, maxBuffer: 16 * 1024 });
  const addresses = listener.stdout.trim().split('\n').filter(Boolean).map(row => row.trim().split(/\s+/)[3]);
  const port = new URL(site.origin).port;
  if (!addresses.length || !addresses.every(address => [`127.0.0.1:${port}`, `[::1]:${port}`].includes(address)))
    throw new Error('VAW39_SUPERVISED_LISTENER_NOT_ISOLATED');
  const { readStaging } = await import(new URL('src/external-e2e-wordpress.ts', pathToFileURL(tools.applicationRoot + '/')));
  const resultWp = await readStaging({
    wp_site_url: site.origin, novamira_mcp_url: site.endpoint,
    default_category_id: setups[0].destination.category, wp_auth_header: '', request_redirect: 'error',
  }, `
    $ipv4 = @file('/proc/self/net/route', FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    $ipv6 = @file('/proc/self/net/ipv6_route', FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    $uploads = wp_get_upload_dir();
    return [
      'database' => hash('sha256', DB_HOST . '/' . DB_NAME),
      'uploads' => hash('sha256', (string) realpath($uploads['basedir'])),
      'environment' => wp_get_environment_type(),
      'principal' => current_user_can('edit_posts') ? (string) get_current_user_id() : '',
      'cronDisabled' => defined('DISABLE_WP_CRON') && DISABLE_WP_CRON,
      'ipv4' => is_array($ipv4) ? count(array_filter(array_slice($ipv4, 1), static function($line) { return preg_split('/\\\\s+/', trim($line))[0] !== 'lo'; })) : null,
      'ipv6' => is_array($ipv6) ? count(array_filter($ipv6, static function($line) { return !preg_match('/\\\\blo$/', trim($line)); })) : null,
    ];`, (url, init) => wordpress.request(String(url), { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }));
  if (resultWp.database !== site.databaseFingerprint || resultWp.uploads !== site.uploadsFingerprint ||
      resultWp.environment !== 'staging' || resultWp.cronDisabled !== true || resultWp.ipv4 !== 0 || resultWp.ipv6 !== 0)
    throw new Error('VAW39_SUPERVISED_WORDPRESS_OUTBOUND_NOT_CONTAINED');
  if (typeof resultWp.principal !== 'string' || !/^[1-9][0-9]*$/.test(resultWp.principal))
    throw new Error('VAW39_SUPERVISED_WORDPRESS_PRINCIPAL_UNVERIFIED');
  await assertCurrent();
  return resultWp.principal;
}
