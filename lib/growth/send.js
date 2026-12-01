// CORP-GROWTH-04a: the governed send action for `growth-campaign-send` (level 4: approve, then separate confirm).
//
// Order of operations (each step fail-closed):
//  A. inside ONE events-lock critical section (local I/O only, no network): re-verify the approved message
//     (assertSendableDraft: digest, policy, campaign active, human "pursue", contact eligible AND unsuppressed),
//     transport permitted, sender/opt-out identity present, stop thresholds, daily/total caps, no prior attempt for this
//     digest -> append a DURABLE `growth.send.intent` (which consumes a send slot).
//  B. outside the lock: kill switch re-checked, worst-case cost reserved through the ledger, transport called once.
//  C. record the outcome. Definite failure => intent voided. Ambiguous failure (or a crash after A) => the intent stays
//     and BLOCKS any automatic retry; a human resolves it. Accepted != delivered != replied (later feedback events).
// There is no second sender: the sandbox sink and the existing SES transport are the only transports.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { appendEvent, appendEventWithinLock, eventsFilePath, readAllEventRecords, withEventsLockAsync } from '../events/store.js';
import { assertProposalAuthorized } from '../authority/policy.js';
import { GROWTH_SEND_TYPE } from '../proposals/growthSendSchema.js';
import { sendEmailViaSes } from '../outreach/sesTransport.js';
import { checkCampaignActive, pauseCampaign } from './ledger.js';
export { validateTransportConfig } from './campaignPolicy.js';
import { assertSendableDraft } from './drafting.js';
import { runProviderOperation } from './providers.js';
import { ensureProtectedDir, growthDir } from './identity.js';

const corr = (id) => `campaign:${id}`;
const day = (d) => d.toISOString().slice(0, 10);
export const SEND_EVENTS = Object.freeze({ INTENT: 'growth.send.intent', ACCEPTED: 'growth.send.accepted', VOIDED: 'growth.send.voided', AMBIGUOUS: 'growth.send.ambiguous' });

// ---- state -----------------------------------------------------------------------------------------------------

export function foldSends(records, campaignId) {
  const byId = new Map();
  for (const e of records) {
    const p = e.payload ?? {};
    if (e.type === SEND_EVENTS.INTENT && (campaignId === undefined || p.campaignId === campaignId)) byId.set(p.intentId, { ...p, state: 'pending' });
    else if (byId.has(p.intentId)) {
      const s = byId.get(p.intentId);
      if (e.type === SEND_EVENTS.ACCEPTED) { s.state = 'accepted'; s.providerMessageId = p.providerMessageId ?? null; }
      if (e.type === SEND_EVENTS.VOIDED) s.state = 'voided';
      if (e.type === SEND_EVENTS.AMBIGUOUS) s.state = 'ambiguous';
    }
  }
  return [...byId.values()];
}
// pending = intent recorded but no outcome (crash after intent): treated exactly like ambiguous.
const consumesSlot = (s) => s.state !== 'voided';

export function sendCounters(dataDir, campaignId, now = new Date()) {
  const live = foldSends(readAllEventRecords(dataDir), campaignId).filter(consumesSlot);
  return { total: live.length, today: live.filter((s) => s.day === day(now)).length, unresolved: live.filter((s) => s.state === 'pending' || s.state === 'ambiguous').length };
}

// Counts feedback events (written by CORP-GROWTH-04b) against the campaign's stop thresholds.
export function stopThresholdsTripped(records, campaignId, thresholds) {
  const count = (type) => records.filter((e) => e.type === type && e.payload?.campaignId === campaignId).length;
  const counts = { hardBounces: count('growth.feedback.hard-bounce'), complaints: count('growth.feedback.complaint'), unsubscribeFailures: count('growth.feedback.unsubscribe-failure'), authFailures: count('growth.feedback.auth-failure') };
  const tripped = Object.keys(thresholds).filter((k) => counts[k] >= thresholds[k]);
  return { tripped, counts };
}

// ---- transport -------------------------------------------------------------------------------------------------

export function mockOutboxPath(dataDir) {
  return path.join(growthDir(dataDir), 'mock-outbox.jsonl');
}

// Sandbox sink: writes the would-be message to a protected local file. Sends nothing anywhere.
async function mockTransport({ dataDir, message }) {
  ensureProtectedDir(growthDir(dataDir));
  const messageId = `mock-${crypto.randomUUID()}`;
  fs.appendFileSync(mockOutboxPath(dataDir), `${JSON.stringify({ messageId, ...message })}\n`, { mode: 0o600 });
  return { transport: 'mock', messageId };
}

// Resolves the transport the CONFIG allows. A caller-supplied function is honoured only for the sandbox provider, so
// it can never be used to bypass the SES acceptable-use attestation.
function resolveTransport(instanceConfig, dataDir, override) {
  const t = instanceConfig?.acquisition?.transport;
  if (!t) throw new Error('Send refused: no acquisition.transport configured (sending is off)');
  if (t.provider === 'mock') return { id: 'mock', send: override ?? ((message) => mockTransport({ dataDir, message })) };
  if (t.provider === 'ses') {
    if (t.aupVerified !== true) throw new Error('Send refused: SES for cold outreach requires acquisition.transport.aupVerified=true (owner must verify AWS acceptable use / consent basis first)');
    return { id: 'ses', send: ({ to, subject, body }) => sendEmailViaSes({ instanceConfig, to, subject, body }) };
  }
  throw new Error('Send refused: unsupported transport');
}

// ---- the executor ----------------------------------------------------------------------------------------------

export async function executeCampaignSend(proposal, ctx = {}) {
  assertProposalAuthorized(proposal, GROWTH_SEND_TYPE);
  const { dataDir, instanceConfig, causationId = null, confirmedBy = null, now = new Date(), transport: transportOverride } = ctx;
  if (!dataDir) throw new Error('executeCampaignSend requires a dataDir');
  if (ctx.appendEvent) throw new Error('Send refused: campaign sends are level 4 and run only via confirmAndExecute');
  if (!confirmedBy) throw new Error('Send refused: a separate confirmation (confirmedBy) is required');
  const p = proposal.payload;
  const intentId = crypto.randomUUID();

  // ---- A: checks + durable intent under the lock --------------------------------------------------------------
  const prepared = await withEventsLockAsync(dataDir, async () => {
    const { draft } = assertSendableDraft({ dataDir, instanceConfig, proposal, now });
    const gate = checkCampaignActive(dataDir, instanceConfig, p.campaignId);
    const policy = gate.policy;
    const transport = resolveTransport(instanceConfig, dataDir, transportOverride);
    const m = policy.messaging;
    if (!m.fromEmail || !m.replyTo) throw new Error('Send refused: messaging.fromEmail and messaging.replyTo (monitored reply inbox) are required');
    for (const [label, text] of [['postal address', m.postalAddress], ['opt-out text', m.optOutText], ['sender identity', m.senderName]]) {
      if (!draft.body.includes(text)) throw new Error(`Send refused: message is missing the required ${label}`);
    }
    if (!draft.body.includes(draft.ctaHost)) throw new Error('Send refused: message is missing its call to action');

    const records = readAllEventRecords(dataDir);
    const stops = stopThresholdsTripped(records, p.campaignId, policy.stopThresholds);
    if (stops.tripped.length) throw new Error(`Send refused: stop threshold reached (${stops.tripped.join(', ')}); campaign must be reviewed`);

    const sends = foldSends(records, p.campaignId);
    const prior = sends.find((s) => s.payloadDigest === p.payloadDigest && consumesSlot(s));
    if (prior) throw new Error(`Send refused: this exact message was already attempted (${prior.state}); automatic retry is never allowed${prior.state === 'accepted' ? '' : ' - resolve it first'}`);
    if (sends.some((s) => s.contactRef === p.contactRef && consumesSlot(s))) throw new Error('Send refused: this contact has already been sent a message (one initial message only)');
    const live = sends.filter(consumesSlot);
    if (live.some((s) => s.state === 'pending' || s.state === 'ambiguous')) throw new Error('Send refused: an earlier send has an unresolved outcome; resolve it before sending more');
    if (live.length >= policy.totalSendLimit) throw new Error(`Send refused: total send limit reached (${policy.totalSendLimit})`);
    if (live.filter((s) => s.day === day(now)).length >= policy.dailySendLimit) throw new Error(`Send refused: daily send limit reached (${policy.dailySendLimit})`);

    appendEventWithinLock(dataDir, {
      type: SEND_EVENTS.INTENT, source: 'action:growth-campaign-send', subject: { type: 'contact', id: p.contactRef },
      payload: { intentId, campaignId: p.campaignId, contactRef: p.contactRef, proposalId: proposal.id, payloadDigest: p.payloadDigest, transport: transport.id, day: day(now), confirmedBy },
      causationId, correlationId: proposal.correlationId
    });
    // Durability: the intent must be on disk BEFORE any message can leave, or a power loss after sending could forget it.
    const fd = fs.openSync(eventsFilePath(dataDir), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return { draft, transport, policy, m };
  });

  const settle = (type, payload) => appendEvent(dataDir, { type, source: 'action:growth-campaign-send', subject: { type: 'contact', id: p.contactRef }, payload: { intentId, campaignId: p.campaignId, contactRef: p.contactRef, proposalId: proposal.id, ...payload }, correlationId: proposal.correlationId });

  // ---- B: kill switch again, reserve cost, one transport call, outside the lock --------------------------------
  // Test seam only (documented): runs between the durable intent and the final checks, so races can be simulated
  // deterministically. It cannot skip a check - every check below still runs after it.
  if (typeof ctx.afterIntentHook === 'function') await ctx.afterIntentHook();
  const live = checkCampaignActive(dataDir, instanceConfig, p.campaignId);
  if (live.granted !== true) { settle(SEND_EVENTS.VOIDED, { reason: live.reason }); throw new Error(`Send refused: ${live.reason}`); }

  let recheckFailure = null;
  const adapter = {
    id: `transport:${prepared.transport.id}`,
    estimateMaxCostMicrousd: () => {
      const entry = prepared.policy.allowedProviders.find((x) => x.providerId === `transport:${prepared.transport.id}`);
      return !entry || entry.billing === 'free' ? 0 : entry.maxCallMicrousd;
    },
    getPriceQuote: () => ({ asOf: now.toISOString(), ttlSeconds: 300 }),
    async send(args) {
      // Final TOCTOU guard, immediately before the transport call: an opt-out, suppression, pause or policy change that
      // arrived after the intent was recorded must still stop the message. (A residual window of microseconds remains.)
      try {
        assertSendableDraft({ dataDir, instanceConfig, proposal, now });
      } catch (error) {
        recheckFailure = error.message;
        throw Object.assign(new Error(`pre-transport recheck failed: ${error.message}`), { notSent: true, notCharged: true });
      }
      try {
        const r = await prepared.transport.send(args);
        const entry = prepared.policy.allowedProviders.find((x) => x.providerId === `transport:${prepared.transport.id}`);
        return { value: r, actualCostMicrousd: !entry || entry.billing === 'free' ? 0 : entry.maxCallMicrousd };
      } catch (error) {
        if (error?.notSent === true) error.notCharged = true;
        throw error;
      }
    }
  };
  const result = await runProviderOperation({
    dataDir, instanceConfig, provider: adapter, campaignId: p.campaignId, operation: 'send',
    args: { to: prepared.draft.to, subject: prepared.draft.subject, body: prepared.draft.body, from: prepared.m.fromEmail, replyTo: prepared.m.replyTo, idempotencyKey: intentId },
    intentRef: intentId, now
  });

  // ---- C: outcome ----------------------------------------------------------------------------------------------
  if (result.ok) {
    const e = settle(SEND_EVENTS.ACCEPTED, { transport: prepared.transport.id, providerMessageId: result.value?.messageId ?? null, acceptedAt: now.toISOString() });
    return { sent: true, accepted: true, intentId, providerMessageId: result.value?.messageId ?? null, event: e };
  }
  if (result.refused) { settle(SEND_EVENTS.VOIDED, { reason: `not sent: ${result.refused.code}` }); throw new Error(`Send refused: ${result.refused.reason ?? result.refused.code}`); }
  if (result.failed && result.ambiguous === false) {
    settle(SEND_EVENTS.VOIDED, { reason: recheckFailure ? `blocked just before sending: ${recheckFailure}` : 'transport rejected before sending' });
    if (recheckFailure) throw new Error(`Send refused just before transport: ${recheckFailure}`);
    return { sent: false, accepted: false, intentId, voided: true };
  }
  settle(SEND_EVENTS.AMBIGUOUS, { reason: 'transport outcome unknown; do not retry blindly' });
  return { sent: false, accepted: false, ambiguous: true, intentId };
}

// Human resolution of an ambiguous/pending intent, with evidence (provider logs, bounce, recipient reply).
export function resolveSend(dataDir, { intentId, outcome, evidence, by }) {
  if (!['sent', 'not-sent'].includes(outcome)) throw new Error('outcome must be "sent" or "not-sent"');
  if (!by || typeof evidence !== 'string' || evidence.trim().length < 8) throw new Error('resolveSend requires by and evidence (>= 8 chars)');
  const s = foldSends(readAllEventRecords(dataDir)).find((x) => x.intentId === intentId);
  if (!s) throw new Error(`No send intent ${intentId}`);
  if (s.state !== 'pending' && s.state !== 'ambiguous') throw new Error(`Intent is ${s.state}; only an unresolved intent can be resolved`);
  return appendEvent(dataDir, {
    type: outcome === 'sent' ? SEND_EVENTS.ACCEPTED : SEND_EVENTS.VOIDED, source: `growth:${by}`, subject: { type: 'contact', id: s.contactRef },
    payload: { intentId, campaignId: s.campaignId, contactRef: s.contactRef, proposalId: s.proposalId, transport: s.transport, providerMessageId: null, resolvedBy: by, evidence, reason: 'human resolution' },
    correlationId: corr(s.campaignId)
  });
}

export { pauseCampaign };
