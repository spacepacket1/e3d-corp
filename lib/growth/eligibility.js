// CORP-GROWTH-02a: the deterministic gate between "a candidate exists" and "it may enter the send queue".
// Pure over its inputs so Phase 4 can call it again, immediately before sending, with fresh suppression state.
import { FREE_MAIL_DOMAINS, emailDomain, normalizeEmail, canonicalDomain } from './identity.js';
import { isEvidenceStale, validateEvidence } from './evidence.js';

export const ELIGIBILITY_DEFAULTS = Object.freeze({ evidenceMaxAgeDays: 30, verificationMaxAgeDays: 14 });
export const VERIFICATION_STATUSES = Object.freeze(['valid', 'invalid', 'catch-all', 'risky', 'disposable', 'unknown']);

export function assessEligibility({ contact, policy, now, suppressed, queuedCompanyDomains = new Set(), queuedCount = 0, limits = {} }) {
  const { evidenceMaxAgeDays, verificationMaxAgeDays } = { ...ELIGIBILITY_DEFAULTS, ...limits };
  const blockers = [];
  const block = (code, detail) => blockers.push({ code, detail });

  const email = normalizeEmail(contact?.email);
  const domain = canonicalDomain(contact?.companyDomain);
  if (!email) block('invalid-address');
  if (!domain) block('invalid-company-domain');
  if (email && FREE_MAIL_DOMAINS.has(emailDomain(email))) block('personal-address', 'free-mail domains are not business contacts');
  if (email && domain && emailDomain(email) !== domain && !emailDomain(email).endsWith(`.${domain}`)) block('address-not-at-company-domain');
  if (suppressed) block('suppressed');

  const evidence = Array.isArray(contact?.evidence) ? contact.evidence : [];
  const contactEvidence = evidence.filter((e) => validateEvidence(e).valid && canonicalDomain(e.companyDomain) === domain);
  if (contactEvidence.length === 0) block('no-valid-evidence');
  else {
    if (!contactEvidence.some((e) => e.permittedUse === 'business-contact-outreach')) block('use-not-permitted', 'no evidence permits outreach');
    if (contactEvidence.every((e) => isEvidenceStale(e, now, evidenceMaxAgeDays))) block('stale-evidence');
    if (!contactEvidence.some((e) => policy.allowedSources.includes(e.providerId))) block('source-not-allowed');
  }

  const v = contact?.verification;
  if (!v || v.status !== 'valid') block('not-verified', `status: ${v?.status ?? 'none'} (unknown/catch-all/risky never send)`);
  else if (!Number.isFinite(Date.parse(v.verifiedAt)) || now.getTime() - Date.parse(v.verifiedAt) > verificationMaxAgeDays * 86_400_000) block('stale-verification');

  if (!policy.allowedJurisdictions.includes(contact?.jurisdiction)) block('jurisdiction-not-allowed', `jurisdiction: ${contact?.jurisdiction ?? 'unknown'}`);
  if (domain && queuedCompanyDomains.has(domain)) block('company-already-has-contact', 'one contact per company');
  if (queuedCount >= policy.maxContacts) block('max-contacts-reached');

  return { eligible: blockers.length === 0, blockers };
}
