// CORP-GROWTH-02a: evidence items for a prospect. Every fact must name its source, retrieval time, permitted use and
// license/retention terms. Nothing here ever fills in a missing field.
import { canonicalDomain } from './identity.js';

export const PERMITTED_USES = Object.freeze(['business-contact-outreach', 'market-research-only']);

const isStr = (v) => typeof v === 'string' && v.trim() !== '';

export function validateEvidence(item) {
  const errors = [];
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { valid: false, errors: ['evidence: must be an object'] };
  if (!isStr(item.providerId)) errors.push('providerId: required');
  if (item.sourceUrl !== undefined && item.sourceUrl !== null && !/^https?:\/\//i.test(item.sourceUrl)) errors.push('sourceUrl: must be http(s) when present');
  if (!isStr(item.sourceUrl) && !isStr(item.providerId)) errors.push('sourceUrl or providerId required');
  if (!Number.isFinite(Date.parse(item.retrievedAt))) errors.push('retrievedAt: valid ISO time required');
  if (!PERMITTED_USES.includes(item.permittedUse)) errors.push(`permittedUse: one of ${PERMITTED_USES.join(', ')}`);
  if (!item.license || !isStr(item.license.id)) errors.push('license.id: required (e.g. "operator-attested", "provider-terms:<id>")');
  else if (item.license.retentionDays !== undefined && (!Number.isSafeInteger(item.license.retentionDays) || item.license.retentionDays < 1)) errors.push('license.retentionDays: integer >= 1');
  if (item.excerpt !== undefined && item.excerpt !== null && (typeof item.excerpt !== 'string' || item.excerpt.length > 500)) errors.push('excerpt: string <= 500 chars');
  if (canonicalDomain(item.companyDomain) === null) errors.push('companyDomain: valid domain required');
  return { valid: errors.length === 0, errors };
}

export function isEvidenceStale(item, now, maxAgeDays) {
  const t = Date.parse(item.retrievedAt);
  if (!Number.isFinite(t)) return true;
  if (item.license?.retentionDays !== undefined && now.getTime() - t > item.license.retentionDays * 86_400_000) return true;
  return now.getTime() - t > maxAgeDays * 86_400_000;
}
