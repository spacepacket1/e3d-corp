import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCampaignPolicy, validateAcquisitionConfig, campaignPolicyDigest } from '../lib/growth/campaignPolicy.js';
import { validateInstanceConfig } from '../lib/config.js';
import { policy } from './helpers/growthFixtures.js';
import fs from 'node:fs';

const errorsFor = (p) => validateCampaignPolicy(p).errors.join('\n');

test('a well-formed policy validates', () => {
  assert.deepEqual(validateCampaignPolicy(policy()), { valid: true, errors: [] });
});

test('unknown fields, including auto-refill, are rejected', () => {
  assert.match(errorsFor({ ...policy(), autoRefill: true }), /autoRefill: is not a supported field/);
  const p = policy();
  p.allowedProviders[0].autoTopUp = true;
  assert.match(errorsFor(p), /autoTopUp/);
});

test('currency must be USD; money must be a non-negative safe integer', () => {
  assert.match(errorsFor(policy({ currency: 'EUR' })), /currency/);
  assert.match(errorsFor({ ...policy(), currency: undefined }), /currency/);
  for (const bad of [0.5, -1, '50', NaN, 2 ** 60, null]) assert.match(errorsFor(policy({ lifetimeBudgetMicrousd: bad })), /lifetimeBudgetMicrousd/);
});

test('invalid ranges are rejected', () => {
  assert.match(errorsFor(policy({ dailySendLimit: 11, totalSendLimit: 10, maxContacts: 50 })), /dailySendLimit/);
  assert.match(errorsFor(policy({ totalSendLimit: 51, maxContacts: 50 })), /totalSendLimit/);
  assert.match(errorsFor(policy({ stopThresholds: { hardBounces: 0, complaints: 1, unsubscribeFailures: 1, authFailures: 1 } })), /hardBounces/);
  assert.match(errorsFor(policy({ mode: 'yolo' })), /mode/);
  assert.match(errorsFor(policy({ enabled: 'yes' })), /enabled/);
});

test('unbounded or usage-based billing is not representable; paid providers need provider-side caps', () => {
  const unbounded = policy();
  unbounded.allowedProviders[0] = { providerId: 'p', accountId: 'a', billing: 'usage-based' };
  assert.match(errorsFor(unbounded), /billing/);
  const noCap = policy();
  noCap.allowedProviders[0] = { providerId: 'p', accountId: 'a', billing: 'prepaid' };
  assert.match(errorsFor(noCap), /provider-side cap/);
  const noCall = policy();
  noCall.allowedProviders[0] = { providerId: 'p', accountId: 'a', billing: 'per-call-max', accountCapMicrousd: 5 };
  assert.match(errorsFor(noCall), /maxCallMicrousd/);
});

test('a positive budget with only free providers is rejected (no hidden spend path)', () => {
  assert.match(errorsFor(policy({ allowedProviders: [{ providerId: 'f', accountId: 'a', billing: 'free' }] })), /no paid provider/);
  assert.equal(validateCampaignPolicy(policy({ lifetimeBudgetMicrousd: 0, allowedProviders: [{ providerId: 'f', accountId: 'a', billing: 'free' }] })).valid, true);
});

test('digest ignores `enabled` but changes with any spend-relevant field', () => {
  const base = campaignPolicyDigest(policy());
  assert.equal(campaignPolicyDigest(policy({ enabled: false })), base);
  assert.notEqual(campaignPolicyDigest(policy({ lifetimeBudgetMicrousd: 51_000_000 })), base);
  assert.notEqual(campaignPolicyDigest(policy({ allowedJurisdictions: ['US', 'CA'] })), base);
});

test('acquisition block: absent is valid; duplicate ids and conflicting shared-account caps are rejected', () => {
  assert.equal(validateAcquisitionConfig(undefined).valid, true);
  assert.match(validateAcquisitionConfig({ enabled: true, campaigns: [policy(), policy()] }).errors.join(), /duplicate/);
  const other = policy({ campaignId: 'camp-b' });
  other.allowedProviders[0].accountCapMicrousd = 10_000_000;
  assert.match(validateAcquisitionConfig({ enabled: true, campaigns: [policy(), other] }).errors.join(), /conflicting accountCapMicrousd/);
});

test('existing instances are unchanged: the example config and a config without `acquisition` still validate', () => {
  const example = JSON.parse(fs.readFileSync(new URL('../examples/instance.example.json', import.meta.url), 'utf8'));
  assert.equal(example.acquisition, undefined);
  assert.equal(validateInstanceConfig(example).valid, true);
  const withBlock = { ...example, acquisition: { enabled: false, campaigns: [] } };
  assert.equal(validateInstanceConfig(withBlock).valid, true);
  const bad = { ...example, acquisition: { enabled: false, campaigns: [policy({ currency: 'EUR' })] } };
  assert.equal(validateInstanceConfig(bad).valid, false);
});
