// CORP-GROWTH-05a: aggregate campaign funnel + ledger report, and redacted exports for E3D-Brief / E3D-Brain.
// Computed from events only. Approval != delivery != activation: each stage is its own count. A zero denominator is
// "n/a", never 0 or infinity. Nothing here contains an address, name, domain, contact ref or reply text.
import fs from 'node:fs';
import path from 'node:path';
import { readAllEventRecords } from '../events/store.js';
import { listProposals } from '../proposals/store.js';
import { foldSpend, foldCampaignState } from './ledger.js';
import { foldSends } from './send.js';
import { retentionWindowMs } from './attribution.js';
import { ensureProtectedDir, growthDir } from './identity.js';

export const NA = 'n/a';
const ratio = (num, den) => (den > 0 ? Math.round((num / den) * 10000) / 10000 : NA);
const latestByContact = (records, type, campaignId) => {
  const m = new Map();
  for (const e of records) if (e.type === type && e.payload.campaignId === campaignId) m.set(e.payload.contactRef, e.payload);
  return m;
};
const uniqueContacts = (records, type, campaignId) => new Set(records.filter((e) => e.type === type && e.payload.campaignId === campaignId).map((e) => e.payload.contactRef));

export function buildCampaignReport(dataDir, instanceConfig, campaignId) {
  const records = readAllEventRecords(dataDir);
  const sends = foldSends(records, campaignId);
  const accepted = sends.filter((s) => s.state === 'accepted');
  const spend = foldSpend(records, { campaignId });
  const state = foldCampaignState(records, campaignId);

  const discovered = uniqueContacts(records, 'growth.candidate.ingested', campaignId).size;
  const eligible = [...latestByContact(records, 'growth.candidate.assessed', campaignId).values()].filter((a) => a.eligible).length;
  const qualified = [...latestByContact(records, 'growth.fit.assessed', campaignId).values()].filter((a) => a.qualified).length;
  const approved = listProposals(dataDir, { type: 'growth-campaign-send' }).filter((p) => p.payload.campaignId === campaignId && p.status === 'approved').length;

  const feedback = (suffix) => uniqueContacts(records, `growth.feedback.${suffix}`, campaignId).size;
  const attr = records.filter((e) => e.type === 'growth.attribution.event' && e.payload.campaignId === campaignId);
  const firstAt = (contactRef, kind) => attr.filter((e) => e.payload.contactRef === contactRef && e.payload.kind === kind).map((e) => Date.parse(e.payload.occurredAt)).sort((a, b) => a - b)[0];
  const usersWith = (kind) => new Set(attr.filter((e) => e.payload.kind === kind).map((e) => e.payload.contactRef));
  const registered = usersWith('registration');
  const activated = new Set([...usersWith('first-collaboration')].filter((c) => registered.has(c)));
  // retained = repeat use within 7 days AFTER registration (never before)
  const retained = new Set([...usersWith('repeat-use')].filter((c) => {
    const reg = firstAt(c, 'registration');
    const reps = attr.filter((e) => e.payload.contactRef === c && e.payload.kind === 'repeat-use').map((e) => Date.parse(e.payload.occurredAt));
    return reg !== undefined && reps.some((t) => t > reg && t - reg <= retentionWindowMs);
  }));
  const paid = new Set([...usersWith('paid-conversion')].filter((c) => registered.has(c)));
  const unattributed = {};
  for (const e of records.filter((x) => x.type === 'growth.attribution.unattributed')) unattributed[e.payload.kind] = (unattributed[e.payload.kind] ?? 0) + 1;

  const committed = spend.committed;
  const counts = {
    discovered, eligible, qualified, approved,
    attempted: sends.filter((s) => s.state !== 'voided').length, accepted: accepted.length, delivered: feedback('delivered'),
    softBounces: feedback('soft-bounce'), hardBounces: feedback('hard-bounce'), complaints: feedback('complaint'),
    replies: new Set([...uniqueContacts(records, 'growth.feedback.replied', campaignId), ...uniqueContacts(records, 'growth.feedback.opt-out', campaignId)]).size,
    optOuts: feedback('opt-out'), unresolvedSends: sends.filter((s) => s.state === 'pending' || s.state === 'ambiguous').length,
    attributableRegistrations: registered.size, activatedUsers: activated.size, retainedUsers: retained.size, paidConversions: paid.size
  };
  return {
    campaignId, paused: state.paused, pauseReason: state.pauseReason, cohortSize: accepted.length, counts,
    rates: { deliveredPerAccepted: ratio(counts.delivered, counts.accepted), registrationPerAccepted: ratio(counts.attributableRegistrations, counts.accepted), activationPerRegistration: ratio(counts.activatedUsers, counts.attributableRegistrations) },
    spend: { committedMicrousd: committed, reservedMicrousd: spend.outstanding, unknownCharges: spend.unknownCount, costPerActivatedUserMicrousd: activated.size > 0 ? Math.round(committed / activated.size) : NA },
    unattributedByKind: unattributed,
    integrity: { telemetryReceived: attr.length > 0 || Object.keys(unattributed).length > 0, note: 'approved != delivered != activated; attribution uses opaque tokens only; unattributed traffic is reported separately' }
  };
}

export function formatReportText(r) {
  const c = r.counts;
  const lines = [
    `Campaign ${r.campaignId}${r.paused ? `  [PAUSED: ${r.pauseReason}]` : ''}   cohort (accepted sends): ${r.cohortSize}`,
    `  funnel   discovered ${c.discovered} > eligible ${c.eligible} > qualified ${c.qualified} > approved ${c.approved} > attempted ${c.attempted} > accepted ${c.accepted} > delivered ${c.delivered}`,
    `  feedback soft bounces ${c.softBounces}, hard bounces ${c.hardBounces}, complaints ${c.complaints}, replies ${c.replies}, opt-outs ${c.optOuts}, unresolved sends ${c.unresolvedSends}`,
    `  outcome  registrations ${c.attributableRegistrations}, activated ${c.activatedUsers}, retained(7d) ${c.retainedUsers}, paid ${c.paidConversions}`,
    `  spend    committed $${(r.spend.committedMicrousd / 1e6).toFixed(2)}, reserved $${(r.spend.reservedMicrousd / 1e6).toFixed(2)}, unknown charges ${r.spend.unknownCharges}, cost per activated user ${r.spend.costPerActivatedUserMicrousd === NA ? NA : `$${(r.spend.costPerActivatedUserMicrousd / 1e6).toFixed(2)}`}`,
    `  unattributed traffic: ${Object.keys(r.unattributedByKind).length ? JSON.stringify(r.unattributedByKind) : 'none'}`
  ];
  if (!r.integrity.telemetryReceived) lines.push('  NOTE: no product telemetry received yet; registration/activation figures are 0 because nothing was reported, not because it was measured as zero.');
  lines.push('  Small cohorts are directional only, not statistically significant.');
  return lines.join('\n');
}

// ---- redacted exports ------------------------------------------------------------------------------------------

const BRIEF_FIELDS = ['discovered', 'eligible', 'qualified', 'approved', 'attempted', 'accepted', 'delivered', 'softBounces', 'hardBounces', 'complaints', 'replies', 'optOuts', 'attributableRegistrations', 'activatedUsers', 'retainedUsers', 'paidConversions'];

// Allow-list projection: only aggregate numbers. No campaign-private identifiers, refs, domains or text.
export function buildBriefExport(report, { now = new Date() } = {}) {
  return {
    schema: 'e3d-growth-aggregate/v1-proposed', generatedAt: now.toISOString(), cohortSize: report.cohortSize,
    counts: Object.fromEntries(BRIEF_FIELDS.map((k) => [k, report.counts[k]])),
    spendUsd: Math.round(report.spend.committedMicrousd / 1e4) / 100,
    costPerActivatedUserUsd: report.spend.costPerActivatedUserMicrousd === NA ? NA : Math.round(report.spend.costPerActivatedUserMicrousd / 1e4) / 100,
    caveat: report.cohortSize < 30 ? 'cohort below 30: directional only' : null
  };
}

// Writes the export for a downstream consumer (E3D-Brief). Without a configured sink the report still works and the
// result is marked degraded. The consumer interface is PROPOSED, not verified.
export function publishBriefExport(dataDir, report, { sinkDir = null, now = new Date() } = {}) {
  const payload = buildBriefExport(report, { now });
  if (!sinkDir) return { published: false, degraded: true, reason: 'no Brief sink configured; aggregate computed locally only', payload };
  ensureProtectedDir(sinkDir);
  const file = path.join(sinkDir, `growth-aggregate-${report.campaignId}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return { published: true, degraded: false, file, payload };
}

// A reusable, non-personal messaging learning for E3D-Brain. Refuses small cohorts; the hypothesis text is
// operator-written and scanned for obvious PII so a contact can't leak into durable memory.
export function buildBrainLearning(report, { hypothesis, minCohort = 10 }) {
  if (typeof hypothesis !== 'string' || hypothesis.trim().length < 10) throw new Error('hypothesis text required');
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|https?:\/\/|\bct_[0-9a-f]{24}\b/.test(hypothesis)) throw new Error('hypothesis must not contain addresses, links or contact references');
  if (report.cohortSize < minCohort) return { publishable: false, reason: `cohort ${report.cohortSize} < ${minCohort}; not enough to record a learning` };
  const b = buildBriefExport(report);
  return { publishable: true, learning: { hypothesis: hypothesis.trim(), cohortSize: b.cohortSize, counts: b.counts, caveat: b.caveat } };
}
