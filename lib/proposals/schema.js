import { CAPITAL_MANDATE_PROPOSAL_TYPE, normalizeCapitalMandatePayload } from './capitalMandateSchema.js';
import { AD_MANDATE_PROPOSAL_TYPE, normalizeAdMandatePayload } from './adMandateSchema.js';
import { YOUTUBE_METADATA_PROPOSAL_TYPE, normalizeYoutubeMetadataPayload } from './youtubeMetadataSchema.js';
import { PILOT_NUDGE_PROPOSAL_TYPE, normalizePilotNudgePayload } from './pilotRetentionNudgeSchema.js';

import { GROWTH_SEND_TYPE, normalizeGrowthSendPayload } from './growthSendSchema.js';
import { GROWTH_CAMPAIGN_ACTIVATION_TYPE, normalizeGrowthCampaignActivationPayload } from './growthCampaignSchema.js';

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Validates the input to createProposal. `authorityLevel` is deliberately not
// part of this input - it is derived from the versioned policy table
// (lib/authority/policy.js) by type, never trusted from a caller, so a role
// can never under-declare the authority an action actually needs.
export function validateProposalInput({ type, payload, proposedBy, causationId, correlationId }) {
  const errors = [];

  if (!isNonEmptyString(type)) {
    errors.push('type: must be a non-empty string');
  }
  if (payload === undefined) {
    errors.push('payload: is required');
  }
  if (!isPlainObject(proposedBy)) {
    errors.push('proposedBy: must be an object with { role, provider, model }');
  } else {
    if (!isNonEmptyString(proposedBy.role)) errors.push('proposedBy.role: must be a non-empty string');
    if (!isNonEmptyString(proposedBy.provider)) errors.push('proposedBy.provider: must be a non-empty string');
    if (!isNonEmptyString(proposedBy.model)) errors.push('proposedBy.model: must be a non-empty string');
  }
  if (causationId !== null && causationId !== undefined && !isNonEmptyString(causationId)) {
    errors.push('causationId: must be a non-empty string or null');
  }
  if (!isNonEmptyString(correlationId)) {
    errors.push('correlationId: must be a non-empty string');
  }

  return { valid: errors.length === 0, errors };
}

export function normalizeProposalPayload(type, payload, context = {}) {
  if (type === CAPITAL_MANDATE_PROPOSAL_TYPE) {
    return normalizeCapitalMandatePayload(payload, context);
  }
  if (type === AD_MANDATE_PROPOSAL_TYPE) {
    return normalizeAdMandatePayload(payload, context);
  }
  if (type === YOUTUBE_METADATA_PROPOSAL_TYPE) {
    return normalizeYoutubeMetadataPayload(payload);
  }
  if (type === PILOT_NUDGE_PROPOSAL_TYPE) {
    return normalizePilotNudgePayload(payload);
  }
  if (type === GROWTH_CAMPAIGN_ACTIVATION_TYPE) {
    return normalizeGrowthCampaignActivationPayload(payload);
  }
  if (type === GROWTH_SEND_TYPE) {
    return normalizeGrowthSendPayload(payload);
  }
  return payload;
}
