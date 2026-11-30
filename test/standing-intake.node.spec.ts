import { expect, it } from 'vitest';
import { canonicalJson, sha256 } from '../src/routing/canonical';
import { currentStandingGrant, type StandingCompany } from '../src/standing-intake';

it('denies disabled, expired, withdrawn and changed standing grants', async () => {
  const payload = {
    issuer: 'article-watcher-offline-fixture', reference: 'fixture-grant',
    company: 'company-1', namespace: { tenant: 'tenant', site: 'site', drive: 'drive', rootId: 'root',
      companyId: 'company', rawParentId: 'raw', readyParentId: 'ready', archiveParentId: 'archive' },
    revision: '1', validFrom: 1, validUntil: 10,
    stages: ['admission', 'qualification', 'preparation'] as const,
    destinations: { wordpress: 'fixture-wp', team: 'fixture-team', channel: 'fixture-channel' },
  };
  const config: StandingCompany = {
    company: payload.company, companyId: 'company', rawParentId: 'raw', enabled: true,
    standingGrant: { payload, digest: await sha256(canonicalJson(payload)) },
  };
  const pin = config.standingGrant!;
  expect(await currentStandingGrant(config, payload.namespace, 5)).toEqual(pin);
  const malformed = { ...payload, stages: 'admissionqualification' as unknown as typeof payload.stages };
  expect(await currentStandingGrant({ ...config, standingGrant: {
    payload: malformed, digest: await sha256(canonicalJson(malformed)),
  } }, payload.namespace, 5)).toBeNull();
  expect(await currentStandingGrant(config, payload.namespace, 10)).toBeNull();
  expect(await currentStandingGrant({ ...config, enabled: false }, payload.namespace, 5)).toBeNull();
  expect(await currentStandingGrant({ ...config, standingGrant: undefined }, payload.namespace, 5)).toBeNull();
  expect(await currentStandingGrant({ ...config, standingGrant: { ...pin, withdrawn: true } }, payload.namespace, 5)).toBeNull();
  expect(await currentStandingGrant(config, { ...payload.namespace, drive: 'other' }, 5)).toBeNull();
  expect(await currentStandingGrant({ ...config, standingGrant: {
    ...pin, payload: { ...payload, revision: '2' },
  } }, payload.namespace, 5)).toBeNull();
});
