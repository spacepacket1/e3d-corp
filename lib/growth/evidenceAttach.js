// CORP-GROWTH-07: attach a public company page to a contact as its own evidence item, so fit facts cite the page that
// actually says the thing (not the contact-provider's record). Research-only: it can never make a contact outreach-eligible.
//
// Guards: https only; the page must be on the contact's OWN company domain (or a subdomain), so a fact cannot cite an
// unrelated site; idempotent per (provider, url); the chain records evidence ids and the host only, never the excerpt.
import { appendEvent } from '../events/store.js';
import { checkCampaignActive } from './ledger.js';
import { canonicalDomain } from './identity.js';
import { getContact, putContact } from './contactStore.js';
import { evidenceIdOf } from './fitScoring.js';
import { validateEvidence } from './evidence.js';

export const RESEARCH_PROVIDER_ID = 'operator-research';

export function attachResearchEvidence(dataDir, instanceConfig, campaignId, contactRef, { sourceUrl, excerpt = null, now = new Date(), attestedBy = 'operator' }) {
  const gate = checkCampaignActive(dataDir, instanceConfig, campaignId);
  if (gate.granted !== true) throw new Error(`Refused: ${gate.reason}`);
  const contact = getContact(dataDir, contactRef);
  if (!contact) throw new Error(`No contact payload for ${contactRef}`);

  let url;
  try { url = new URL(sourceUrl); } catch { throw new Error('sourceUrl: not a valid URL'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('sourceUrl: must be a plain https URL');
  const host = canonicalDomain(url.hostname);
  const company = canonicalDomain(contact.companyDomain);
  if (!host || !company || (host !== company && !host.endsWith(`.${company}`))) throw new Error('sourceUrl: must be a page on the contact\'s own company domain');

  const existing = contact.evidence.find((e) => e.providerId === RESEARCH_PROVIDER_ID && e.sourceUrl === url.href);
  if (existing) return { evidenceId: evidenceIdOf(existing), added: false };

  const item = {
    providerId: RESEARCH_PROVIDER_ID, sourceUrl: url.href, retrievedAt: now.toISOString(), companyDomain: company,
    permittedUse: 'market-research-only', license: { id: 'operator-attested' }, excerpt: excerpt === null ? null : String(excerpt).slice(0, 500)
  };
  const check = validateEvidence(item);
  if (!check.valid) throw new Error(`Invalid evidence: ${check.errors.join('; ')}`);

  putContact(dataDir, { ...contact, evidence: [...contact.evidence, item], lastTouchedAt: now.toISOString() });
  const evidenceId = evidenceIdOf(item);
  appendEvent(dataDir, {
    type: 'growth.evidence.added', source: 'growth.evidence', subject: { type: 'contact', id: contactRef },
    payload: { campaignId, contactRef, evidenceId, host, permittedUse: item.permittedUse, attestedBy },
    correlationId: `campaign:${campaignId}`
  });
  return { evidenceId, added: true };
}
