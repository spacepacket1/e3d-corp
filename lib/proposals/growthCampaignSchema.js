import { CAMPAIGN_MODES, isMicrousd } from '../growth/campaignPolicy.js';

export const GROWTH_CAMPAIGN_ACTIVATION_TYPE = 'growth-campaign-activation';

// Payload binds an approval to one exact policy (by digest) and the exact cap approved. Unknown fields are refused.
export function normalizeGrowthCampaignActivationPayload(payload) {
  const errors = [];
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const allowed = ['campaignId', 'productId', 'policyVersion', 'policyDigest', 'lifetimeBudgetMicrousd', 'mode', 'summary'];
  const unknown = Object.keys(p).filter((k) => !allowed.includes(k));
  if (unknown.length) errors.push(`unsupported field(s): ${unknown.join(', ')}`);
  if (typeof p.campaignId !== 'string' || p.campaignId.trim() === '') errors.push('campaignId: required');
  if (typeof p.productId !== 'string' || p.productId.trim() === '') errors.push('productId: required');
  if (!Number.isSafeInteger(p.policyVersion) || p.policyVersion < 1) errors.push('policyVersion: integer >= 1');
  if (typeof p.policyDigest !== 'string' || !/^[0-9a-f]{64}$/.test(p.policyDigest)) errors.push('policyDigest: sha256 hex required');
  if (!isMicrousd(p.lifetimeBudgetMicrousd) || p.lifetimeBudgetMicrousd === 0) errors.push('lifetimeBudgetMicrousd: positive integer micro-USD');
  if (!CAMPAIGN_MODES.includes(p.mode) || p.mode !== 'live') errors.push('mode: must be "live" (dry-run needs no activation)');
  if (errors.length) throw new Error(`Invalid ${GROWTH_CAMPAIGN_ACTIVATION_TYPE} payload:\n- ${errors.join('\n- ')}`);
  return {
    campaignId: p.campaignId,
    productId: p.productId,
    policyVersion: p.policyVersion,
    policyDigest: p.policyDigest,
    lifetimeBudgetMicrousd: p.lifetimeBudgetMicrousd,
    mode: p.mode,
    summary: typeof p.summary === 'string' ? p.summary : null
  };
}
