import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { routedProviders } from './routed-providers.mjs';

const root = resolve(process.argv[2]);
assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  '7402e775c952086493a4b38b08888c3d6c461e57');
assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim(), '');
const ts = createRequire(resolve(root, 'package.json'))('typescript');
const source = pathToFileURL(resolve(root, 'src') + '/');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.startsWith(source.href)) {
      const typed = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(typed))) return next(typed.href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith(source.href) || !url.endsWith('.ts')) return next(url, context);
    return { shortCircuit: true, format: 'module', source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
    }).outputText };
  },
});

const { createRoutedTrustedReadyGraphStorage } = await import(new URL('trusted-ready-graph.ts', source));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const payload = Buffer.alloc(696, 97);
const origin = 'https://fixture.sharepoint.com';
const canonical = origin + '/upload?resource=%27fixture%27';
const noncanonical = origin + "/upload?resource='fixture'";
const download = origin + '/download';
const setup = {
  company: 'test-company', job: 'test-job', admissionMode: 'route-aware-v2',
  raw: { id: 'raw', parent: 'raw-parent' }, ready: { id: 'ready', parent: 'ready-parent' },
  destination: { drive: 'drive', archiveParent: 'archive-parent' }, featured: { sourceId: 'image' },
  originals: [
    { id: 'article', name: 'article.txt', parent: 'raw', etag: 'raw-article', size: 1, sha256: sha('a') },
    { id: 'image', name: 'featured.png', parent: 'raw', etag: 'raw-image', size: 1, sha256: sha('b') },
  ],
};
const name = setup.job + '.txt';
const ready = 'https://graph.microsoft.com/v1.0/drives/drive/items/ready';
const sessionPath = ready + ':/' + name + ':/createUploadSession';
const folder = { id: 'ready', name: setup.job, folder: {}, eTag: 'folder', parentReference: { id: 'ready-parent', driveId: 'drive' } };
const claims = Buffer.from(JSON.stringify({
  tid: 'fixture-tenant', appid: 'fixture-app', exp: Math.floor(Date.now() / 1000) + 600,
  aud: 'https://graph.microsoft.com', roles: ['Sites.Selected'],
})).toString('base64url');

function fixture(uploadUrl) {
  let bytes = null;
  const events = [];
  const rejections = [];
  const item = () => ({
    id: 'prepared', name, size: bytes.length, eTag: bytes.length ? 'uploaded' : 'placeholder',
    file: {}, parentReference: { id: 'ready', driveId: 'drive' },
  });
  const provider = routedProviders({
    appAccessToken: 'fixture.' + claims + '.fixture',
    connection: { drive: 'drive', tenant: 'fixture-tenant', appId: 'fixture-app', endpoint: 'https://localhost:10443/wp-json/mcp/novamira' },
    env: {}, assertCurrent: async () => {}, readJsonBounded: response => response.json(),
    async request(url, init) {
      if (url === sessionPath) {
        assert.equal(init.method, 'POST');
        assert.deepEqual(JSON.parse(init.body), { item: { '@microsoft.graph.conflictBehavior': 'fail' } });
        assert.equal(bytes, null);
        bytes = Buffer.alloc(0);
        events.push('session');
        return Response.json({ uploadUrl, expirationDateTime: '2099-01-01T00:00:00Z', nextExpectedRanges: ['0-'] });
      }
      if (url === ready) return Response.json(folder);
      if (url === ready + '/children?$top=100') return Response.json({ value: bytes?.length ? [item()] : [] });
      if (url === ready + ':/' + name) return bytes ? Response.json(item()) : new Response(null, { status: 404 });
      if (url.endsWith('/items/prepared')) return Response.json(item());
      if (url.endsWith('/items/prepared/content')) return Response.redirect(download, 302);
      if (url === download) {
        assert.equal(init.headers.has('Authorization'), false);
        assert.equal(init.headers.has('Cookie'), false);
        assert.equal(init.redirect, 'error');
        return new Response(bytes);
      }
      assert.equal(url, canonical);
      assert.equal(init.method, 'PUT');
      assert.equal(init.headers.get('Content-Range'), 'bytes 0-695/696');
      assert.equal(init.headers.has('Authorization'), false);
      assert.equal(init.headers.has('Cookie'), false);
      assert.equal(init.redirect, 'error');
      assert.equal(events.at(-1), 'owner');
      assert.equal(sha(init.body), sha(payload));
      events.push('put');
      bytes = Buffer.from(init.body);
      return Response.json(item(), { status: 201 });
    },
  });
  const transport = provider.files(setup, { rootId: 'root', companyId: 'company', lanes: {
    ready: 'ready-parent', raw: 'raw-parent', archive: 'archive-parent',
  }, downloadOrigins: [origin] }, 'prepare');
  const storage = createRoutedTrustedReadyGraphStorage(setup, {
    ...transport,
    async transfer(url, init) {
      try { return await transport.transfer(url, init); }
      catch (error) { rejections.push(error.message); throw error; }
    },
  }, async (_setup, phase) => { if (phase === 'mutation') events.push('authority'); },
  async () => { events.push('hierarchy'); });
  return { transport, storage, events, rejections };
}

async function verifyUpload(label, url) {
  const { storage, events, rejections } = fixture(url);
  assert.equal(await storage.readReady(setup, name), null);
  assert.deepEqual(await storage.readyNames(setup), []);
  try {
    await storage.createReadyFile(setup, name, payload, async () => { events.push('owner'); });
  } catch (error) {
    const placeholder = await storage.readReady(setup, name);
    console.log(JSON.stringify({ label, rawEqualsNormalized: url === new URL(url).href,
      rejection: rejections[0], storageError: error.message, networkPuts: events.filter(x => x === 'put').length,
      exactNameBytes: placeholder?.length, listedNames: await storage.readyNames(setup) }));
    throw error;
  }
  assert.deepEqual(events, ['authority', 'hierarchy', 'owner', 'session', 'authority', 'hierarchy', 'owner', 'put']);
  assert.deepEqual(await storage.readyNames(setup), [name]);
  assert.equal(sha(await storage.readReady(setup, name)), sha(payload));
  console.log(JSON.stringify({ label, rawEqualsNormalized: url === new URL(url).href,
    networkPuts: 1, readBackBytes: payload.length, sha256: sha(payload) }));
}

await verifyUpload('canonical', canonical);
await verifyUpload('noncanonical', noncanonical);

const { transport, events } = fixture(noncanonical);
const init = { method: 'PUT', headers: { 'Content-Range': 'bytes 0-695/696' }, body: payload };
const denied = { message: 'VAW39_PROVIDER_SCOPE_DENIED' };
await transport.graph(sessionPath, { method: 'POST', body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }) });
await assert.rejects(transport.transfer(canonical + '&different=1', init), denied);
await assert.rejects(transport.transfer(origin + '/different?resource=%27fixture%27', init), denied);
await assert.rejects(transport.transfer(canonical, { method: 'GET' }), denied);
await assert.rejects(transport.transfer('https://unapproved.sharepoint.com/upload', init), denied);
assert.equal(events.includes('put'), false);
events.push('owner');
await transport.transfer(noncanonical, init);
await assert.rejects(transport.transfer(canonical, init), denied);
assert.equal(events.filter(x => x === 'put').length, 1);

for (const header of ['Authorization', 'Cookie']) {
  const { transport, events } = fixture(canonical);
  await transport.graph(sessionPath, { method: 'POST', body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }) });
  await assert.rejects(transport.transfer(canonical, { ...init, headers: { ...init.headers, [header]: 'fixture' } }), denied);
  assert.equal(events.includes('put'), false);
  await assert.rejects(transport.transfer(canonical, init), denied);
}
console.log('PASS: query, path, method, origin, reuse, Authorization and Cookie guards');
