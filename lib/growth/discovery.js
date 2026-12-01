// CORP-GROWTH-07: candidate discovery. For each company domain: find one contact (finder provider) -> verify the address
// (verifier provider, unless the finder returned a fresh `valid` result) -> ingest through the normal eligibility gate.
//
// Guarantees:
//  - every provider call goes through runProviderOperation (reserve-before-spend, settle, ambiguity retained);
//  - a domain already ingested for the campaign, or already searched, is never paid for twice;
//  - the run STOPS at the first ledger refusal or provider failure (it does not keep trying to spend);
//  - a provider's do-not-process answer (Hunter 451) suppresses the address instance-wide and nothing is ingested;
//  - nothing is sent and no address is printed: results carry opaque refs only.
import { queryEvents } from '../events/store.js';
import { canonicalDomain, contactRefFor, normalizeEmail } from './identity.js';
import { ingestCandidates } from './intake.js';
import { getContact } from './contactStore.js';
import { ELIGIBILITY_DEFAULTS } from './eligibility.js';
import { runProviderOperation } from './providers.js';
import { suppressEmail } from './suppression.js';

const freshValid = (v, now) => v?.status === 'valid' && Number.isFinite(Date.parse(v.verifiedAt))
  && now.getTime() - Date.parse(v.verifiedAt) <= ELIGIBILITY_DEFAULTS.verificationMaxAgeDays * 86_400_000;

export async function discoverContacts({ dataDir, instanceConfig, campaignId, finder, verifier = null, domains, jurisdiction = null, maxDomains = 25, attempt = 1, refresh = false, now = new Date() }) {
  if (!finder) throw new Error('discoverContacts requires a finder provider');
  if (refresh && attempt < 2) throw new Error('refresh requires attempt >= 2 (a deliberate, ledgered re-fetch)');
  const seen = refresh ? new Set() : new Set(queryEvents(dataDir, { type: 'growth.candidate.ingested' }).filter((e) => e.payload.campaignId === campaignId).map((e) => e.payload.companyDomain));
  const todo = [];
  const results = [];
  for (const raw of domains) {
    const domain = canonicalDomain(raw);
    if (!domain) { results.push({ domain: String(raw).slice(0, 80), status: 'invalid-domain' }); continue; }
    if (seen.has(domain)) { results.push({ domain, status: 'already-known' }); continue; }
    seen.add(domain);
    if (todo.length < maxDomains) todo.push(domain); else results.push({ domain, status: 'over-limit' });
  }

  let stopped = null;
  for (const domain of todo) {
    if (stopped) { results.push({ domain, status: 'not-attempted' }); continue; }
    const found = await runProviderOperation({ dataDir, instanceConfig, provider: finder, campaignId, operation: 'findContact', args: { companyDomain: domain, jurisdiction }, intentRef: attempt === 1 ? `find:${domain}` : `find:${domain}:a${attempt}`, now });
    if (!found.ok) {
      if (found.refused?.code === 'already-attempted') { results.push({ domain, status: 'already-searched' }); continue; }
      stopped = found.refused ? { reason: 'refused', code: found.refused.code, detail: found.refused.reason } : { reason: 'provider-failed', ambiguous: found.ambiguous === true };
      results.push({ domain, status: 'stopped' });
      continue;
    }
    const candidate = found.value;
    if (!candidate) { results.push({ domain, status: 'no-contact' }); continue; }
    const email = normalizeEmail(candidate.email ?? '');
    if (!email) { results.push({ domain, status: 'invalid-address' }); continue; }
    const ref = contactRefFor(dataDir, email);

    // Reuse a verification we already hold for this address if it is still fresh (never pay to re-verify a fresh result).
    if (!freshValid(candidate.verification, now)) {
      const held = getContact(dataDir, ref)?.verification;
      if (freshValid(held, now)) candidate.verification = held;
    }
    if (!freshValid(candidate.verification, now) && verifier) {
      const v = await runProviderOperation({ dataDir, instanceConfig, provider: verifier, campaignId, operation: 'verifyAddress', args: { email }, intentRef: attempt === 1 ? `verify:${ref}` : `verify:${ref}:a${attempt}`, now });
      if (!v.ok) {
        if (v.refused?.code === 'already-attempted') { results.push({ domain, contactRef: ref, status: 'already-verified-once' }); continue; }
        stopped = v.refused ? { reason: 'refused', code: v.refused.code, detail: v.refused.reason } : { reason: 'provider-failed', ambiguous: v.ambiguous === true };
        results.push({ domain, contactRef: ref, status: 'stopped' });
        continue;
      }
      if (v.value?.doNotProcess === true) {
        suppressEmail(dataDir, email, 'do-not-contact', 'provider-do-not-process');
        results.push({ domain, contactRef: ref, status: 'suppressed-do-not-process' });
        continue;
      }
      candidate.verification = { status: v.value.status, verifiedAt: v.value.verifiedAt, provider: v.value.provider };
    }

    const [ingested] = ingestCandidates(dataDir, instanceConfig, campaignId, [candidate], { now });
    results.push({ domain, contactRef: ingested.contactRef ?? ref, status: ingested.status, eligible: ingested.eligible === true, blockers: ingested.blockers ?? [] });
  }
  return { results, stopped, eligible: results.filter((r) => r.eligible).length };
}
