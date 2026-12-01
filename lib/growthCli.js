import os from 'node:os';
import { getCampaignLedger, pauseCampaign, resumeCampaign, releaseReservation, resolveUnknownSpend, foldSpend } from './growth/ledger.js';
import { listCampaignPolicies, findCampaignPolicy } from './growth/campaignPolicy.js';
import { buildProvider } from './growth/adapters/index.js';
import { resolveProviderEnv } from './growth/adapters/keyFile.js';
import { discoverContacts } from './growth/discovery.js';
import { attachResearchEvidence } from './growth/evidenceAttach.js';
import { buildModelCaller } from './growth/modelProviders.js';
import { createDraftProposal } from './growth/drafting.js';
import { exportMessage } from './growth/exportMessage.js';
import { recordManualSend } from './growth/manualSend.js';
import { runProviderOperation } from './growth/providers.js';
import { proposeCampaignActivation } from './growth/activation.js';
import { readAllEventRecords, queryEvents } from './events/store.js';
import fs from 'node:fs';
import { candidatesFromCsv } from './growth/csvSource.js';
import { ingestCandidates, getQueue } from './growth/intake.js';
import { suppressEmail, suppressDomain } from './growth/suppression.js';
import { deleteContact } from './growth/contactStore.js';
import { getProposal } from './proposals/store.js';
import { renderPreview } from './growth/drafting.js';
import { recordAttributionEvents } from './growth/attribution.js';
import { buildCampaignReport, formatReportText, publishBriefExport } from './growth/report.js';
import { runDryRun } from './growth/dryRun.js';
import { evaluateExperimentGate, recordExperimentReview, buildAudit } from './growth/gate.js';
import { applyFitFacts, rankProspects, decideProspect } from './growth/qualification.js';

const usd = (micro) => `$${(micro / 1_000_000).toFixed(6)}`;

function actorFrom(flags) {
  return flags.by ?? process.env.E3D_CORP_USER ?? process.env.USER ?? os.userInfo().username ?? 'cli';
}

function requireString(flags, key) {
  if (typeof flags[key] !== 'string' || flags[key].trim() === '') throw new Error(`Missing required --${key}`);
  return flags[key].trim();
}

function formatLedger(l) {
  return [
    `${l.campaignId}  mode=${l.mode ?? 'n/a'}  activated=${l.activated}${l.activated && !l.policyCurrent ? ' (STALE: policy changed since approval)' : ''}  paused=${l.paused}${l.pauseReason ? ` (${l.pauseReason})` : ''}`,
    `  approved cap ${usd(l.approvedCapMicrousd)}  committed ${usd(l.committedMicrousd)}  reserved ${usd(l.reservedMicrousd)}  remaining ${usd(l.remainingMicrousd)}  unknown charges ${l.unknownCharges}`
  ].join('\n');
}

// `growth <status|propose-activation|pause|resume|release|resolve>`. Every path goes through lib/growth; the CLI adds
// no authority of its own (activation still needs `proposals approve` then `proposals confirm`).
export async function growthCommand(subcommand, args, { parseFlags, loadInstance, out = process.stdout, err = process.stderr, fetch: fetchImpl, env = process.env } = {}) {
  const positional = args[0] && !args[0].startsWith('--') ? args[0] : null;
  const flags = parseFlags(positional ? args.slice(1) : args);
  const say0 = (text) => out.write(`${text}\n`);
  if (subcommand === 'dry-run') {
    const r = await runDryRun();
    for (const k of r.checks) say0(`${k.pass ? 'PASS' : 'FAIL'}  ${k.name}${k.detail ? ` (${k.detail})` : ''}`);
    say0(r.ok ? 'Dry run OK: SIMULATION only - synthetic data, throwaway directory, $0 spent, nothing left this machine.' : 'Dry run FAILED.');
    return r.ok ? 0 : 2;
  }
  if (!flags.instance) { err.write('Missing required --instance <name>\n'); return 1; }
  const { config, dataDir } = loadInstance(flags.instance);
  const say = (text) => out.write(`${text}\n`);

  try {
    switch (subcommand) {
      case 'status': {
        const policies = listCampaignPolicies(config);
        if (config.acquisition?.enabled !== true) say('Acquisition is DISABLED for this instance (acquisition.enabled is not true). No paid or external action can run.');
        if (policies.length === 0) say('No campaigns configured.');
        for (const p of policies) say(formatLedger(getCampaignLedger(dataDir, config, p.campaignId)));
        return 0;
      }
      case 'propose-activation': {
        if (!positional) { err.write('Usage: growth propose-activation <campaignId> --instance <name>\n'); return 1; }
        const r = proposeCampaignActivation(dataDir, config, positional);
        say(r.alreadyProposed
          ? `Already proposed: ${r.proposal.id}`
          : `Created pending proposal ${r.proposal.id} (growth-campaign-activation, level ${r.proposal.authorityLevel}). Review: proposals show ${r.proposal.id}; then approve and confirm.`);
        return 0;
      }
      case 'pause': {
        if (!positional) { err.write('Usage: growth pause <campaignId> --reason <text> --instance <name>\n'); return 1; }
        pauseCampaign(dataDir, { campaignId: positional, reason: requireString(flags, 'reason'), actor: actorFrom(flags) });
        say(`Campaign ${positional} paused.`);
        return 0;
      }
      case 'resume': {
        if (!positional) { err.write('Usage: growth resume <campaignId> --reason <text> --instance <name>\n'); return 1; }
        resumeCampaign(dataDir, { campaignId: positional, reason: requireString(flags, 'reason'), actor: actorFrom(flags) });
        say(`Campaign ${positional} resumed.`);
        return 0;
      }
      case 'release': {
        if (!positional) { err.write('Usage: growth release <reservationId> --confirmed-no-charge --reason <text> --evidence <ref> --instance <name>\n'); return 1; }
        const r = releaseReservation(dataDir, { reservationId: positional, confirmedNoCharge: flags['confirmed-no-charge'] === true, confirmedBy: actorFrom(flags), reason: requireString(flags, 'reason'), evidence: requireString(flags, 'evidence') });
        say(`Reservation ${positional} ${r.state}.`);
        return 0;
      }
      case 'resolve': {
        if (!positional) { err.write('Usage: growth resolve <reservationId> --actual-microusd <n> --reason <text> --evidence <ref> --instance <name>\n'); return 1; }
        const actual = Number(requireString(flags, 'actual-microusd'));
        resolveUnknownSpend(dataDir, { reservationId: positional, actualMicrousd: actual, resolvedBy: actorFrom(flags), reason: requireString(flags, 'reason'), evidence: requireString(flags, 'evidence') });
        say(`Reservation ${positional} resolved at ${usd(actual)}.`);
        return 0;
      }
      case 'reservations': {
        for (const r of foldSpend(readAllEventRecords(dataDir), positional ? { campaignId: positional } : {}).reservations) {
          say(`${r.reservationId}  ${r.campaignId}  ${r.providerId}  ${r.operation}  max ${usd(r.maxMicrousd)}  ${r.state}${r.state === 'settled' ? ` actual ${usd(r.actualMicrousd)}` : ''}`);
        }
        return 0;
      }
      case 'import-csv': {
        if (!positional) { err.write('Usage: growth import-csv <file> --campaign <id> --instance <name>\n'); return 1; }
        const { candidates, rejected } = candidatesFromCsv(fs.readFileSync(positional, 'utf8'));
        const results = ingestCandidates(dataDir, config, requireString(flags, 'campaign'), candidates);
        const eligible = results.filter((r) => r.eligible).length;
        say(`Imported ${results.length} row(s): ${eligible} eligible, ${results.length - eligible} blocked, ${rejected.length} unparseable. (No email is sent; nothing is paid.)`);
        for (const r of rejected) say(`  line ${r.line}: ${r.reason}`);
        for (const r of results.filter((x) => !x.eligible)) say(`  ${r.contactRef ?? '-'}  blocked: ${(r.blockers ?? [r.reason]).join(', ')}`);
        return 0;
      }
      case 'discover': {
        // growth discover <domains-file> --campaign <id> --finder hunter|apollo [--verifier hunter] [--jurisdiction US] [--max 25]
        // SPENDS provider credits (within the approved cap) once the campaign is activated. Sends nothing.
        if (!positional) { err.write('Usage: growth discover <domains-file> --campaign <id> --finder hunter|apollo [--verifier hunter] [--jurisdiction US] [--max N] --instance <name>\n'); return 1; }
        const campaignId = requireString(flags, 'campaign');
        const policy = findCampaignPolicy(config, campaignId);
        if (!policy) throw new Error(`Campaign "${campaignId}" is not configured`);
        const providerEnv = resolveProviderEnv(dataDir, env);
        const finder = buildProvider(requireString(flags, 'finder'), policy, { env: providerEnv, fetch: fetchImpl });
        const verifier = typeof flags.verifier === 'string' && flags.verifier !== 'none' ? buildProvider(flags.verifier, policy, { env: providerEnv, fetch: fetchImpl }) : null;
        const domains = fs.readFileSync(positional, 'utf8').split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
        const maxDomains = flags.max === undefined ? 25 : Number(flags.max);
        if (flags.attempt !== undefined && (!Number.isSafeInteger(Number(flags.attempt)) || Number(flags.attempt) < 1)) throw new Error('--attempt must be a positive integer (a new attempt number allows a deliberate re-search; it can spend credits again)');
        if (!Number.isSafeInteger(maxDomains) || maxDomains < 1) throw new Error('--max must be a positive integer');
        const r = await discoverContacts({ dataDir, instanceConfig: config, campaignId, finder, verifier, domains, jurisdiction: typeof flags.jurisdiction === 'string' ? flags.jurisdiction : null, maxDomains, attempt: flags.attempt === undefined ? 1 : Number(flags.attempt), refresh: flags.refresh === true });
        const tally = {};
        for (const x of r.results) tally[x.status] = (tally[x.status] ?? 0) + 1;
        say(`Discovery: ${r.results.length} domain(s), ${r.eligible} eligible. ${Object.entries(tally).map(([k, v]) => `${k}=${v}`).join(' ')}`);
        for (const x of r.results.filter((y) => y.blockers?.length)) say(`  ${x.contactRef}  ${x.domain}  blocked: ${x.blockers.join(', ')}`);
        if (r.stopped) say(`STOPPED: ${r.stopped.reason}${r.stopped.code ? ` (${r.stopped.code})` : ''}${r.stopped.ambiguous ? ' - charge may have occurred; see "growth reservations" and resolve before continuing' : ''}`);
        return r.stopped ? 2 : 0;
      }
      case 'discover-companies': {
        // growth discover-companies --campaign <id> --provider apollo [--keyword k]... [--employees 11,50] [--location "United States"] [--page 1]
        // Prints one domain per line (pipe to a file, review it, then run `growth discover`). 1 credit per page.
        const campaignId = requireString(flags, 'campaign');
        const policy = findCampaignPolicy(config, campaignId);
        if (!policy) throw new Error(`Campaign "${campaignId}" is not configured`);
        const provider = buildProvider(requireString(flags, 'provider'), policy, { env: resolveProviderEnv(dataDir, env), fetch: fetchImpl });
        const list = (v) => (v === undefined ? [] : [].concat(v).map(String));
        const page = Number(flags.page ?? 1);
        const run = await runProviderOperation({
          dataDir, instanceConfig: config, provider, campaignId, operation: 'discoverCompanies',
          args: { keywordTags: list(flags.keyword), employeeRanges: list(flags.employees), locations: list(flags.location), page },
          intentRef: `companies:${JSON.stringify([list(flags.keyword), list(flags.employees), list(flags.location), page])}`
        });
        if (!run.ok) { err.write(`Not run: ${run.refused ? `${run.refused.code}: ${run.refused.reason}` : `provider failed${run.ambiguous ? ' (charge may have occurred)' : ''}`}\n`); return 2; }
        for (const c of run.value) say(`${c.companyDomain}  # ${c.companyName ?? ''}`);
        err.write(`${run.value.length} compan${run.value.length === 1 ? 'y' : 'ies'} (page ${page}). Review the list, then: growth discover <file> --campaign ${campaignId} --finder <provider>\n`);
        return 0;
      }
      case 'candidates': {
        const id = positional ?? requireString(flags, 'campaign');
        const q = getQueue(dataDir, id);
        say(`${q.length} eligible candidate(s) in campaign ${id}`);
        for (const a of q) say(`  ${a.contactRef}  ${a.companyDomain}`);
        return 0;
      }
      case 'suppress': {
        const reason = flags.reason ?? 'manual';
        if (typeof flags.email === 'string') suppressEmail(dataDir, flags.email, reason, actorFrom(flags));
        else if (typeof flags.domain === 'string') suppressDomain(dataDir, flags.domain, reason, actorFrom(flags));
        else { err.write('Usage: growth suppress (--email <addr> | --domain <d>) [--reason opt-out|hard-bounce|complaint|manual|do-not-contact] --instance <name>\n'); return 1; }
        say('Suppressed across all campaigns.');
        return 0;
      }
      case 'delete-contact': {
        if (!positional) { err.write('Usage: growth delete-contact <contactRef> --reason <text> --instance <name>\n'); return 1; }
        const r = deleteContact(dataDir, positional, { reason: requireString(flags, 'reason'), actor: actorFrom(flags) });
        say(r.deleted ? 'Contact payload deleted (hash-chain keeps only the opaque ref).' : 'No payload found; deletion marker recorded.');
        return 0;
      }
      case 'draft': {
        // growth draft <contactRef> --campaign <id> --drafter anthropic --reviewer openai [--attempt N]
        // Calls the two model providers (metered through the ledger), then creates a level-4 send PROPOSAL. Sends nothing.
        if (!positional) { err.write('Usage: growth draft <contactRef> --campaign <id> --drafter anthropic --reviewer openai --instance <name>\n'); return 1; }
        const campaignId = requireString(flags, 'campaign');
        const policy = findCampaignPolicy(config, campaignId);
        if (!policy) throw new Error(`Campaign "${campaignId}" is not configured`);
        const providerEnv = resolveProviderEnv(dataDir, env);
        const drafter = buildModelCaller(requireString(flags, 'drafter'), policy, { env: providerEnv, fetch: fetchImpl });
        const reviewer = buildModelCaller(requireString(flags, 'reviewer'), policy, { env: providerEnv, fetch: fetchImpl });
        const attempt = flags.attempt === undefined ? 1 : Number(flags.attempt);
        if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('--attempt must be a positive integer');
        const r = await createDraftProposal({ dataDir, instanceConfig: config, campaignId, contactRef: positional, drafter, reviewer, attempt });
        if (!r.created) {
          say(`No proposal created. Stage: ${r.stage}. ${r.reasons.join('; ')}`);
          if (r.draft) {
            say(`\n--- Draft that was reviewed (not saved, nothing sent) ---\nSubject: ${r.draft.subject}\n${r.draft.body}`);
            say(`\n--- Reviewer: ${r.review.verdict} ---`);
            for (const f of r.review.findings) say(`  [${f.severity}] ${f.text}`);
            for (const e of r.review.suggestedEdits) say(`  suggested edit: ${e}`);
          }
          return 2;
        }
        say(`Draft proposal ${r.proposal.id} created (drafter ${drafter.providerId}, reviewer ${reviewer.providerId}, review passed). Read it exactly with: growth preview ${r.proposal.id}. Nothing has been sent.`);
        return 0;
      }
      case 'export-message': {
        // growth export-message <proposalId> --instance <name>
        // Writes the approved message body to a private file for you to paste into your mail client. Sends nothing.
        if (!positional) { err.write('Usage: growth export-message <proposalId> --instance <name>\n'); return 1; }
        const r = exportMessage(dataDir, { proposalId: positional });
        say(`To:      ${r.to}\nSubject: ${r.subject}\nBody:    ${r.file}  (paste-ready; private, 0600)`);
        for (const l of r.links) say(`Link:    ${l}`);
        say('Paste the body into a NEW Gmail compose window (do not save it as a draft through a connector: Gmail rewrites links in drafts). Nothing has been sent. After you press Send: growth record-manual-send ' + positional + ' --via gmail');
        return 0;
      }
      case 'record-manual-send': {
        // growth record-manual-send <proposalId> [--via gmail] [--at <ISO time>] [--note <text>] --instance <name>
        // Records a message YOU sent by hand so caps, the report and attribution stay correct. It sends nothing.
        if (!positional) { err.write('Usage: growth record-manual-send <proposalId> [--via gmail|linkedin|x|other] [--at <ISO time>] [--note <text>] --instance <name>\n'); return 1; }
        const r = recordManualSend(dataDir, config, { proposalId: positional, by: actorFrom(flags), channel: typeof flags.via === 'string' ? flags.via : 'gmail', sentAt: typeof flags.at === 'string' ? flags.at : null, note: typeof flags.note === 'string' ? flags.note : null });
        say(`Recorded: contact ${r.contactRef} was sent by hand at ${r.sentAt}. (This command sends nothing.)`);
        for (const w of r.warnings) say(`  WARNING: ${w}`);
        return 0;
      }
      case 'add-evidence': {
        // growth add-evidence <contactRef> --campaign <id> --url <https page on the company's own domain>
        if (!positional) { err.write('Usage: growth add-evidence <contactRef> --campaign <id> --url <https-url> --instance <name>\n'); return 1; }
        const r = attachResearchEvidence(dataDir, config, requireString(flags, 'campaign'), positional, { sourceUrl: requireString(flags, 'url'), attestedBy: actorFrom(flags) });
        say(`${r.added ? 'Added' : 'Already attached'} evidence ${r.evidenceId} (research-only; cite this id in facts).`);
        return 0;
      }
      case 'facts': {
        if (!positional) { err.write('Usage: growth facts <contactRef> --campaign <id> --file <facts.json> --instance <name>\n'); return 1; }
        const r = applyFitFacts(dataDir, config, requireString(flags, 'campaign'), positional, JSON.parse(fs.readFileSync(requireString(flags, 'file'), 'utf8')), { source: { kind: 'operator', id: actorFrom(flags), version: '1' } });
        say(`Score ${r.score}/100 - ${r.qualified ? 'QUALIFIED' : 'not qualified: ' + r.reasons.join('; ')}`);
        return 0;
      }
      case 'rank': {
        const id = positional ?? requireString(flags, 'campaign');
        const rows = rankProspects(dataDir, id);
        say(`${rows.length} qualified prospect(s) in ${id}`);
        for (const r of rows) say(`  ${String(r.score).padStart(6)}  ${r.contactRef}  ${r.companyDomain}  [${r.decision}]`);
        return 0;
      }
      case 'decide': {
        if (!positional) { err.write('Usage: growth decide <contactRef> --campaign <id> --pursue|--no-value --reason <text> --instance <name>\n'); return 1; }
        const decision = flags.pursue === true ? 'pursue' : flags['no-value'] === true ? 'no-value' : null;
        if (!decision) { err.write('Specify --pursue or --no-value\n'); return 1; }
        decideProspect(dataDir, config, requireString(flags, 'campaign'), positional, decision, requireString(flags, 'reason'), actorFrom(flags), 'cli');
        say(`Recorded: ${decision}. (Nothing is sent.)`);
        return 0;
      }
      case 'preview': {
        if (!positional) { err.write('Usage: growth preview <proposalId> --instance <name>\n'); return 1; }
        const proposal = getProposal(dataDir, positional);
        if (!proposal || proposal.type !== 'growth-campaign-send') { err.write('Not a growth-campaign-send proposal\n'); return 1; }
        say(renderPreview({ dataDir, proposal }));
        return 0;
      }
      case 'report': {
        const id = positional ?? requireString(flags, 'campaign');
        const report = buildCampaignReport(dataDir, config, id);
        say(flags.json === true ? JSON.stringify(report, null, 2) : formatReportText(report));
        return 0;
      }
      case 'attribution-import': {
        if (!positional) { err.write('Usage: growth attribution-import <events.json> --instance <name>\n'); return 1; }
        const parsed = JSON.parse(fs.readFileSync(positional, 'utf8'));
        const results = await recordAttributionEvents(dataDir, Array.isArray(parsed) ? parsed : parsed.events);
        const n = (s) => results.filter((r) => r.status === s).length;
        say(`attributed ${n('attributed')}, unattributed ${n('unattributed')}, duplicate ${n('duplicate')}, invalid ${n('invalid')}`);
        return 0;
      }
      case 'export-brief': {
        const id = positional ?? requireString(flags, 'campaign');
        const r = publishBriefExport(dataDir, buildCampaignReport(dataDir, config, id), { sinkDir: typeof flags.sink === 'string' ? flags.sink : null });
        say(r.published ? `Aggregate written to ${r.file}` : `DEGRADED: ${r.reason}\n${JSON.stringify(r.payload, null, 2)}`);
        return 0;
      }
      case 'gate': {
        const id = positional ?? requireString(flags, 'campaign');
        const g = flags.record === true ? recordExperimentReview(dataDir, config, id, { reviewedBy: actorFrom(flags) }).gate : evaluateExperimentGate(dataDir, config, id);
        say(`Experiment gate for ${id}: ${g.verdict.toUpperCase()}\n${g.checks.map((k) => `  ${k.pass ? 'ok  ' : 'MISS'} ${k.name} (now ${k.value})`).join('\n')}\n${g.recommendation}\nCaveats: ${g.caveats.join('; ')}`);
        return 0;
      }
      case 'audit': {
        if (!positional) { err.write('Usage: growth audit <contactRef> --instance <name>\n'); return 1; }
        for (const a of buildAudit(dataDir, positional)) say(`${a.at}  ${a.type.padEnd(34)} ${a.summary}  [#${a.hash}]`);
        return 0;
      }
      default:
        err.write(`Unknown growth subcommand: ${subcommand ?? '(none)'}. Expected status|propose-activation|pause|resume|release|resolve|reservations|import-csv|discover|discover-companies|add-evidence|draft|export-message|record-manual-send|candidates|suppress|delete-contact|facts|rank|decide|preview|report|attribution-import|export-brief|gate|audit|dry-run\n`);
        return 1;
    }
  } catch (error) {
    err.write(`${error.message}\n`);
    return 1;
  }
}
