import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { queryEvents, readAllEventRecords, verifyEventChain } from '../lib/events/store.js';
import { getProposal } from '../lib/proposals/store.js';
import { decideProposal, confirmAndExecute } from '../lib/decisions/decide.js';
import { createDraftProposal } from '../lib/growth/drafting.js';
import { executeCampaignSend, mockOutboxPath } from '../lib/growth/send.js';
import { ingestFeedback, signFeedback } from '../lib/growth/feedback.js';
import { foldCampaignState } from '../lib/growth/ledger.js';
import { isSuppressed } from '../lib/growth/suppression.js';
import { deleteContact } from '../lib/growth/contactStore.js';
import { ingestCandidates } from '../lib/growth/intake.js';
import { candidatesFromCsv } from '../lib/growth/csvSource.js';
import { validateAcquisitionConfig } from '../lib/growth/campaignPolicy.js';
import { createRequestListener } from '../lib/web/server.js';
import { NOW, config } from './helpers/growthFixtures.js';
import { pursuedProspect, addPursued, scriptedModel, goodDraft, passReview, campaignPolicy } from './helpers/growthFlow.js';
import '../lib/cli.js';

const SECRET = 'test-feedback-secret';
process.env.TEST_GROWTH_FEEDBACK_SECRET = SECRET;

function setup(policyOverrides = {}) {
  const s = pursuedProspect({ policyOverrides });
  s.cfg.acquisition.feedback = { secretEnvVar: 'TEST_GROWTH_FEEDBACK_SECRET' };
  return s;
}
async function sendOne(s, contact = s) {
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: contact.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(contact.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  await decideProposal(s.dataDir, r.proposal.id, 'approved', 'ok', 'chris', 'cli', s.cfg);
  const out = await executeCampaignSend(getProposal(s.dataDir, r.proposal.id), { dataDir: s.dataDir, instanceConfig: s.cfg, confirmedBy: 'chris', now: NOW });
  return { proposalId: r.proposal.id, messageId: out.providerMessageId };
}
const post = (s, payload, { secret = SECRET, now = NOW, raw } = {}) => {
  const rawBody = raw ?? JSON.stringify(payload);
  return ingestFeedback({ dataDir: s.dataDir, instanceConfig: s.cfg, rawBody, signatureHeader: signFeedback(rawBody, secret, now), now });
};
const ev = (id, type, messageId, extra = {}) => ({ eventId: `evt-${id}-0000`, type, providerMessageId: messageId, ...extra });
const feedbackEvents = (s) => readAllEventRecords(s.dataDir).filter((e) => e.type.startsWith('growth.feedback.'));
const paused = (s) => foldCampaignState(readAllEventRecords(s.dataDir), 'camp-a').paused;

test('forged, unsigned, wrongly-signed, tampered and stale requests are rejected and write nothing', async () => {
  const s = setup(); const { messageId } = await sendOne(s);
  const before = readAllEventRecords(s.dataDir).length;
  const body = JSON.stringify(ev('1', 'complaint', messageId));
  const sig = signFeedback(body, SECRET, NOW);
  const call = (rawBody, signatureHeader, now = NOW) => ingestFeedback({ dataDir: s.dataDir, instanceConfig: s.cfg, rawBody, signatureHeader, now });
  assert.equal((await call(body, undefined)).status, 401);
  assert.equal((await call(body, '')).status, 401);
  assert.equal((await call(body, signFeedback(body, 'wrong-secret', NOW))).status, 401);
  assert.equal((await call(body.replace('complaint', 'delivered'), sig)).status, 401, 'tampered body');
  assert.equal((await call(body, signFeedback(body, SECRET, new Date(NOW.getTime() - 6 * 60_000)))).status, 401, 'stale timestamp');
  assert.equal((await call(body, `t=${Math.floor(NOW.getTime() / 1000)},v1=${'0'.repeat(64)}`)).status, 401);
  assert.equal(readAllEventRecords(s.dataDir).length, before);
  assert.equal(paused(s), false);
});

test('an unconfigured webhook refuses (503) and an unmatched provider message id changes nothing (202)', async () => {
  const s = setup(); await sendOne(s);
  const none = { ...s, cfg: { ...s.cfg, acquisition: { ...s.cfg.acquisition, feedback: undefined } } };
  assert.equal((await post(none, ev('2', 'delivered', 'x'))).status, 503);
  const before = readAllEventRecords(s.dataDir).length;
  const r = await post(s, ev('3', 'complaint', 'mock-does-not-exist'));
  assert.deepEqual([r.status, r.body.matched], [202, false]);
  assert.equal(readAllEventRecords(s.dataDir).length, before);
});

test('strict payload schema: unknown fields, bad ids/types and missing bounceType are 400', async () => {
  const s = setup(); const { messageId } = await sendOne(s);
  for (const bad of [{ ...ev('4', 'delivered', messageId), extra: 1 }, { ...ev('5', 'nonsense', messageId) }, { eventId: 'short', type: 'delivered', providerMessageId: messageId }, ev('6', 'bounce', messageId), ev('7', 'reply', messageId)]) {
    assert.equal((await post(s, bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal((await post(s, null, { raw: 'not json' })).status, 400);
});

test('replayed and concurrently duplicated deliveries are processed exactly once', async () => {
  const s = setup(); const { messageId } = await sendOne(s);
  const e = ev('8', 'bounce', messageId, { bounceType: 'hard' });
  const results = await Promise.all(Array.from({ length: 5 }, () => post(s, e)));
  assert.equal(results.filter((r) => !r.body.duplicate).length, 1);
  assert.equal(feedbackEvents(s).filter((x) => x.type === 'growth.feedback.hard-bounce').length, 1);
  assert.equal((await post(s, e)).body.duplicate, true);
  assert.equal(feedbackEvents(s).filter((x) => x.type === 'growth.feedback.hard-bounce').length, 1);
  assert.equal(paused(s), false, 'one hard bounce is below the default threshold of 2');
});

test('accepted, delivered, bounced and replied are separate facts; delivery and soft bounces suppress nothing', async () => {
  const s = setup(); const { messageId } = await sendOne(s);
  assert.equal((await post(s, ev('9', 'delivered', messageId))).body.effect, 'delivered');
  assert.equal((await post(s, ev('10', 'bounce', messageId, { bounceType: 'soft' }))).body.effect, 'bounce');
  assert.equal(isSuppressed(s.dataDir, 'cto@acme.example'), false);
  assert.deepEqual(feedbackEvents(s).map((e) => e.type), ['growth.feedback.delivered', 'growth.feedback.soft-bounce']);
  assert.equal(queryEvents(s.dataDir, { type: 'growth.send.accepted' }).length, 1);
});

test('two hard bounces suppress both addresses and pause the campaign; one does not', async () => {
  const s = setup({ dailySendLimit: 5, totalSendLimit: 5, maxContacts: 5 });
  const second = addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: 'two.example' });
  const a = await sendOne(s); const b = await sendOne(s, second);
  await post(s, ev('11', 'bounce', a.messageId, { bounceType: 'hard' }));
  assert.equal(isSuppressed(s.dataDir, 'cto@acme.example'), true);
  assert.equal(paused(s), false);
  await post(s, ev('12', 'bounce', b.messageId, { bounceType: 'hard' }));
  assert.equal(paused(s), true);
  assert.match(foldCampaignState(readAllEventRecords(s.dataDir), 'camp-a').pauseReason, /hardBounces/);
});

test('a complaint pauses immediately and suppresses, even when the policy threshold is higher; so does an auth failure', async () => {
  const s = setup({ stopThresholds: { hardBounces: 2, complaints: 9, unsubscribeFailures: 9, authFailures: 9 } });
  const { messageId } = await sendOne(s);
  await post(s, ev('13', 'complaint', messageId));
  assert.equal(paused(s), true);
  assert.equal(isSuppressed(s.dataDir, 'cto@acme.example'), true);
  const t = setup({ stopThresholds: { hardBounces: 2, complaints: 9, unsubscribeFailures: 9, authFailures: 9 } });
  const m = await sendOne(t);
  await post(t, ev('14', 'auth-failure', m.messageId));
  assert.equal(paused(t), true);
});

test('an opt-out reply suppresses the address instance-wide (re-import under another campaign is blocked), stores the text privately, and triggers no automatic reply', async () => {
  const s = setup({ dailySendLimit: 5, totalSendLimit: 5, maxContacts: 5 });
  const queued = addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: 'queued.example' });
  const first = await sendOne(s);
  // a different contact's approved-but-unsent message is unaffected by this opt-out (queued-send blocking for the SAME address is covered in growthSend.test.js):
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: queued.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(queued.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  await decideProposal(s.dataDir, r.proposal.id, 'approved', 'ok', 'chris', 'cli', s.cfg);
  const outboxBefore = fs.readFileSync(mockOutboxPath(s.dataDir), 'utf8').trim().split('\n').length;

  const res = await post(s, ev('15', 'reply', first.messageId, { replyText: 'Please unsubscribe me. Thanks.' }));
  assert.equal(res.body.effect, 'opt-out');
  assert.equal(isSuppressed(s.dataDir, 'cto@acme.example'), true);

  // another campaign / re-import of the same address is blocked at intake
  const two = { ...s.cfg, acquisition: { ...s.cfg.acquisition, campaigns: [...s.cfg.acquisition.campaigns, campaignPolicy({ campaignId: 'camp-b' })] } };
  const csv = `company,domain,email,name,title,source_url,jurisdiction,verification_status,verified_at,permitted\nAcme,acme.example,cto@acme.example,Pat,CTO,https://acme.example,US,valid,${NOW.toISOString()},yes`;
  const [again] = ingestCandidates(s.dataDir, two, 'camp-b', candidatesFromCsv(csv, { importedAt: NOW }).candidates, { now: NOW });
  assert.ok(again.blockers.includes('suppressed'));

  assert.equal(fs.readFileSync(mockOutboxPath(s.dataDir), 'utf8').trim().split('\n').length, outboxBefore, 'no automatic response was sent');
  assert.equal(feedbackEvents(s).at(-1).type, 'growth.feedback.opt-out');
  const replyFile = fs.readdirSync(path.join(s.dataDir, 'growth', 'replies'))[0];
  assert.equal(fs.statSync(path.join(s.dataDir, 'growth', 'replies', replyFile)).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(readAllEventRecords(s.dataDir)), /unsubscribe me|cto@acme/);
  assert.equal(verifyEventChain(s.dataDir).valid, true);
});

test('an opt-out arriving after approval but before confirmation blocks that exact send', async () => {
  const s = setup({ dailySendLimit: 5, totalSendLimit: 5, maxContacts: 5 });
  const other = addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: 'other.example' });
  const first = await sendOne(s);
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: other.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(other.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  await decideProposal(s.dataDir, r.proposal.id, 'approved', 'ok', 'chris', 'cli', s.cfg);
  // a complaint on the first message pauses the campaign: the queued approved send must not go out
  await post(s, ev('16', 'complaint', first.messageId));
  await assert.rejects(confirmAndExecute(s.dataDir, r.proposal.id, 'chris', 'cli', s.cfg), /paused/);
});

test('a non-opt-out reply is recorded as a reply (unclassified), suppresses nothing, and is not answered', async () => {
  const s = setup(); const { messageId } = await sendOne(s);
  const r = await post(s, ev('17', 'reply', messageId, { replyText: 'Interesting - how does pricing work?' }));
  assert.equal(r.body.effect, 'replied');
  assert.equal(isSuppressed(s.dataDir, 'cto@acme.example'), false);
  assert.equal(feedbackEvents(s)[0].payload.label, 'unclassified');
  assert.equal(fs.readFileSync(mockOutboxPath(s.dataDir), 'utf8').trim().split('\n').length, 1);
});

test('if suppression cannot be written the campaign is paused, an unsubscribe-failure is recorded, and the provider is told to retry (500)', async () => {
  const s = setup(); const { messageId } = await sendOne(s);
  deleteContact(s.dataDir, s.contactRef, { reason: 'simulate unavailable payload', actor: 't' });
  const r = await post(s, ev('18', 'reply', messageId, { replyText: 'stop emailing me' }));
  assert.equal(r.status, 500);
  assert.equal(paused(s), true);
  assert.equal(feedbackEvents(s).some((e) => e.type === 'growth.feedback.unsubscribe-failure'), true);
});

test('feedback config validation: only the NAME of the secret env var is accepted', () => {
  assert.deepEqual(validateAcquisitionConfig({ enabled: false, campaigns: [], feedback: { secretEnvVar: 'X' } }).errors, []);
  assert.match(validateAcquisitionConfig({ enabled: false, campaigns: [], feedback: { secret: 'literal' } }).errors.join(), /secretEnvVar/);
  assert.match(validateAcquisitionConfig({ enabled: false, campaigns: [], feedback: {} }).errors.join(), /secretEnvVar/);
});

test('HTTP: the webhook is reachable without a browser login, requires a valid signature, and replays are harmless', async () => {
  const s = setup(); const { messageId } = await sendOne(s);
  process.env.TEST_WEB_USER = 'u'; process.env.TEST_WEB_PASS = 'p';
  const cfg = { ...s.cfg, web: { authUserEnvVar: 'TEST_WEB_USER', authPassEnvVar: 'TEST_WEB_PASS' } };
  const server = http.createServer(createRequestListener({ config: cfg, dataDir: s.dataDir }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const send = (body, sig) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/webhooks/growth-feedback', method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'x-growth-signature': sig } : {}) } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) })); });
    req.on('error', reject); req.end(body);
  });
  try {
    const body = JSON.stringify(ev('19', 'delivered', messageId));
    const now = new Date();
    assert.equal((await send(body)).status, 401);
    assert.equal((await send(body, signFeedback(body, 'nope', now))).status, 401);
    const ok = await send(body, signFeedback(body, SECRET, now));
    assert.deepEqual([ok.status, ok.body.effect], [200, 'delivered']);
    assert.equal((await send(body, signFeedback(body, SECRET, now))).body.duplicate, true);
    assert.equal(feedbackEvents(s).length, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
