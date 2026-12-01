import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { appendEvent, queryEvents, readAllEventRecords, verifyEventChain } from '../lib/events/store.js';
import { getProposal } from '../lib/proposals/store.js';
import { decideProposal, confirmAndExecute } from '../lib/decisions/decide.js';
import { createDraftProposal } from '../lib/growth/drafting.js';
import { executeCampaignSend, resolveSend, sendCounters, foldSends, mockOutboxPath } from '../lib/growth/send.js';
import { pauseCampaign, getCampaignLedger } from '../lib/growth/ledger.js';
import { suppressEmail } from '../lib/growth/suppression.js';
import { listExecutedActions } from '../lib/actions/log.js';
import { validateAcquisitionConfig } from '../lib/growth/campaignPolicy.js';
import { NOW, USD } from './helpers/growthFixtures.js';
import { pursuedProspect, addPursued, scriptedModel, goodDraft, passReview } from './helpers/growthFlow.js';
import '../lib/cli.js';

async function approvedFor(s, contact = s) {
  const r = await createDraftProposal({
    dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: contact.contactRef, now: NOW,
    drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(contact.evidenceId)) },
    reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) }
  });
  await decideProposal(s.dataDir, r.proposal.id, 'approved', 'read the preview', 'chris', 'cli', s.cfg);
  return getProposal(s.dataDir, r.proposal.id);
}
const exec = (s, proposal, extra = {}) => executeCampaignSend(proposal, { dataDir: s.dataDir, instanceConfig: s.cfg, confirmedBy: 'chris', now: NOW, ...extra });
const outbox = (s) => (fs.existsSync(mockOutboxPath(s.dataDir)) ? fs.readFileSync(mockOutboxPath(s.dataDir), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const intents = (s) => queryEvents(s.dataDir, { type: 'growth.send.intent' }).length;

test('sandbox end-to-end: draft -> review -> approve (nothing sent) -> separate confirm -> exactly one message accepted by the sandbox sink', async () => {
  const s = pursuedProspect();
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  const decided = await decideProposal(s.dataDir, r.proposal.id, 'approved', 'ok', 'chris', 'cli', s.cfg);
  assert.equal(decided.executed, false);
  assert.equal(outbox(s).length, 0);
  const done = await confirmAndExecute(s.dataDir, r.proposal.id, 'chris', 'cli', s.cfg);
  assert.equal(done.executionResult.accepted, true);
  const [msg] = outbox(s);
  assert.equal(outbox(s).length, 1);
  assert.equal(msg.to, 'cto@acme.example');
  assert.equal(msg.from, 'outreach@sender.example');
  assert.equal(msg.replyTo, 'replies@sender.example');
  assert.ok(msg.body.includes('1 Example Street') && msg.body.includes('unsubscribe') && msg.body.includes('?c=a'));
  assert.deepEqual(foldSends(readAllEventRecords(s.dataDir)).map((x) => x.state), ['accepted']);
  assert.equal(listExecutedActions(s.dataDir).filter((a) => a.type === 'growth.send.accepted').length, 1);
  assert.equal(verifyEventChain(s.dataDir).valid, true);
  assert.doesNotMatch(JSON.stringify(readAllEventRecords(s.dataDir)), /cto@acme|Pat Example|1 Example Street/);
});

test('unauthorized direct calls are refused: pending proposal, no confirmation, in-lock (level-2 style) call, wrong type', async () => {
  const s = pursuedProspect();
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  await assert.rejects(exec(s, getProposal(s.dataDir, r.proposal.id)), /not approved/);
  await decideProposal(s.dataDir, r.proposal.id, 'approved', 'ok', 'chris', 'cli', s.cfg);
  const approved = getProposal(s.dataDir, r.proposal.id);
  await assert.rejects(executeCampaignSend(approved, { dataDir: s.dataDir, instanceConfig: s.cfg, now: NOW }), /separate confirmation/);
  await assert.rejects(exec(s, approved, { appendEvent: () => {} }), /only via confirmAndExecute/);
  await assert.rejects(exec(s, { ...approved, type: 'send-outreach' }), /Action refused|expected/);
  await assert.rejects(exec(s, { ...approved, authorityLevel: 2 }), /authorityLevel/);
  assert.equal(intents(s), 0);
  assert.equal(outbox(s).length, 0);
});

test('duplicates cannot send twice: a second confirmation of the same message is refused', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  assert.equal((await exec(s, p)).accepted, true);
  await assert.rejects(exec(s, p), /already attempted \(accepted\)/);
  assert.equal(outbox(s).length, 1);
  assert.equal(intents(s), 1);
});

test('ambiguous outcome blocks automatic retry and any further sends until a human resolves it', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  const r = await exec(s, p, { transport: async () => { throw new Error('socket hang up after request body flushed'); } });
  assert.deepEqual([r.sent, r.ambiguous], [false, true]);
  assert.equal(sendCounters(s.dataDir, 'camp-a', NOW).unresolved, 1);
  await assert.rejects(exec(s, p), /already attempted \(ambiguous\)/);
  const other = addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: 'other.example' });
  const p2 = await approvedFor(s, other);
  await assert.rejects(exec(s, p2), /unresolved outcome/);
  assert.equal(outbox(s).length, 0);

  const intentId = foldSends(readAllEventRecords(s.dataDir))[0].intentId;
  assert.throws(() => resolveSend(s.dataDir, { intentId, outcome: 'not-sent', by: 'chris', evidence: 'ok' }), /evidence/);
  resolveSend(s.dataDir, { intentId, outcome: 'not-sent', by: 'chris', evidence: 'provider log shows no message id' });
  assert.equal((await exec(s, p)).accepted, true, 'a voided attempt may be retried deliberately');
  assert.equal(outbox(s).length, 1);
  assert.throws(() => resolveSend(s.dataDir, { intentId, outcome: 'sent', by: 'chris', evidence: 'long enough evidence' }), /only an unresolved/);
});

test('a definite pre-send rejection voids the intent and frees the slot; resolving "sent" counts it as accepted', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  const r = await exec(s, p, { transport: async () => { throw Object.assign(new Error('invalid sender rejected locally'), { notSent: true }); } });
  assert.equal(r.voided, true);
  assert.equal(sendCounters(s.dataDir, 'camp-a', NOW).total, 0);
  const crashed = await exec(s, p, { transport: async () => { throw new Error('timeout'); } });
  resolveSend(s.dataDir, { intentId: crashed.intentId, outcome: 'sent', by: 'chris', evidence: 'recipient confirmed receipt' });
  assert.equal(foldSends(readAllEventRecords(s.dataDir)).filter((x) => x.state === 'accepted').length, 1);
  await assert.rejects(exec(s, p), /already attempted \(accepted\)/);
});

test('a crash after the durable intent (no outcome recorded) behaves like an ambiguous send', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  appendEvent(s.dataDir, { type: 'growth.send.intent', source: 'crashed', subject: { type: 'contact', id: s.contactRef }, payload: { intentId: 'i-crash', campaignId: 'camp-a', contactRef: s.contactRef, proposalId: p.id, payloadDigest: p.payload.payloadDigest, transport: 'mock', day: '2026-12-01', confirmedBy: 'x' }, correlationId: 'campaign:camp-a' });
  await assert.rejects(exec(s, p), /already attempted \(pending\)/);
  assert.equal(outbox(s).length, 0);
});

test('daily and total limits are enforced and not bypassable by approving more proposals', async () => {
  const s = pursuedProspect({ policyOverrides: { dailySendLimit: 1, totalSendLimit: 2, maxContacts: 3 } });
  const second = addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: 'two.example' });
  const third = addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: 'three.example' });
  const [p1, p2, p3] = [await approvedFor(s), await approvedFor(s, second), await approvedFor(s, third)];
  assert.equal((await exec(s, p1)).accepted, true);
  await assert.rejects(exec(s, p2), /daily send limit reached \(1\)/);
  const tomorrow = new Date(NOW.getTime() + 86_400_000);
  assert.equal((await exec(s, p2, { now: tomorrow })).accepted, true);
  await assert.rejects(exec(s, p3, { now: new Date(NOW.getTime() + 2 * 86_400_000) }), /total send limit reached \(2\)/);
  assert.equal(outbox(s).length, 2);
});

test('kill switch: pausing after approval prevents the send; nothing is recorded as an intent', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  pauseCampaign(s.dataDir, { campaignId: 'camp-a', reason: 'operator stop', actor: 'chris' });
  await assert.rejects(confirmAndExecute(s.dataDir, p.id, 'chris', 'cli', s.cfg), /paused/);
  assert.equal(intents(s), 0);
  assert.equal(outbox(s).length, 0);
});

test('suppression after approval prevents the send', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  suppressEmail(s.dataDir, 'cto@acme.example', 'opt-out', 'test');
  await assert.rejects(exec(s, p), /no longer eligible \(suppressed\)/);
  assert.equal(outbox(s).length, 0);
});

test('stop thresholds block sends (two hard bounces by default policy)', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  for (let i = 0; i < 2; i += 1) appendEvent(s.dataDir, { type: 'growth.feedback.hard-bounce', source: 't', subject: { type: 'contact', id: `ct_${String(i).repeat(24)}` }, payload: { campaignId: 'camp-a' }, correlationId: 'campaign:camp-a' });
  await assert.rejects(exec(s, p), /stop threshold reached \(hardBounces\)/);
  assert.equal(intents(s), 0);
});

test('transport policy: none configured, or SES without the AUP attestation, refuses; a caller-supplied transport cannot override SES', async () => {
  const none = pursuedProspect({ transport: null }); const p0 = await approvedFor(none);
  await assert.rejects(exec(none, p0), /no acquisition\.transport configured/);
  const ses = pursuedProspect({ transport: { provider: 'ses' } }); const p1 = await approvedFor(ses);
  let called = false;
  await assert.rejects(exec(ses, p1, { transport: async () => { called = true; return { transport: 'x', messageId: 'y' }; } }), /aupVerified/);
  assert.equal(called, false);
  assert.equal(intents(ses), 0);
  assert.deepEqual(validateAcquisitionConfig({ enabled: true, campaigns: [], transport: { provider: 'sendgrid' } }).errors, ['acquisition.transport.provider: "mock" or "ses"']);
});

test('sender identity is mandatory at send time (from address and monitored reply inbox)', async () => {
  const s = pursuedProspect({ policyOverrides: { messaging: { senderName: 'Example Sender, Example Co', ctaBaseUrl: 'https://product.example/start', productPitch: 'independent AI review of agent-written code', postalAddress: '1 Example Street, Example City, EX 00000, US', optOutText: 'To stop hearing from us, reply "unsubscribe".' } } });
  const p = await approvedFor(s);
  await assert.rejects(exec(s, p), /fromEmail and messaging\.replyTo/);
  assert.equal(intents(s), 0);
});

test('send cost is governed by the ledger: a paid transport reserves and settles at its maximum; a refused reservation voids the intent without sending', async () => {
  const paid = { providerId: 'transport:mock', accountId: 'acct-t', billing: 'per-call-max', accountCapMicrousd: USD, maxCallMicrousd: USD / 100 };
  const s = pursuedProspect({ policyOverrides: { allowedProviders: [{ providerId: 'drafter-model', accountId: 'a', billing: 'free' }, { providerId: 'reviewer-model', accountId: 'b', billing: 'free' }, paid], lifetimeBudgetMicrousd: USD / 100 } });
  const second = addPursued({ dataDir: s.dataDir, cfg: s.cfg, domain: 'two.example' });
  const [p1, p2] = [await approvedFor(s), await approvedFor(s, second)];
  assert.equal((await exec(s, p1)).accepted, true);
  assert.equal(getCampaignLedger(s.dataDir, s.cfg, 'camp-a').committedMicrousd, USD / 100);
  await assert.rejects(exec(s, p2), /exceed the approved lifetime campaign budget/);
  assert.equal(outbox(s).length, 1);
  assert.deepEqual(foldSends(readAllEventRecords(s.dataDir)).map((x) => x.state), ['accepted', 'voided']);
});

test('one initial message per contact: a different message to the same contact is refused', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  await exec(s, p);
  await assert.rejects(createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } }), /already exists/);
});

test('TOCTOU guard: an opt-out, suppression or pause landing AFTER the intent but BEFORE the transport call still stops the message', async () => {
  for (const [name, hook] of [
    ['suppression', (s) => suppressEmail(s.dataDir, 'cto@acme.example', 'opt-out', 'race')],
    ['plus-tag opt-out', (s) => suppressEmail(s.dataDir, 'cto+anything@acme.example', 'opt-out', 'race')],
    ['pause', (s) => pauseCampaign(s.dataDir, { campaignId: 'camp-a', reason: 'race', actor: 'chris' })]
  ]) {
    const s = pursuedProspect(); const p = await approvedFor(s);
    let transportCalled = false;
    await assert.rejects(exec(s, p, { afterIntentHook: () => hook(s), transport: async () => { transportCalled = true; return { transport: 'mock', messageId: 'm' }; } }), /just before transport|paused/, name);
    assert.equal(transportCalled, false, name);
    assert.equal(outbox(s).length, 0, name);
    assert.deepEqual(foldSends(readAllEventRecords(s.dataDir)).map((x) => x.state), ['voided'], name);
  }
});

test('plus-addressed variants of a suppressed address are suppressed (and vice versa)', async () => {
  const { isSuppressed } = await import('../lib/growth/suppression.js');
  const s = pursuedProspect();
  suppressEmail(s.dataDir, 'pat@x.example', 'opt-out', 't');
  assert.equal(isSuppressed(s.dataDir, 'PAT+news@x.example'), true);
  suppressEmail(s.dataDir, 'lee+tag@x.example', 'opt-out', 't');
  assert.equal(isSuppressed(s.dataDir, 'lee@x.example'), true);
  assert.equal(isSuppressed(s.dataDir, 'other@x.example'), false);
});

test('the intent is fsynced before any message can leave (durability marker is written first)', async () => {
  const s = pursuedProspect(); const p = await approvedFor(s);
  let intentOnDiskAtSendTime = false;
  await exec(s, p, { transport: async () => { intentOnDiskAtSendTime = fs.readFileSync(s.dataDir + '/events.jsonl', 'utf8').includes('growth.send.intent'); return { transport: 'mock', messageId: 'm' }; } });
  assert.equal(intentOnDiskAtSendTime, true);
});
