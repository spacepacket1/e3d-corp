// CORP-GROWTH-02b: apply facts -> score -> qualify, rank, and record the human pursue/no-value choice.
import { appendEvent, queryEvents } from '../events/store.js';
import { assessContact } from './intake.js';
import { getContact, putContact } from './contactStore.js';
import { SCORER_VERSION, evidenceIdOf, qualify, resolveScoring, scoreFit } from './fitScoring.js';
import { checkCampaignActive } from './ledger.js';

const corr = (id) => `campaign:${id}`;

export function applyFitFacts(dataDir, instanceConfig, campaignId, contactRef, facts, { now = new Date(), source = { kind: 'operator', id: 'manual', version: '1' } } = {}) {
  const gate = checkCampaignActive(dataDir, instanceConfig, campaignId);
  if (gate.granted !== true) throw new Error(`Refused: ${gate.reason}`);
  if (!Array.isArray(facts)) throw new Error('facts must be an array');
  const contact = getContact(dataDir, contactRef);
  if (!contact) throw new Error(`No contact payload for ${contactRef}`);

  const evidenceById = new Map(contact.evidence.map((e) => [evidenceIdOf(e), e]));
  const { weights, threshold } = resolveScoring(gate.policy);
  const { score, breakdown } = scoreFit({ facts, evidenceById, weights });
  const eligibility = assessContact(dataDir, instanceConfig, campaignId, contactRef, now);
  const verdict = qualify({ score, breakdown, threshold, eligible: eligibility.eligible });

  // Facts (with excerpts) stay in the protected payload; the chain gets numbers, levels and evidence ids only.
  putContact(dataDir, { ...contact, fit: { facts, source, scorerVersion: SCORER_VERSION, assessedAt: now.toISOString() }, lastTouchedAt: now.toISOString() });
  const event = appendEvent(dataDir, {
    type: 'growth.fit.assessed', source: 'growth.qualification', subject: { type: 'contact', id: contactRef },
    payload: {
      campaignId, contactRef, companyDomain: contact.companyDomain, score, threshold, qualified: verdict.qualified, reasons: verdict.reasons,
      eligibilityBlockers: eligibility.blockers.map((b) => b.code), scorerVersion: SCORER_VERSION, source,
      breakdown: breakdown.map(({ dimension, weight, points, level, evidenceId, note }) => ({ dimension, weight, points, level, evidenceId, note })), assessedAt: now.toISOString()
    },
    correlationId: corr(campaignId)
  });
  return { score, qualified: verdict.qualified, reasons: verdict.reasons, breakdown, eventId: event.id };
}

function latestBy(events, key) {
  const m = new Map();
  for (const e of events) m.set(e.payload[key], e.payload);
  return m;
}

// Qualified prospects only, best first. Ties break on company domain (instance-independent), then contactRef, so the order is reproducible for any input order.
export function rankProspects(dataDir, campaignId) {
  const fits = [...latestBy(queryEvents(dataDir, { type: 'growth.fit.assessed' }).filter((e) => e.payload.campaignId === campaignId), 'contactRef').values()];
  const decisions = latestBy(queryEvents(dataDir, { type: 'growth.prospect.decided' }).filter((e) => e.payload.campaignId === campaignId), 'contactRef');
  return fits.filter((f) => f.qualified)
    .sort((a, b) => b.score - a.score || (a.companyDomain < b.companyDomain ? -1 : a.companyDomain > b.companyDomain ? 1 : a.contactRef < b.contactRef ? -1 : 1))
    .map((f) => ({ contactRef: f.contactRef, companyDomain: f.companyDomain, score: f.score, decision: decisions.get(f.contactRef)?.decision ?? 'undecided' }));
}

// Human choice. `pursue` requires a currently-qualified prospect; `no-value` is always allowed. Nothing is sent here.
export function decideProspect(dataDir, instanceConfig, campaignId, contactRef, decision, reason, decidedBy, via = 'cli') {
  if (!['pursue', 'no-value'].includes(decision)) throw new Error('decision must be "pursue" or "no-value"');
  if (!reason || !decidedBy) throw new Error('reason and decidedBy are required');
  const gate = checkCampaignActive(dataDir, instanceConfig, campaignId);
  if (gate.granted !== true) throw new Error(`Refused: ${gate.reason}`);
  if (decision === 'pursue') {
    const fit = latestBy(queryEvents(dataDir, { type: 'growth.fit.assessed' }).filter((e) => e.payload.campaignId === campaignId), 'contactRef').get(contactRef);
    if (!fit?.qualified) throw new Error('Refused: only a qualified prospect can be pursued');
  }
  return appendEvent(dataDir, {
    type: 'growth.prospect.decided', source: `decision:${via}`, subject: { type: 'contact', id: contactRef },
    payload: { campaignId, contactRef, decision, reason, decidedBy, via, decidedAt: new Date().toISOString() },
    correlationId: corr(campaignId)
  });
}
