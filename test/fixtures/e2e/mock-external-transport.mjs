// Loaded only by the runner subprocess regression. All remote requests are intercepted.
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { stdin, stdout } from 'node:process';
import readline from 'node:readline/promises';

const { MOCK_TARGETS, MOCK_STATE, MOCK_CLOCK, TEAMS_WEBHOOK_URL } = process.env;
const targets = JSON.parse(readFileSync(MOCK_TARGETS, 'utf8'));
const state = JSON.parse(readFileSync(MOCK_STATE, 'utf8'));
const now = Date.parse(MOCK_CLOCK);
const stabilization = process.env.MOCK_STABILIZATION;
let originalDownloads = 0;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
};

Object.defineProperty(stdin, 'isTTY', { value: true });
Object.defineProperty(stdout, 'isTTY', { value: true });
readline.createInterface = () => ({
  close() {},
  async question(prompt) {
    const confirmation = prompt.match(/Type ((?:EXECUTE|APPROVE) [a-z0-9-]+)/);
    if (confirmation) {
      if (confirmation[1].startsWith('APPROVE')) {
        if (process.env.MOCK_REJECT === '1') {
          const command = confirmation[1];
          return command.slice(0, -1) + (command.endsWith('0') ? '1' : '0');
        }
        if (process.env.MOCK_DRIFT === '1') {
          const image = Object.values(state.items).find(value => value.name === 'Selected photo.png');
          image.eTag = '"changed-during-review"';
          writeFileSync(MOCK_STATE, JSON.stringify(state));
        }
      }
      return confirmation[1];
    }
    if (prompt.startsWith('Verify the one card') && state.writes.includes('teams'))
      return targets.copiedTeamsLink ?? ('https://teams.microsoft.com/l/message/' + encodeURIComponent(targets.teams.channelId) +
        '/12345?groupId=' + targets.teams.teamId);
    throw new Error('Unexpected fixture prompt');
  },
});
syncBuiltinESMExports();

function record(action) {
  state.writes.push(action);
  writeFileSync(MOCK_STATE, JSON.stringify(state));
}

function item(name, parent, id = 'item-' + state.writes.length) {
  return { id, name, parentReference: { id: parent, driveId: targets.drive }, eTag: '"initial"', folder: {} };
}

function itemResponse(value, status = 200) {
  if (!value) return new Response(null, { status: 404 });
  const { bytes, ...metadata } = value;
  return Response.json(bytes === undefined ? metadata : {
    ...metadata, file: {}, size: Buffer.from(bytes, 'base64').length,
    '@microsoft.graph.downloadUrl': 'https://fixture.sharepoint.com/download/' + value.id,
  }, { status });
}

const wpResult = value => Response.json({ result: { structuredContent: { data: { return_value: value } } } });

function phpBytes(php, variable) {
  const match = php.match(new RegExp('\\$' + variable + " = base64_decode\\('([A-Za-z0-9+/=]+)'"));
  if (!match) throw new Error('Missing WordPress payload field ' + variable);
  return Buffer.from(match[1], 'base64');
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init.method ?? 'GET';
  if (url.origin === targets.staging.origin && url.pathname === new URL(targets.staging.endpoint).pathname) {
    const rpc = JSON.parse(init.body);
    if (rpc.method === 'initialize') return Response.json({});
    const php = rpc.params.arguments.parameters.code;
    if (php.includes("'database' => hash")) return wpResult({ state: true, ...targets.verification });
    if (php.includes("return ['matches'")) return wpResult({ matches: state.post ? [state.post] : [] });
    if (php.includes('wp_insert_post(')) {
      const digest = Buffer.from(php.match(/\$source_etag = base64_decode\('([^']+)'\)/)[1], 'base64').toString();
      state.post = { id: 21, digest, status: 'draft' };
      if (targets.captureWpWrites) {
        state.draftWrite = {
          sourceKey: phpBytes(php, 'source_file_id').toString(),
          title: phpBytes(php, 'title').toString(),
          excerpt: phpBytes(php, 'excerpt').toString(),
          content: phpBytes(php, 'content').toString(),
          status: php.split('wp_insert_post(')[1].match(/'post_status'\s*=>\s*'([^']+)'/)[1],
        };
      }
      record('draft');
      return wpResult({ post_id: 21 });
    }
    if (php.includes('media_handle_sideload(')) {
      if (targets.captureWpWrites) {
        state.attachmentWrite = {
          sourceKey: phpBytes(php, 'source_image_id').toString(),
          digest: phpBytes(php, 'source_image_etag').toString(),
          bytes: phpBytes(php, 'raw').toString('base64'),
        };
      }
      record('attachment');
      return wpResult({ attachment_id: 31 });
    }
    if (php.includes("update_field('field_vg_promo_v1_items'")) {
      if (targets.captureWpWrites) {
        state.acfWrite = {
          postId: Number(php.match(/^\$post_id = (\d+);/m)[1]),
          ...JSON.parse(phpBytes(php, 'payload_json').toString()),
        };
      }
      record('acf');
      return wpResult({ promo_status: 'written' });
    }
    if (php.includes("return ['verified'")) return wpResult({ verified: true });
    throw new Error('Unexpected staged WordPress operation');
  }
  if (url.hostname === 'login.microsoftonline.com' && method === 'POST') {
    return Response.json({ access_token: 'fixture-token' });
  }
  if (url.href === TEAMS_WEBHOOK_URL && method === 'POST') {
    record('teams');
    return new Response(null, { status: 202 });
  }
  if (url.hostname === 'fixture.sharepoint.com') {
    const [, action, key] = url.pathname.split('/');
    if (action === 'download' && method === 'GET') {
      const value = state.items[key];
      const file = Buffer.from(value.bytes, 'base64');
      if (stabilization && value.name === 'Synthetic featured source.png') {
        originalDownloads++;
        if (stabilization === 'unstable' || stabilization === 'settles' && originalDownloads === 1)
          value.eTag = '"' + (originalDownloads + 2) + '"';
        if (stabilization === 'bytes') file[0] ^= 1;
        if (stabilization === 'identity') value.id = 'replacement-id';
        if (stabilization === 'parent') value.parentReference.id = 'unexpected-folder';
        writeFileSync(MOCK_STATE, JSON.stringify(state));
      }
      return new Response(file);
    }
    if (action === 'upload' && method === 'PUT') {
      const parts = JSON.parse(Buffer.from(key, 'base64url').toString());
      const range = 'bytes 0-' + (init.body.byteLength - 1) + '/' + init.body.byteLength;
      const headers = new Headers(init.headers);
      if (headers.has('Authorization') || headers.get('Content-Range') !== range)
        return Response.json({ error: { code: 'invalidRequest' } }, { status: 400 });
      if (Object.values(state.items).some(value => value.parentReference.id === parts.parent && value.name === parts.name))
        return Response.json({ error: { code: 'nameAlreadyExists' } }, { status: 409 });
      const value = item(parts.name, parts.parent);
      delete value.folder;
      value.bytes = Buffer.from(init.body).toString('base64');
      if (stabilization && value.name === 'Synthetic featured source.png') value.eTag = '"2"';
      state.items[value.id] = value;
      record('upload');
      return itemResponse(value, parts.name.endsWith('.docx') ? 200 : 201);
    }
  }
  if (url.hostname === 'graph.microsoft.com') {
    const path = decodeURIComponent(url.pathname);
    if (path === '/v1.0/sites/' + targets.site + '/drive' && method === 'GET')
      return Response.json({ id: targets.drive });
    const drivePath = '/v1.0/drives/' + targets.drive;
    if (path === drivePath + '/root:/automated-workflow/promosie-artikels' && method === 'GET')
      return itemResponse(item('promosie-artikels', 'workflow', targets.root));
    if (path.startsWith(drivePath + '/items/')) {
      const rest = path.slice((drivePath + '/items/').length);
      const upload = rest.match(/^([^:]+):\/(.+):\/createUploadSession$/);
      if (upload && method === 'POST') {
        const [, parent, name] = upload;
        const headers = new Headers(init.headers);
        const body = JSON.parse(init.body);
        const expectedPath = '/v1.0/drives/' + encodeURIComponent(targets.drive) + '/items/' +
          encodeURIComponent(parent) + ':/' + encodeURIComponent(name) + ':/createUploadSession';
        if (url.pathname !== expectedPath || !state.items[parent]?.folder ||
            state.items[parent].name !== targets.jobId || headers.get('Authorization') !== 'Bearer fixture-token' ||
            headers.get('Content-Type') !== 'application/json' || Object.keys(body).length !== 1 ||
            Object.keys(body.item ?? {}).length !== 1 || body.item['@microsoft.graph.conflictBehavior'] !== 'fail')
          return Response.json({ error: { code: 'invalidRequest' } }, { status: 400 });
        if (Object.values(state.items).some(value => value.parentReference.id === parent && value.name === name))
          return Response.json({ error: { code: 'nameAlreadyExists' } }, { status: 409 });
        record('upload-session');
        return Response.json({
          uploadUrl: 'https://fixture.sharepoint.com/upload/' +
            Buffer.from(JSON.stringify({ parent, name })).toString('base64url'),
        });
      }
      const child = rest.match(/^([^:]+):\/(.+)$/);
      if (child && method === 'GET') {
        return itemResponse(Object.values(state.items).find(value =>
          value.parentReference.id === child[1] && value.name === child[2]));
      }
      if (rest.endsWith('/children') && method === 'POST') {
        const value = item(JSON.parse(init.body).name, rest.slice(0, -'/children'.length));
        state.items[value.id] = value;
        record('folder');
        return itemResponse(value, 201);
      }
      if (method === 'PATCH') {
        state.items[rest].parentReference.id = JSON.parse(init.body).parentReference.id;
        record('move');
        return itemResponse(state.items[rest]);
      }
      if (method === 'GET') return itemResponse(state.items[rest]);
    }
  }
  // Miniflare uses loopback for its private D1 runtime.
  if (url.hostname === '127.0.0.1') return realFetch(input, init);
  throw new Error('Unmocked outbound request: ' + url.hostname);
};
