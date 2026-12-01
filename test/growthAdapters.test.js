// CORP-GROWTH-07: Hunter/Apollo adapters and the discovery orchestrator. Synthetic fixtures only; fetch is faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHunterProvider } from '../lib/growth/adapters/hunter.js';
import { createApolloProvider } from '../lib/growth/adapters/apollo.js';
import { buildProvider } from '../lib/growth/adapters/index.js';
import { discoverContacts } from '../lib/growth/discovery.js';
import { runProviderOperation } from '../lib/growth/providers.js';
import { validateCampaignPolicy } from '../lib/growth/campaignPolicy.js';
import { foldSpend } from '../lib/growth/ledger.js';
import { readAllEventRecords } from '../lib/events/store.js';
import { isSuppressed } from '../lib/growth/suppression.js';
import { getQueue } from '../lib/growth/intake.js';
import { NOW, USD, tmpDir, config } from './helpers/growthFixtures.js';
import { activate, campaignPolicy } from './helpers/growthFlow.js';

const KEY = 'SECRETKEY-1234567890';
const CREDIT = 100_000; // $0.10 per credit (operator-attested in the policy)

// A fake fetch that records requests and answers from a handler. Never touches the network.
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {} });
    const out = await handler(new URL(url), init, calls.length);
    if (out instanceof Error) throw out;
    return new Response(out.raw ?? JSON.stringify(out.body ?? {}), { status: out.status ?? 200, headers: out.headers ?? {} });
  };
  fn.calls = calls;
  return fn;
}

const hunterEmails = (...emails) => ({ body: { data: { domain: 'acme.example', organization: 'Acme Example', emails } }, headers: { 'x-credits-used': '1' } });
const person = (over = {}) => ({
  value: 'pat@acme.example', type: 'personal', provenance: 'found', confidence: 90, first_name: 'Pat', last_name: 'Example', position: 'CTO',
  decision_maker: true, sources: [{ uri: 'https://acme.example/about', extracted_on: '2026-10-01' }], ...over
});
const hunter = (fetch, over = {}) => createHunterProvider({ apiKey: KEY, creditValueMicrousd: CREDIT, fetch, now: () => NOW, ...over });
const apollo = (fetch, over = {}) => createApolloProvider({ apiKey: KEY, creditValueMicrousd: CREDIT, fetch, now: () => NOW, ...over });

// ---------------- Hunter ----------------
test('hunter: key goes in the X-API-KEY header and never in the URL', async () => {
  const f = fakeFetch(() => hunterEmails(person()));
  await hunter(f).findContact({ companyDomain: 'acme.example' });
  assert.equal(f.calls[0].headers['X-API-KEY'], KEY);
  assert.ok(!f.calls[0].url.includes(KEY));
  assert.equal(new URL(f.calls[0].url).pathname, '/v2/domain-search');
  assert.equal(new URL(f.calls[0].url).searchParams.get('domain'), 'acme.example');
});

test('hunter: never uses an inferred (pattern-guessed) address; picks the highest-confidence found one', async () => {
  const f = fakeFetch(() => hunterEmails(
    person({ value: 'guess@acme.example', provenance: 'inferred', confidence: 99 }),
    person({ value: 'low@acme.example', confidence: 40, decision_maker: false }),
    person({ value: 'best@acme.example', confidence: 88 })));
  const r = await hunter(f).findContact({ companyDomain: 'acme.example' });
  assert.equal(r.value.email, 'best@acme.example');

  const only = fakeFetch(() => hunterEmails(person({ provenance: 'inferred' })));
  const none = await hunter(only).findContact({ companyDomain: 'acme.example' });
  assert.equal(none.value, null);
});

test('hunter: no seniority filter by default; founders rank above higher-confidence non-role addresses', async () => {
  const f = fakeFetch(() => hunterEmails(
    person({ value: 'ops@acme.example', position: 'Office Manager', confidence: 99, decision_maker: false }),
    person({ value: 'founder@acme.example', position: 'Co-founder', confidence: 70, decision_maker: false }),
    person({ value: 'dev@acme.example', position: 'Software Engineer', confidence: 95, decision_maker: false })));
  const r = await hunter(f).findContact({ companyDomain: 'acme.example' });
  assert.equal(new URL(f.calls[0].url).searchParams.has('seniority'), false, 'untagged founders at tiny companies must not be filtered out');
  assert.equal(r.value.email, 'founder@acme.example');
  await hunter(f).findContact({ companyDomain: 'acme.example', seniority: 'executive' });
  assert.equal(new URL(f.calls[1].url).searchParams.get('seniority'), 'executive', 'an explicit seniority is still honoured');
});

test('hunter: evidence is research-only unless the operator attested outreach use; jurisdiction is never inferred', async () => {
  const f = fakeFetch(() => hunterEmails(person()));
  const a = await hunter(f).findContact({ companyDomain: 'acme.example' });
  assert.equal(a.value.evidence[0].permittedUse, 'market-research-only');
  assert.equal(a.value.jurisdiction, null);
  const b = await hunter(f, { outreachPermitted: true }).findContact({ companyDomain: 'acme.example', jurisdiction: 'US' });
  assert.equal(b.value.evidence[0].permittedUse, 'business-contact-outreach');
  assert.equal(b.value.jurisdiction, 'US');
  assert.equal(b.value.evidence[0].sourceUrl, 'https://acme.example/about');
});

test('hunter: cost comes from X-Credits-Used x the attested credit value; no result is free', async () => {
  const paid = await hunter(fakeFetch(() => ({ ...hunterEmails(person()), headers: { 'x-credits-used': '0.5' } }))).findContact({ companyDomain: 'acme.example' });
  assert.equal(paid.actualCostMicrousd, 0.5 * CREDIT);
  const empty = await hunter(fakeFetch(() => ({ body: { data: { domain: null, emails: [] } } }))).findContact({ companyDomain: 'acme.example' });
  assert.equal(empty.actualCostMicrousd, 0);
  const noHeader = await hunter(fakeFetch(() => ({ body: hunterEmails(person()).body }))).findContact({ companyDomain: 'acme.example' });
  assert.equal(noHeader.actualCostMicrousd, undefined, 'unknown cost must stay unknown so the worst case is retained');
  const blank = await hunter(fakeFetch(() => ({ ...hunterEmails(person()), headers: { 'x-credits-used': '' } }))).findContact({ companyDomain: 'acme.example' });
  assert.equal(blank.actualCostMicrousd, undefined, 'an empty header is not "0 credits"');
  const rl = hunter(fakeFetch(() => ({ status: 403, body: {} })));
  await assert.rejects(() => rl.findContact({ companyDomain: 'acme.example' }), (e) => e.retryAfterSeconds === null, 'no Retry-After header is null, not 0');
});

test('hunter: only errors that provably did not charge are notCharged; the key never leaks into errors', async () => {
  const cases = [[401, true], [403, true], [429, true], [400, true], [500, false], [502, false], [418, false]];
  for (const [status, notCharged] of cases) {
    const p = hunter(fakeFetch(() => ({ status, body: { errors: [{ details: KEY }] } })));
    await assert.rejects(() => p.findContact({ companyDomain: 'acme.example' }), (e) => {
      assert.equal(e.notCharged, notCharged, `status ${status}`);
      assert.ok(!String(e.message).includes(KEY));
      return true;
    });
  }
  const net = hunter(fakeFetch(() => new Error(`connect failed to https://api.hunter.io/v2/x?api_key=${KEY}`)));
  await assert.rejects(() => net.findContact({ companyDomain: 'acme.example' }), (e) => { assert.equal(e.notCharged, false); assert.ok(!e.message.includes(KEY)); return true; });
  const junk = hunter(fakeFetch(() => ({ raw: '<html>oops</html>' })));
  await assert.rejects(() => junk.findContact({ companyDomain: 'acme.example' }), (e) => e.notCharged === false && e.code === 'bad-response');
});

test('hunter: verifyAddress maps statuses; 202/222 are unknown; 451 means do-not-process', async () => {
  const map = { valid: 'valid', invalid: 'invalid', accept_all: 'catch-all', webmail: 'risky', disposable: 'disposable', unknown: 'unknown', surprise: 'unknown' };
  for (const [hs, ours] of Object.entries(map)) {
    const r = await hunter(fakeFetch(() => ({ body: { data: { status: hs } }, headers: { 'x-credits-used': '0.5' } }))).verifyAddress({ email: 'pat@acme.example' });
    assert.equal(r.value.status, ours);
    assert.equal(r.value.verifiedAt, NOW.toISOString());
    assert.equal(r.actualCostMicrousd, 0.5 * CREDIT);
  }
  for (const status of [202, 222]) assert.equal((await hunter(fakeFetch(() => ({ status, body: {} }))).verifyAddress({ email: 'pat@acme.example' })).value.status, 'unknown');
  const claimed = await hunter(fakeFetch(() => ({ status: 451, body: { errors: [{ code: 'claimed_email' }] } }))).verifyAddress({ email: 'pat@acme.example' });
  assert.equal(claimed.value.doNotProcess, true);
  assert.notEqual(claimed.value.status, 'valid');
});

test('adapters refuse to construct without a key or an attested credit value', () => {
  assert.throws(() => createHunterProvider({ creditValueMicrousd: CREDIT }), /API key/);
  assert.throws(() => createHunterProvider({ apiKey: KEY }), /creditValueMicrousd/);
  assert.throws(() => createApolloProvider({ apiKey: 'short', creditValueMicrousd: CREDIT }), /API key/);
  assert.throws(() => createApolloProvider({ apiKey: KEY, creditValueMicrousd: 0.5 }), /creditValueMicrousd/);
});

// ---------------- Apollo ----------------
const searchBody = (...people) => ({ body: { total_entries: people.length, people } });
const matchBody = (p) => ({ body: { person: p } });

test('apollo: companies come from organization search; 1 credit per page; domains canonicalised', async () => {
  const f = fakeFetch(() => ({ body: { organizations: [
    { name: 'Acme Example', primary_domain: 'www.Acme.example', linkedin_url: 'https://www.linkedin.com/company/acme' },
    { name: 'No Domain' }, { name: 'Bad', primary_domain: 'not a domain' }
  ] } }));
  const r = await apollo(f).discoverCompanies({ keywordTags: ['ai agents'], employeeRanges: ['11,50'], locations: ['United States'] });
  assert.deepEqual(r.value.map((c) => c.companyDomain), ['acme.example']);
  assert.equal(r.actualCostMicrousd, CREDIT);
  assert.equal(f.calls[0].method, 'POST');
  assert.equal(f.calls[0].headers['x-api-key'], KEY);
  assert.ok(!f.calls[0].url.includes(KEY));
  const u = new URL(f.calls[0].url);
  assert.equal(u.pathname, '/api/v1/mixed_companies/search');
  assert.deepEqual(u.searchParams.getAll('q_organization_keyword_tags[]'), ['ai agents']);
});

test('apollo: contact lookup is search (free) then match; never asks for phones, personal emails or waterfalls', async () => {
  const f = fakeFetch((u) => (u.pathname.endsWith('/mixed_people/api_search')
    ? searchBody({ id: 'p1', has_email: false }, { id: 'p2', has_email: true })
    : matchBody({ id: 'p2', name: 'Pat Example', title: 'Founder', email: 'pat@acme.example', match_confidence: 'high', country: 'United States', linkedin_url: 'https://www.linkedin.com/in/pat-example', organization: { name: 'Acme Example' } })));
  const r = await apollo(f, { outreachPermitted: true }).findContact({ companyDomain: 'acme.example' });
  assert.equal(f.calls.length, 2);
  const m = new URL(f.calls[1].url);
  assert.equal(m.pathname, '/api/v1/people/match');
  assert.equal(m.searchParams.get('id'), 'p2');
  for (const k of ['reveal_personal_emails', 'reveal_phone_number', 'run_waterfall_email', 'run_waterfall_phone']) assert.equal(m.searchParams.get(k), 'false', k);
  assert.equal(r.value.email, 'pat@acme.example');
  assert.equal(r.value.jurisdiction, 'US');
  assert.equal(r.value.verification, null, "Apollo's undated email_status is not treated as a verification");
  assert.equal(r.value.evidence[0].permittedUse, 'business-contact-outreach');
  assert.equal(r.actualCostMicrousd, CREDIT);
});

test('apollo: no email, a "none" match, or an unknown country each stay honest and cheap', async () => {
  const noEmail = fakeFetch(() => searchBody({ id: 'p1', has_email: false }));
  const a = await apollo(noEmail).findContact({ companyDomain: 'acme.example' });
  assert.equal(a.value, null); assert.equal(a.actualCostMicrousd, 0); assert.equal(noEmail.calls.length, 1, 'no paid match call without an email');

  const none = fakeFetch((u) => (u.pathname.endsWith('api_search') ? searchBody({ id: 'p1', has_email: true }) : matchBody({ match_confidence: 'none', email: 'x@acme.example' })));
  const b = await apollo(none).findContact({ companyDomain: 'acme.example' });
  assert.equal(b.value, null); assert.equal(b.actualCostMicrousd, 0);

  const odd = fakeFetch((u) => (u.pathname.endsWith('api_search') ? searchBody({ id: 'p1', has_email: true }) : matchBody({ match_confidence: 'high', email: 'pat@acme.example', country: 'Atlantis' })));
  assert.equal((await apollo(odd).findContact({ companyDomain: 'acme.example' })).value.jurisdiction, null);
});

test('apollo: a failed free search is notCharged; a 5xx on the paid match is ambiguous', async () => {
  const s = fakeFetch(() => ({ status: 500, body: {} }));
  await assert.rejects(() => apollo(s).findContact({ companyDomain: 'acme.example' }), (e) => e.notCharged === true);
  const m = fakeFetch((u) => (u.pathname.endsWith('api_search') ? searchBody({ id: 'p1', has_email: true }) : { status: 500, body: {} }));
  await assert.rejects(() => apollo(m).findContact({ companyDomain: 'acme.example' }), (e) => e.notCharged === false);
  const rl = fakeFetch(() => ({ status: 429, body: {}, headers: { 'retry-after': '30' } }));
  await assert.rejects(() => apollo(rl).discoverCompanies({}), (e) => e.notCharged === true && e.retryAfterSeconds === 30);
});

// ---------------- policy + factory ----------------
const hunterEntry = (over = {}) => ({ providerId: 'hunter', accountId: 'acct-h', billing: 'prepaid', accountCapMicrousd: 2 * USD, maxCallMicrousd: USD / 2, creditValueMicrousd: CREDIT, outreachPermitted: true, ...over });
const policyWithHunter = (entry = hunterEntry(), over = {}) => campaignPolicy({
  allowedSources: ['hunter'], lifetimeBudgetMicrousd: 5 * USD,
  allowedProviders: [{ providerId: 'drafter-model', accountId: 'acct-d', billing: 'free' }, entry], ...over
});

test('policy: credit value and outreach attestation are validated and digest-bound', async () => {
  assert.equal(validateCampaignPolicy(policyWithHunter()).valid, true);
  assert.equal(validateCampaignPolicy(policyWithHunter(hunterEntry({ creditValueMicrousd: 0 }))).valid, false);
  assert.equal(validateCampaignPolicy(policyWithHunter(hunterEntry({ outreachPermitted: 'yes' }))).valid, false);
  assert.equal(validateCampaignPolicy(policyWithHunter({ providerId: 'hunter', accountId: 'a', billing: 'free', creditValueMicrousd: 1 })).valid, false);
  const { campaignPolicyDigest } = await import('../lib/growth/campaignPolicy.js');
  assert.notEqual(campaignPolicyDigest(policyWithHunter()), campaignPolicyDigest(policyWithHunter(hunterEntry({ outreachPermitted: false }))), 'flipping the attestation invalidates an approval');
});

test('buildProvider: needs a declared provider, a credit value and an env key; never reads a key from config', () => {
  const p = policyWithHunter();
  assert.throws(() => buildProvider('hunter', p, { env: {} }), /HUNTER_API_KEY/);
  assert.throws(() => buildProvider('apollo', p, { env: { APOLLO_API_KEY: KEY } }), /not in campaign/);
  assert.throws(() => buildProvider('nope', p, { env: {} }), /Unknown provider/);
  assert.throws(() => buildProvider('hunter', policyWithHunter(hunterEntry({ creditValueMicrousd: undefined })), { env: { HUNTER_API_KEY: KEY } }), /creditValueMicrousd/);
  const withKeyInConfig = policyWithHunter(hunterEntry({ apiKey: KEY }));
  assert.equal(validateCampaignPolicy(withKeyInConfig).valid, false, 'a key in config is not a supported field');
  assert.equal(buildProvider('hunter', p, { env: { HUNTER_API_KEY: KEY }, fetch: fakeFetch(() => ({})) }).id, 'hunter');
});

// ---------------- discovery through the ledger ----------------
function setup(entry = hunterEntry(), policyOver = {}) {
  const dataDir = tmpDir();
  const p = policyWithHunter(entry, policyOver);
  const cfg = config([p]);
  activate(dataDir, p);
  return { dataDir, cfg, p };
}
const discoveryHandler = (counts = { find: 0, verify: 0 }) => (u) => {
  if (u.pathname.endsWith('/domain-search')) {
    counts.find += 1;
    const d = u.searchParams.get('domain');
    return { body: { data: { domain: d, organization: `Co ${d}`, emails: [person({ value: `cto@${d}`, sources: [{ uri: `https://${d}/about` }] })] } }, headers: { 'x-credits-used': '1' } };
  }
  counts.verify += 1;
  return { body: { data: { status: 'valid' } }, headers: { 'x-credits-used': '0.5' } };
};

test('discovery: find -> verify -> ingest, spend settled from provider-reported credits, address only in the private store', async () => {
  const { dataDir, cfg } = setup();
  const counts = { find: 0, verify: 0 };
  const h = hunter(fakeFetch(discoveryHandler(counts)), { outreachPermitted: true });
  const r = await discoverContacts({ dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, verifier: h, domains: ['acme.example', 'beta.example'], jurisdiction: 'US', now: NOW });
  assert.equal(r.stopped, null);
  assert.equal(r.eligible, 2, JSON.stringify(r.results));
  assert.equal(getQueue(dataDir, 'camp-a').length, 2);
  const spend = foldSpend(readAllEventRecords(dataDir), { campaignId: 'camp-a' });
  const settled = spend.reservations.filter((x) => x.state === 'settled');
  assert.equal(settled.length, 4);
  assert.equal(settled.reduce((a, x) => a + x.actualMicrousd, 0), 2 * 1 * CREDIT + 2 * 0.5 * CREDIT);
  const chain = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8');
  assert.ok(!chain.includes('cto@acme.example') && !chain.includes('Pat Example'), 'no raw address or name in the hash chain');
});

test('discovery: a domain already known or already searched is never paid for twice', async () => {
  const { dataDir, cfg } = setup();
  const counts = { find: 0, verify: 0 };
  const h = hunter(fakeFetch(discoveryHandler(counts)), { outreachPermitted: true });
  const args = { dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, verifier: h, jurisdiction: 'US', now: NOW };
  await discoverContacts({ ...args, domains: ['acme.example'] });
  const again = await discoverContacts({ ...args, domains: ['acme.example', 'ACME.example'] });
  assert.deepEqual(again.results.map((x) => x.status), ['already-known', 'already-known']);
  assert.deepEqual(counts, { find: 1, verify: 1 });
});

test('discovery: stops at the first ledger refusal and reports the rest as not attempted', async () => {
  // Cap of 1.5 credits: the first find (1 credit reserve) fits; the verify (1 credit reserve) cannot.
  const { dataDir, cfg } = setup(hunterEntry({ accountCapMicrousd: Math.round(1.5 * CREDIT), maxCallMicrousd: CREDIT }));
  const counts = { find: 0, verify: 0 };
  const f = fakeFetch(discoveryHandler(counts));
  const h = hunter(f, { outreachPermitted: true });
  const r = await discoverContacts({ dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, verifier: h, domains: ['a.example', 'b.example', 'c.example'], jurisdiction: 'US', now: NOW });
  assert.equal(r.stopped?.reason, 'refused');
  assert.deepEqual(r.results.map((x) => x.status), ['stopped', 'not-attempted', 'not-attempted']);
  assert.equal(counts.verify, 0, 'a refused reservation never reaches the provider');
  assert.equal(f.calls.length, 1);
});

test('discovery: a provider do-not-process answer suppresses the address and ingests nothing', async () => {
  const { dataDir, cfg } = setup();
  const f = fakeFetch((u) => (u.pathname.endsWith('/domain-search')
    ? { body: { data: { domain: 'acme.example', emails: [person()] } }, headers: { 'x-credits-used': '1' } }
    : { status: 451, body: { errors: [{ code: 'claimed_email' }] }, headers: { 'x-credits-used': '0' } }));
  const h = hunter(f, { outreachPermitted: true });
  const r = await discoverContacts({ dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, verifier: h, domains: ['acme.example'], jurisdiction: 'US', now: NOW });
  assert.equal(r.results[0].status, 'suppressed-do-not-process');
  assert.equal(isSuppressed(dataDir, 'pat@acme.example'), true);
  assert.equal(getQueue(dataDir, 'camp-a').length, 0);
});

test('discovery: without outreach attestation or a jurisdiction the contact is ingested but BLOCKED, not queued', async () => {
  const { dataDir, cfg } = setup();
  const h = hunter(fakeFetch(discoveryHandler()), { outreachPermitted: false });
  const r = await discoverContacts({ dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, verifier: h, domains: ['acme.example'], now: NOW });
  assert.equal(r.eligible, 0);
  assert.ok(r.results[0].blockers.includes('use-not-permitted'));
  assert.ok(r.results[0].blockers.includes('jurisdiction-not-allowed'));
});

test('discovery: an ambiguous provider failure keeps the worst case reserved and stops the run', async () => {
  const { dataDir, cfg } = setup();
  const h = hunter(fakeFetch(() => ({ status: 500, body: {} })), { outreachPermitted: true });
  const r = await discoverContacts({ dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, domains: ['a.example', 'b.example'], jurisdiction: 'US', now: NOW });
  assert.equal(r.stopped.reason, 'provider-failed');
  assert.equal(r.stopped.ambiguous, true);
  const unknown = foldSpend(readAllEventRecords(dataDir), { campaignId: 'camp-a' }).reservations.filter((x) => x.state === 'unknown');
  assert.equal(unknown.length, 1);
});

test('discovery: an inactive (unapproved) campaign cannot spend or call the provider at all', async () => {
  const dataDir = tmpDir();
  const p = policyWithHunter();
  const f = fakeFetch(discoveryHandler());
  const h = hunter(f, { outreachPermitted: true });
  const r = await runProviderOperation({ dataDir, instanceConfig: config([p]), provider: h, campaignId: 'camp-a', operation: 'findContact', args: { companyDomain: 'acme.example' }, intentRef: 'x', now: NOW });
  assert.equal(r.ok, false);
  assert.equal(f.calls.length, 0);
});

test('discovery: a plain re-run never re-searches a no-contact domain, but a deliberate --attempt does (and is accounted)', async () => {
  const { dataDir, cfg } = setup();
  let hits = 0;
  const f = fakeFetch((u) => { hits += 1; return { body: { data: { domain: u.searchParams.get('domain'), emails: [] } } }; });
  const h = hunter(f, { outreachPermitted: true });
  const args = { dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, jurisdiction: 'US', now: NOW };
  await discoverContacts({ ...args, domains: ['acme.example'] });
  const again = await discoverContacts({ ...args, domains: ['acme.example'] });
  assert.equal(again.results[0].status, 'already-searched');
  assert.equal(hits, 1, 'a plain re-run must not call the provider again');
  const retry = await discoverContacts({ ...args, domains: ['acme.example'], attempt: 2 });
  assert.equal(retry.results[0].status, 'no-contact');
  assert.equal(hits, 2);
  assert.equal(foldSpend(readAllEventRecords(dataDir), { campaignId: 'camp-a' }).reservations.length, 2, 'both attempts are ledgered');
});

// ---------------- research evidence ----------------
import { attachResearchEvidence } from '../lib/growth/evidenceAttach.js';
import { queryEvents } from '../lib/events/store.js';
import { getContact } from '../lib/growth/contactStore.js';
import { applyFitFacts } from '../lib/growth/qualification.js';

async function oneContact() {
  const { dataDir, cfg } = setup();
  const h = hunter(fakeFetch(discoveryHandler()), { outreachPermitted: true });
  const r = await discoverContacts({ dataDir, instanceConfig: cfg, campaignId: 'camp-a', finder: h, verifier: h, domains: ['acme.example'], jurisdiction: 'US', now: NOW });
  return { dataDir, cfg, ref: r.results[0].contactRef };
}

test('evidence: a page on the contact\'s own domain attaches once, research-only, and facts can cite it', async () => {
  const { dataDir, cfg, ref } = await oneContact();
  const a = attachResearchEvidence(dataDir, cfg, 'camp-a', ref, { sourceUrl: 'https://acme.example/', now: NOW });
  const b = attachResearchEvidence(dataDir, cfg, 'camp-a', ref, { sourceUrl: 'https://acme.example/', now: NOW });
  assert.equal(a.added, true); assert.equal(b.added, false); assert.equal(a.evidenceId, b.evidenceId);
  const item = getContact(dataDir, ref).evidence.find((e) => e.providerId === 'operator-research');
  assert.equal(item.permittedUse, 'market-research-only');
  const r = applyFitFacts(dataDir, cfg, 'camp-a', ref, [{ dimension: 'agenticSoftware', level: 'documented', evidenceId: a.evidenceId, excerpt: 'an agent opens a pull request' }], { now: NOW });
  assert.equal(r.breakdown.find((x) => x.dimension === 'agenticSoftware').evidenceId, a.evidenceId);
  const ev = queryEvents(dataDir, { type: 'growth.evidence.added' });
  assert.equal(ev.length, 1);
  assert.ok(!JSON.stringify(ev[0].payload).includes('pull request'), 'the chain never carries excerpts');
});

test('evidence: refuses off-domain, non-https, credentialed and unknown-contact pages', async () => {
  const { dataDir, cfg, ref } = await oneContact();
  const go = (u) => attachResearchEvidence(dataDir, cfg, 'camp-a', ref, { sourceUrl: u, now: NOW });
  assert.throws(() => go('https://evil.example/acme.example'), /own company domain/);
  assert.throws(() => go('https://notacme.example/'), /own company domain/);
  assert.throws(() => go('http://acme.example/'), /https/);
  assert.throws(() => go('https://user:pw@acme.example/'), /https/);
  assert.throws(() => go('not a url'), /valid URL/);
  assert.doesNotThrow(() => go('https://docs.acme.example/about'));
  assert.throws(() => attachResearchEvidence(dataDir, cfg, 'camp-a', 'ct_000000000000000000000000', { sourceUrl: 'https://acme.example/' }), /No contact payload/);
});

test('discovery: --refresh needs a new attempt, re-fetches a known domain, and picks up a changed outreach attestation', async () => {
  const dataDir = tmpDir();
  const p1 = policyWithHunter(hunterEntry({ outreachPermitted: false }));
  const cfg1 = config([p1]);
  activate(dataDir, p1);
  const args = { dataDir, campaignId: 'camp-a', jurisdiction: 'US', now: NOW };
  const h1 = hunter(fakeFetch(discoveryHandler()), { outreachPermitted: false });
  const first = await discoverContacts({ ...args, instanceConfig: cfg1, finder: h1, verifier: h1, domains: ['acme.example'] });
  assert.ok(first.results[0].blockers.includes('use-not-permitted'));

  // The operator flips the attestation and re-approves (new policy digest, new activation event).
  const p2 = policyWithHunter(hunterEntry({ outreachPermitted: true }));
  const cfg2 = config([p2]);
  activate(dataDir, p2);
  const h2 = hunter(fakeFetch(discoveryHandler()), { outreachPermitted: true });
  await assert.rejects(() => discoverContacts({ ...args, instanceConfig: cfg2, finder: h2, verifier: h2, domains: ['acme.example'], refresh: true }), /attempt >= 2/);
  const plain = await discoverContacts({ ...args, instanceConfig: cfg2, finder: h2, verifier: h2, domains: ['acme.example'], attempt: 2 });
  assert.equal(plain.results[0].status, 'already-known', 'without --refresh a known domain is still skipped');
  const r = await discoverContacts({ ...args, instanceConfig: cfg2, finder: h2, verifier: h2, domains: ['acme.example'], attempt: 2, refresh: true });
  assert.equal(r.results[0].eligible, true, JSON.stringify(r.results));
  assert.equal(getQueue(dataDir, 'camp-a').length, 1);
});
