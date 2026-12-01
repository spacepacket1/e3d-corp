// CORP-GROWTH-07: record a send the HUMAN made by hand (e.g. pressed Send on a Gmail draft). It sends nothing.
//
// It writes the same intent -> accepted pair the governed path writes, with transport "manual:<channel>", so the caps,
// the funnel report, attribution (which reads `growth.send.accepted`) and the audit all stay correct from one source.
// Rules: the proposal must be a send proposal whose stored draft still matches its digest (we record exactly what was
// previewed); one initial message per contact and per exact message; a record of something that already happened is
// never refused for being over a cap or for a later suppression - it is recorded and flagged instead.
import crypto from 'node:crypto';
import { appendEventWithinLock, readAllEventRecords, withEventsLock } from '../events/store.js';
import { getProposal } from '../proposals/store.js';
import { GROWTH_SEND_TYPE } from '../proposals/growthSendSchema.js';
import { SEND_EVENTS, foldSends } from './send.js';
import { loadDraft } from './draftStore.js';
import { findCampaignPolicy } from './campaignPolicy.js';
import { getContact } from './contactStore.js';
import { isSuppressed } from './suppression.js';

export const MANUAL_CHANNELS = Object.freeze(['gmail', 'linkedin', 'x', 'other']);
const day = (d) => d.toISOString().slice(0, 10);

export function recordManualSend(dataDir, instanceConfig, { proposalId, by, channel = 'gmail', sentAt = null, note = null, now = new Date() }) {
  if (!by || typeof by !== 'string') throw new Error('recordManualSend requires by (who sent it)');
  if (!MANUAL_CHANNELS.includes(channel)) throw new Error(`channel must be one of ${MANUAL_CHANNELS.join(', ')}`);
  const proposal = getProposal(dataDir, proposalId);
  if (!proposal) throw new Error(`No proposal ${proposalId}`);
  if (proposal.type !== GROWTH_SEND_TYPE) throw new Error(`Proposal ${proposalId} is not a campaign send proposal`);
  const p = proposal.payload;

  const when = sentAt === null ? now : new Date(sentAt);
  if (!Number.isFinite(when.getTime())) throw new Error('sentAt must be a valid ISO time');
  if (when.getTime() > now.getTime() + 60_000) throw new Error('sentAt cannot be in the future');

  // The record must describe exactly the previewed message: the stored draft has to verify against the proposal digest.
  const draft = loadDraft(dataDir, p.payloadDigest);
  if (!draft) throw new Error('Refused: the stored draft is missing or does not match the proposal digest');

  const policy = findCampaignPolicy(instanceConfig, p.campaignId);
  const intentId = crypto.randomUUID();
  const warnings = [];

  withEventsLock(dataDir, () => {
    const sends = foldSends(readAllEventRecords(dataDir), p.campaignId);
    const live = sends.filter((s) => s.state !== 'voided');
    if (live.some((s) => s.payloadDigest === p.payloadDigest)) throw new Error('Refused: this exact message was already recorded as sent');
    if (live.some((s) => s.contactRef === p.contactRef)) throw new Error('Refused: this contact already has a recorded send (one initial message only)');
    if (policy && live.length >= policy.totalSendLimit) warnings.push(`over the total send limit (${policy.totalSendLimit})`);
    if (policy && live.filter((s) => s.day === day(when)).length >= policy.dailySendLimit) warnings.push(`over the daily send limit (${policy.dailySendLimit})`);
    const contact = getContact(dataDir, p.contactRef);
    if (contact?.email && isSuppressed(dataDir, contact.email)) warnings.push('this contact is now suppressed: do not send any follow-up');

    const base = { source: `growth:manual:${by}`, subject: { type: 'contact', id: p.contactRef }, correlationId: proposal.correlationId };
    const intent = appendEventWithinLock(dataDir, {
      ...base, type: SEND_EVENTS.INTENT,
      payload: { intentId, campaignId: p.campaignId, contactRef: p.contactRef, proposalId, payloadDigest: p.payloadDigest, transport: `manual:${channel}`, day: day(when), confirmedBy: by, manual: true }
    });
    appendEventWithinLock(dataDir, {
      ...base, type: SEND_EVENTS.ACCEPTED, causationId: intent.id,
      payload: { intentId, campaignId: p.campaignId, contactRef: p.contactRef, proposalId, transport: `manual:${channel}`, providerMessageId: null, acceptedAt: when.toISOString(), recordedBy: by, manual: true, note: note ? String(note).slice(0, 200) : null }
    });
  });
  return { recorded: true, intentId, contactRef: p.contactRef, campaignId: p.campaignId, sentAt: when.toISOString(), warnings };
}
