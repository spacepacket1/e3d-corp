import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { appendEvent, verifyEventChain, readAllEventRecords, withEventsLockAsync } from '../lib/events/store.js';
import {
  reserveSpend, reserveSpendWithinLock, settleSpend, releaseReservation, resolveUnknownSpend, pauseCampaign, resumeCampaign,
  getCampaignLedger, checkCampaignActive, deriveIdempotencyKey, CAMPAIGN_EVENT
} from '../lib/growth/ledger.js';
import { campaignPolicyDigest } from '../lib/growth/campaignPolicy.js';
import { NOW, USD, tmpDir, policy, config, req, quote } from './helpers/growthFixtures.js';

// Writes an activation event directly (the real approve+confirm path is covered in growthActivation.test.js).
function activate(dataDir, p = policy(), cap = p.lifetimeBudgetMicrousd) {
  appendEvent(dataDir, {
    type: CAMPAIGN_EVENT.ACTIVATED, source: 'test', subject: { type: 'campaign', id: p.campaignId },
    payload: { campaignId: p.campaignId, proposalId: 'p1', policyDigest: campaignPolicyDigest(p), policyVersion: 1, lifetimeBudgetMicrousd: cap, mode: 'live', confirmedBy: 't' },
    correlationId: `campaign:${p.campaignId}`
  });
}
const setup = (p = policy()) => { const dataDir = tmpDir(); activate(dataDir, p); return { dataDir, cfg: config([p]) }; };
const reserve = (dataDir, cfg, o) => reserveSpend(dataDir, cfg, req(o), { now: NOW });

test('exact cap is granted; one micro-USD over is refused', async () => {
  const p = policy({ lifetimeBudgetMicrousd: 3 * USD });
  const { dataDir, cfg } = setup(p);
  for (let i = 0; i < 3; i += 1) assert.equal((await reserve(dataDir, cfg, { maxMicrousd: USD })).granted, true);
  const over = await reserve(dataDir, cfg, { maxMicrousd: 1 });
  assert.equal(over.granted, false);
  assert.equal(over.code, 'campaign-cap');
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').remainingMicrousd, 0);
});

test('settling below the reservation frees the difference; settling is idempotent', async () => {
  const p = policy({ lifetimeBudgetMicrousd: 2 * USD });
  const { dataDir, cfg } = setup(p);
  const a = await reserve(dataDir, cfg, { maxMicrousd: USD });
  await reserve(dataDir, cfg, { maxMicrousd: USD });
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 1 })).granted, false);
  await settleSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: 400_000 });
  await settleSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: 400_000 });
  await assert.rejects(settleSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: 1 }), /already settled/);
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 600_000 })).granted, true);
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 1 })).granted, false);
});

test('actual cost above the reservation is recorded truthfully and auto-pauses the campaign', async () => {
  const { dataDir, cfg } = setup();
  const a = await reserve(dataDir, cfg, { maxMicrousd: USD });
  const r = await settleSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: 3 * USD });
  assert.equal(r.paused, true);
  const l = getCampaignLedger(dataDir, cfg, 'camp-a');
  assert.equal(l.committedMicrousd, 3 * USD);
  assert.equal(l.paused, true);
  assert.equal((await reserve(dataDir, cfg, {})).code, 'paused');
});

test('retries with the same idempotency key never reserve twice; changed parameters are an error', async () => {
  const { dataDir, cfg } = setup();
  const a = await reserve(dataDir, cfg, { idempotencyKey: 'same' });
  const b = await reserve(dataDir, cfg, { idempotencyKey: 'same' });
  assert.equal(b.replayed, true);
  assert.equal(b.reservationId, a.reservationId);
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').reservedMicrousd, USD);
  await assert.rejects(reserve(dataDir, cfg, { idempotencyKey: 'same', maxMicrousd: 2 * USD }), /different parameters/);
});

test('stale, missing or future-dated price quotes are refused (fail closed)', async () => {
  const { dataDir, cfg } = setup();
  const old = new Date(NOW.getTime() - 301_000);
  assert.equal((await reserve(dataDir, cfg, { priceQuote: quote(old) })).code, 'stale-quote');
  assert.equal((await reserve(dataDir, cfg, { priceQuote: undefined })).code, 'stale-quote');
  assert.equal((await reserve(dataDir, cfg, { priceQuote: quote(new Date(NOW.getTime() + 3_600_000)) })).code, 'stale-quote');
  assert.equal((await reserve(dataDir, cfg, { priceQuote: { asOf: NOW.toISOString(), ttlSeconds: 0 } })).code, 'stale-quote');
  assert.equal((await reserve(dataDir, cfg, { priceQuote: quote(new Date(NOW.getTime() - 299_000)) })).granted, true);
});

test('unknown billing keeps the worst case reserved until a human resolves it', async () => {
  const p = policy({ lifetimeBudgetMicrousd: 2 * USD });
  const { dataDir, cfg } = setup(p);
  const a = await reserve(dataDir, cfg, { maxMicrousd: USD });
  assert.equal((await settleSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: undefined })).state, 'unknown');
  let l = getCampaignLedger(dataDir, cfg, 'camp-a');
  assert.equal(l.unknownCharges, 1);
  assert.equal(l.reservedMicrousd, USD);
  assert.throws(() => releaseReservation(dataDir, { reservationId: a.reservationId, confirmedNoCharge: false, confirmedBy: 'h', reason: 'x', evidence: 'invoice INV-0001' }), /confirmedNoCharge/);
  await resolveUnknownSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: 250_000, resolvedBy: 'h', reason: 'provider invoice', evidence: 'invoice INV-0002' });
  l = getCampaignLedger(dataDir, cfg, 'camp-a');
  assert.deepEqual([l.unknownCharges, l.reservedMicrousd, l.committedMicrousd], [0, 0, 250_000]);
});

test('only a human-confirmed no-charge releases a reservation', async () => {
  const p = policy({ lifetimeBudgetMicrousd: USD });
  const { dataDir, cfg } = setup(p);
  const a = await reserve(dataDir, cfg, { maxMicrousd: USD });
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 1 })).granted, false);
  assert.throws(() => releaseReservation(dataDir, { reservationId: a.reservationId, confirmedNoCharge: 'yes', confirmedBy: 'h', reason: 'r', evidence: 'invoice INV-0001' }), /confirmedNoCharge/);
  await releaseReservation(dataDir, { reservationId: a.reservationId, confirmedNoCharge: true, confirmedBy: 'h', reason: 'provider confirms none', evidence: 'invoice INV-0001' });
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: USD })).granted, true);
});

test('crash recovery: a reservation with no settlement survives restart and still counts against the cap', async () => {
  const p = policy({ lifetimeBudgetMicrousd: USD });
  const { dataDir, cfg } = setup(p);
  const a = await reserve(dataDir, cfg, { maxMicrousd: USD }); // process "crashes" before charging or settling
  // A fresh process only has the event log:
  const l = getCampaignLedger(dataDir, cfg, 'camp-a');
  assert.equal(l.reservedMicrousd, USD);
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 1 })).code, 'campaign-cap');
  // retry after crash with the same key replays rather than double-reserving
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: USD, idempotencyKey: readAllEventRecords(dataDir).find((e) => e.type === CAMPAIGN_EVENT.RESERVED).payload.idempotencyKey })).reservationId, a.reservationId);
  assert.equal(verifyEventChain(dataDir).valid, true);
});

test('account-wide contention: two campaigns sharing a provider account cannot exceed the account cap', async () => {
  const mk = (campaignId) => {
    const p = policy({ campaignId, lifetimeBudgetMicrousd: 10 * USD });
    p.allowedProviders[0].accountCapMicrousd = 3 * USD;
    return p;
  };
  const a = mk('camp-a'); const b = mk('camp-b');
  const dataDir = tmpDir(); activate(dataDir, a); activate(dataDir, b);
  const cfg = config([a, b]);
  const results = [];
  for (const id of ['camp-a', 'camp-b', 'camp-a', 'camp-b']) results.push(await reserve(dataDir, cfg, { campaignId: id, maxMicrousd: USD }));
  assert.deepEqual(results.map((r) => r.granted), [true, true, true, false]);
  assert.equal(results[3].code, 'account-cap');
});

test('parallel in-process workers cannot overspend', async () => {
  const p = policy({ lifetimeBudgetMicrousd: 5 * USD });
  const { dataDir, cfg } = setup(p);
  const results = await Promise.all(Array.from({ length: 20 }, () => reserve(dataDir, cfg, { maxMicrousd: USD })));
  assert.equal(results.filter((r) => r.granted).length, 5);
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').reservedMicrousd, 5 * USD);
});

function runWorker(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../test-support/growthWorker.js', import.meta.url).pathname, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`worker exited ${code}`))));
  });
}

test('parallel OS processes cannot overspend (real lock contention)', async () => {
  const p = policy({ lifetimeBudgetMicrousd: 6 * USD });
  const { dataDir, cfg } = setup(p);
  const outcomes = (await Promise.all([1, 2, 3, 4].map((id) => runWorker([dataDir, JSON.stringify(cfg), '4', String(USD), String(id)])))).flat();
  assert.equal(outcomes.filter((o) => o === 'granted').length, 6);
  assert.equal(outcomes.filter((o) => o === 'campaign-cap').length, 10);
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').reservedMicrousd, 6 * USD);
  assert.equal(verifyEventChain(dataDir).valid, true);
});

test('pause blocks new spend immediately; resume is explicit; reads and settlement of in-flight work still work', async () => {
  const { dataDir, cfg } = setup();
  const a = await reserve(dataDir, cfg, {});
  pauseCampaign(dataDir, { campaignId: 'camp-a', reason: 'operator stop', actor: 'h' });
  assert.equal((await reserve(dataDir, cfg, {})).code, 'paused');
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 0, providerId: 'mock-free' })).code, 'paused');
  assert.equal(checkCampaignActive(dataDir, cfg, 'camp-a').code, 'paused');
  await settleSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: 100 }); // in-flight reconciliation is allowed
  resumeCampaign(dataDir, { campaignId: 'camp-a', reason: 'cleared', actor: 'h' });
  assert.equal((await reserve(dataDir, cfg, {})).granted, true);
});

test('zero-budget dry run: nothing paid is ever granted; zero-cost free operations are allowed and recorded', async () => {
  const p = policy({ mode: 'dry-run', lifetimeBudgetMicrousd: 0 });
  const dataDir = tmpDir(); const cfg = config([p]);
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 1 })).code, 'dry-run');
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 0, providerId: 'mock-free', idempotencyKey: 'z' })).granted, true);
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').approvedCapMicrousd, 0);
});

test('disabled by default: no acquisition block, disabled feature, disabled campaign, unknown campaign all refuse', async () => {
  const dataDir = tmpDir();
  assert.equal((await reserve(dataDir, { name: 'x' }, {})).code, 'feature-disabled');
  assert.equal((await reserve(dataDir, { acquisition: { enabled: false, campaigns: [policy()] } }, {})).code, 'feature-disabled');
  assert.equal((await reserve(dataDir, config([policy({ enabled: false })]), {})).code, 'campaign-disabled');
  assert.equal((await reserve(dataDir, config([policy()]), { campaignId: 'nope' })).code, 'unknown-campaign');
  assert.equal((await reserve(dataDir, config([policy()]), {})).code, 'not-activated');
});

test('editing the policy after approval (e.g. raising the cap) invalidates the approval', async () => {
  const { dataDir } = setup();
  const raised = config([policy({ lifetimeBudgetMicrousd: 500 * USD })]);
  assert.equal((await reserve(dataDir, raised, {})).code, 'policy-changed');
});

test('approved cap is the lower of config and approval; provider and per-call limits are enforced', async () => {
  const p = policy({ lifetimeBudgetMicrousd: 10 * USD });
  const dataDir = tmpDir(); activate(dataDir, p, 2 * USD);
  const cfg = config([p]);
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 3 * USD })).code, 'per-call-max');
  assert.equal((await reserve(dataDir, cfg, { providerId: 'other' })).code, 'provider-not-allowed');
  assert.equal((await reserve(dataDir, cfg, { providerId: 'mock-free', maxMicrousd: 5 })).code, 'free-provider-charged');
  for (let i = 0; i < 2; i += 1) assert.equal((await reserve(dataDir, cfg, { maxMicrousd: USD })).granted, true);
  assert.equal((await reserve(dataDir, cfg, { maxMicrousd: 1 })).code, 'campaign-cap');
});

test('money must be an integer: fractional and negative amounts throw', async () => {
  const { dataDir, cfg } = setup();
  for (const bad of [0.5, -1, '1', NaN]) await assert.rejects(reserve(dataDir, cfg, { maxMicrousd: bad }), /maxMicrousd/);
});

test('lock unavailable fails closed (refusal, not a grant)', async () => {
  const { dataDir, cfg } = setup();
  const held = withEventsLockAsync(dataDir, () => new Promise((r) => setTimeout(r, 5600)));
  const r = await reserve(dataDir, cfg, {});
  assert.equal(r.granted, false);
  assert.equal(r.code, 'lock-unavailable');
  await held;
});

test('the within-lock variant works from inside a held lock (as executors under decideProposal require)', async () => {
  const { dataDir, cfg } = setup();
  const r = await withEventsLockAsync(dataDir, async () => reserveSpendWithinLock(dataDir, cfg, req(), { now: NOW }));
  assert.equal(r.granted, true);
});

test('ledger events live in the hash chain and carry no contact data', async () => {
  const { dataDir, cfg } = setup();
  await reserve(dataDir, cfg, {});
  assert.equal(verifyEventChain(dataDir).valid, true);
  const text = JSON.stringify(readAllEventRecords(dataDir).filter((e) => e.type.startsWith('campaign.spend')));
  assert.doesNotMatch(text, /@/);
});

test('release and resolve require cited evidence', async () => {
  const { dataDir, cfg } = setup();
  const a = await reserve(dataDir, cfg, {});
  assert.throws(() => releaseReservation(dataDir, { reservationId: a.reservationId, confirmedNoCharge: true, confirmedBy: 'h', reason: 'r' }), /evidence/);
  assert.throws(() => releaseReservation(dataDir, { reservationId: a.reservationId, confirmedNoCharge: true, confirmedBy: 'h', reason: 'r', evidence: 'ok' }), /evidence/);
  await settleSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: undefined });
  assert.throws(() => resolveUnknownSpend(dataDir, { reservationId: a.reservationId, actualMicrousd: 1, resolvedBy: 'h', reason: 'r' }), /evidence/);
});

test('derived idempotency keys are stable per intent, so a retry loop cannot re-reserve', async () => {
  const { dataDir, cfg } = setup();
  const key = () => deriveIdempotencyKey('camp-a', 'find-contact', 'company:example.com');
  assert.equal(key(), key());
  assert.notEqual(key(), deriveIdempotencyKey('camp-a', 'find-contact', 'company:other.com'));
  const ids = new Set();
  for (let i = 0; i < 5; i += 1) ids.add((await reserve(dataDir, cfg, { idempotencyKey: key() })).reservationId);
  assert.equal(ids.size, 1);
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').reservedMicrousd, USD);
});
