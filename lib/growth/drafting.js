// CORP-GROWTH-03a: orchestrates draft -> deterministic validation -> independent review -> reviewable proposal.
// Models only return values; THIS code decides, validates, stores and proposes. Nothing here sends anything.
import crypto from 'node:crypto';
import { appendEvent, queryEvents } from '../events/store.js';
import { createProposal } from '../proposals/create.js';
import { listProposals } from '../proposals/store.js';
import { assertProposalAuthorized } from '../authority/policy.js';
import { GROWTH_SEND_TYPE } from '../proposals/growthSendSchema.js';
import { campaignPolicyDigest } from './campaignPolicy.js';
import { checkCampaignActive } from './ledger.js';
import { assessContact } from './intake.js';
import { getContact } from './contactStore.js';
import { getInstanceSalt } from './identity.js';
import { computePayloadDigest, loadDraft, saveDraft } from './draftStore.js';
import { meteredCall, ModelCallRefused } from './modelCall.js';
import { CTA_TOKEN, run as runDraftSkill, SKILL as DRAFT_SKILL } from './skills/messageDraft.js';
import { run as runReviewSkill, SKILL as REVIEW_SKILL } from './skills/independentReview.js';
import { evidenceIdOf } from './fitScoring.js';

const corr = (id) => `campaign:${id}`;

// Opaque attribution token: keyed hash, no address in the URL. Phase 5 recomputes it to join registrations.
export function attributionToken(dataDir, campaignId, contactRef) {
  return `a${crypto.createHmac('sha256', getInstanceSalt(dataDir)).update(`attr:${campaignId}:${contactRef}`).digest('hex').slice(0, 20)}`;
}

export function latestDecision(dataDir, campaignId, contactRef) {
  const ds = queryEvents(dataDir, { type: 'growth.prospect.decided' }).filter((e) => e.payload.campaignId === campaignId && e.payload.contactRef === contactRef);
  return ds.length ? ds[ds.length - 1].payload.decision : null;
}

// Reviewer/model text is untrusted: strip control and bidi characters, defang links and addresses, cap length.
export const safeText = (t, max = 400) => String(t ?? '')
  .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
  .replace(/https?:\/\/\S+/gi, '[link]').replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[address]')
  .replace(/\s+/g, ' ').trim().slice(0, max);

function reject(dataDir, campaignId, contactRef, stage, reasons, extra = {}) {
  appendEvent(dataDir, { type: 'growth.draft.rejected', source: 'growth.drafting', subject: { type: 'contact', id: contactRef }, payload: { campaignId, contactRef, stage, reasons: reasons.slice(0, 10) }, correlationId: corr(campaignId) });
  return { created: false, stage, reasons, ...extra };
}

export async function createDraftProposal({ dataDir, instanceConfig, campaignId, contactRef, drafter, reviewer, attempt = 1, now = new Date() }) {
  const gate = checkCampaignActive(dataDir, instanceConfig, campaignId);
  if (gate.granted !== true) throw new Error(`Refused: ${gate.reason}`);
  const policy = gate.policy;
  if (!policy.messaging) throw new Error('Refused: campaign has no messaging identity configured (sender, postal address, opt-out, CTA)');
  if (!drafter?.providerId || !reviewer?.providerId || drafter.providerId === reviewer.providerId) throw new Error('Refused: the reviewer must be a different provider from the drafter (independent review)');
  if (latestDecision(dataDir, campaignId, contactRef) !== 'pursue') throw new Error('Refused: a human must decide "pursue" before a message is drafted');

  const contact = getContact(dataDir, contactRef);
  if (!contact) throw new Error('Refused: contact payload not found');
  const eligibility = assessContact(dataDir, instanceConfig, campaignId, contactRef, now);
  if (!eligibility.eligible) throw new Error(`Refused: contact not eligible (${eligibility.blockers.map((b) => b.code).join(', ')})`);
  const open = listProposals(dataDir, { type: GROWTH_SEND_TYPE }).find((p) => p.payload.campaignId === campaignId && p.payload.contactRef === contactRef && p.status !== 'rejected');
  if (open) throw new Error(`Refused: a send proposal already exists for this contact (${open.id}, ${open.status})`);

  const facts = (contact.fit?.facts ?? []).filter((f) => f.level === 'documented' || f.level === 'partial' || f.dimension === 'teamFit');
  const evidenceIds = new Set(contact.evidence.map(evidenceIdOf));
  const citedFacts = facts.filter((f) => evidenceIds.has(f.evidenceId));
  if (citedFacts.length === 0) throw new Error('Refused: no evidence-backed facts to base a message on');

  const intentBase = `${contactRef}:draft`;
  const draftCall = meteredCall({ dataDir, instanceConfig, campaignId, policy, providerId: drafter.providerId, call: drafter.call, intentBase: `${intentBase}:write`, attempt, now });
  const reviewCall = meteredCall({ dataDir, instanceConfig, campaignId, policy, providerId: reviewer.providerId, call: reviewer.call, intentBase: `${intentBase}:review`, attempt, now });

  let drafted;
  try {
    drafted = await runDraftSkill({ call: draftCall, companyName: contact.companyName ?? contact.companyDomain, companyDomain: contact.companyDomain, product: { pitch: policy.messaging.productPitch }, senderName: policy.messaging.senderName, facts: citedFacts, knownEvidenceIds: evidenceIds });
  } catch (error) {
    if (error instanceof ModelCallRefused) return reject(dataDir, campaignId, contactRef, 'draft-model', [error.message]);
    throw error;
  }
  if (!drafted.ok) return reject(dataDir, campaignId, contactRef, 'draft-validation', drafted.errors);

  // Deterministic assembly: URL, sender identity, postal address and opt-out come from policy, never from the model.
  const ctaUrl = `${policy.messaging.ctaBaseUrl}?c=${attributionToken(dataDir, campaignId, contactRef)}`;
  // The model is told not to sign; if it did anyway, drop a trailing copy of the sender name so the footer is not doubled.
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const unsigned = drafted.draft.body.replace(CTA_TOKEN, ctaUrl).replace(new RegExp(`\\s*(?:best,?|regards,?|thanks,?)?\\s*${esc(policy.messaging.senderName)}\\s*$`, 'i'), '');
  const body = `${unsigned}\n\n--\n${policy.messaging.senderName}\n${policy.messaging.postalAddress}\n${policy.messaging.optOutText}`;

  let reviewed;
  try {
    reviewed = await runReviewSkill({ call: reviewCall, subject: drafted.draft.subject, body, facts: citedFacts, senderStatements: [`The sender is ${policy.messaging.senderName}.`, `The sender's product, in the sender's own words: ${policy.messaging.productPitch}`, `The sender's postal address is ${policy.messaging.postalAddress}.`] });
  } catch (error) {
    if (error instanceof ModelCallRefused) return reject(dataDir, campaignId, contactRef, 'review-model', [error.message]);
    throw error;
  }
  if (!reviewed.ok) return reject(dataDir, campaignId, contactRef, 'review-invalid', reviewed.errors);
  if (reviewed.review.verdict !== 'pass') {
    // Returned to the operator's terminal only; never written to the event chain.
    const shown = { draft: { subject: safeText(drafted.draft.subject, 200), body: safeText(body, 2000) }, review: { verdict: reviewed.review.verdict, findings: reviewed.review.findings.map((f) => ({ severity: f.severity, text: safeText(f.text) })), suggestedEdits: reviewed.review.suggestedEdits.map((e) => safeText(e)) } };
    return reject(dataDir, campaignId, contactRef, 'review-blocked', [`reviewer verdict: ${reviewed.review.verdict}`], shown);
  }

  const policyDigest = campaignPolicyDigest(policy);
  const ctaHost = new URL(ctaUrl).host;
  const record = { campaignId, contactRef, to: contact.email, subject: drafted.draft.subject, body, ctaHost, policyDigest, policyVersion: policy.policyVersion, citedEvidenceIds: drafted.draft.citedEvidenceIds, createdAt: now.toISOString() };
  const payloadDigest = saveDraft(dataDir, { ...record, review: reviewed.review });

  const { proposal } = createProposal(dataDir, {
    type: GROWTH_SEND_TYPE,
    payload: {
      campaignId, contactRef, payloadDigest, subject: record.subject, policyDigest, policyVersion: policy.policyVersion, ctaHost,
      review: { verdict: 'pass', reviewerProvider: reviewer.providerId, findings: reviewed.review.findings },
      drafterProvider: drafter.providerId, skills: { draft: DRAFT_SKILL.version, review: REVIEW_SKILL.version },
      limits: { dailySendLimit: policy.dailySendLimit, totalSendLimit: policy.totalSendLimit }
    },
    proposedBy: { role: 'growth.draft', provider: drafter.providerId, model: 'n/a' },
    correlationId: corr(campaignId), instanceConfig
  });
  appendEvent(dataDir, { type: 'growth.draft.created', source: 'growth.drafting', subject: { type: 'contact', id: contactRef }, payload: { campaignId, contactRef, payloadDigest, proposalId: proposal.id }, correlationId: corr(campaignId) });
  return { created: true, proposal, payloadDigest };
}

// The check Phase 4 runs IMMEDIATELY before transport. Throws unless the approved proposal still describes exactly
// the stored message, the policy is unchanged, the campaign is active, and the contact is still eligible/unsuppressed.
export function assertSendableDraft({ dataDir, instanceConfig, proposal, now = new Date() }) {
  assertProposalAuthorized(proposal, GROWTH_SEND_TYPE);
  const p = proposal.payload;
  const draft = loadDraft(dataDir, p.payloadDigest); // throws if altered after approval
  const gate = checkCampaignActive(dataDir, instanceConfig, p.campaignId);
  if (gate.granted !== true) throw new Error(`Send refused: ${gate.reason}`);
  const currentDigest = campaignPolicyDigest(gate.policy);
  if (p.policyDigest !== currentDigest || draft.policyDigest !== currentDigest) throw new Error('Send refused: campaign policy changed since this message was approved');
  if (draft.campaignId !== p.campaignId || draft.contactRef !== p.contactRef || draft.subject !== p.subject || draft.ctaHost !== p.ctaHost) throw new Error('Send refused: stored message does not match the approved proposal');
  if (computePayloadDigest(draft) !== p.payloadDigest) throw new Error('Send refused: payload digest mismatch');
  if (latestDecision(dataDir, p.campaignId, p.contactRef) !== 'pursue') throw new Error('Send refused: prospect is no longer marked "pursue"');
  const eligibility = assessContact(dataDir, instanceConfig, p.campaignId, p.contactRef, now);
  if (!eligibility.eligible) throw new Error(`Send refused: contact no longer eligible (${eligibility.blockers.map((b) => b.code).join(', ')})`);
  return { draft };
}

// Plain-text preview of EXACTLY what would be sent, for the human approver (CLI/UI). Control characters are made
// visible so a crafted body cannot hide content or manipulate the terminal. Re-verifies the digest on load.
export function renderPreview({ dataDir, proposal }) {
  const p = proposal.payload;
  const draft = loadDraft(dataDir, p.payloadDigest);
  const vis = (t) => String(t).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
  return [
    `PREVIEW - exact message bound to digest ${p.payloadDigest.slice(0, 16)}...  (nothing has been sent)`,
    `To:      ${vis(draft.to)}`,
    `Subject: ${vis(draft.subject)}`,
    `Link host: ${p.ctaHost}   Policy v${p.policyVersion}   Limits: ${p.limits.dailySendLimit}/day, ${p.limits.totalSendLimit} total`,
    '---', vis(draft.body), '---',
    `Independent review (${p.review.reviewerProvider}): ${p.review.verdict}`,
    ...p.review.findings.map((f) => `  [${f.severity}] ${f.text}`),
    'A passing review is advisory. Approve only if you have read the text above.'
  ].join('\n');
}
