// CORP-GROWTH-05a: campaign-token attribution over a PROPOSED telemetry contract (not verified against Pilot - see docs).
//
// Contract (what the product side must send, signed with the same HMAC scheme as the feedback webhook):
//   { eventId, token, kind: 'registration'|'first-collaboration'|'repeat-use'|'paid-conversion', occurredAt }
// Attribution is by the opaque token ONLY. A token that does not belong to an ACCEPTED campaign message, an event that
// predates that message, or a duplicate event id is never attributed; unattributed traffic is counted separately and is
// never inferred from coincident visits.
import { appendEventWithinLock, readAllEventRecords, withEventsLockAsync } from '../events/store.js';
import { verifyStripeSignature } from '../web/auth.js';
import { loadFeedbackSecret } from './feedback.js';
import { attributionToken } from './drafting.js';
import { foldSends } from './send.js';

export const ATTRIBUTION_KINDS = Object.freeze(['registration', 'first-collaboration', 'repeat-use', 'paid-conversion']);
const ALLOWED = ['eventId', 'token', 'kind', 'occurredAt'];
const RETENTION_WINDOW_MS = 7 * 86_400_000;

function validate(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'event must be an object';
  const unknown = Object.keys(e).filter((k) => !ALLOWED.includes(k));
  if (unknown.length) return `unexpected field(s): ${unknown.join(', ')}`;
  if (typeof e.eventId !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(e.eventId)) return 'eventId: 8-128 safe characters';
  if (typeof e.token !== 'string' || !/^a[0-9a-f]{20}$/.test(e.token)) return 'token: malformed';
  if (!ATTRIBUTION_KINDS.includes(e.kind)) return `kind: one of ${ATTRIBUTION_KINDS.join(', ')}`;
  if (!Number.isFinite(Date.parse(e.occurredAt))) return 'occurredAt: valid ISO time required';
  return null;
}

// token -> { campaignId, contactRef, acceptedAt } for every message that was actually accepted by a transport.
function tokenIndex(dataDir, records) {
  const accepted = new Map();
  for (const e of records) if (e.type === 'growth.send.accepted') accepted.set(e.payload.contactRef + '|' + e.payload.campaignId, e.payload.acceptedAt ?? e.occurredAt);
  const index = new Map();
  for (const [key, acceptedAt] of accepted) {
    const [contactRef, campaignId] = key.split('|');
    index.set(attributionToken(dataDir, campaignId, contactRef), { campaignId, contactRef, acceptedAt });
  }
  return index;
}

// Returns per-event results. Idempotent on eventId (replays are harmless and do not inflate counts).
export async function recordAttributionEvents(dataDir, events) {
  if (!Array.isArray(events)) throw new Error('events must be an array');
  return withEventsLockAsync(dataDir, async () => {
    const records = readAllEventRecords(dataDir);
    const seen = new Set(records.filter((e) => e.type === 'growth.attribution.event' || e.type === 'growth.attribution.unattributed').map((e) => e.payload.providerEventId));
    const index = tokenIndex(dataDir, records);
    const results = [];
    for (const e of events) {
      const problem = validate(e);
      if (problem) { results.push({ status: 'invalid', reason: problem }); continue; }
      if (seen.has(e.eventId)) { results.push({ status: 'duplicate' }); continue; }
      seen.add(e.eventId);
      const hit = index.get(e.token);
      const at = Date.parse(e.occurredAt);
      if (!hit || at < Date.parse(hit.acceptedAt)) {
        appendEventWithinLock(dataDir, { type: 'growth.attribution.unattributed', source: 'growth.attribution', subject: { type: 'attribution', id: e.eventId.slice(0, 32) }, payload: { providerEventId: e.eventId, kind: e.kind, occurredAt: e.occurredAt, reason: hit ? 'predates the message' : 'token does not match an accepted message' }, correlationId: 'attribution' });
        results.push({ status: 'unattributed', reason: hit ? 'predates the message' : 'unknown token' });
        continue;
      }
      appendEventWithinLock(dataDir, { type: 'growth.attribution.event', source: 'growth.attribution', subject: { type: 'contact', id: hit.contactRef }, payload: { providerEventId: e.eventId, campaignId: hit.campaignId, contactRef: hit.contactRef, kind: e.kind, occurredAt: e.occurredAt }, correlationId: `campaign:${hit.campaignId}` });
      results.push({ status: 'attributed', campaignId: hit.campaignId });
    }
    return results;
  });
}

// Signed batch endpoint body: { events: [...] }. Same secret/verifier as the feedback webhook.
export async function ingestAttributionRequest({ dataDir, instanceConfig, rawBody, signatureHeader, now = new Date() }) {
  const secret = loadFeedbackSecret(instanceConfig);
  if (!secret) return { status: 503, body: { ok: false, error: 'attribution webhook is not configured' } };
  if (!verifyStripeSignature(rawBody, signatureHeader, secret, { now: now.getTime() })) return { status: 401, body: { ok: false, error: 'invalid or stale signature' } };
  let parsed;
  try { parsed = JSON.parse(rawBody); } catch { return { status: 400, body: { ok: false, error: 'body is not valid JSON' } }; }
  if (!parsed || !Array.isArray(parsed.events) || parsed.events.length > 500 || Object.keys(parsed).some((k) => k !== 'events')) return { status: 400, body: { ok: false, error: 'body must be { events: [...] } (<= 500)' } };
  const results = await recordAttributionEvents(dataDir, parsed.events);
  const count = (s) => results.filter((r) => r.status === s).length;
  return { status: 200, body: { ok: true, attributed: count('attributed'), unattributed: count('unattributed'), duplicate: count('duplicate'), invalid: count('invalid') } };
}

export const retentionWindowMs = RETENTION_WINDOW_MS;
export { foldSends };
