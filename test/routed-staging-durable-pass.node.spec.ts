import { generateKeyPairSync, sign } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { canonicalJson } from '../src/routing/canonical';
import { routedStagingReceiptDigest as digest } from '../src/routed-staging-authority';
import { routedPassScope } from '../src/routed-staging-preflight';
import { createRoutedStagingFixture } from './support/routed-staging-fixture';

const { state, hash, time, pairs, acceptanceKeys, receipt, binding, timedQualification, withPassStore, compose, setUpPair } = createRoutedStagingFixture();
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
beforeAll(() => setUpPair(true));
afterAll(async () => { await state.fixtures?.[0].close(); });

it('records one exclusive initial PASS and reuses exact evidence after restart', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const scope = routedPassScope(input.jobs);
    const one = compose(false, directory);
    const two = compose(false, directory);
    const attempts = await Promise.all([one.preflight.recordQualification(input), two.preflight.recordQualification(input)]);
    expect(attempts.some(result => result.status === 'PASS')).toBe(true);
    expect((await readdir(directory)).sort()).toEqual([`${scope}.initialPass.json`, `${scope}.initialPass.json.accepted`]);
    const file = join(directory, `${scope}.initialPass.json`);
    const original = await readFile(file, 'utf8');
    const seal = JSON.parse(await readFile(file + '.accepted', 'utf8'));
    const acceptedIdentity = hash(seal.payload);
    expect(attempts.find(result => result.status === 'PASS')).toMatchObject({
      acceptedIdentity, kind: 'newAcceptance',
    });
    expect(acceptedIdentity).not.toBe(hash(JSON.parse(original).receipt.payload));
    state.now += 120_000;
    const reopened = compose(false, directory);
    try {
      expect(await reopened.preflight.recordQualification(input)).toMatchObject({
        status: 'PASS', kind: 'historicalReuse', evidenceDigest: acceptedIdentity,
      });
      expect(reopened.graph).not.toHaveBeenCalled();
      expect(reopened.signPass).not.toHaveBeenCalled();
      expect(await reopened.preflight.recordQualification(timedQualification())).toMatchObject({
        status: 'BLOCKED', code: 'ROUTED_PASS_CONFLICT',
      });
      expect(await readFile(file, 'utf8')).toBe(original);
    } finally { state.now = time; }
  });
});

it.each([
  ['expired at 60,001 ms', -60_001, 0, 'BLOCKED'],
  ['at the 60,000 ms limit', -60_000, 0, 'PASS'],
  ['provider time after signing', 0, -1, 'BLOCKED'],
  ['future signature and provider time', 1, 1, 'BLOCKED'],
] as const)('uses provider chronology with observations %s', async (_, observed, signed, status) => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    expect(await preflight.recordQualification(timedQualification(time + observed, time + signed))).toMatchObject({ status });
    expect(signPass).toHaveBeenCalledTimes(status === 'PASS' ? 1 : 0);
  });
});

it('blocks an observation expiring in asynchronous verification and never signs PASS', async () => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    const input = timedQualification(time - 60_000);
    state.fault = { path: '', change: value => { state.now = time + 1; return value; } };
    try {
      expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(signPass).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([]);
    } finally { state.fault = undefined; state.now = time; }
  });
});

it('blocks signing delay beyond evidence freshness before any durable write', async () => {
  await withPassStore(async directory => {
    const { preflight, signPass } = compose(false, directory);
    signPass.mockImplementationOnce(async payload => {
      state.now++;
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    try {
      expect(await preflight.recordQualification(timedQualification(time - 60_000))).toMatchObject({ status: 'BLOCKED' });
      expect(await readdir(directory)).toEqual([]);
    } finally { state.now = time; }
  });
});

it.each(['truncated', 'unsigned', 'noncanonical', 'tampered evidence', 'wrong role', 'replaced key', 'wrong phase', 'wrong source', 'wrong database'] as const)(
  'preserves and rejects %s PASS files on restart', async damage => {
    await withPassStore(async directory => {
      const input = timedQualification();
      const file = join(directory, `${routedPassScope(input.jobs)}.initialPass.json`);
      const recorded = compose(false, directory);
      expect(await recorded.preflight.recordQualification(input)).toMatchObject({ status: 'PASS' });
      const original = await readFile(file, 'utf8');
      const envelope = JSON.parse(original);
      const signed = JSON.parse(envelope.receipt.payload);
      if (damage === 'wrong phase') signed.kind = 'article-watcher-routed-finalPass-v1';
      if (damage === 'wrong source') signed.sourceSha = 'f'.repeat(40);
      if (damage === 'wrong database') signed.databaseId = 'other-db';
      const payload = canonicalJson(signed);
      const key = damage === 'replaced key' ? generateKeyPairSync('ed25519').privateKey :
        pairs.get(damage === 'wrong role' ? 'owner' : 'reviewer')!.privateKey;
      envelope.receipt = { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
      if (damage === 'tampered evidence') envelope.evidence = envelope.evidence.replace('fixture-provider', 'tampered');
      const corrupted = damage === 'truncated' ? original.slice(0, 50) : damage === 'unsigned' ?
        canonicalJson({ status: 'PASS' }) : damage === 'noncanonical' ? original + '\n' : canonicalJson(envelope);
      await writeFile(file, corrupted);
      if (!['truncated', 'noncanonical'].includes(damage)) {
        const signedSeal = JSON.parse(await readFile(file + '.accepted', 'utf8'));
        const sealPayload = JSON.parse(signedSeal.payload);
        sealPayload.subject.pendingRecordDigest = digest(JSON.parse(corrupted));
        const payload = canonicalJson(sealPayload);
        await writeFile(file + '.accepted', canonicalJson({
          payload, signature: sign(null, Buffer.from(payload), acceptanceKeys.privateKey).toString('base64'),
        }));
      }
      const restarted = compose(false, directory);
      expect(await restarted.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(restarted.signPass).not.toHaveBeenCalled();
      expect(restarted.graph).not.toHaveBeenCalled();
      expect(await readFile(file, 'utf8')).toBe(corrupted);
    });
  });

it('holds a competing interrupted exclusive write without repairing the slot', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const file = join(directory, `${routedPassScope(input.jobs)}.initialPass.json`);
    const { preflight, signPass } = compose(false, directory);
    signPass.mockImplementationOnce(async payload => {
      await writeFile(file, '{"evidence":', { flag: 'wx', mode: 0o600 });
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
    const restarted = compose(false, directory);
    expect(await restarted.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
    expect(restarted.signPass).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('{"evidence":');
  });
});

it('requires authentic qualification execution before final recording or singleton renewal', async () => {
  await withPassStore(async directory => {
    const { preflight, graph } = compose(false, directory);
    const input = timedQualification();
    expect(await preflight.renewSingleton({ scope: routedPassScope(input.jobs), job: input.jobs[0],
      peer: { state: 'ready' }, peerReceipt: input.approval })).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_INITIAL_PASS_REQUIRED',
    });
    expect(graph).not.toHaveBeenCalled();
    expect(await preflight.recordQualification(input)).toMatchObject({ status: 'PASS' });
    graph.mockClear();
    expect(await preflight.renewSingleton({ scope: routedPassScope(input.jobs), job: input.jobs[0],
      peer: { state: 'ready' }, peerReceipt: input.approval })).toMatchObject({
      status: 'BLOCKED', code: 'ROUTED_FINAL_PASS_REQUIRED',
    });
    expect(graph).not.toHaveBeenCalled();
  });
});

it.each(['expiry', 'withdrawal'] as const)('preserves an unaccepted record on %s during staged read-back', async failure => {
  await withPassStore(async directory => {
    const input = timedQualification(time - 60_000);
    const scope = routedPassScope(input.jobs);
    const pending = `${scope}.initialPass.json`;
    const { preflight } = compose(false, directory, async proof => {
      if ((await readdir(directory)).includes(pending)) {
        if (failure === 'expiry') state.now = time + 1;
        else state.withdrawn = proof;
      }
    });
    try {
      expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(await readdir(directory)).toEqual([pending]);
    } finally { state.now = time; state.withdrawn = ''; }
    expect(await compose(false, directory).preflight.recordQualification(input))
      .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_PASS_UNSETTLED' });
  });
});

it.each(['supersession', 'revocation', 'intake row'] as const)('holds initial PASS on real pre-pin %s during signing', async change => {
  const originalFixtures = state.fixtures;
  const originalQualification = state.qualification;
  try {
    await setUpPair();
    await withPassStore(async directory => {
      const { preflight, signPass } = compose(false, directory);
      const input = timedQualification();
      signPass.mockImplementationOnce(async payload => {
        if (change === 'supersession') await state.fixtures[1].supersede();
        else if (change === 'revocation') await state.fixtures[1].revoke();
        else await state.fixtures[0].db.prepare("INSERT INTO local_article_journeys VALUES (?, ?, 'received', NULL, NULL, '{}')")
          .bind(binding(input.jobs[1]).key, '8'.repeat(64)).run();
        return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
      });
      expect(await preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(await readdir(directory)).toEqual([`${routedPassScope(input.jobs)}.initialPass.json`]);
      expect(await compose(false, directory).preflight.recordQualification(input))
        .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_PASS_UNSETTLED' });
    });
  } finally {
    if (state.fixtures !== originalFixtures) await state.fixtures[0].close();
    state.fixtures = originalFixtures;
    state.qualification = originalQualification;
  }
});


it('rejects a fabricated seal over a genuinely signed pending record after failed local verification', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const file = join(directory, `${routedPassScope(input.jobs)}.initialPass.json`);
    const guard = vi.spyOn(state.fixtures[1].policies, 'matchesRouteFence');
    const candidate = compose(false, directory);
    candidate.signPass.mockImplementationOnce(async payload => {
      guard.mockResolvedValue(false);
      return sign(null, Buffer.from(payload), pairs.get('reviewer')!.privateKey).toString('base64');
    });
    try { expect(await candidate.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' }); }
    finally { guard.mockRestore(); }
    const envelope = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file + '.accepted', canonicalJson({ recordDigest: digest(envelope), acceptedAt: time }), { mode: 0o600 });
    expect(await compose(false, directory).preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
  });
});

it.each(['wrong role', 'missing', 'tampered time', 'copied record', 'other phase', 'other scope', 'wrong candidate',
  'wrong D1', 'interrupted'] as const)('rejects %s acceptance after restart', async attack => {
  await withPassStore(async directory => withPassStore(async other => {
    const input = timedQualification();
    const scope = routedPassScope(input.jobs);
    const path = join(directory, `${scope}.initialPass.json.accepted`);
    const first = await compose(false, directory).preflight.recordQualification(input);
    expect(first).toMatchObject({ status: 'PASS', kind: 'newAcceptance' });
    if (first.status !== 'PASS') throw new Error(first.code);
    expect(first.resultDigest).not.toBe(first.approvalDigest);
    expect(first.verifiedEvidenceDigest).not.toBe(first.inputDigest);
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    const parsed = JSON.parse(receipt.payload);
    if (attack === 'missing') await rm(path);
    else if (attack === 'interrupted') await writeFile(path, '{"payload":');
    else if (attack === 'copied record') {
      expect(await compose(false, other).preflight.recordQualification(timedQualification(time - 1)))
        .toMatchObject({ status: 'PASS' });
      await writeFile(path, await readFile(join(other, `${scope}.initialPass.json.accepted`)));
    } else {
      if (attack === 'tampered time') { parsed.issuedAt++; parsed.expiresAt++; }
      if (attack === 'other phase') parsed.subject.phase = 'finalPass';
      if (attack === 'other scope') parsed.subject.scope = 'a'.repeat(64);
      if (attack === 'wrong candidate') parsed.sourceSha = 'b'.repeat(40);
      if (attack === 'wrong D1') parsed.databaseId = 'wrong-db';
      const payload = canonicalJson(parsed);
      const key = attack === 'wrong role' ? pairs.get('reviewer')!.privateKey : acceptanceKeys.privateKey;
      await writeFile(path, canonicalJson({ payload, signature: attack === 'tampered time' ? receipt.signature :
        sign(null, Buffer.from(payload), key).toString('base64') }));
    }
    const restarted = compose(false, directory);
    state.now = time + 10;
    try {
      expect(await restarted.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED' });
      expect(restarted.signPass).not.toHaveBeenCalled();
      expect(restarted.graph).not.toHaveBeenCalled();
    } finally { state.now = time; }
  }));
});

it('rejects a withdrawn authenticated acceptance on exact historical reuse', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const accepted = await compose(false, directory).preflight.recordQualification(input);
    if (accepted.status !== 'PASS') throw new Error(accepted.code);
    state.withdrawn = accepted.acceptedIdentity;
    try {
      expect(await compose(false, directory).preflight.recordQualification(input))
        .toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' });
    } finally { state.withdrawn = ''; }
  });
});

it('rechecks setup withdrawal after the last initial journal callback', async () => {
  await withPassStore(async directory => {
    const input = timedQualification();
    const candidate = compose(false, directory, undefined, async () => { state.withdrawn = hash(input.jobs[1].receipts.setup.payload); });
    try { expect(await candidate.preflight.recordQualification(input)).toMatchObject({ status: 'BLOCKED', code: 'ROUTED_AUTHORITY_WITHDRAWN' }); }
    finally { state.withdrawn = ''; }
  });
});
