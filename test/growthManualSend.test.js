// CORP-GROWTH-07: recording a human-sent message. Synthetic prospect, scripted models, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { recordManualSend } from '../lib/growth/manualSend.js';
import { createDraftProposal } from '../lib/growth/drafting.js';
import { growthCommand } from '../lib/growthCli.js';
import { foldSends } from '../lib/growth/send.js';
import { readAllEventRecords } from '../lib/events/store.js';
import { suppressEmail } from '../lib/growth/suppression.js';
import { buildCampaignReport } from '../lib/growth/report.js';
import { NOW } from './helpers/growthFixtures.js';
import { pursuedProspect, scriptedModel, goodDraft, passReview } from './helpers/growthFlow.js';

async function drafted(overrides = {}) {
  const s = pursuedProspect(overrides);
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef,
    drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) }, now: NOW });
  assert.equal(r.created, true);
  return { ...s, proposal: r.proposal };
}

test('manual send: writes the same intent -> accepted pair, labelled manual, with who and when', async () => {
  const s = await drafted();
  const r = recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, by: 'chris', channel: 'gmail', sentAt: '2026-12-01T11:00:00.000Z', now: NOW });
  assert.equal(r.recorded, true); assert.deepEqual(r.warnings, []);
  const sends = foldSends(readAllEventRecords(s.dataDir), 'camp-a');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].state, 'accepted');
  assert.equal(sends[0].transport, 'manual:gmail');
  const acc = readAllEventRecords(s.dataDir).find((e) => e.type === 'growth.send.accepted');
  assert.equal(acc.payload.acceptedAt, '2026-12-01T11:00:00.000Z', 'attribution reads acceptedAt from this event');
  assert.equal(acc.payload.contactRef, s.contactRef);
  assert.equal(acc.payload.recordedBy, 'chris');
  const chain = fs.readFileSync(path.join(s.dataDir, 'events.jsonl'), 'utf8');
  assert.ok(!chain.includes('cto@acme.example'), 'no address in the chain');
  const report = buildCampaignReport(s.dataDir, s.cfg, 'camp-a');
  assert.equal(report.counts.attempted, 1);
  assert.equal(report.counts.accepted, 1, 'the funnel report counts a manual send as accepted');
  assert.equal(report.cohortSize, 1);
});

test('manual send: counts toward the one-message-per-contact rule, so the governed path cannot send it again', async () => {
  const s = await drafted();
  recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, by: 'chris', now: NOW });
  await assert.rejects(async () => { recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, by: 'chris', now: NOW }); }, /already recorded as sent/);
});

test('manual send: refuses unknown or non-send proposals, a tampered draft, a bad channel and a future time', async () => {
  const s = await drafted();
  assert.throws(() => recordManualSend(s.dataDir, s.cfg, { proposalId: 'nope', by: 'chris', now: NOW }), /No proposal/);
  assert.throws(() => recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, by: 'chris', channel: 'carrier-pigeon', now: NOW }), /channel must be/);
  assert.throws(() => recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, by: 'chris', sentAt: '2027-01-01T00:00:00Z', now: NOW }), /future/);
  assert.throws(() => recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, now: NOW }), /requires by/);
  // Tamper with the stored message: the record would no longer describe what was previewed.
  const dir = path.join(s.dataDir, 'growth', 'drafts');
  const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.json')));
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), body: 'changed after approval' }));
  assert.throws(() => recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, by: 'chris', now: NOW }), /digest mismatch/i);
});

test('manual send: a send that already happened is recorded and flagged, not refused, when over a cap or later suppressed', async () => {
  const s = await drafted({ policyOverrides: { dailySendLimit: 1, totalSendLimit: 1, maxContacts: 1 } });
  suppressEmail(s.dataDir, 'cto@acme.example', 'opt-out', 'test');
  const r = recordManualSend(s.dataDir, s.cfg, { proposalId: s.proposal.id, by: 'chris', now: NOW });
  assert.equal(r.recorded, true);
  assert.ok(r.warnings.some((w) => /suppressed/.test(w)));

  const s2 = await drafted({ policyOverrides: { dailySendLimit: 1, totalSendLimit: 5, maxContacts: 5 } });
  const { addPursued } = await import('./helpers/growthFlow.js');
  recordManualSend(s2.dataDir, s2.cfg, { proposalId: s2.proposal.id, by: 'chris', sentAt: NOW.toISOString(), now: NOW });
  const b = addPursued({ dataDir: s2.dataDir, cfg: s2.cfg, domain: 'beta.example' });
  const r2 = await createDraftProposal({ dataDir: s2.dataDir, instanceConfig: s2.cfg, campaignId: 'camp-a', contactRef: b.contactRef,
    drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(b.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) }, now: NOW });
  const over = recordManualSend(s2.dataDir, s2.cfg, { proposalId: r2.proposal.id, by: 'chris', sentAt: NOW.toISOString(), now: NOW });
  assert.ok(over.warnings.some((w) => /daily send limit/.test(w)));
});

test('growth record-manual-send: CLI records and prints; sends nothing', async () => {
  const s = await drafted();
  let out = ''; let err = '';
  const deps = { out: { write: (t) => { out += t; } }, err: { write: (t) => { err += t; } }, env: {},
    parseFlags: (a) => Object.fromEntries(a.filter((x) => x.startsWith('--')).map((x) => [x.slice(2), a[a.indexOf(x) + 1]])), loadInstance: () => ({ config: s.cfg, dataDir: s.dataDir }) };
  const code = await growthCommand('record-manual-send', [s.proposal.id, '--via', 'gmail', '--instance', 'x'], deps);
  assert.equal(code, 0, err);
  assert.match(out, /sent by hand/);
  assert.match(out, /sends nothing/);
  assert.equal(foldSends(readAllEventRecords(s.dataDir), 'camp-a').filter((x) => x.state === 'accepted').length, 1);
});
