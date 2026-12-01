// CORP-GROWTH-01: campaign state, kill switch and the USD spend ledger.
//
// Everything is an event in the existing hash-chained store (no second source of truth); state is folded on read.
//
// INVARIANTS (see docs/growth/CORP-GROWTH-00-gap-analysis.md section 3):
//  1. A chargeable operation must hold a granted reservation BEFORE it starts. Reserve = fold + append inside one
//     events-lock critical section, so processes cannot both pass the cap check.
//  2. Critical sections do no network I/O (a stalled holder would have its lock stolen after 30s).
//  3. The lock is non-reentrant. Executors that already run inside decideProposal's lock must use the `*WithinLock`
//     variants; the async wrappers take the lock themselves.
//  4. Fail closed: any uncertainty (unknown billing, stale quote, lock timeout, config drift) refuses new spend.
//  5. Worst case stays reserved until the real amount is known. Only a human-confirmed "no charge" releases it.
import crypto from 'node:crypto';
import {
  appendEventWithinLock, readAllEventRecords, withEventsLock, withEventsLockAsync
} from '../events/store.js';
import { campaignPolicyDigest, findCampaignPolicy, isMicrousd, listCampaignPolicies } from './campaignPolicy.js';

export const CAMPAIGN_EVENT = Object.freeze({
  ACTIVATED: 'campaign.activated',
  PAUSED: 'campaign.paused',
  RESUMED: 'campaign.resumed',
  RESERVED: 'campaign.spend.reserved',
  SETTLED: 'campaign.spend.settled',
  RELEASED: 'campaign.spend.released',
  UNKNOWN: 'campaign.spend.unknown',
  RESOLVED: 'campaign.spend.resolved'
});

const QUOTE_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_QUOTE_TTL_SECONDS = 24 * 60 * 60;

const correlationFor = (campaignId) => `campaign:${campaignId}`;
const subjectFor = (campaignId) => ({ type: 'campaign', id: campaignId });
const refuse = (code, reason, extra = {}) => ({ granted: false, code, reason, ...extra });

function campaignEvents(records, campaignId) {
  return records.filter((e) => typeof e.type === 'string' && e.type.startsWith('campaign.') && (campaignId === undefined || e.subject?.id === campaignId));
}

// ---- state fold ------------------------------------------------------------------------------------------------

export function foldCampaignState(records, campaignId) {
  let activation = null;
  let paused = false;
  let pauseReason = null;
  for (const e of campaignEvents(records, campaignId)) {
    if (e.type === CAMPAIGN_EVENT.ACTIVATED) activation = e;
    if (e.type === CAMPAIGN_EVENT.PAUSED) { paused = true; pauseReason = e.payload?.reason ?? null; }
    if (e.type === CAMPAIGN_EVENT.RESUMED) { paused = false; pauseReason = null; }
  }
  return {
    activation: activation ? { eventId: activation.id, ...activation.payload } : null,
    paused,
    pauseReason
  };
}

// ---- spend fold ------------------------------------------------------------------------------------------------

// Folds reservations. `scope` selects campaign or account totals. Reserved/unknown reservations count at their full
// worst-case amount; settled/resolved count at the actual amount; released count as zero.
export function foldSpend(records, { campaignId, accountId } = {}) {
  const byId = new Map();
  for (const e of campaignEvents(records)) {
    const p = e.payload ?? {};
    if (e.type === CAMPAIGN_EVENT.RESERVED) {
      byId.set(p.reservationId, { ...p, state: 'reserved', eventId: e.id, occurredAt: e.occurredAt });
      continue;
    }
    const r = byId.get(p.reservationId);
    if (!r) continue;
    if (e.type === CAMPAIGN_EVENT.SETTLED || e.type === CAMPAIGN_EVENT.RESOLVED) { r.state = 'settled'; r.actualMicrousd = p.actualMicrousd; }
    if (e.type === CAMPAIGN_EVENT.RELEASED) r.state = 'released';
    if (e.type === CAMPAIGN_EVENT.UNKNOWN && r.state === 'reserved') r.state = 'unknown';
  }
  let committed = 0;
  let outstanding = 0;
  let unknownCount = 0;
  const reservations = [];
  for (const r of byId.values()) {
    if (campaignId !== undefined && r.campaignId !== campaignId) continue;
    if (accountId !== undefined && r.accountId !== accountId) continue;
    reservations.push(r);
    if (r.state === 'settled') committed += r.actualMicrousd;
    else if (r.state === 'reserved' || r.state === 'unknown') {
      outstanding += r.maxMicrousd;
      if (r.state === 'unknown') unknownCount += 1;
    }
  }
  return { committed, outstanding, unknownCount, reservations };
}

// ---- the gate --------------------------------------------------------------------------------------------------

// Single check every external operation runs immediately before acting (paid or not). Pure over its inputs.
export function evaluateCampaignGate({ records, instanceConfig, campaignId, paid }) {
  const acquisition = instanceConfig?.acquisition;
  if (!acquisition || acquisition.enabled !== true) return refuse('feature-disabled', 'acquisition is not enabled for this instance');
  const policy = findCampaignPolicy(instanceConfig, campaignId);
  if (!policy) return refuse('unknown-campaign', `campaign "${campaignId}" is not configured`);
  if (policy.enabled !== true) return refuse('campaign-disabled', `campaign "${campaignId}" is disabled`);
  const state = foldCampaignState(records, campaignId);
  if (state.paused) return refuse('paused', `campaign "${campaignId}" is paused${state.pauseReason ? `: ${state.pauseReason}` : ''}`);
  if (!paid) return { granted: true, policy, state, approvedCapMicrousd: 0 };

  if (policy.mode !== 'live') return refuse('dry-run', 'campaign is in dry-run mode; paid actions are disabled');
  if (!state.activation) return refuse('not-activated', 'no approved activation for this campaign');
  if (state.activation.policyDigest !== campaignPolicyDigest(policy)) {
    return refuse('policy-changed', 'campaign policy changed since it was approved; a new activation decision is required');
  }
  const approvedCapMicrousd = Math.min(policy.lifetimeBudgetMicrousd, state.activation.lifetimeBudgetMicrousd);
  return { granted: true, policy, state, approvedCapMicrousd };
}

// Public kill-switch check for non-spend callers (Phase 4 sends call this inside their own critical section).
export function checkCampaignActive(dataDir, instanceConfig, campaignId, { paid = false } = {}) {
  return evaluateCampaignGate({ records: readAllEventRecords(dataDir), instanceConfig, campaignId, paid });
}

// ---- reserve ---------------------------------------------------------------------------------------------------

function validateRequest(req) {
  if (!req || typeof req !== 'object') throw new Error('reserveSpend requires a request object');
  for (const k of ['campaignId', 'providerId', 'operation', 'idempotencyKey']) {
    if (typeof req[k] !== 'string' || req[k].trim() === '') throw new Error(`reserveSpend: ${k} is required`);
  }
  if (!isMicrousd(req.maxMicrousd)) throw new Error('reserveSpend: maxMicrousd must be a non-negative safe integer (micro-USD)');
}

export function reserveSpendWithinLock(dataDir, instanceConfig, req, { now = new Date() } = {}) {
  validateRequest(req);
  const records = readAllEventRecords(dataDir);

  // Idempotent replay: the same key never creates a second reservation.
  const prior = foldSpend(records).reservations.find((r) => r.campaignId === req.campaignId && r.idempotencyKey === req.idempotencyKey);
  if (prior) {
    if (prior.providerId !== req.providerId || prior.operation !== req.operation || prior.maxMicrousd !== req.maxMicrousd) {
      throw new Error(`reserveSpend: idempotencyKey "${req.idempotencyKey}" was already used with different parameters`);
    }
    if (prior.state === 'released') return refuse('key-released', 'this idempotency key was released; use a new key to try again deliberately');
    return { granted: true, replayed: true, reservationId: prior.reservationId, state: prior.state };
  }

  const paid = req.maxMicrousd > 0;
  const gate = evaluateCampaignGate({ records, instanceConfig, campaignId: req.campaignId, paid });
  if (gate.granted !== true) return gate;
  const { policy, approvedCapMicrousd } = gate;

  const provider = policy.allowedProviders.find((p) => p.providerId === req.providerId);
  if (!provider) return refuse('provider-not-allowed', `provider "${req.providerId}" is not allowed for this campaign`);
  if (provider.billing === 'free' && paid) return refuse('free-provider-charged', 'provider is declared free; a non-zero reservation is refused');
  if (paid) {
    if (provider.maxCallMicrousd !== undefined && req.maxMicrousd > provider.maxCallMicrousd) {
      return refuse('per-call-max', `requested ${req.maxMicrousd} exceeds the provider per-call maximum ${provider.maxCallMicrousd}`);
    }
    const q = req.priceQuote;
    const asOf = q && typeof q.asOf === 'string' ? Date.parse(q.asOf) : NaN;
    const ttl = q?.ttlSeconds;
    if (!Number.isFinite(asOf) || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > MAX_QUOTE_TTL_SECONDS) {
      return refuse('stale-quote', 'a valid price quote { asOf, ttlSeconds } is required for paid reservations');
    }
    const nowMs = now.getTime();
    if (nowMs - asOf > ttl * 1000 || asOf - nowMs > QUOTE_FUTURE_SKEW_MS) return refuse('stale-quote', 'price quote is stale or not yet valid');

    const campaign = foldSpend(records, { campaignId: req.campaignId });
    if (campaign.committed + campaign.outstanding + req.maxMicrousd > approvedCapMicrousd) {
      return refuse('campaign-cap', 'reservation would exceed the approved lifetime campaign budget', {
        committedMicrousd: campaign.committed, outstandingMicrousd: campaign.outstanding, approvedCapMicrousd
      });
    }
    // Shared provider account: summed across every campaign in this instance; the strictest declared cap applies.
    const accountCap = Math.min(...listCampaignPolicies(instanceConfig)
      .flatMap((c) => c.allowedProviders ?? [])
      .filter((p) => p.accountId === provider.accountId && p.accountCapMicrousd !== undefined)
      .map((p) => p.accountCapMicrousd));
    const account = foldSpend(records, { accountId: provider.accountId });
    if (account.committed + account.outstanding + req.maxMicrousd > accountCap) {
      return refuse('account-cap', 'reservation would exceed the shared provider-account cap', { accountCapMicrousd: accountCap });
    }
  }

  const reservationId = crypto.randomUUID();
  const event = appendEventWithinLock(dataDir, {
    type: CAMPAIGN_EVENT.RESERVED,
    source: 'growth.ledger',
    subject: subjectFor(req.campaignId),
    payload: {
      reservationId,
      campaignId: req.campaignId,
      providerId: req.providerId,
      accountId: provider.accountId,
      operation: req.operation,
      maxMicrousd: req.maxMicrousd,
      idempotencyKey: req.idempotencyKey,
      priceQuote: req.priceQuote ?? null,
      policyDigest: campaignPolicyDigest(policy)
    },
    causationId: null,
    correlationId: correlationFor(req.campaignId)
  });
  return { granted: true, replayed: false, reservationId, eventId: event.id };
}

// Async wrapper for ordinary callers. A lock timeout is "uncertain" and therefore a refusal, never a grant.
export async function reserveSpend(dataDir, instanceConfig, req, opts = {}) {
  try {
    return await withEventsLockAsync(dataDir, async () => reserveSpendWithinLock(dataDir, instanceConfig, req, opts));
  } catch (error) {
    if (/Timed out waiting for append lock/.test(error.message)) return refuse('lock-unavailable', 'ledger lock unavailable; failing closed');
    throw error;
  }
}

// Releasing or resolving money is a human claim about the provider's books; it must cite where that came from
// (invoice id, dashboard export, provider support reply) so the audit trail shows why the ledger was changed.
function requireEvidence(evidence, who) {
  if (typeof evidence !== 'string' || evidence.trim().length < 8) {
    throw new Error(`${who} requires evidence (>= 8 chars): cite the provider invoice, dashboard record or support reply`);
  }
}

// Retry-safe key derived from the intent (what is being bought, for whom), never random per attempt: a retry loop
// that calls this with the same intent gets the same key and therefore the same reservation.
export function deriveIdempotencyKey(campaignId, operation, intentRef) {
  if (!campaignId || !operation || !intentRef) throw new Error('deriveIdempotencyKey requires campaignId, operation and intentRef');
  return crypto.createHash('sha256').update(JSON.stringify([campaignId, operation, intentRef])).digest('hex').slice(0, 40);
}

// ---- settle / release / unknown / resolve ----------------------------------------------------------------------

function findReservation(records, reservationId) {
  const r = foldSpend(records).reservations.find((x) => x.reservationId === reservationId);
  if (!r) throw new Error(`No reservation found for "${reservationId}"`);
  return r;
}

export function pauseWithinLock(dataDir, campaignId, reason, actor, causationId = null) {
  return appendEventWithinLock(dataDir, {
    type: CAMPAIGN_EVENT.PAUSED,
    source: `growth:${actor}`,
    subject: subjectFor(campaignId),
    payload: { campaignId, reason, actor },
    causationId,
    correlationId: correlationFor(campaignId)
  });
}

// Records the real cost. Actual may exceed the reservation (a provider surprised us): it is recorded truthfully and
// the campaign auto-pauses. `actualMicrousd: null|undefined` means the provider response was ambiguous: the worst case
// stays reserved (state `unknown`) until a human resolves it.
export function settleSpendWithinLock(dataDir, { reservationId, actualMicrousd }) {
  const records = readAllEventRecords(dataDir);
  const r = findReservation(records, reservationId);
  const base = { source: 'growth.ledger', subject: subjectFor(r.campaignId), causationId: r.eventId, correlationId: correlationFor(r.campaignId) };

  if (actualMicrousd === null || actualMicrousd === undefined) {
    if (r.state !== 'reserved' && r.state !== 'unknown') throw new Error(`Reservation ${reservationId} is already ${r.state}`);
    if (r.state === 'unknown') return { state: 'unknown', idempotent: true };
    appendEventWithinLock(dataDir, { ...base, type: CAMPAIGN_EVENT.UNKNOWN, payload: { reservationId, campaignId: r.campaignId, note: 'ambiguous provider response; worst case retained' } });
    return { state: 'unknown' };
  }
  if (!isMicrousd(actualMicrousd)) throw new Error('settleSpend: actualMicrousd must be a non-negative safe integer');
  if (r.state === 'settled') {
    if (r.actualMicrousd !== actualMicrousd) throw new Error(`Reservation ${reservationId} already settled at ${r.actualMicrousd}`);
    return { state: 'settled', idempotent: true };
  }
  if (r.state === 'released') throw new Error(`Reservation ${reservationId} was released; cannot settle`);
  appendEventWithinLock(dataDir, { ...base, type: CAMPAIGN_EVENT.SETTLED, payload: { reservationId, campaignId: r.campaignId, actualMicrousd } });
  let paused = false;
  if (actualMicrousd > r.maxMicrousd) {
    pauseWithinLock(dataDir, r.campaignId, `actual cost ${actualMicrousd} exceeded reservation ${r.maxMicrousd}`, 'system');
    paused = true;
  }
  return { state: 'settled', paused };
}

export const settleSpend = (dataDir, args) => withEventsLockAsync(dataDir, async () => settleSpendWithinLock(dataDir, args));

// Only a confirmation that NO charge occurred releases a reservation. `confirmedNoCharge` must be literally true.
export function releaseReservation(dataDir, { reservationId, confirmedNoCharge, confirmedBy, reason, evidence }) {
  if (confirmedNoCharge !== true) throw new Error('releaseReservation requires confirmedNoCharge: true (an unconfirmed reserve is never released)');
  if (!confirmedBy || !reason) throw new Error('releaseReservation requires confirmedBy and reason');
  requireEvidence(evidence, 'releaseReservation');
  return withEventsLock(dataDir, () => {
    const r = findReservation(readAllEventRecords(dataDir), reservationId);
    if (r.state === 'released') return { state: 'released', idempotent: true };
    if (r.state === 'settled') throw new Error(`Reservation ${reservationId} is settled; nothing to release`);
    appendEventWithinLock(dataDir, {
      type: CAMPAIGN_EVENT.RELEASED, source: `growth:${confirmedBy}`, subject: subjectFor(r.campaignId),
      payload: { reservationId, campaignId: r.campaignId, confirmedBy, reason, evidence }, causationId: r.eventId, correlationId: correlationFor(r.campaignId)
    });
    return { state: 'released' };
  });
}

// A human resolves an `unknown` charge with the real amount (from the provider's own records).
export function resolveUnknownSpend(dataDir, { reservationId, actualMicrousd, resolvedBy, reason, evidence }) {
  if (!isMicrousd(actualMicrousd)) throw new Error('resolveUnknownSpend: actualMicrousd must be a non-negative safe integer');
  if (!resolvedBy || !reason) throw new Error('resolveUnknownSpend requires resolvedBy and reason');
  requireEvidence(evidence, 'resolveUnknownSpend');
  return withEventsLock(dataDir, () => {
    const r = findReservation(readAllEventRecords(dataDir), reservationId);
    if (r.state !== 'unknown') throw new Error(`Reservation ${reservationId} is ${r.state}, not unknown`);
    appendEventWithinLock(dataDir, {
      type: CAMPAIGN_EVENT.RESOLVED, source: `growth:${resolvedBy}`, subject: subjectFor(r.campaignId),
      payload: { reservationId, campaignId: r.campaignId, actualMicrousd, resolvedBy, reason, evidence }, causationId: r.eventId, correlationId: correlationFor(r.campaignId)
    });
    if (actualMicrousd > r.maxMicrousd) pauseWithinLock(dataDir, r.campaignId, `resolved cost ${actualMicrousd} exceeded reservation ${r.maxMicrousd}`, 'system');
    return { state: 'settled' };
  });
}

// ---- pause / resume --------------------------------------------------------------------------------------------

// Pausing is always allowed and autonomous (it only reduces what can happen).
export function pauseCampaign(dataDir, { campaignId, reason, actor }) {
  if (!campaignId || !reason || !actor) throw new Error('pauseCampaign requires campaignId, reason and actor');
  return withEventsLock(dataDir, () => {
    if (foldCampaignState(readAllEventRecords(dataDir), campaignId).paused) return { paused: true, idempotent: true };
    pauseWithinLock(dataDir, campaignId, reason, actor);
    return { paused: true };
  });
}

// Resuming is a human act: never called by executors, workers or cron; recorded with actor and reason.
export function resumeCampaign(dataDir, { campaignId, reason, actor }) {
  if (!campaignId || !reason || !actor) throw new Error('resumeCampaign requires campaignId, reason and actor');
  return withEventsLock(dataDir, () => {
    if (!foldCampaignState(readAllEventRecords(dataDir), campaignId).paused) return { paused: false, idempotent: true };
    appendEventWithinLock(dataDir, {
      type: CAMPAIGN_EVENT.RESUMED, source: `growth:${actor}`, subject: subjectFor(campaignId),
      payload: { campaignId, reason, actor }, causationId: null, correlationId: correlationFor(campaignId)
    });
    return { paused: false };
  });
}

// ---- reporting -------------------------------------------------------------------------------------------------

export function getCampaignLedger(dataDir, instanceConfig, campaignId) {
  const records = readAllEventRecords(dataDir);
  const policy = findCampaignPolicy(instanceConfig, campaignId);
  const state = foldCampaignState(records, campaignId);
  const spend = foldSpend(records, { campaignId });
  const approvedCapMicrousd = state.activation && policy && state.activation.policyDigest === campaignPolicyDigest(policy)
    ? Math.min(policy.lifetimeBudgetMicrousd, state.activation.lifetimeBudgetMicrousd)
    : 0;
  return {
    campaignId,
    configured: Boolean(policy),
    mode: policy?.mode ?? null,
    activated: Boolean(state.activation),
    policyCurrent: Boolean(state.activation && policy && state.activation.policyDigest === campaignPolicyDigest(policy)),
    paused: state.paused,
    pauseReason: state.pauseReason,
    approvedCapMicrousd,
    committedMicrousd: spend.committed,
    reservedMicrousd: spend.outstanding,
    remainingMicrousd: Math.max(0, approvedCapMicrousd - spend.committed - spend.outstanding),
    unknownCharges: spend.unknownCount
  };
}
