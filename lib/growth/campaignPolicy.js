// CORP-GROWTH-01: campaign policy. Pure validation + digest, no I/O.
//
// Company-agnostic: ICP, messaging, thresholds and product events are *data* supplied by the instance's private
// config (`acquisition.campaigns[]`); nothing here knows about any specific company.
//
// Money is always an integer count of micro-USD (1 USD = 1_000_000). Floats, negatives, unsafe integers and any
// currency other than USD are rejected - there is no rounding anywhere in the spend path.
import crypto from 'node:crypto';
import { canonicalizeJson } from '../store/appendOnlyLog.js';
import { validateScoringConfig } from './fitScoring.js';

export const MICROUSD_PER_USD = 1_000_000;
export const CAMPAIGN_MODES = Object.freeze(['dry-run', 'live']);
// `free` costs nothing. `prepaid` and `per-call-max` must declare a provider-side cap (a prepaid balance or hard
// account limit the OPERATOR attests exists). Anything else - usage-based, unbounded, auto-refill - is not
// representable, so it cannot be configured.
export const PROVIDER_BILLING = Object.freeze(['free', 'prepaid', 'per-call-max']);

const POLICY_FIELDS = [
  'campaignId', 'productId', 'enabled', 'mode', 'policyVersion', 'currency', 'icp', 'allowedSources',
  'allowedJurisdictions', 'lifetimeBudgetMicrousd', 'dailySendLimit', 'totalSendLimit', 'maxContacts',
  'allowedProviders', 'stopThresholds', 'messaging'
];
const MESSAGING_FIELDS = ['senderName', 'ctaBaseUrl', 'postalAddress', 'optOutText', 'productPitch'];
// Required only at send time (CORP-GROWTH-04a), optional in the policy so earlier phases validate without them.
const MESSAGING_SEND_FIELDS = ['fromEmail', 'replyTo'];
// creditValueMicrousd: what the operator attests ONE provider credit is worth (data providers bill in credits, not USD).
// outreachPermitted: the operator attests the provider's terms allow business-contact outreach with its data. Both are
// part of the policy digest, so changing either invalidates an approval.
const PROVIDER_FIELDS = ['providerId', 'accountId', 'billing', 'accountCapMicrousd', 'maxCallMicrousd', 'creditValueMicrousd', 'outreachPermitted'];
const THRESHOLD_FIELDS = ['hardBounces', 'complaints', 'unsubscribeFailures', 'authFailures'];
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Provider ids may carry a namespace (e.g. "transport:ses", the id the send path reserves cost under).
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

export function isMicrousd(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function unknownKeys(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

export function validateCampaignPolicy(policy, label = 'campaign') {
  const errors = [];
  const err = (field, msg) => errors.push(`${label}.${field}: ${msg}`);
  if (!isPlain(policy)) return { valid: false, errors: [`${label}: must be an object`] };

  for (const key of unknownKeys(policy, POLICY_FIELDS)) err(key, 'is not a supported field');

  if (!ID_PATTERN.test(policy.campaignId ?? '')) err('campaignId', 'must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  if (!ID_PATTERN.test(policy.productId ?? '')) err('productId', 'must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  if (typeof policy.enabled !== 'boolean') err('enabled', 'must be a boolean (campaigns are disabled unless explicitly true)');
  if (!CAMPAIGN_MODES.includes(policy.mode)) err('mode', `must be one of ${CAMPAIGN_MODES.join(', ')}`);
  if (!Number.isSafeInteger(policy.policyVersion) || policy.policyVersion < 1) err('policyVersion', 'must be an integer >= 1');
  if (policy.currency !== 'USD') err('currency', 'must be "USD"; other or missing currencies are rejected');
  if (policy.icp !== undefined && !isPlain(policy.icp)) err('icp', 'must be an object (private instance data)');
  else if (isPlain(policy.icp)) for (const m of validateScoringConfig(policy.icp.scoring)) errors.push(`${label}.${m}`);

  for (const field of ['allowedSources', 'allowedJurisdictions']) {
    const v = policy[field];
    if (!Array.isArray(v) || v.length === 0 || !v.every(isNonEmptyString)) err(field, 'must be a non-empty array of non-empty strings');
  }

  for (const field of ['lifetimeBudgetMicrousd', 'dailySendLimit', 'totalSendLimit', 'maxContacts']) {
    if (!isMicrousd(policy[field])) err(field, 'must be a non-negative safe integer');
  }
  if (isMicrousd(policy.dailySendLimit) && isMicrousd(policy.totalSendLimit) && policy.dailySendLimit > policy.totalSendLimit) {
    err('dailySendLimit', 'must not exceed totalSendLimit');
  }
  if (isMicrousd(policy.totalSendLimit) && isMicrousd(policy.maxContacts) && policy.totalSendLimit > policy.maxContacts) {
    err('totalSendLimit', 'must not exceed maxContacts (one initial message per contact)');
  }

  if (!Array.isArray(policy.allowedProviders)) {
    err('allowedProviders', 'must be an array (use [] for none)');
  } else {
    const seen = new Set();
    policy.allowedProviders.forEach((p, i) => {
      const at = `allowedProviders[${i}]`;
      if (!isPlain(p)) return err(at, 'must be an object');
      for (const key of unknownKeys(p, PROVIDER_FIELDS)) err(`${at}.${key}`, 'is not a supported field (auto-refill and usage billing are not supported)');
      if (!PROVIDER_ID_PATTERN.test(p.providerId ?? '')) err(`${at}.providerId`, 'invalid id');
      if (!ID_PATTERN.test(p.accountId ?? '')) err(`${at}.accountId`, 'invalid id');
      if (seen.has(p.providerId)) err(`${at}.providerId`, 'duplicate provider');
      seen.add(p.providerId);
      if (!PROVIDER_BILLING.includes(p.billing)) {
        return err(`${at}.billing`, `must be one of ${PROVIDER_BILLING.join(', ')}; unbounded/usage-based billing is not allowed`);
      }
      if (p.outreachPermitted !== undefined && typeof p.outreachPermitted !== 'boolean') err(`${at}.outreachPermitted`, 'must be a boolean');
      if (p.billing === 'free') {
        if (p.accountCapMicrousd !== undefined || p.maxCallMicrousd !== undefined || p.creditValueMicrousd !== undefined) err(at, 'free providers must not declare caps or a credit value');
        return;
      }
      if (p.creditValueMicrousd !== undefined && (!isMicrousd(p.creditValueMicrousd) || p.creditValueMicrousd === 0)) err(`${at}.creditValueMicrousd`, 'must be a positive integer micro-USD');
      if (!isMicrousd(p.accountCapMicrousd) || p.accountCapMicrousd === 0) err(`${at}.accountCapMicrousd`, 'paid providers require a provider-side cap (positive integer micro-USD)');
      if (p.billing === 'per-call-max' && (!isMicrousd(p.maxCallMicrousd) || p.maxCallMicrousd === 0)) err(`${at}.maxCallMicrousd`, 'per-call-max providers require a positive integer maxCallMicrousd');
      if (p.billing === 'prepaid' && p.maxCallMicrousd !== undefined && !isMicrousd(p.maxCallMicrousd)) err(`${at}.maxCallMicrousd`, 'must be a non-negative safe integer');
    });
  }

  if (policy.messaging !== undefined) {
    const m = policy.messaging;
    if (!isPlain(m)) err('messaging', 'must be an object');
    else {
      for (const key of unknownKeys(m, [...MESSAGING_FIELDS, ...MESSAGING_SEND_FIELDS])) err(`messaging.${key}`, 'is not a supported field');
      for (const key of MESSAGING_SEND_FIELDS) if (m[key] !== undefined && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m[key] ?? '')) err(`messaging.${key}`, 'must be an email address');
      for (const key of MESSAGING_FIELDS) if (!isNonEmptyString(m[key])) err(`messaging.${key}`, 'required (truthful sender identity, postal address and opt-out are mandatory)');
      if (isNonEmptyString(m.ctaBaseUrl)) {
        try {
          const u = new URL(m.ctaBaseUrl);
          if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) err('messaging.ctaBaseUrl', 'must be a plain https URL without credentials, query or fragment');
        } catch { err('messaging.ctaBaseUrl', 'must be a valid URL'); }
      }
    }
  }

  if (!isPlain(policy.stopThresholds)) {
    err('stopThresholds', 'must be an object');
  } else {
    for (const key of unknownKeys(policy.stopThresholds, THRESHOLD_FIELDS)) err(`stopThresholds.${key}`, 'is not a supported threshold');
    for (const key of THRESHOLD_FIELDS) {
      const v = policy.stopThresholds[key];
      if (!Number.isSafeInteger(v) || v < 1) err(`stopThresholds.${key}`, 'is required and must be an integer >= 1');
    }
  }

  if (isMicrousd(policy.lifetimeBudgetMicrousd) && policy.lifetimeBudgetMicrousd > 0 && Array.isArray(policy.allowedProviders)) {
    const paid = policy.allowedProviders.some((p) => isPlain(p) && p.billing !== 'free');
    if (!paid) err('lifetimeBudgetMicrousd', 'is positive but no paid provider is allowed; set 0 or allow a bounded provider');
  }

  return { valid: errors.length === 0, errors };
}

// The digest an approval binds to. `enabled` is excluded so the local on/off flag can flip without invalidating an
// approval; everything that defines what may be spent, on whom and through what is covered.
export function campaignPolicyDigest(policy) {
  const { enabled, ...rest } = policy;
  return crypto.createHash('sha256').update(canonicalizeJson(rest)).digest('hex');
}

// Validates the optional `acquisition` block of an instance config. Absent block => no errors, feature inert.
export function validateAcquisitionConfig(acquisition) {
  if (acquisition === undefined) return { valid: true, errors: [] };
  const errors = [];
  if (!isPlain(acquisition)) return { valid: false, errors: ['acquisition: must be an object'] };
  for (const key of unknownKeys(acquisition, ['enabled', 'campaigns', 'transport', 'feedback'])) errors.push(`acquisition.${key}: is not a supported field`);
  if (typeof acquisition.enabled !== 'boolean') errors.push('acquisition.enabled: must be a boolean');
  errors.push(...validateTransportConfig(acquisition.transport));
  if (acquisition.feedback !== undefined) {
    const f = acquisition.feedback;
    if (!isPlain(f) || Object.keys(f).some((k) => k !== 'secretEnvVar') || !isNonEmptyString(f.secretEnvVar)) errors.push('acquisition.feedback: must be { secretEnvVar } (the NAME of the env var holding the webhook signing secret)');
  }
  if (!Array.isArray(acquisition.campaigns)) {
    errors.push('acquisition.campaigns: must be an array');
    return { valid: false, errors };
  }
  const ids = new Set();
  acquisition.campaigns.forEach((campaign, i) => {
    errors.push(...validateCampaignPolicy(campaign, `acquisition.campaigns[${i}]`).errors);
    if (isPlain(campaign) && typeof campaign.campaignId === 'string') {
      if (ids.has(campaign.campaignId)) errors.push(`acquisition.campaigns[${i}].campaignId: duplicate "${campaign.campaignId}"`);
      ids.add(campaign.campaignId);
    }
  });
  // A shared account may be declared by several campaigns; its cap must be stated identically so the lower/higher
  // ambiguity cannot arise.
  const caps = new Map();
  for (const c of acquisition.campaigns) {
    for (const p of Array.isArray(c?.allowedProviders) ? c.allowedProviders : []) {
      if (!isPlain(p) || p.accountCapMicrousd === undefined) continue;
      const prior = caps.get(p.accountId);
      if (prior !== undefined && prior !== p.accountCapMicrousd) errors.push(`acquisition: account "${p.accountId}" declared with conflicting accountCapMicrousd values`);
      caps.set(p.accountId, p.accountCapMicrousd);
    }
  }
  return { valid: errors.length === 0, errors };
}

export function validateTransportConfig(transport) {
  if (transport === undefined) return [];
  const errors = [];
  if (!transport || typeof transport !== 'object' || Array.isArray(transport)) return ['acquisition.transport: must be an object'];
  for (const k of Object.keys(transport)) if (!['provider', 'aupVerified'].includes(k)) errors.push(`acquisition.transport.${k}: not supported`);
  if (!['mock', 'ses'].includes(transport.provider)) errors.push('acquisition.transport.provider: "mock" or "ses"');
  if (transport.aupVerified !== undefined && typeof transport.aupVerified !== 'boolean') errors.push('acquisition.transport.aupVerified: boolean');
  return errors;
}

export function listCampaignPolicies(instanceConfig) {
  const campaigns = instanceConfig?.acquisition?.campaigns;
  return Array.isArray(campaigns) ? campaigns : [];
}

export function findCampaignPolicy(instanceConfig, campaignId) {
  return listCampaignPolicies(instanceConfig).find((c) => c.campaignId === campaignId) ?? null;
}
