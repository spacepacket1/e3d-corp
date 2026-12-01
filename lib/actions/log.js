import { queryEvents } from '../events/store.js';

// The event types that represent an action actually firing (as opposed to
// being proposed/approved). Extended as later phases register real
// executors (issue-invoice, ...). Exported so lib/experience/assemble.js can
// find "the action" in a chain without duplicating this list.
export const ACTION_FIRED_EVENT_TYPES = [
  'outreach.sent',
  'pilot-handoff.created',
  'capital-mandate.submitted',
  'meta-campaign-change.recorded',
  'youtube-metadata-change.applied',
  'pilot-retention-nudge.handed-off',
  'x.posted',
  'linkedin.posted',
  'campaign.activated',
  'growth.send.accepted'
];

function summarizeAction(event) {
  if (event.type === 'outreach.sent') {
    return `outreach sent to ${event.payload?.to ?? '?'}: "${event.payload?.subject ?? ''}"`;
  }
  if (event.type === 'pilot-handoff.created') {
    return `pilot handoff written to ${event.payload?.targetRepo ?? '?'}`;
  }
  if (event.type === 'capital-mandate.submitted') {
    return `capital mandate ${event.payload?.mandateId ?? '?'} submitted to e3d-trade`;
  }
  if (event.type === 'meta-campaign-change.recorded') {
    return `meta campaign change recorded (backfilled, executed externally): ${event.payload?.summary ?? '?'}`;
  }
  if (event.type === 'x.posted' || event.type === 'linkedin.posted') {
    return `${event.payload?.platform ?? 'social'} post published: ${event.payload?.url ?? '?'}`;
  }
  if (event.type === 'youtube-metadata-change.applied') {
    return `youtube metadata changed on video ${event.payload?.videoId ?? '?'} (${Object.keys(event.payload?.after ?? {}).join(', ') || 'no fields'})`;
  }
  if (event.type === 'growth.send.accepted') {
    return `campaign message accepted by transport ${event.payload?.transport ?? '?'} (contact ${event.payload?.contactRef ?? '?'}); accepted is not delivered`;
  }
  if (event.type === 'campaign.activated') {
    return `growth campaign ${event.payload?.campaignId ?? '?'} activated (lifetime cap ${event.payload?.lifetimeBudgetMicrousd ?? '?'} micro-USD)`;
  }
  if (event.type === 'pilot-retention-nudge.handed-off') {
    return `pilot retention nudge handed off to the owner (not sent): cohort ${event.payload?.cohort ?? '?'}, ${event.payload?.count ?? '?'} user(s)`;
  }
  return event.type;
}

// Purely observational - Phase 5's Decision already happened upstream at the
// Proposal, so this is never something to "approve," just a log of what
// actually fired, folded from the event log like Opportunities/Proposals are.
export function listExecutedActions(dataDir) {
  const events = ACTION_FIRED_EVENT_TYPES.flatMap((type) => queryEvents(dataDir, { type }));

  return events
    .sort((a, b) => new Date(b.occurredAt) - new Date(a.occurredAt))
    .map((event) => ({
      id: event.id,
      type: event.type,
      occurredAt: event.occurredAt,
      proposalId: event.payload?.proposalId ?? event.subject?.id ?? null,
      opportunityId: event.payload?.opportunityId ?? null,
      summary: summarizeAction(event)
    }));
}
