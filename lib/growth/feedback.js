// CORP-GROWTH-04b: authenticated provider-feedback ingestion (delivery, bounces, complaints, replies, opt-outs).
//
// Trust model: the request is from a third party, so it must carry a valid HMAC over `<timestamp>.<rawBody>` (the same
// `t=<unix>,v1=<hex>` scheme and constant-time compare the Stripe webhook uses) within a 5-minute window, and every
// provider event id is processed at most once. Forged, stale or replayed requests change nothing and write nothing.
//
// Safety effects run inside ONE events-lock critical section, suppression FIRST: an opt-out, hard bounce or complaint
// suppresses the address instance-wide (every campaign) before anything else is recorded. Complaints, authentication
// failures and unsubscribe failures pause the campaign immediately (spec: "pause on any ..."); hard bounces pause at
// the policy threshold (default 2). Nothing here ever replies to anyone. Accepted != delivered != replied: each is a
// separate event type.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appendEventWithinLock, readAllEventRecords, withEventsLockAsync } from '../events/store.js';
import { verifyStripeSignature } from '../web/auth.js';
import { foldCampaignState, pauseWithinLock } from './ledger.js';
import { foldSends, stopThresholdsTripped } from './send.js';
import { suppressEmail } from './suppression.js';
import { getContact } from './contactStore.js';
import { ensureProtectedDir, growthDir } from './identity.js';
import { detectOptOut } from './skills/replyClassification.js';
import { findCampaignPolicy } from './campaignPolicy.js';

export const FEEDBACK_TYPES = Object.freeze(['delivered', 'bounce', 'complaint', 'reply', 'auth-failure']);
const ALLOWED_FIELDS = ['eventId', 'type', 'providerMessageId', 'bounceType', 'replyText'];
const MAX_REPLY_CHARS = 10_000;
const corr = (id) => `campaign:${id}`;

export function loadFeedbackSecret(instanceConfig) {
  const name = instanceConfig?.acquisition?.feedback?.secretEnvVar;
  const secret = typeof name === 'string' ? process.env[name] : undefined;
  return typeof secret === 'string' && secret.trim() !== '' ? secret : null;
}

function parseBody(rawBody) {
  let b;
  try { b = JSON.parse(rawBody); } catch { return { error: 'body is not valid JSON' }; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'body must be an object' };
  const unknown = Object.keys(b).filter((k) => !ALLOWED_FIELDS.includes(k));
  if (unknown.length) return { error: `unexpected field(s): ${unknown.join(', ')}` };
  if (typeof b.eventId !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(b.eventId)) return { error: 'eventId: 8-128 safe characters required' };
  if (!FEEDBACK_TYPES.includes(b.type)) return { error: `type: one of ${FEEDBACK_TYPES.join(', ')}` };
  if (typeof b.providerMessageId !== 'string' || b.providerMessageId === '' || b.providerMessageId.length > 256) return { error: 'providerMessageId: required' };
  if (b.type === 'bounce' && !['hard', 'soft'].includes(b.bounceType)) return { error: 'bounceType: "hard" or "soft" required for a bounce' };
  if (b.type === 'reply' && (typeof b.replyText !== 'string' || b.replyText.length > MAX_REPLY_CHARS)) return { error: `replyText: required string <= ${MAX_REPLY_CHARS} chars` };
  return { body: b };
}

export async function ingestFeedback({ dataDir, instanceConfig, rawBody, signatureHeader, now = new Date() }) {
  const secret = loadFeedbackSecret(instanceConfig);
  if (!secret) return { status: 503, body: { ok: false, error: 'feedback webhook is not configured' } };
  if (!verifyStripeSignature(rawBody, signatureHeader, secret, { now: now.getTime() })) return { status: 401, body: { ok: false, error: 'invalid or stale signature' } };
  const parsed = parseBody(rawBody);
  if (parsed.error) return { status: 400, body: { ok: false, error: parsed.error } };
  const f = parsed.body;

  return withEventsLockAsync(dataDir, async () => {
    const records = readAllEventRecords(dataDir);
    if (records.some((e) => e.type.startsWith('growth.feedback.') && e.payload?.providerEventId === f.eventId)) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }
    const send = foldSends(records).find((s) => s.providerMessageId === f.providerMessageId && (s.state === 'accepted'));
    if (!send) return { status: 202, body: { ok: true, matched: false } };
    const { campaignId, contactRef } = send;
    const contact = getContact(dataDir, contactRef);
    const policy = findCampaignPolicy(instanceConfig, campaignId);
    const record = (type, extra = {}) => appendEventWithinLock(dataDir, {
      type: `growth.feedback.${type}`, source: 'growth.feedback', subject: { type: 'contact', id: contactRef },
      payload: { campaignId, contactRef, intentId: send.intentId, providerEventId: f.eventId, ...extra }, correlationId: corr(campaignId)
    });
    const pause = (reason) => { if (!foldCampaignState(readAllEventRecords(dataDir), campaignId).paused) pauseWithinLock(dataDir, campaignId, reason, 'feedback'); };
    const suppress = (reason) => {
      if (!contact?.email) throw new Error('contact payload unavailable; cannot suppress by address');
      suppressEmail(dataDir, contact.email, reason, 'feedback', (e) => appendEventWithinLock(dataDir, e));
    };

    let effect = f.type;
    try {
      if (f.type === 'delivered') record('delivered');
      else if (f.type === 'bounce' && f.bounceType === 'soft') record('soft-bounce');
      else if (f.type === 'bounce') { suppress('hard-bounce'); record('hard-bounce'); effect = 'hard-bounce'; }
      else if (f.type === 'complaint') { suppress('complaint'); record('complaint'); pause('complaint received'); }
      else if (f.type === 'auth-failure') { record('auth-failure'); pause('authentication failure reported'); }
      else if (f.type === 'reply') {
        ensureProtectedDir(path.join(growthDir(dataDir), 'replies'));
        const id = crypto.createHash('sha256').update(f.eventId).digest('hex').slice(0, 24);
        fs.writeFileSync(path.join(growthDir(dataDir), 'replies', `${id}.json`), JSON.stringify({ contactRef, campaignId, providerEventId: f.eventId, receivedAt: now.toISOString(), text: f.replyText }), { mode: 0o600 });
        if (detectOptOut(f.replyText)) { suppress('opt-out'); record('opt-out', { alsoReply: true, replyRef: id }); effect = 'opt-out'; }
        else { record('replied', { replyRef: id, label: 'unclassified' }); effect = 'replied'; }
      }
    } catch (error) {
      // A failed suppression is an unsubscribe failure: stop the campaign, tell the provider to retry (500).
      try { record('unsubscribe-failure', { message: String(error.message).slice(0, 200) }); pause('unsubscribe failure'); } catch { /* nothing more we can do inside a failing store */ }
      return { status: 500, body: { ok: false, error: 'processing failed; campaign paused' } };
    }

    if (policy) {
      const stops = stopThresholdsTripped(readAllEventRecords(dataDir), campaignId, policy.stopThresholds);
      if (stops.tripped.length) pause(`stop threshold reached: ${stops.tripped.join(', ')}`);
    }
    return { status: 200, body: { ok: true, matched: true, effect } };
  });
}

// Used by the web handler and by tests/operators to compute a valid signature header for a payload.
export function signFeedback(rawBody, secret, now = new Date()) {
  const t = Math.floor(now.getTime() / 1000);
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}
