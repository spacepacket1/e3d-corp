import { listProposals } from '../proposals/store.js';
import { createProposal } from '../proposals/create.js';
import { GROWTH_CAMPAIGN_ACTIVATION_TYPE } from '../proposals/growthCampaignSchema.js';
import { campaignPolicyDigest, findCampaignPolicy, validateCampaignPolicy } from './campaignPolicy.js';
import { CAMPAIGN_EVENT } from './ledger.js';
import { readAllEventRecords, appendEvent } from '../events/store.js';
import { assertProposalAuthorized } from '../authority/policy.js';

const usd = (micro) => `$${(micro / 1_000_000).toFixed(2)}`;

// Creates the level-3 proposal a human must approve AND confirm. Payload is derived from the validated config, never
// from the caller. Refuses invalid policies; returns the existing pending proposal for the same digest.
export function proposeCampaignActivation(dataDir, instanceConfig, campaignId) {
  const policy = findCampaignPolicy(instanceConfig, campaignId);
  if (!policy) throw new Error(`Campaign "${campaignId}" is not configured`);
  const check = validateCampaignPolicy(policy);
  if (!check.valid) throw new Error(`Campaign policy invalid:\n- ${check.errors.join('\n- ')}`);
  if (policy.mode !== 'live') throw new Error('Only a campaign with mode "live" needs activation; dry-run spends nothing');
  if (policy.lifetimeBudgetMicrousd <= 0) throw new Error('Activation requires a positive lifetimeBudgetMicrousd');

  const digest = campaignPolicyDigest(policy);
  const existing = listProposals(dataDir, { type: GROWTH_CAMPAIGN_ACTIVATION_TYPE })
    .find((p) => p.status === 'pending' && p.payload?.policyDigest === digest);
  if (existing) return { proposal: existing, alreadyProposed: true };

  const result = createProposal(dataDir, {
    type: GROWTH_CAMPAIGN_ACTIVATION_TYPE,
    payload: {
      campaignId: policy.campaignId,
      productId: policy.productId,
      policyVersion: policy.policyVersion,
      policyDigest: digest,
      lifetimeBudgetMicrousd: policy.lifetimeBudgetMicrousd,
      mode: policy.mode,
      summary: `Activate campaign ${policy.campaignId}: lifetime cap ${usd(policy.lifetimeBudgetMicrousd)}, ${policy.totalSendLimit} sends max, no auto-refill`
    },
    proposedBy: { role: 'growth.campaign', provider: 'deterministic', model: 'none' },
    correlationId: `campaign:${policy.campaignId}`,
    instanceConfig
  });
  return { proposal: result.proposal, alreadyProposed: false };
}

// Level-3 executor (runs only via confirmAndExecute). Re-derives the digest from the CURRENT config: if the policy
// was edited after approval the activation is refused rather than approved-as-written.
export async function activateGrowthCampaign(proposal, ctx = {}) {
  assertProposalAuthorized(proposal, GROWTH_CAMPAIGN_ACTIVATION_TYPE);
  const { dataDir, instanceConfig, causationId = null, confirmedBy = null } = ctx;
  if (!dataDir) throw new Error('activateGrowthCampaign requires a dataDir');
  if (!confirmedBy) throw new Error('Action refused: activation requires a separate confirmation (confirmedBy)');
  const p = proposal.payload;

  const policy = findCampaignPolicy(instanceConfig, p.campaignId);
  if (!policy) throw new Error(`Action refused: campaign "${p.campaignId}" is not configured`);
  const check = validateCampaignPolicy(policy);
  if (!check.valid) throw new Error(`Action refused: campaign policy invalid\n- ${check.errors.join('\n- ')}`);
  if (campaignPolicyDigest(policy) !== p.policyDigest || policy.lifetimeBudgetMicrousd !== p.lifetimeBudgetMicrousd) {
    throw new Error('Action refused: campaign policy changed since this proposal was created; propose again');
  }

  const dup = readAllEventRecords(dataDir).find((e) => e.type === CAMPAIGN_EVENT.ACTIVATED && e.payload?.proposalId === proposal.id);
  if (dup) return { activated: false, idempotent: true, event: dup };

  const append = ctx.appendEvent ?? ((e) => appendEvent(dataDir, e));
  const event = append({
    type: CAMPAIGN_EVENT.ACTIVATED,
    source: 'action:growth-campaign-activation',
    subject: { type: 'campaign', id: p.campaignId },
    payload: {
      campaignId: p.campaignId,
      proposalId: proposal.id,
      policyDigest: p.policyDigest,
      policyVersion: p.policyVersion,
      lifetimeBudgetMicrousd: p.lifetimeBudgetMicrousd,
      mode: p.mode,
      confirmedBy
    },
    causationId,
    correlationId: proposal.correlationId
  });
  return { activated: true, event };
}
