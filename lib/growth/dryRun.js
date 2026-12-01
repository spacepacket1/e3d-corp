// CORP-GROWTH-06: self-contained SIMULATION of the whole pipeline on synthetic prospects, in a throwaway directory.
// It never reads or writes an instance, never touches the network, spends $0 and "sends" only into a local sandbox
// file. It exists so an operator can see every guard work before approving anything real. The operator steps
// (approve/confirm) are played by the harness and are labelled SIMULATED.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendEvent } from '../events/store.js';
import { registerActionExecutor } from '../actions/registry.js';
import { decideProposal, confirmAndExecute } from '../decisions/decide.js';
import { candidatesFromCsv } from './csvSource.js';
import { ingestCandidates } from './intake.js';
import { getContact } from './contactStore.js';
import { evidenceIdOf } from './fitScoring.js';
import { applyFitFacts, decideProspect } from './qualification.js';
import { createDraftProposal } from './drafting.js';
import { executeCampaignSend, mockOutboxPath } from './send.js';
import { suppressDomain } from './suppression.js';
import { buildCampaignReport } from './report.js';
import { getCampaignLedger } from './ledger.js';
import { validateAcquisitionConfig } from './campaignPolicy.js';

const NOW = new Date(); // real clock: the send executor uses it too, so freshness checks must agree
const FULL = { documentedAiCodingUse: 'documented', multiModelUse: 'documented', agenticSoftware: 'documented', teamFit: 12, reviewNeed: 'documented', expansionSignal: 'documented' };

function policy() {
  return {
    campaignId: 'dry-run', productId: 'example-product', enabled: true, mode: 'dry-run', policyVersion: 1, currency: 'USD', icp: { note: 'synthetic' },
    allowedSources: ['operator-csv'], allowedJurisdictions: ['US'], lifetimeBudgetMicrousd: 0, dailySendLimit: 10, totalSendLimit: 50, maxContacts: 50,
    allowedProviders: ['drafter-model', 'reviewer-model', 'transport:mock'].map((providerId, i) => ({ providerId, accountId: `acct-${i}`, billing: 'free' })),
    stopThresholds: { hardBounces: 2, complaints: 1, unsubscribeFailures: 1, authFailures: 1 },
    messaging: { senderName: 'Example Sender', ctaBaseUrl: 'https://product.example/start', productPitch: 'independent AI review of agent-written code', postalAddress: '1 Example Street, Example City, EX 00000, US', optOutText: 'To stop hearing from us, reply "unsubscribe".', fromEmail: 'outreach@sender.example', replyTo: 'replies@sender.example' }
  };
}

const GOOD_DRAFT = (evidenceId) => JSON.stringify({ subject: 'A second pair of eyes on agent-written code', body: 'Hello, I noticed your team writes about using AI coding agents. We built a service where several independent models review the same change and record where they disagree. If useful, you can try it free at {{CTA}} and judge for yourself.', citedEvidenceIds: [evidenceId] });
const PASS = JSON.stringify({ verdict: 'pass', findings: [{ severity: 'info', text: 'Claims match the supplied facts.' }], suggestedEdits: [] });
const model = (text) => async () => ({ text });

export async function runDryRun({ keep = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e3d-growth-dryrun-'));
  const p = policy();
  const cfg = { name: 'dry-run', dataDir, acquisition: { enabled: true, transport: { provider: 'mock' }, campaigns: [p] } };
  const checks = []; const check = (name, pass, detail = '') => checks.push({ name, pass: Boolean(pass), detail });
  registerActionExecutor('growth-campaign-send', executeCampaignSend);
  check('synthetic config validates', validateAcquisitionConfig(cfg.acquisition).valid);

  const good = Array.from({ length: 11 }, (_, i) => `good${i + 1}.example`);
  const stamp = NOW.toISOString();
  const row = (d, o = {}) => `Co ${d},${d},${o.email ?? `cto@${d}`},Pat Example,CTO,https://${d}/about,${o.j ?? 'US'},${o.v ?? 'valid'},${o.at ?? stamp},${o.perm ?? 'yes'}`;
  const bad = [row('unverified.example', { v: 'unknown' }), row('personal.example', { email: 'someone@gmail.com' }), row('abroad.example', { j: 'DE' }), row('research.example', { perm: 'no' }), row('suppressed.example')];
  const csv = `company,domain,email,name,title,source_url,jurisdiction,verification_status,verified_at,permitted\n${[...good.map((d) => row(d)), ...bad, row('good1.example', { email: 'lee@good1.example' })].join('\n')}`;
  suppressDomain(dataDir, 'suppressed.example', 'do-not-contact', 'dry-run');

  const results = ingestCandidates(dataDir, cfg, 'dry-run', candidatesFromCsv(csv, { importedAt: NOW }).candidates, { now: NOW });
  const eligible = results.filter((r) => r.eligible);
  check('only valid, permitted, verified, unsuppressed business contacts are eligible', eligible.length === 11, `${eligible.length} eligible of ${results.length}`);
  check('second contact at an existing company is blocked (one per company)', results.at(-1).blockers?.includes('company-already-has-contact'));
  check('personal, unverified, foreign, research-only and suppressed rows are blocked', bad.every((_, i) => results[11 + i].eligible === false));

  const sent = []; const refused = [];
  for (const r of eligible) {
    const eid = evidenceIdOf(getContact(dataDir, r.contactRef).evidence[0]);
    const facts = Object.entries(FULL).map(([dimension, v]) => (dimension === 'teamFit' ? { dimension, teamSize: v, evidenceId: eid, excerpt: 'team page lists headcount' } : { dimension, level: v, evidenceId: eid, excerpt: `public statement about ${dimension}` }));
    applyFitFacts(dataDir, cfg, 'dry-run', r.contactRef, facts, { now: NOW });
    decideProspect(dataDir, cfg, 'dry-run', r.contactRef, 'pursue', 'SIMULATED operator decision', 'dry-run-harness');
    const draft = await createDraftProposal({ dataDir, instanceConfig: cfg, campaignId: 'dry-run', contactRef: r.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: model(GOOD_DRAFT(eid)) }, reviewer: { providerId: 'reviewer-model', call: model(PASS) } });
    if (!draft.created) { refused.push(`draft: ${draft.stage}`); continue; }
    await decideProposal(dataDir, draft.proposal.id, 'approved', 'SIMULATED approval after preview', 'dry-run-harness', 'cli', cfg);
    try {
      const out = await confirmAndExecute(dataDir, draft.proposal.id, 'dry-run-harness', 'cli', cfg);
      sent.push(out.executionResult);
    } catch (error) { refused.push(error.message); }
  }

  const outbox = fs.existsSync(mockOutboxPath(dataDir)) ? fs.readFileSync(mockOutboxPath(dataDir), 'utf8').trim().split('\n').filter(Boolean) : [];
  const ledger = getCampaignLedger(dataDir, cfg, 'dry-run');
  check('daily cap of 10 enforced: 10 accepted, the 11th refused', sent.filter((s) => s.accepted).length === 10 && refused.some((m) => /daily send limit reached/.test(m)), `${sent.length} sent, ${refused.length} refused`);
  check('sandbox sink holds exactly the accepted messages (nothing left the machine)', outbox.length === 10);
  check('at least one message reached the sandbox', outbox.length > 0);
  check('every message carries postal address, opt-out line and an opaque attribution link', outbox.every((l) => { const m = JSON.parse(l); return m.body.includes(p.messaging.postalAddress) && m.body.includes('unsubscribe') && /\?c=a[0-9a-f]{20}/.test(m.body); }));
  check('zero paid actions: nothing committed, nothing reserved', ledger.committedMicrousd === 0 && ledger.reservedMicrousd === 0);
  const log = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8');
  check('no recipient address or name appears in the hash-chained event log', !/cto@|lee@|someone@|Pat Example/.test(log));

  const report = buildCampaignReport(dataDir, cfg, 'dry-run');
  const ok = checks.every((c) => c.pass);
  if (!keep) fs.rmSync(dataDir, { recursive: true, force: true });
  return { ok, checks, report, dataDir: keep ? dataDir : null };
}
