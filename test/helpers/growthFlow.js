// Shared synthetic flow for growth tests: a campaign with messaging identity, one qualified + pursued prospect.
import { appendEvent } from '../../lib/events/store.js';
import { CAMPAIGN_EVENT } from '../../lib/growth/ledger.js';
import { campaignPolicyDigest } from '../../lib/growth/campaignPolicy.js';
import { candidatesFromCsv } from '../../lib/growth/csvSource.js';
import { ingestCandidates } from '../../lib/growth/intake.js';
import { getContact } from '../../lib/growth/contactStore.js';
import { evidenceIdOf } from '../../lib/growth/fitScoring.js';
import { applyFitFacts, decideProspect } from '../../lib/growth/qualification.js';
import { NOW, USD, tmpDir, policy, config } from './growthFixtures.js';

export const messaging = {
  senderName: 'Example Sender, Example Co', ctaBaseUrl: 'https://product.example/start', productPitch: 'independent AI review of agent-written code',
  fromEmail: 'outreach@sender.example', replyTo: 'replies@sender.example',
  postalAddress: '1 Example Street, Example City, EX 00000, US', optOutText: 'To stop hearing from us, reply "unsubscribe".'
};

export function campaignPolicy(overrides = {}) {
  return policy({
    allowedSources: ['operator-csv'], messaging, lifetimeBudgetMicrousd: 5 * USD,
    allowedProviders: [
      { providerId: 'drafter-model', accountId: 'acct-d', billing: 'free' },
      { providerId: 'reviewer-model', accountId: 'acct-r', billing: 'free' },
      { providerId: 'transport:mock', accountId: 'acct-t', billing: 'free' },
      { providerId: 'paid-model', accountId: 'acct-p', billing: 'per-call-max', accountCapMicrousd: 5 * USD, maxCallMicrousd: USD / 2 }
    ],
    ...overrides
  });
}

export function activate(dataDir, p) {
  appendEvent(dataDir, { type: CAMPAIGN_EVENT.ACTIVATED, source: 't', subject: { type: 'campaign', id: p.campaignId }, payload: { campaignId: p.campaignId, proposalId: 'p', policyDigest: campaignPolicyDigest(p), policyVersion: 1, lifetimeBudgetMicrousd: p.lifetimeBudgetMicrousd, mode: 'live', confirmedBy: 't' }, correlationId: `campaign:${p.campaignId}` });
}

export const FULL_FACTS = { documentedAiCodingUse: 'documented', multiModelUse: 'documented', agenticSoftware: 'documented', teamFit: 12, reviewNeed: 'documented', expansionSignal: 'documented' };

export function pursuedProspect({ policyOverrides = {}, injection = null, transport = { provider: 'mock' } } = {}) {
  const dataDir = tmpDir();
  const p = campaignPolicy(policyOverrides);
  const cfg = config([p]);
  if (transport) cfg.acquisition.transport = transport;
  activate(dataDir, p);
  return { dataDir, cfg, policy: p, ...addPursued({ dataDir, cfg, domain: 'acme.example', injection }) };
}

export function addPursued({ dataDir, cfg, domain, injection = null }) {
  const csv = `company,domain,email,name,title,source_url,jurisdiction,verification_status,verified_at,permitted\nCo ${domain},${domain},cto@${domain},Pat Example,CTO,https://${domain}/blog,US,valid,${NOW.toISOString()},yes`;
  const [r] = ingestCandidates(dataDir, cfg, 'camp-a', candidatesFromCsv(csv, { importedAt: NOW }).candidates, { now: NOW });
  const eid = evidenceIdOf(getContact(dataDir, r.contactRef).evidence[0]);
  const facts = Object.entries(FULL_FACTS).map(([dimension, v]) => (dimension === 'teamFit'
    ? { dimension, teamSize: v, evidenceId: eid, excerpt: 'we are a team of twelve' }
    : { dimension, level: v, evidenceId: eid, excerpt: injection ?? `our blog describes ${dimension}` }));
  applyFitFacts(dataDir, cfg, 'camp-a', r.contactRef, facts, { now: NOW });
  decideProspect(dataDir, cfg, 'camp-a', r.contactRef, 'pursue', 'fits ICP', 'chris');
  return { contactRef: r.contactRef, evidenceId: eid };
}

// A scripted model: `respond(systemPrompt, userPrompt)` returns the text. Records calls (so tests can assert on prompts).
export function scriptedModel(respond) {
  const calls = [];
  const call = async ({ systemPrompt, userPrompt }) => { calls.push({ systemPrompt, userPrompt }); return { text: typeof respond === 'function' ? respond(systemPrompt, userPrompt) : respond }; };
  call.calls = calls;
  return call;
}

export const goodDraft = (evidenceId) => JSON.stringify({
  subject: 'A second pair of eyes on agent-written code',
  body: 'Hello, I noticed your team writes about using AI coding agents. We built a service where several independent models review the same change and record where they disagree. If useful, you can try it free at {{CTA}} and judge for yourself.',
  citedEvidenceIds: [evidenceId]
});
export const passReview = JSON.stringify({ verdict: 'pass', findings: [{ severity: 'info', text: 'Claims match the supplied facts.' }], suggestedEdits: [] });
