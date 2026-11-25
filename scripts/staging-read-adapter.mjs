// Source-only factory. Importing this module does not open files, sockets or databases.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { sharePoint, stagingOrigin, stagingEndpoint } from '../src/external-e2e-adapters.ts';

import { findStagingDraft, preflightWordPress } from '../src/external-e2e-wordpress.ts';

const privateOrigin = 'https://localhost:10443';
const privateEndpoint = privateOrigin + '/wp-json/mcp/novamira';
const privatePort = 10443;
const clock = Date.now;
const graphOrigin = 'https://graph.microsoft.com';
const maxAge = 30_000;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sha = /^[a-f0-9]{64}$/;
const seg = encodeURIComponent;

function requireEvidence(condition, code) {
  if (!condition) throw new Error(code);
}

async function privateBytes(path, maxBytes = 1024 * 1024) {
  requireEvidence(typeof path === 'string' && isAbsolute(path) && await realpath(path) === path, 'PRIVATE_PATH_REQUIRED');
  const parent = await lstat(dirname(path));
  requireEvidence(parent.isDirectory() && parent.uid === process.getuid() &&
    (parent.mode & 0o777) === 0o700, 'PRIVATE_DIRECTORY_REQUIRED');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requireEvidence(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
      (stat.mode & 0o777) === 0o600 && stat.size > 0 && stat.size <= maxBytes, 'PRIVATE_FILE_REQUIRED');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    requireEvidence(bytesRead === stat.size, 'PRIVATE_FILE_CHANGED');
    return bytes.subarray(0, bytesRead);
  } finally { await file.close(); }
}

function keyFor(pem) {
  const key = createPublicKey(pem);
  requireEvidence(key.asymmetricKeyType === 'ed25519', 'ED25519_TRUST_KEY_REQUIRED');
  return key;
}

async function receipt(path, key, kind) {
  const envelope = JSON.parse(await privateBytes(path));
  requireEvidence(typeof envelope.payload === 'string' && typeof envelope.signature === 'string' &&
    verify(null, Buffer.from(envelope.payload), key, Buffer.from(envelope.signature, 'base64')),
  'RECEIPT_SIGNATURE_INVALID');
  const value = JSON.parse(envelope.payload);
  requireEvidence(value.kind === kind, 'RECEIPT_KIND_MISMATCH');
  return { value, hash: digest(envelope.payload) };
}

function live(window, at = clock()) {
  return Number.isSafeInteger(window?.validFrom) && Number.isSafeInteger(window?.expiresAt) &&
    window.validFrom <= at && at < window.expiresAt;
}

async function noSidecars(path) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { await lstat(path + suffix); }
    catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    throw new Error('D1_SNAPSHOT_SIDECAR_PRESENT');
  }
}

async function readReadySnapshot(path, expectedHash, key) {
  await noSidecars(path);
  const bytes = await privateBytes(path, 16 * 1024 * 1024);
  requireEvidence(digest(bytes) === expectedHash && bytes.subarray(0, 16).toString() === 'SQLite format 3\0' &&
    bytes[18] === 1 && bytes[19] === 1, 'D1_SNAPSHOT_UNVERIFIED');
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, defensive: true });
  try {
    const row = db.prepare(`SELECT job_key, intake_digest, state, manifest, manifest_digest, evidence
      FROM local_article_journeys WHERE job_key = ?`).get(key);
    await noSidecars(path);
    requireEvidence(digest(await privateBytes(path, 16 * 1024 * 1024)) === expectedHash, 'D1_SNAPSHOT_CHANGED');
    return row ?? null;
  } finally { db.close(); }
}

const tcpLoopback = { '0100007F': '127.0.0.1', '00000000000000000000000001000000': '::1' };

/** Observe every listener on the selected loopback port in the caller's Linux network namespace. */
export async function observeLoopback(listener, host = { readFile, readlink, readdir, lookup }, port = 10059) {
  requireEvidence(process.platform === 'linux' && Number.isSafeInteger(listener.processId) &&
    listener.processId > 0, 'LOOPBACK_PROCESS_UNAVAILABLE');
  const pid = '/proc/' + listener.processId;
  const readIdentity = async () => {
    const [boot, stat, status, namespace, operatorNamespace] = await Promise.all([
      host.readFile('/proc/sys/kernel/random/boot_id', 'utf8'), host.readFile(pid + '/stat', 'utf8'),
      host.readFile(pid + '/status', 'utf8'), host.readlink(pid + '/ns/net'), host.readlink('/proc/self/ns/net'),
    ]);
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const uid = /^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1];
    requireEvidence(/^\d+$/.test(start ?? '') && uid !== undefined && namespace === operatorNamespace,
      'LOOPBACK_PROCESS_UNVERIFIED');
    return { processId: listener.processId, processStart: boot.trim() + ':' + start, owner: uid, namespace };
  };
  const readSockets = async identity => {
    const [tcp, tcp6, fds] = await Promise.all([
      host.readFile('/proc/net/tcp', 'utf8'), host.readFile('/proc/net/tcp6', 'utf8'), host.readdir(pid + '/fd'),
    ]);
    const owned = new Set(await Promise.all(fds.map(async fd => {
      try { return await host.readlink(pid + '/fd/' + fd); }
      catch (error) { if (error?.code === 'ENOENT') return ''; throw error; }
    })));
    const sockets = [];
    for (const table of [tcp, tcp6]) {
      for (const line of table.trim().split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        const [rawAddress, rawPort] = fields[1].split(':');
        if (fields[3] !== '0A' || Number.parseInt(rawPort, 16) !== port) continue;
        const address = tcpLoopback[rawAddress];
        requireEvidence(address && owned.has('socket:[' + fields[9] + ']'), 'LOOPBACK_SOCKET_UNVERIFIED');
        sockets.push({ address, port, ...identity });
      }
    }
    return sockets.sort((a, b) => a.address.localeCompare(b.address));
  };
  const observedAt = clock();
  const identity = await readIdentity();
  requireEvidence(isDeepStrictEqual(identity, listener), 'LOOPBACK_PROCESS_CHANGED');
  const resolvedAddresses = [...new Set((await host.lookup('localhost', { all: true })).map(entry => entry.address))].sort();
  const sockets = await readSockets(identity);
  requireEvidence(isDeepStrictEqual(await readSockets(identity), sockets) &&
    isDeepStrictEqual(await readIdentity(), identity), 'LOOPBACK_SOCKET_CHANGED');
  return { observedAt, sockets, operatorNamespace: identity.namespace, resolvedAddresses };
}

function fileRoutes(entry) {
  const { setup, companyFolders, artifacts } = entry;
  const d = setup.destination;
  const drive = '/v1.0/drives/' + seg(d.drive);
  const routes = new Map([
    ['/v1.0/sites/' + seg(d.site) + '/drive', 'metadata'],
    [drive + '/root:/automated-workflow/promosie-artikels', 'metadata'],
  ]);
  for (const id of [...Object.values(sharePoint.lanes), ...Object.values(companyFolders), setup.raw.id, setup.ready.id]) {
    const path = drive + '/items/' + seg(id);
    routes.set(path, 'metadata');
    routes.set(path + '/children', 'page');
  }
  for (const { id } of [...setup.originals, ...artifacts]) {
    const path = drive + '/items/' + seg(id);
    routes.set(path, 'metadata');
    routes.set(path + '/content', 'content');
  }
  return routes;
}

function canonicalPath(rawPath) {
  return rawPath.split('/').map(part => {
    const value = decodeURIComponent(part);
    requireEvidence(value !== '.' && value !== '..' && !/[\\/%\x00-\x20\x7f]/.test(value), 'GRAPH_PATH_UNAPPROVED');
    return seg(value).replace(/%3A/g, ':');
  }).join('/');
}

function graphRequest(request, routes, credential, current) {
  const allowed = new Map([...routes].map(([path, operation]) => [canonicalPath(path), operation]));
  return async (input, init) => {
    requireEvidence(typeof input === 'string' && input.startsWith(graphOrigin + '/') &&
      !/[#\x00-\x20\x7f]/.test(input) && init?.method === 'GET', 'GRAPH_REQUEST_UNAPPROVED');
    const url = new URL(input);
    const operation = allowed.get(canonicalPath(input.slice(graphOrigin.length).split('?')[0]));
    requireEvidence(url.origin === graphOrigin && operation && (!url.search || operation === 'page') &&
      [...url.searchParams.keys()].every(k => ['$skiptoken', '$skip', '$top'].includes(k)), 'GRAPH_REQUEST_UNAPPROVED');
    current();
    return request(input, { method: 'GET', redirect: operation === 'content' ? 'manual' : 'error',
      signal: AbortSignal.timeout(15000), headers: { Authorization: 'Bearer ' + credential } });
  };
}

const scopesFor = { files: ['Files.Read'], teams: ['Channel.ReadBasic.All', 'ChannelMessage.Read.All'] };

/**
 * The private wrapper supplies explicit paths and out-of-band pinned public keys.
 * Tests replace only provider I/O. No credentials or provider state are read at construction.
 */
export function createStagingReadAdapter(config, io = {}) {
  const settings = structuredClone(config);
  const keys = [settings.ownerKey, settings.reviewerKey, settings.producerKey].map(keyFor);
  requireEvidence(new Set(keys.map(key => digest(key.export({ type: 'spki', format: 'der' })))).size === 3,
    'INDEPENDENT_TRUST_KEYS_REQUIRED');
  const [ownerKey, reviewerKey, producerKey] = keys;
  const request = io.request ?? fetch;
  const observe = io.observeLoopback ?? ((listener, port) => observeLoopback(listener, undefined, port));
  const readReady = io.readReady ?? readReadySnapshot;
  let session;
  let isolation;
  const auth = () => {
    requireEvidence(session && live(session.owner) && live(session.review), 'READ_AUTHORITY_UNAVAILABLE');
    return session;
  };
  const targetFor = d => {
    const entry = auth().entries.find(entry => isDeepStrictEqual(d, entry.setup.destination));
    requireEvidence(entry, 'READ_TARGET_UNAPPROVED');
    return entry;
  };
  const jobFor = key => {
    const entry = auth().entries.find(({ setup }) => key === 'package:' + setup.company + ':' + setup.job);
    requireEvidence(entry, 'READ_JOB_UNAPPROVED');
    return entry;
  };
  const credential = async (path, expectedHash) => {
    requireEvidence(sha.test(expectedHash), 'CREDENTIAL_UNBOUND');
    const secret = (await privateBytes(path, 16384)).toString('utf8').trim();
    requireEvidence(secret && !/[\r\n]/.test(secret) && digest(secret) === expectedHash, 'CREDENTIAL_MISMATCH');
    return secret;
  };
  const isolationCurrent = () => {
    const { owner } = auth();
    const at = clock();
    requireEvidence(isolation && at >= isolation.observedAt && at - isolation.observedAt < maxAge &&
      at < isolation.expiresAt && at < owner.authority.loopback.expiresAt, 'ISOLATION_STALE');
  };

  const dependencies = {
    databaseId: settings.databaseId,
    async verifyAuthority(bytes, authority) {
      session = undefined;
      isolation = undefined;
      const ownerRecord = await receipt(settings.ownerReceipt, ownerKey, 'article-watcher-read-only-v1');
      const reviewRecord = await receipt(settings.reviewReceipt, reviewerKey, 'article-watcher-review-v1');
      const owner = ownerRecord.value;
      const review = reviewRecord.value;
      requireEvidence(live(owner) && live(review) && owner.sourceSha === settings.sourceSha &&
        /^[a-f0-9]{40}$/.test(settings.sourceSha) && owner.databaseId === settings.databaseId &&
        sha.test(owner.snapshotDigest) && isDeepStrictEqual(owner.authority, authority) &&
        authority.digest === digest(bytes) && review.ownerDigest === ownerRecord.hash &&
        review.operator === authority.operator && review.scannerExcluded === true &&
        review.pilotIsolated === true && review.editorGrantsVerified === true &&
        review.operatorGrantVerified === true, 'READ_AUTHORITY_MISMATCH');
      const entries = JSON.parse(bytes);
      const https = sha.test(owner.httpsPolicyDigest ?? '') && authority.loopback === undefined;
      const origin = https ? privateOrigin : stagingOrigin;
      const endpoint = https ? privateEndpoint : stagingEndpoint;
      requireEvidence(Array.isArray(entries) && entries.length === 2 &&
        new Set(entries.map(({ setup }) => setup.company)).size === 2 &&
        entries.every(({ setup }) => setup.operator === authority.operator && setup.editor && setup.decision &&
          setup.databaseId === settings.databaseId && setup.destination.site === sharePoint.site &&
          setup.destination.drive === sharePoint.drive && setup.destination.wpOrigin === origin &&
          setup.destination.wpEndpoint === endpoint &&
          setup.destination.tenant === review.tenant),
      'READ_PAIR_UNAPPROVED');
      let httpsIsolation;
      if (https) {
        const { value } = await receipt(settings.isolationReceipt, reviewerKey, 'article-watcher-isolation-v1');
        const policy = value.policy;
        const grant = review.wordpress;
        requireEvidence(policy && digest(JSON.stringify(policy)) === owner.httpsPolicyDigest &&
          value.ownerDigest === ownerRecord.hash && value.stagingOnly === true && value.externallyAccessible === false &&
          policy.origin === privateOrigin && policy.endpoint === privateEndpoint &&
          grant?.origin === privateOrigin && grant.endpoint === privateEndpoint && grant.operator === review.operator &&
          isDeepStrictEqual(policy.listener, grant.listener) &&
          sha.test(policy.database) && sha.test(policy.uploads) &&
          policy.database === grant.database && policy.uploads === grant.uploads &&
          entries.every(({ setup: { destination } }) => policy.database === destination.databaseFingerprint &&
            policy.uploads === destination.uploadsFingerprint), 'HTTPS_READ_PAIR_POLICY_UNVERIFIED');
        httpsIsolation = value;
      }
      session = { owner, review, entries, ownerDigest: ownerRecord.hash, httpsIsolation };
      return true;
    },
    async graph(destination, purpose) {
      const entry = targetFor(destination);
      const { review } = auth();
      const grant = Object.hasOwn(scopesFor, purpose) ? review.graph?.[purpose] : null;
      requireEvidence(grant && live(grant) && grant.mode === 'delegated' && grant.tenant === destination.tenant &&
        grant.audience === graphOrigin && grant.subject === review.operator && grant.clientId &&
        Array.isArray(grant.scopes) && isDeepStrictEqual([...grant.scopes].sort(), scopesFor[purpose]) &&
        grant.digest !== review.graph?.[purpose === 'files' ? 'teams' : 'files']?.digest,
      'GRAPH_GRANT_UNVERIFIED');
      const token = await credential(settings.graphCredentials[purpose], grant.digest);
      requireEvidence(auth().review === review && live(grant) && !/\s/.test(token), 'GRAPH_CREDENTIAL_INVALID');
      const channel = '/v1.0/teams/' + seg(destination.team) + '/channels/' + seg(destination.channel);
      const routes = purpose === 'files' ? fileRoutes(entry)
        : new Map([[channel, 'metadata'], [channel + '/messages', 'page']]);
      return { tenant: grant.tenant, request: graphRequest(request, routes, token, () => {
        requireEvidence(auth().review === review && live(grant), 'GRAPH_GRANT_EXPIRED');
      }) };
    },
    async wordpress(destination, key, manifestDigest) {
      const entry = jobFor(key);
      requireEvidence(targetFor(destination) === entry && entry.manifestDigest === manifestDigest &&
        destination.wpOrigin === privateOrigin && destination.wpEndpoint === privateEndpoint &&
        Number.isSafeInteger(destination.category) && destination.category > 1, 'HTTPS_READ_TARGET_UNAPPROVED');
      const { owner, review, httpsIsolation: value } = auth();
      requireEvidence(value, 'HTTPS_READ_POLICY_UNVERIFIED');
      const { policy } = value;
      const grant = review.wordpress;
      const assertCurrent = () => {
        const at = clock();
        requireEvidence(auth().owner === owner && live(grant, at) && live(value, at) &&
          Number.isSafeInteger(value.observedAt) && value.observedAt >= owner.validFrom &&
          value.observedAt <= at && at - value.observedAt < maxAge, 'HTTPS_READ_EVIDENCE_STALE');
      };
      const assertListener = async () => {
        assertCurrent();
        const observed = await observe(policy.listener, privatePort);
        const at = clock();
        assertCurrent();
        const addresses = observed.resolvedAddresses;
        requireEvidence(Number.isSafeInteger(observed.observedAt) && observed.observedAt >= owner.validFrom &&
          observed.observedAt <= at && at - observed.observedAt < maxAge &&
          observed.operatorNamespace === policy.listener.namespace &&
          isDeepStrictEqual([...addresses].sort(), ['127.0.0.1', '::1']) &&
          observed.sockets.length === addresses.length &&
          isDeepStrictEqual(observed.sockets.map(socket => socket.address).sort(), [...addresses].sort()) &&
          observed.sockets.every(({ port, address, ...identity }) => port === privatePort &&
            isDeepStrictEqual(identity, policy.listener)), 'HTTPS_LISTENER_UNVERIFIED');
      };
      await assertListener();
      const header = await credential(settings.wordpressCredential, grant.digest);
      const client = { wp_site_url: privateOrigin, novamira_mcp_url: privateEndpoint,
        default_category_id: destination.category, wp_auth_header: header, request_redirect: 'error' };
      const scopedRequest = async (input, init) => {
        requireEvidence(input === privateEndpoint && init?.method === 'POST' && init.redirect === 'error' &&
          process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
          'HTTPS_REQUEST_UNAPPROVED');
        await assertListener();
        return request(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
      };
      const evidence = await preflightWordPress(client, { origin: privateOrigin, request: scopedRequest });
      requireEvidence(evidence.database === policy.database && evidence.uploads === policy.uploads,
        'HTTPS_READ_FINGERPRINT_MISMATCH');
      const draft = await findStagingDraft(client, key, manifestDigest, scopedRequest);
      await assertListener();
      return { ...evidence, origin: privateOrigin, endpoint: privateEndpoint,
        category: destination.category, draftOnly: true, acf: true, permitted: true, draft };
    },
    async readyRow(key) {
      jobFor(key);
      return readReady(settings.snapshot, auth().owner.snapshotDigest, key);
    },
    async producer(key) {
      const entry = jobFor(key);
      const path = Object.hasOwn(settings.journals, key) && settings.journals[key];
      if (!path) return null;
      const { value } = await receipt(path, producerKey, 'article-watcher-producer-v1');
      const { owner } = auth();
      requireEvidence(value.databaseId === owner.databaseId && value.sourceSha === entry.setup.sourceSha &&
        value.rowDigest === entry.rowDigest && value.checkpoint?.key === key &&
        value.checkpoint.setupDigest === digest(JSON.stringify(entry.setup)) &&
        digest(value.checkpoint.manifest) === entry.manifestDigest &&
        value.checkpoint.decision?.actor === entry.setup.editor && value.checkpoint.decision?.action === 'approve',
      'PRODUCER_JOURNAL_UNVERIFIED');
      return value.checkpoint;
    },
    loopback: {
      sourceSha: settings.sourceSha,
      async authenticate(bytes, authority) {
        const { owner } = auth();
        return digest(bytes) === owner.authority.digest && isDeepStrictEqual(owner.authority, authority) &&
          authority.loopback?.sourceSha === settings.sourceSha;
      },
      async verifyIsolation(approval) {
        const { owner, review, ownerDigest } = auth();
        requireEvidence(isDeepStrictEqual(owner.authority.loopback, approval) &&
          approval.origin === stagingOrigin && approval.endpoint === stagingEndpoint, 'LOOPBACK_APPROVAL_MISMATCH');
        const { value } = await receipt(settings.isolationReceipt, reviewerKey, 'article-watcher-isolation-v1');
        // Bind the owner to an independently verified policy record, and that policy to this short-lived observation.
        const policy = value.policy;
        requireEvidence(digest(JSON.stringify(policy)) === approval.evidenceDigest &&
          value.ownerDigest === ownerDigest && live(value) && value.stagingOnly === true &&
          value.externallyAccessible === false && policy.origin === stagingOrigin && policy.endpoint === stagingEndpoint &&
          isDeepStrictEqual(policy.listener, approval.listener) && policy.database === review.wordpress?.database &&
          policy.uploads === review.wordpress?.uploads, 'LOOPBACK_POLICY_UNVERIFIED');
        const observed = await observe(approval.listener);
        const at = clock();
        const observedAt = Math.min(observed.observedAt, value.observedAt);
        requireEvidence(Number.isSafeInteger(observed.observedAt) && Number.isSafeInteger(value.observedAt) &&
          observedAt >= approval.validFrom && observed.observedAt <= at && value.observedAt <= at &&
          at - observedAt < maxAge && live(value, at) &&
          observed.operatorNamespace === approval.listener.namespace &&
          Array.isArray(observed.resolvedAddresses) && observed.resolvedAddresses.length > 0 &&
          [...new Set(observed.resolvedAddresses)].every(address => address === '127.0.0.1' || address === '::1') &&
          Array.isArray(observed.sockets) && observed.sockets.length === new Set(observed.resolvedAddresses).size &&
          new Set(observed.sockets.map(socket => socket.address)).size === observed.sockets.length &&
          Array.from(observed.sockets).every(({ address, port, ...identity }) =>
            (address === '127.0.0.1' || address === '::1') && observed.resolvedAddresses.includes(address) &&
            port === 10059 && isDeepStrictEqual(identity, approval.listener)), 'LOOPBACK_OBSERVATION_UNVERIFIED');
        isolation = { ...observed, observedAt, origin: stagingOrigin, endpoint: stagingEndpoint, evidenceDigest: approval.evidenceDigest,
          expiresAt: Math.min(value.expiresAt, approval.expiresAt), stagingOnly: true, externallyAccessible: false,
          database: policy.database, uploads: policy.uploads };
        return structuredClone(isolation);
      },
      async client(destination) {
        targetFor(destination);
        isolationCurrent();
        const { review } = auth();
        requireEvidence(review.wordpress?.endpoint === stagingEndpoint &&
          review.wordpress.operator === review.operator && live(review.wordpress) &&
          destination.databaseFingerprint === isolation.database && destination.uploadsFingerprint === isolation.uploads,
        'WORDPRESS_CREDENTIAL_UNAPPROVED');
        const header = await credential(settings.wordpressCredential, review.wordpress.digest);
        isolationCurrent();
        requireEvidence(live(review.wordpress), 'WORDPRESS_GRANT_EXPIRED');
        return { wp_site_url: stagingOrigin, novamira_mcp_url: stagingEndpoint,
          default_category_id: destination.category, wp_auth_header: header, request_redirect: 'error' };
      },
    },
  };

  return { dependencies, async download(input, init) {
    const { entries } = auth();
    const url = new URL(input);
    requireEvidence(typeof input === 'string' && url.protocol === 'https:' && !url.username && !url.password &&
      !input.includes('#') && init?.method === 'GET' && entries.some(entry => entry.downloadOrigins.includes(url.origin)),
    'DOWNLOAD_ORIGIN_UNAPPROVED');
    return request(input, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000) });
  } };
}
