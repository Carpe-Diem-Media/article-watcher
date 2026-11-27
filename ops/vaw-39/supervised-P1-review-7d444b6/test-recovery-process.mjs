import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listenerEnvironment, startupEnvironment, withCredentials } from './recovery-process.mjs';

const directory = await mkdtemp(join(tmpdir(), 'vaw39-child-env-'));
const observerDir = join(directory, 'one', 'two', 'three');
const root = join(directory, 'projects/current/article-watcher');
const executableDir = join(directory, 'bin');
const clean = { PATH: executableDir, HOME: directory, XDG_CONFIG_HOME: join(directory, 'config') };
const cloudflare = { CLOUDFLARE_API_TOKEN: 'synthetic-cloudflare', CLOUDFLARE_ACCOUNT_ID: 'synthetic-account' };
const credentials = {
  MS_CLIENT_SECRET: 'synthetic-ms', ARTICLE_WATCHER_TEAMS_READ_TOKEN: 'synthetic-teams',
  ARTICLE_WATCHER_STAGING_WP_AUTH: 'synthetic-wp', TEAMS_WEBHOOK_URL: 'synthetic-workflow',
};
try {
  const ca = join(directory, 'ca.pem');
  // Probe the exact provider-worker startup allowlist in a real subprocess.
  const worker = startupEnvironment({ ...clean, ...cloudflare, ...credentials, NODE_OPTIONS: '--untrusted' }, ca);
  const workerReadback = execFileSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], { env: worker, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(workerReadback), { ...clean, PATH: '/usr/bin:/bin', NODE_EXTRA_CA_CERTS: ca });
  for (const failed of [false, true]) {
    let retained;
    const use = withCredentials({ ...credentials, NOT_ALLOWED: 'ignored' }, 'synthetic-teams', ca, async scoped => {
      retained = scoped;
      assert.equal(scoped.ARTICLE_WATCHER_TEAMS_READ_TOKEN, 'synthetic-teams');
      assert.equal(scoped.NOT_ALLOWED, undefined);
      if (failed) throw Error('SYNTHETIC_FAILURE');
    });
    if (failed) await assert.rejects(use, /SYNTHETIC_FAILURE/);
    else await use;
    assert.deepEqual(retained, {});
  }
  for (const path of [observerDir, executableDir, join(root, 'node_modules/.bin')]) await mkdir(path, { recursive: true });
  for (const name of ['supervised-staging-observer.mjs', 'recovery-process.mjs']) {
    await cp(new URL(name, import.meta.url), join(observerDir, name));
  }
  const probe = async (path, output, fail) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `#!${process.execPath}
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(path + '.env')}, JSON.stringify(process.env));
process.stdout.write(${JSON.stringify(output)});
process.exit(${fail ? 1 : 0});
`, { mode: 0o700 });
  };
  const scanner = join(root, 'node_modules/.bin/wrangler');
  const listener = join(executableDir, 'ss');
  const savedPath = process.env.PATH;
  process.env.PATH = executableDir;
  const { observeStaging } = await import(pathToFileURL(join(observerDir, 'supervised-staging-observer.mjs')));
  let requests = 0;
  const options = { site: { origin: 'https://localhost:1' }, setups: [{}], assertCurrent: async () => {},
    wordpress: { request() { requests++; throw Error('UNEXPECTED_PROVIDER'); } },
    tools: { applicationRoot: root, node: process.execPath, wrangler: scanner, verify: async () => {} },
    toolEnvironment: { ...clean, ...cloudflare, ...credentials } };
  const scannerOutput = JSON.stringify([{ success: true, results: [{ key: 'auto_scan_enabled', value: '0' }] }]);
  await probe(scanner, scannerOutput, true);
  await assert.rejects(observeStaging(options), /VAW39_SUPERVISED_SCANNER_READ_UNAVAILABLE/);
  await probe(scanner, scannerOutput, false);
  await probe(listener, '', false);
  await assert.rejects(observeStaging(options), /VAW39_SUPERVISED_LISTENER_NOT_ISOLATED/);
  process.env.PATH = savedPath;
  assert.equal(requests, 0);
  assert.deepEqual(JSON.parse(await readFile(scanner + '.env', 'utf8')), { ...clean, ...cloudflare, PATH: '/usr/bin:/bin',
    WRANGLER_SEND_METRICS: 'false', WRANGLER_SEND_ERROR_REPORTS: 'false' });
  assert.deepEqual(listenerEnvironment(), { PATH: '/usr/bin:/bin' });
  await assert.rejects(readFile(listener + '.env', 'utf8'), { code: 'ENOENT' });
  console.log('PASS: worker and Wrangler environment readback; fixed ss environment and hostile shim ignored; token cleanup and failure holds');
} finally { await rm(directory, { recursive: true, force: true }); }
