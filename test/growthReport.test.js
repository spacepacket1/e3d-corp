import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readAllEventRecords, verifyEventChain } from '../lib/events/store.js';
import { getProposal } from '../lib/proposals/store.js';
import { decideProposal } from '../lib/decisions/decide.js';
import { createDraftProposal, attributionToken } from '../lib/growth/drafting.js';
import { executeCampaignSend } from '../lib/growth/send.js';
import { ingestFeedback, signFeedback } from '../lib/growth/feedback.js';
import { recordAttributionEvents, ingestAttributionRequest } from '../lib/growth/attribution.js';
import { buildCampaignReport, formatReportText, buildBriefExport, publishBriefExport, buildBrainLearning, NA } from '../lib/growth/report.js';
import { deleteContact } from '../lib/growth/contactStore.js';
import { NOW, USD, tmpDir } from './helpers/growthFixtures.js';
import { pursuedProspect, addPursued, scriptedModel, goodDraft, passReview } from './helpers/growthFlow.js';
import '../lib/cli.js';

const SECRET = 'report-test-secret';
process.env.TEST_GROWTH_FEEDBACK_SECRET = SECRET;

async function sendTo(s, contact) {
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: contact.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(contact.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  await decideProposal(s.dataDir, r.proposal.id, 'approved', 'ok', 'chris', 'cli', s.cfg);
  const out = await executeCampaignSend(getProposal(s.dataDir, r.proposal.id), { dataDir: s.dataDir, instanceConfig: s.cfg, confirmedBy: 'chris', now: NOW });
  return { ...contact, messageId: out.providerMessageId, token: attributionToken(s.dataDir, 'camp-a', contact.contactRef) };
}
const feedback = (s, id, type, messageId, extra = {}) => { const raw = JSON.stringify({ eventId: `fb-${id}-00000`, type, providerMessageId: messageId, ...extra }); return ingestFeedback({ dataDir: s.dataDir, instanceConfig: s.cfg, rawBody: raw, signatureHeader: signFeedback(raw, SECRET, NOW), now: NOW }); };
const at = (minutes) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
const ev = (id, token, kind, minutes) => ({ eventId: `at-${id}-00000`, token, kind, occurredAt: at(minutes) });

// 4 prospects sent; 3 delivered; 1 hard bounce; 1 reply; 1 opt-out.
async function funnel() {
  const s = pursuedProspect({ policyOverrides: { dailySendLimit: 9, totalSendLimit: 9, maxContacts: 9, stopThresholds: { hardBounces: 5, complaints: 1, unsubscribeFailures: 1, authFailures: 1 } } });
  s.cfg.acquisition.feedback = { secretEnvVar: 'TEST_GROWTH_FEEDBACK_SECRET' };
  const contacts = [{ contactRef: s.contactRef, evidenceId: s.evidenceId }, ...['b', 'c', 'd'].map((d) => addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: `${d}.example` }))];
  const sent = [];
  for (const c of contacts) sent.push(await sendTo(s, c));
  await feedback(s, 1, 'delivered', sent[0].messageId); await feedback(s, 2, 'delivered', sent[1].messageId); await feedback(s, 3, 'delivered', sent[2].messageId);
  await feedback(s, 4, 'bounce', sent[3].messageId, { bounceType: 'hard' });
  await feedback(s, 5, 'reply', sent[1].messageId, { replyText: 'sounds interesting' });
  await feedback(s, 6, 'reply', sent[2].messageId, { replyText: 'please remove me from your list' });
  return { s, sent };
}

test('synthetic funnel reconciles stage by stage; approval != delivery != activation', async () => {
  const { s, sent } = await funnel();
  const res = await recordAttributionEvents(s.dataDir, [
    ev(1, sent[0].token, 'registration', 60), ev(2, sent[1].token, 'registration', 90),
    ev(3, sent[0].token, 'first-collaboration', 120), ev(4, sent[0].token, 'repeat-use', 24 * 60 * 3), ev(5, sent[0].token, 'paid-conversion', 24 * 60 * 5)
  ]);
  assert.deepEqual(res.map((r) => r.status), Array(5).fill('attributed'));
  const r = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.deepEqual(r.counts, { discovered: 4, eligible: 4, qualified: 4, approved: 4, attempted: 4, accepted: 4, delivered: 3, softBounces: 0, hardBounces: 1, complaints: 0, replies: 2, optOuts: 1, unresolvedSends: 0, attributableRegistrations: 2, activatedUsers: 1, retainedUsers: 1, paidConversions: 1 });
  assert.equal(r.cohortSize, 4);
  assert.equal(r.rates.deliveredPerAccepted, 0.75);
  assert.equal(r.rates.registrationPerAccepted, 0.5);
  assert.equal(r.rates.activationPerRegistration, 0.5);
  assert.equal(r.spend.costPerActivatedUserMicrousd, 0, 'free sandbox transport: zero committed spend');
  assert.match(formatReportText(r), /approved 4 > attempted 4 > accepted 4 > delivered 3/);
});

test('duplicate and replayed telemetry does not inflate counts; unattributed traffic is separate and never inferred', async () => {
  const { s, sent } = await funnel();
  const batch = [ev(1, sent[0].token, 'registration', 60), ev(2, 'a' + 'f'.repeat(20), 'registration', 61), ev(3, sent[0].token, 'registration', -5)];
  assert.deepEqual((await recordAttributionEvents(s.dataDir, batch)).map((x) => x.status), ['attributed', 'unattributed', 'unattributed']);
  assert.deepEqual((await recordAttributionEvents(s.dataDir, batch)).map((x) => x.status), ['duplicate', 'duplicate', 'duplicate']);
  const same = [ev(4, sent[0].token, 'registration', 70)];
  await recordAttributionEvents(s.dataDir, same);
  const r = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.equal(r.counts.attributableRegistrations, 1, 'two registration events by the same contact count once');
  assert.deepEqual(r.unattributedByKind, { registration: 2 });
});

test('a token for a message that was never accepted cannot be attributed; malformed events are invalid', async () => {
  const s = pursuedProspect();
  const draft = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  assert.equal(draft.created, true);
  const token = attributionToken(s.dataDir, 'camp-a', s.contactRef);
  const [r1] = await recordAttributionEvents(s.dataDir, [ev(1, token, 'registration', 10)]);
  assert.equal(r1.status, 'unattributed');
  const bad = await recordAttributionEvents(s.dataDir, [{ eventId: 'x', token: 'nope', kind: 'registration', occurredAt: 'x' }, { ...ev(2, token, 'registration', 1), extra: 1 }, ev(3, token, 'visit', 1)]);
  assert.deepEqual(bad.map((x) => x.status), ['invalid', 'invalid', 'invalid']);
  assert.equal(buildCampaignReport(s.dataDir, s.cfg, 'camp-a').counts.attributableRegistrations, 0);
});

test('activation and paid conversion need a registration; retention is repeat use within 7 days AFTER registration only', async () => {
  const { s, sent } = await funnel();
  await recordAttributionEvents(s.dataDir, [
    ev(1, sent[0].token, 'first-collaboration', 30), ev(2, sent[0].token, 'paid-conversion', 40),
    ev(3, sent[1].token, 'registration', 60), ev(4, sent[1].token, 'repeat-use', 60 + 8 * 24 * 60),
    ev(5, sent[2].token, 'registration', 60), ev(6, sent[2].token, 'repeat-use', 59)
  ]);
  const r = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.deepEqual([r.counts.activatedUsers, r.counts.paidConversions, r.counts.retainedUsers], [0, 0, 0]);
  assert.equal(r.counts.attributableRegistrations, 2);
});

test('zero denominators are n/a, and a campaign with no telemetry says so instead of reporting measured zeros', () => {
  const s = pursuedProspect();
  const r = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.equal(r.rates.deliveredPerAccepted, NA);
  assert.equal(r.rates.activationPerRegistration, NA);
  assert.equal(r.spend.costPerActivatedUserMicrousd, NA);
  assert.equal(r.integrity.telemetryReceived, false);
  assert.match(formatReportText(r), /no product telemetry received/);
});

test('cost per activated user divides committed spend by activated users', async () => {
  const s = pursuedProspect({ policyOverrides: { allowedProviders: [{ providerId: 'drafter-model', accountId: 'a', billing: 'free' }, { providerId: 'reviewer-model', accountId: 'b', billing: 'free' }, { providerId: 'transport:mock', accountId: 'acct-t', billing: 'per-call-max', accountCapMicrousd: 5 * USD, maxCallMicrousd: 2 * USD }] } });
  const sent = await sendTo(s, s);
  await recordAttributionEvents(s.dataDir, [ev(1, sent.token, 'registration', 5), ev(2, sent.token, 'first-collaboration', 9)]);
  const r = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.equal(r.spend.committedMicrousd, 2 * USD);
  assert.equal(r.spend.costPerActivatedUserMicrousd, 2 * USD);
});

test('the report and the Brief export contain no addresses, names, domains, contact refs, reply text or tokens', async () => {
  const { s, sent } = await funnel();
  await recordAttributionEvents(s.dataDir, [ev(1, sent[0].token, 'registration', 60)]);
  const report = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  const out = JSON.stringify(report) + formatReportText(report) + JSON.stringify(buildBriefExport(report, { now: NOW }));
  assert.doesNotMatch(out, /@|\.example|ct_[0-9a-f]{24}|remove me|sounds interesting|Pat Example/);
  for (const t of sent) assert.ok(!out.includes(t.token));
  assert.deepEqual(Object.keys(buildBriefExport(report, { now: NOW })), ['schema', 'generatedAt', 'cohortSize', 'counts', 'spendUsd', 'costPerActivatedUserUsd', 'caveat']);
  assert.equal(buildBriefExport(report, { now: NOW }).caveat, 'cohort below 30: directional only');
});

test('Brief export without a sink is marked degraded (the report still runs); with a sink it writes a protected aggregate file', async () => {
  const { s } = await funnel();
  const report = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  const degraded = publishBriefExport(s.dataDir, report, { now: NOW });
  assert.deepEqual([degraded.published, degraded.degraded], [false, true]);
  const sink = path.join(tmpDir(), 'brief-sink');
  const ok = publishBriefExport(s.dataDir, report, { sinkDir: sink, now: NOW });
  assert.equal(ok.published, true);
  assert.equal(fs.statSync(ok.file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(ok.file, 'utf8')).counts.accepted, 4);
});

test('Brain learnings need an operator hypothesis with no PII and a minimum cohort', async () => {
  const { s } = await funnel();
  const report = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.throws(() => buildBrainLearning(report, { hypothesis: 'short' }), /hypothesis/);
  assert.throws(() => buildBrainLearning(report, { hypothesis: 'Mail boss@acme.example about review value' }), /must not contain/);
  assert.throws(() => buildBrainLearning(report, { hypothesis: 'see https://acme.example for the pitch variant' }), /must not contain/);
  assert.equal(buildBrainLearning(report, { hypothesis: 'Independent-review framing for small agent teams' }).publishable, false);
  const big = { ...report, cohortSize: 12 };
  assert.equal(buildBrainLearning(big, { hypothesis: 'Independent-review framing for small agent teams' }).publishable, true);
});

test('privacy deletion: deleting a contact keeps the aggregate report working and the chain valid', async () => {
  const { s, sent } = await funnel();
  deleteContact(s.dataDir, sent[0].contactRef, { reason: 'privacy request', actor: 't' });
  const r = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.equal(r.counts.accepted, 4);
  assert.equal(verifyEventChain(s.dataDir).valid, true);
});

test('cross-instance isolation: another instance cannot attribute this instance\'s tokens and sees none of its data', async () => {
  const { s, sent } = await funnel();
  const other = pursuedProspect();
  const [res] = await recordAttributionEvents(other.dataDir, [ev(1, sent[0].token, 'registration', 60)]);
  assert.equal(res.status, 'unattributed');
  assert.equal(buildCampaignReport(other.dataDir, other.cfg, 'camp-a').counts.attributableRegistrations, 0);
  assert.notEqual(attributionToken(other.dataDir, 'camp-a', sent[0].contactRef), sent[0].token);
});

test('signed attribution endpoint logic: forged/stale rejected, valid batch recorded, replay harmless, oversize refused', async () => {
  const { s, sent } = await funnel();
  const raw = JSON.stringify({ events: [ev(1, sent[0].token, 'registration', 60)] });
  const call = (body, sig, now = NOW) => ingestAttributionRequest({ dataDir: s.dataDir, instanceConfig: s.cfg, rawBody: body, signatureHeader: sig, now });
  const before = readAllEventRecords(s.dataDir).length;
  assert.equal((await call(raw, undefined)).status, 401);
  assert.equal((await call(raw, signFeedback(raw, 'bad', NOW))).status, 401);
  assert.equal((await call(raw, signFeedback(raw, SECRET, new Date(NOW.getTime() - 6 * 60_000)))).status, 401);
  assert.equal(readAllEventRecords(s.dataDir).length, before);
  const ok = await call(raw, signFeedback(raw, SECRET, NOW));
  assert.deepEqual([ok.status, ok.body.attributed], [200, 1]);
  assert.equal((await call(raw, signFeedback(raw, SECRET, NOW))).body.duplicate, 1);
  const big = JSON.stringify({ events: Array.from({ length: 501 }, (_, i) => ev(i + 10, sent[0].token, 'registration', 1)) });
  assert.equal((await call(big, signFeedback(big, SECRET, NOW))).status, 400);
  const extra = JSON.stringify({ events: [], admin: true });
  assert.equal((await call(extra, signFeedback(extra, SECRET, NOW))).status, 400);
});
