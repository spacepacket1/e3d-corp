import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { queryEvents, readAllEventRecords, verifyEventChain } from '../lib/events/store.js';
import { getProposal } from '../lib/proposals/store.js';
import { decideProposal } from '../lib/decisions/decide.js';
import { createDraftProposal, attributionToken } from '../lib/growth/drafting.js';
import { executeCampaignSend } from '../lib/growth/send.js';
import { ingestFeedback, signFeedback } from '../lib/growth/feedback.js';
import { recordAttributionEvents } from '../lib/growth/attribution.js';
import { runDryRun } from '../lib/growth/dryRun.js';
import { evaluateExperimentGate, recordExperimentReview, buildAudit, GATE_DEFAULTS } from '../lib/growth/gate.js';
import { validateCampaignPolicy, validateAcquisitionConfig } from '../lib/growth/campaignPolicy.js';
import { validateInstanceConfig } from '../lib/config.js';
import { growthCommand } from '../lib/growthCli.js';
import { NOW, USD } from './helpers/growthFixtures.js';
import { pursuedProspect, campaignPolicy, scriptedModel, goodDraft, passReview } from './helpers/growthFlow.js';
import '../lib/cli.js';

const SECRET = 'pack-test-secret';
process.env.TEST_GROWTH_FEEDBACK_SECRET = SECRET;
const days = (n) => new Date(NOW.getTime() + n * 86_400_000);
const at = (m) => new Date(NOW.getTime() + m * 60_000).toISOString();

async function sentProspect() {
  const s = pursuedProspect();
  s.cfg.acquisition.feedback = { secretEnvVar: 'TEST_GROWTH_FEEDBACK_SECRET' };
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
  await decideProposal(s.dataDir, r.proposal.id, 'approved', 'ok', 'chris', 'cli', s.cfg);
  const out = await executeCampaignSend(getProposal(s.dataDir, r.proposal.id), { dataDir: s.dataDir, instanceConfig: s.cfg, confirmedBy: 'chris', now: NOW });
  return { s, messageId: out.providerMessageId, token: attributionToken(s.dataDir, 'camp-a', s.contactRef) };
}

test('the dry run passes end to end: guards hold, $0 spent, nothing leaves the machine, instance untouched', async () => {
  const r = await runDryRun();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.pass)));
  assert.ok(r.checks.length >= 10);
  assert.equal(r.report.counts.accepted, 10);
  assert.equal(r.report.spend.committedMicrousd, 0);
  assert.equal(r.dataDir, null, 'throwaway directory is removed');
});

test('the dry run keeps its directory on request, whose chain verifies and which holds only synthetic data', async () => {
  const r = await runDryRun({ keep: true });
  try {
    assert.equal(verifyEventChain(r.dataDir).valid, true);
    assert.doesNotMatch(fs.readFileSync(`${r.dataDir}/events.jsonl`, 'utf8'), /@/);
  } finally { fs.rmSync(r.dataDir, { recursive: true, force: true }); }
});

test('CLI: `growth dry-run` needs no instance and exits 0 on success', async () => {
  const lines = [];
  const code = await growthCommand('dry-run', [], { parseFlags: () => ({}), loadInstance: () => { throw new Error('must not load an instance'); }, out: { write: (t) => lines.push(t) }, err: { write() {} } });
  assert.equal(code, 0);
  assert.match(lines.join(''), /Dry run OK: SIMULATION only/);
  assert.ok(!lines.join('').includes('FAIL'));
});

test('a realistic policy using namespaced provider ids (transport:mock) passes the REAL validators', () => {
  const p = campaignPolicy();
  assert.deepEqual(validateCampaignPolicy(p).errors, []);
  assert.deepEqual(validateAcquisitionConfig({ enabled: true, transport: { provider: 'mock' }, campaigns: [p] }).errors, []);
  assert.equal(validateInstanceConfig(JSON.parse(fs.readFileSync(new URL('../examples/instance.example.json', import.meta.url), 'utf8'))).valid, true);
  assert.match(validateCampaignPolicy({ ...p, allowedProviders: [{ providerId: 'bad id!', accountId: 'a', billing: 'free' }] }).errors.join(), /invalid id/);
});

test('gate: no data -> too early -> unmeasured -> missed/met, each with the right caveats; it never expands anything', async () => {
  const empty = pursuedProspect();
  assert.equal(evaluateExperimentGate(empty.dataDir, empty.cfg, 'camp-a', { now: days(30) }).verdict, 'no-data');

  const { s, token } = await sentProspect();
  assert.equal(evaluateExperimentGate(s.dataDir, s.cfg, 'camp-a', { now: days(13) }).verdict, 'too-early');
  const unmeasured = evaluateExperimentGate(s.dataDir, s.cfg, 'camp-a', { now: days(15) });
  assert.equal(unmeasured.verdict, 'unmeasured');
  assert.match(unmeasured.recommendation, /unmeasured \(not zero\)/);

  await recordAttributionEvents(s.dataDir, [{ eventId: 'gate-ev-000001', token, kind: 'registration', occurredAt: at(10) }]);
  const missed = evaluateExperimentGate(s.dataDir, s.cfg, 'camp-a', { now: days(15) });
  assert.equal(missed.verdict, 'targets-missed');
  assert.match(missed.recommendation, /Do not expand or raise the budget/);
  assert.ok(missed.caveats.some((c) => /not statistically significant/.test(c)));
  assert.ok(missed.caveats.some((c) => /not forecasts/.test(c)));
  const reg = missed.checks.find((c) => /registrations/.test(c.name));
  assert.deepEqual([reg.value, reg.pass], [1, false]);

  const met = evaluateExperimentGate(s.dataDir, s.cfg, 'camp-a', { now: days(15), criteria: { minRegistrations: 1, minActivated: 0 } });
  assert.equal(met.verdict, 'targets-met');
  assert.match(met.recommendation, /do not expand automatically/);
});

test('gate: a complaint, an over-budget spend, or an unresolved send each prevent "targets-met"', async () => {
  const { s, messageId, token } = await sentProspect();
  await recordAttributionEvents(s.dataDir, [{ eventId: 'gate-ev-000002', token, kind: 'registration', occurredAt: at(5) }, { eventId: 'gate-ev-000003', token, kind: 'first-collaboration', occurredAt: at(9) }]);
  assert.equal(evaluateExperimentGate(s.dataDir, s.cfg, 'camp-a', { now: days(15), criteria: { minRegistrations: 1 } }).verdict, 'targets-met');
  const raw = JSON.stringify({ eventId: 'gate-fb-000001', type: 'complaint', providerMessageId: messageId });
  await ingestFeedback({ dataDir: s.dataDir, instanceConfig: s.cfg, rawBody: raw, signatureHeader: signFeedback(raw, SECRET, NOW), now: NOW });
  const g = evaluateExperimentGate(s.dataDir, s.cfg, 'camp-a', { now: days(15), criteria: { minRegistrations: 1 } });
  assert.equal(g.verdict, 'targets-missed');
  assert.equal(g.checks.find((c) => /complaints/.test(c.name)).pass, false);
  const costly = evaluateExperimentGate(s.dataDir, s.cfg, 'camp-a', { now: days(15), criteria: { minRegistrations: 1, maxComplaints: 5, maxCostMicrousd: -1 } });
  assert.equal(costly.checks.find((c) => /cost/.test(c.name)).pass, false);
  assert.equal(GATE_DEFAULTS.maxCostMicrousd, 50 * USD);
});

test('recording a review stores an aggregate-only event and requires a named reviewer', async () => {
  const { s } = await sentProspect();
  assert.throws(() => recordExperimentReview(s.dataDir, s.cfg, 'camp-a', {}), /reviewedBy/);
  const { event } = recordExperimentReview(s.dataDir, s.cfg, 'camp-a', { reviewedBy: 'chris', now: days(15) });
  assert.equal(event.type, 'growth.experiment.reviewed');
  assert.equal(queryEvents(s.dataDir, { type: 'growth.experiment.reviewed' }).length, 1);
  assert.doesNotMatch(JSON.stringify(event.payload), /@|ct_[0-9a-f]{24}|\.example/);
});

test('audit: a prospect\'s whole story is replayable from signal to outcome, in order, with refs only', async () => {
  const { s, messageId, token } = await sentProspect();
  const fb = async (id, type, extra = {}) => { const raw = JSON.stringify({ eventId: `audit-${id}-0000`, type, providerMessageId: messageId, ...extra }); return ingestFeedback({ dataDir: s.dataDir, instanceConfig: s.cfg, rawBody: raw, signatureHeader: signFeedback(raw, SECRET, NOW), now: NOW }); };
  await fb(1, 'delivered');
  await recordAttributionEvents(s.dataDir, [{ eventId: 'audit-ev-0000001', token, kind: 'registration', occurredAt: at(30) }]);
  const trail = buildAudit(s.dataDir, s.contactRef);
  const types = trail.map((t) => t.type);
  const order = ['growth.candidate.ingested', 'growth.candidate.assessed', 'growth.fit.assessed', 'growth.prospect.decided', 'growth.draft.created', 'growth.send.intent', 'growth.send.accepted', 'growth.feedback.delivered', 'growth.attribution.event'];
  let last = -1;
  for (const t of order) { const i = types.indexOf(t); assert.ok(i > last, `${t} present and in order`); last = i; }
  assert.ok(trail.every((t) => /^[0-9a-f]{12}$/.test(t.hash)));
  assert.doesNotMatch(JSON.stringify(trail), /cto@|Pat Example|\.example\/|1 Example Street/);
  assert.equal(verifyEventChain(s.dataDir).valid, true);
  assert.equal(readAllEventRecords(s.dataDir).length > trail.length, true);
});
