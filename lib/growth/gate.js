// CORP-GROWTH-06: the PROPOSED experiment decision gate and a replayable audit trail.
//
// The thresholds are the spec's trial targets, not forecasts and not statistically meaningful at this sample size.
// The gate informs a human; it never changes policy, extends a cohort or raises a budget.
import { readAllEventRecords, appendEvent } from '../events/store.js';
import { buildCampaignReport, NA } from './report.js';
import { foldSends } from './send.js';

export const GATE_DEFAULTS = Object.freeze({ waitDaysAfterLastSend: 14, minRegistrations: 3, minActivated: 1, maxComplaints: 0, maxCostMicrousd: 50_000_000 });

export function evaluateExperimentGate(dataDir, instanceConfig, campaignId, { now = new Date(), criteria = {} } = {}) {
  const c = { ...GATE_DEFAULTS, ...criteria };
  const report = buildCampaignReport(dataDir, instanceConfig, campaignId);
  const sends = foldSends(readAllEventRecords(dataDir), campaignId).filter((s) => s.state === 'accepted');
  const lastSend = sends.map((s) => Date.parse(s.day)).sort((a, b) => b - a)[0];
  const mature = lastSend !== undefined && now.getTime() - lastSend >= c.waitDaysAfterLastSend * 86_400_000;
  const k = report.counts;
  const checks = [
    { name: `at least ${c.minRegistrations} attributable registrations`, value: k.attributableRegistrations, pass: k.attributableRegistrations >= c.minRegistrations },
    { name: `at least ${c.minActivated} activated user`, value: k.activatedUsers, pass: k.activatedUsers >= c.minActivated },
    { name: `zero complaints (<= ${c.maxComplaints})`, value: k.complaints, pass: k.complaints <= c.maxComplaints },
    { name: `total incremental cost <= $${c.maxCostMicrousd / 1e6}`, value: report.spend.committedMicrousd + report.spend.reservedMicrousd, pass: report.spend.committedMicrousd + report.spend.reservedMicrousd <= c.maxCostMicrousd },
    { name: 'no unresolved sends or unknown charges', value: k.unresolvedSends + report.spend.unknownCharges, pass: k.unresolvedSends + report.spend.unknownCharges === 0 }
  ];
  let verdict;
  if (sends.length === 0) verdict = 'no-data';
  else if (!mature) verdict = 'too-early';
  else if (!report.integrity.telemetryReceived) verdict = 'unmeasured';
  else verdict = checks.every((x) => x.pass) ? 'targets-met' : 'targets-missed';
  return {
    campaignId, verdict, mature, checks, cohortSize: report.cohortSize, costPerActivatedUserMicrousd: report.spend.costPerActivatedUserMicrousd,
    recommendation: {
      'no-data': 'Nothing was sent; there is nothing to evaluate.',
      'too-early': `Wait until ${c.waitDaysAfterLastSend} days after the last send before judging.`,
      unmeasured: 'No product telemetry has been received, so outcomes are unmeasured (not zero). Fix attribution before deciding.',
      'targets-met': 'Trial targets met on a small sample. A human may propose a next experiment; do not expand automatically.',
      'targets-missed': 'Investigate message, target and onboarding, or stop. Do not expand or raise the budget.'
    }[verdict],
    caveats: ['trial targets, not forecasts', `cohort of ${report.cohortSize} is directional only, not statistically significant`, 'compare against inbound/content-led acquisition cost where available', 'repeat and paid conversion are reported separately'],
    cost: report.spend.costPerActivatedUserMicrousd === NA ? NA : report.spend.costPerActivatedUserMicrousd
  };
}

// Records the review as an aggregate-only event (a human-initiated act; the next cohort/budget still needs a decision).
export function recordExperimentReview(dataDir, instanceConfig, campaignId, { reviewedBy, now = new Date(), criteria } = {}) {
  if (!reviewedBy) throw new Error('reviewedBy is required');
  const g = evaluateExperimentGate(dataDir, instanceConfig, campaignId, { now, criteria });
  const event = appendEvent(dataDir, {
    type: 'growth.experiment.reviewed', source: `growth:${reviewedBy}`, subject: { type: 'campaign', id: campaignId },
    payload: { campaignId, verdict: g.verdict, cohortSize: g.cohortSize, checks: g.checks.map(({ name, value, pass }) => ({ name, value, pass })), reviewedBy, reviewedAt: now.toISOString() }, correlationId: `campaign:${campaignId}`
  });
  return { gate: g, event };
}

// Replayable audit for one prospect, signal to outcome: every event that names the contact ref, in order. Refs only.
export function buildAudit(dataDir, contactRef) {
  const records = readAllEventRecords(dataDir);
  const mine = records.filter((e) => e.subject?.id === contactRef || e.payload?.contactRef === contactRef);
  return mine.map((e) => ({ at: e.occurredAt, type: e.type, id: e.id, causationId: e.causationId, hash: e.hash.slice(0, 12), summary: summarize(e) }));
}

function summarize(e) {
  const p = e.payload ?? {};
  if (e.type === 'growth.fit.assessed') return `score ${p.score}/${p.threshold}, qualified ${p.qualified}`;
  if (e.type === 'growth.candidate.assessed') return `eligible ${p.eligible}${p.blockers?.length ? ` (${p.blockers.join(', ')})` : ''}`;
  if (e.type === 'growth.prospect.decided') return `${p.decision} by ${p.decidedBy}`;
  if (e.type === 'growth.draft.created') return `proposal ${p.proposalId}`;
  if (e.type === 'growth.draft.rejected') return `${p.stage}: ${p.reasons?.join('; ')}`;
  if (e.type.startsWith('growth.send.')) return `${e.type.slice(12)} via ${p.transport ?? '?'}`;
  if (e.type.startsWith('growth.feedback.')) return e.type.slice(16);
  if (e.type === 'growth.attribution.event') return p.kind;
  if (e.type === 'growth.suppression.added') return p.reason;
  return '';
}
