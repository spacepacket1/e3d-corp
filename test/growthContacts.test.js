import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readAllEventRecords, verifyEventChain } from '../lib/events/store.js';
import { appendEvent } from '../lib/events/store.js';
import { canonicalDomain, normalizeEmail, contactRefFor } from '../lib/growth/identity.js';
import { candidatesFromCsv } from '../lib/growth/csvSource.js';
import { ingestCandidates, getQueue, assessContact } from '../lib/growth/intake.js';
import { suppressEmail, suppressDomain, isSuppressed } from '../lib/growth/suppression.js';
import { deleteContact, getContact, listContactRefs, purgeInactiveContacts } from '../lib/growth/contactStore.js';
import { validateEvidence } from '../lib/growth/evidence.js';
import { runProviderOperation } from '../lib/growth/providers.js';
import { createMockProvider } from '../lib/growth/mockProvider.js';
import { getCampaignLedger, CAMPAIGN_EVENT, settleSpend, foldSpend } from '../lib/growth/ledger.js';
import { campaignPolicyDigest } from '../lib/growth/campaignPolicy.js';
import { NOW, USD, tmpDir, policy, config } from './helpers/growthFixtures.js';

const TODAY = NOW.toISOString();
const CSV = (rows) => `company,domain,email,name,title,source_url,jurisdiction,verification_status,verified_at,permitted\n${rows.join('\n')}`;
const row = (d, e, o = {}) => `Co ${d},${d},${e},Pat Example,CTO,https://${d}/about,${o.j ?? 'US'},${o.v ?? 'valid'},${o.at ?? TODAY},${o.p ?? 'yes'}`;
const cfg = () => config([policy({ allowedSources: ['operator-csv', 'mock-enrich'] })]);
const ingest = (dataDir, rows, c = cfg()) => ingestCandidates(dataDir, c, 'camp-a', candidatesFromCsv(CSV(rows), { importedAt: NOW }).candidates, { now: NOW });

test('normalization: domains, addresses, free-mail and opaque refs', () => {
  assert.equal(canonicalDomain('https://WWW.Example.COM/path?q=1'), 'example.com');
  assert.equal(canonicalDomain('192.168.0.1'), null);
  assert.equal(canonicalDomain('not a domain'), null);
  assert.equal(normalizeEmail(' Pat@Example.com '), 'pat@example.com');
  assert.equal(normalizeEmail('no-at-sign'), null);
  assert.equal(normalizeEmail('a b@example.com'), null);
  const dir = tmpDir();
  assert.equal(contactRefFor(dir, 'pat@example.com'), contactRefFor(dir, 'pat@example.com'));
  assert.notEqual(contactRefFor(dir, 'pat@example.com'), contactRefFor(tmpDir(), 'pat@example.com'));
  assert.match(contactRefFor(dir, 'pat@example.com'), /^ct_[0-9a-f]{24}$/);
});

test('a verified, licensed, in-jurisdiction business contact is queued', () => {
  const dir = tmpDir();
  const [r] = ingest(dir, [row('acme.example', 'pat@acme.example')]);
  assert.equal(r.eligible, true);
  assert.deepEqual(getQueue(dir, 'camp-a').map((q) => q.companyDomain), ['acme.example']);
});

test('blockers: unknown/catch-all/stale verification, personal address, wrong jurisdiction, research-only, stale evidence', () => {
  const dir = tmpDir();
  const old = new Date(NOW.getTime() - 20 * 86_400_000).toISOString();
  const cases = [
    [row('a.example', 'x@a.example', { v: 'unknown' }), 'not-verified'],
    [row('b.example', 'x@b.example', { v: 'catch-all' }), 'not-verified'],
    [row('c.example', 'x@c.example', { at: old }), 'stale-verification'],
    [row('d.example', 'someone@gmail.com'), 'personal-address'],
    [row('e.example', 'x@e.example', { j: 'DE' }), 'jurisdiction-not-allowed'],
    [row('f.example', 'x@f.example', { p: 'no' }), 'use-not-permitted'],
    [row('g.example', 'x@other-company.example'), 'address-not-at-company-domain']
  ];
  for (const [line, code] of cases) {
    const [r] = ingest(dir, [line]);
    assert.equal(r.eligible, false, line);
    assert.ok(r.blockers.includes(code), `${code} in ${r.blockers}`);
  }
  assert.equal(getQueue(dir, 'camp-a').length, 0);
});

test('stale evidence (older than the age limit) blocks', () => {
  const dir = tmpDir();
  const candidates = candidatesFromCsv(CSV([row('h.example', 'x@h.example')]), { importedAt: new Date(NOW.getTime() - 40 * 86_400_000) }).candidates;
  const [r] = ingestCandidates(dir, cfg(), 'camp-a', candidates, { now: NOW });
  assert.ok(r.blockers.includes('stale-evidence'));
});

test('invalid evidence (no license, bad URL, missing time) cannot make a contact eligible', () => {
  const bad = { providerId: 'operator-csv', sourceUrl: 'ftp://x', retrievedAt: 'nope', permittedUse: 'business-contact-outreach', companyDomain: 'a.example' };
  assert.equal(validateEvidence(bad).valid, false);
  const dir = tmpDir();
  const [r] = ingestCandidates(dir, cfg(), 'camp-a', [{ companyDomain: 'a.example', email: 'x@a.example', jurisdiction: 'US', verification: { status: 'valid', verifiedAt: TODAY }, evidence: [bad] }], { now: NOW });
  assert.ok(r.blockers.includes('no-valid-evidence'));
});

test('duplicates collapse: same address merges evidence once; a second contact at the same company is blocked', () => {
  const dir = tmpDir();
  ingest(dir, [row('acme.example', 'pat@acme.example')]);
  const [dup] = ingest(dir, [row('acme.example', 'PAT@acme.example')]);
  assert.equal(dup.status, 'duplicate-merged');
  assert.equal(listContactRefs(dir).length, 1);
  assert.equal(getQueue(dir, 'camp-a').length, 1);
  const [second] = ingest(dir, [row('acme.example', 'lee@acme.example')]);
  assert.equal(second.eligible, false);
  assert.ok(second.blockers.includes('company-already-has-contact'));
  assert.equal(getQueue(dir, 'camp-a').length, 1);
});

test('maxContacts caps the queue', () => {
  const dir = tmpDir();
  const c = config([policy({ allowedSources: ['operator-csv'], maxContacts: 2, totalSendLimit: 2, dailySendLimit: 2 })]);
  const rs = ingest(dir, ['a', 'b', 'c'].map((n) => row(`${n}.example`, `x@${n}.example`)), c);
  assert.deepEqual(rs.map((r) => r.eligible), [true, true, false]);
  assert.ok(rs[2].blockers.includes('max-contacts-reached'));
});

test('suppression (address or whole domain) applies across campaigns and at re-assessment time', () => {
  const dir = tmpDir();
  const two = config([policy({ allowedSources: ['operator-csv'] }), policy({ campaignId: 'camp-b', allowedSources: ['operator-csv'] })]);
  suppressEmail(dir, 'Pat@Optout.example', 'opt-out', 'test');
  suppressDomain(dir, 'blocked.example', 'do-not-contact', 'test');
  const [a] = ingestCandidates(dir, two, 'camp-b', candidatesFromCsv(CSV([row('optout.example', 'pat@optout.example')]), { importedAt: NOW }).candidates, { now: NOW });
  assert.ok(a.blockers.includes('suppressed'));
  const [b] = ingest(dir, [row('blocked.example', 'x@blocked.example')], two);
  assert.ok(b.blockers.includes('suppressed'));
  // opt-out arriving AFTER queueing blocks on re-assessment (the check Phase 4 repeats before sending)
  const [ok] = ingest(dir, [row('later.example', 'x@later.example')], two);
  assert.equal(ok.eligible, true);
  suppressEmail(dir, 'x@later.example', 'opt-out', 'test');
  assert.ok(assessContact(dir, two, 'camp-a', ok.contactRef, NOW).blockers.some((x) => x.code === 'suppressed'));
  assert.equal(isSuppressed(dir, 'garbage'), true);
});

test('raw addresses and names never enter the hash-chained log; payloads are private files', () => {
  const dir = tmpDir();
  ingest(dir, [row('acme.example', 'pat@acme.example')]);
  suppressEmail(dir, 'pat@acme.example', 'opt-out', 'test');
  const log = JSON.stringify(readAllEventRecords(dir));
  assert.doesNotMatch(log, /pat@acme|Pat Example|pat@/i);
  const ref = listContactRefs(dir)[0];
  const file = path.join(dir, 'growth', 'contacts', `${ref}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'growth', '.salt')).mode & 0o777, 0o600);
  assert.equal(verifyEventChain(dir).valid, true);
});

test('deletion removes the payload, keeps the chain valid, and the contact can no longer be assessed; retention purges inactive', () => {
  const dir = tmpDir();
  const [r] = ingest(dir, [row('acme.example', 'pat@acme.example')]);
  assert.equal(deleteContact(dir, r.contactRef, { reason: 'privacy request', actor: 't' }).deleted, true);
  assert.equal(getContact(dir, r.contactRef), null);
  assert.throws(() => assessContact(dir, cfg(), 'camp-a', r.contactRef, NOW), /No contact payload/);
  assert.equal(verifyEventChain(dir).valid, true);
  assert.doesNotMatch(JSON.stringify(readAllEventRecords(dir)), /acme\.example.*pat@/);

  ingest(dir, [row('old.example', 'x@old.example')]);
  assert.deepEqual(purgeInactiveContacts(dir, { now: new Date(NOW.getTime() + 89 * 86_400_000) }).purged, []);
  assert.equal(purgeInactiveContacts(dir, { now: new Date(NOW.getTime() + 91 * 86_400_000) }).purged.length, 1);
  assert.equal(listContactRefs(dir).length, 0);
});

test('disabled / paused campaigns refuse intake; no external or paid action is possible from intake', () => {
  const dir = tmpDir();
  assert.throws(() => ingestCandidates(dir, { name: 'x' }, 'camp-a', []), /Refused/);
  assert.throws(() => ingestCandidates(dir, config([policy({ enabled: false })]), 'camp-a', []), /Refused/);
});

test('CSV: bad domains are reported, blanks stay null (nothing fabricated), embedded commas/quotes parse', () => {
  const text = CSV(['"Co, Inc",acme.example,pat@acme.example,"Pat ""P"" Example",CTO,https://acme.example,US,valid,' + TODAY + ',yes', 'X,,x@x.example,,,,,,,']);
  const { candidates, rejected } = candidatesFromCsv(text, { importedAt: NOW });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].companyName, 'Co, Inc');
  assert.equal(candidates[0].name, 'Pat "P" Example');
  assert.equal(rejected.length, 1);
  const minimal = candidatesFromCsv('domain,email\nm.example,a@m.example', { importedAt: NOW }).candidates[0];
  assert.equal(minimal.verification, null);
  assert.equal(minimal.jurisdiction, null);
  assert.equal(minimal.evidence[0].permittedUse, 'market-research-only');
});

// ---- provider wrapper -------------------------------------------------------------------------------------------

function liveSetup(overrides = {}) {
  const p = policy({ lifetimeBudgetMicrousd: 3 * USD, allowedSources: ['operator-csv', 'mock-enrich'], ...overrides });
  const dir = tmpDir();
  appendEvent(dir, { type: CAMPAIGN_EVENT.ACTIVATED, source: 't', subject: { type: 'campaign', id: 'camp-a' }, payload: { campaignId: 'camp-a', proposalId: 'p', policyDigest: campaignPolicyDigest(p), policyVersion: 1, lifetimeBudgetMicrousd: p.lifetimeBudgetMicrousd, mode: 'live', confirmedBy: 't' }, correlationId: 'campaign:camp-a' });
  return { dir, c: config([p]) };
}
const run = (s, provider, intentRef = 'company:a.example', operation = 'findContact') => runProviderOperation({ dataDir: s.dir, instanceConfig: s.c, provider, campaignId: 'camp-a', operation, args: { companyDomain: 'a.example' }, intentRef, now: NOW });

test('provider wrapper reserves before the call, settles actual cost, and never repeats a paid call for the same intent', async () => {
  const s = liveSetup();
  const provider = createMockProvider({ now: () => NOW, contacts: { 'a.example': { email: 'x@a.example' } } });
  const r = await run(s, provider);
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { email: 'x@a.example' });
  assert.equal(getCampaignLedger(s.dir, s.c, 'camp-a').committedMicrousd, USD);
  const again = await run(s, provider);
  assert.equal(again.ok, false);
  assert.equal(again.refused.code, 'already-attempted');
  assert.equal(provider.calls.length, 1);
});

test('the provider is never invoked when the ledger refuses (cap, dry-run, paused, disabled)', async () => {
  const s = liveSetup({ lifetimeBudgetMicrousd: 1 * USD });
  const provider = createMockProvider({ now: () => NOW });
  assert.equal((await run(s, provider, 'i1')).ok, true);
  const over = await run(s, provider, 'i2');
  assert.equal(over.refused.code, 'campaign-cap');
  assert.equal(provider.calls.length, 1);
  const dry = { dir: tmpDir(), c: config([policy({ mode: 'dry-run', lifetimeBudgetMicrousd: 0 })]) };
  const p2 = createMockProvider({ now: () => NOW });
  assert.equal((await run(dry, p2)).refused.code, 'dry-run');
  assert.equal(p2.calls.length, 0);
  assert.equal((await run({ dir: tmpDir(), c: { name: 'x' } }, p2)).refused.code, 'feature-disabled');
  assert.equal(p2.calls.length, 0);
});

test('a provider without a reliable maximum cost or price quote is refused', async () => {
  const s = liveSetup();
  const noCost = { ...createMockProvider({ now: () => NOW }), estimateMaxCostMicrousd: () => undefined };
  assert.equal((await run(s, noCost)).refused.code, 'unknown-cost');
  const noQuote = { ...createMockProvider({ now: () => NOW }), getPriceQuote: undefined };
  assert.equal((await run(s, noQuote)).refused.code, 'stale-quote');
});

test('provider failure is recorded; ambiguous failure keeps the worst case reserved; notCharged settles at zero', async () => {
  const s = liveSetup();
  const flaky = createMockProvider({ now: () => NOW, failOn: { findContact: 'throw' } });
  const r = await run(s, flaky, 'i1');
  assert.deepEqual([r.ok, r.failed, r.ambiguous], [false, true, true]);
  assert.equal(getCampaignLedger(s.dir, s.c, 'camp-a').unknownCharges, 1);
  assert.equal(getCampaignLedger(s.dir, s.c, 'camp-a').reservedMicrousd, USD);
  const clean = createMockProvider({ now: () => NOW, failOn: { findContact: 'notCharged' } });
  const r2 = await run(s, clean, 'i2');
  assert.equal(r2.ambiguous, false);
  assert.equal(getCampaignLedger(s.dir, s.c, 'camp-a').reservedMicrousd, USD); // only the first stays
  const failures = readAllEventRecords(s.dir).filter((e) => e.type === 'growth.provider.failed');
  assert.equal(failures.length, 2);
  assert.equal(foldSpend(readAllEventRecords(s.dir)).reservations.length, 2);
});

test('free provider operations cost nothing and need no price quote', async () => {
  const s = liveSetup();
  const free = createMockProvider({ id: 'mock-free', billing: 'free', contacts: { 'a.example': { email: 'x@a.example' } } });
  const r = await run(s, free);
  assert.equal(r.ok, true);
  assert.equal(getCampaignLedger(s.dir, s.c, 'camp-a').committedMicrousd, 0);
});
