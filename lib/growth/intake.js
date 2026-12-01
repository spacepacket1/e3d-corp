// CORP-GROWTH-02a: candidate intake. Normalizes, dedupes, stores the raw payload privately, writes opaque-ref events,
// and assesses eligibility. Queue membership = latest assessment eligible. Re-assess immediately before any send.
import { appendEvent, queryEvents } from '../events/store.js';
import { checkCampaignActive } from './ledger.js';
import { canonicalDomain, contactRefFor, normalizeEmail } from './identity.js';
import { getContact, putContact } from './contactStore.js';
import { isSuppressed } from './suppression.js';
import { assessEligibility } from './eligibility.js';
import { validateEvidence } from './evidence.js';

const corr = (campaignId) => `campaign:${campaignId}`;

export function getQueue(dataDir, campaignId) {
  const latest = new Map();
  for (const e of queryEvents(dataDir, { type: 'growth.candidate.assessed' })) {
    if (e.payload.campaignId === campaignId) latest.set(e.payload.contactRef, e.payload);
  }
  return [...latest.values()].filter((a) => a.eligible);
}

export function assessContact(dataDir, instanceConfig, campaignId, contactRef, now, { excludeSelfFromQueue = true } = {}) {
  const gate = checkCampaignActive(dataDir, instanceConfig, campaignId);
  if (gate.granted !== true) throw new Error(`Refused: ${gate.reason}`);
  const contact = getContact(dataDir, contactRef);
  if (!contact) throw new Error(`No contact payload for ${contactRef} (deleted or never stored)`);
  const queue = getQueue(dataDir, campaignId).filter((q) => !(excludeSelfFromQueue && q.contactRef === contactRef));
  return assessEligibility({
    contact, policy: gate.policy, now,
    suppressed: isSuppressed(dataDir, contact.email ?? ''),
    queuedCompanyDomains: new Set(queue.map((q) => q.companyDomain)),
    queuedCount: queue.length
  });
}

export function ingestCandidates(dataDir, instanceConfig, campaignId, candidates, { now = new Date() } = {}) {
  const gate = checkCampaignActive(dataDir, instanceConfig, campaignId);
  if (gate.granted !== true) throw new Error(`Refused: ${gate.reason}`);
  const results = [];
  for (const c of candidates) {
    const email = normalizeEmail(c.email ?? '');
    const domain = canonicalDomain(c.companyDomain ?? '');
    if (!email || !domain) { results.push({ status: 'rejected', reason: !email ? 'invalid-address' : 'invalid-company-domain' }); continue; }
    const evidence = (c.evidence ?? []).filter((e) => validateEvidence(e).valid);
    const contactRef = contactRefFor(dataDir, email);

    const prior = getContact(dataDir, contactRef);
    const merged = {
      contactRef, email, name: c.name ?? prior?.name ?? null, title: c.title ?? prior?.title ?? null,
      companyName: c.companyName ?? prior?.companyName ?? null, companyDomain: domain,
      jurisdiction: c.jurisdiction ?? prior?.jurisdiction ?? null,
      verification: c.verification ?? prior?.verification ?? null,
      evidence: [...(prior?.evidence ?? []), ...evidence],
      createdAt: prior?.createdAt ?? now.toISOString(), lastTouchedAt: now.toISOString()
    };
    putContact(dataDir, merged);
    appendEvent(dataDir, {
      type: 'growth.candidate.ingested', source: 'growth.intake', subject: { type: 'contact', id: contactRef },
      payload: { campaignId, contactRef, companyDomain: domain, evidenceCount: merged.evidence.length, duplicate: Boolean(prior) },
      correlationId: corr(campaignId)
    });
    const assessment = assessContact(dataDir, instanceConfig, campaignId, contactRef, now);
    appendEvent(dataDir, {
      type: 'growth.candidate.assessed', source: 'growth.intake', subject: { type: 'contact', id: contactRef },
      payload: { campaignId, contactRef, companyDomain: domain, eligible: assessment.eligible, blockers: assessment.blockers.map((b) => b.code), assessedAt: now.toISOString() },
      correlationId: corr(campaignId)
    });
    results.push({ status: prior ? 'duplicate-merged' : 'ingested', contactRef, eligible: assessment.eligible, blockers: assessment.blockers.map((b) => b.code) });
  }
  return results;
}
