#!/usr/bin/env node
// Promotes externally researched prospect candidates (inbox JSONL) into
// opportunity.prospect candidates. Off unless research.prospectFinder.enabled is
// true in the instance config. No outreach, no contact data. Not scheduled by
// default: run by hand or add a cron entry deliberately.
//   node ops/reports/promoteProspectCandidates.js --instance futco [--dry-run]

import path from 'node:path';
import { loadInstance } from '../../lib/config.js';
import { createResearchAdapter } from '../../lib/research/adapter.js';
import { runOpportunityEngine } from '../../lib/opportunities/engine.js';
import { collectProspectCandidates, recordProspectSignal } from '../../lib/event-sources/prospectFinder.js';

async function main() {
  const instanceName = process.argv.includes('--instance') ? process.argv[process.argv.indexOf('--instance') + 1] : 'futco';
  const dryRun = process.argv.includes('--dry-run');
  const { config, dataDir } = loadInstance(instanceName);
  const finder = config.research?.prospectFinder;
  if (!finder || finder.enabled !== true) {
    process.stdout.write('Prospect finder is not enabled (research.prospectFinder.enabled).\n');
    return;
  }
  const inboxPath = path.resolve(dataDir, finder.inboxPath ?? 'prospect-inbox.jsonl');
  const { fresh, invalid } = collectProspectCandidates(dataDir, inboxPath, { max: finder.maxPerRun ?? 20 });
  for (const bad of invalid) process.stderr.write(`inbox line ${bad.line} rejected: ${bad.errors.join('; ')}\n`);
  if (fresh.length === 0) {
    process.stdout.write('No new prospect candidates to promote.\n');
    return;
  }
  if (dryRun) {
    for (const candidate of fresh) process.stdout.write(`[dry-run] would promote ${candidate.id} (${candidate.company})\n`);
    return;
  }
  const researchAdapter = createResearchAdapter(config, { dataDir });
  for (const candidate of fresh) {
    const { signalEvent } = recordProspectSignal(dataDir, candidate);
    process.stdout.write(`prospect.candidate.detected ${signalEvent.id} (${candidate.id})\n`);
    try {
      const { opportunities } = await runOpportunityEngine({
        instanceConfig: config,
        dataDir,
        triggerEvent: signalEvent,
        researchAdapter,
        researchQuery: candidate.company
      });
      for (const opportunity of opportunities) {
        process.stdout.write(`  -> opportunity ${opportunity.id} "${opportunity.title}" (score=${opportunity.score.value})\n`);
      }
    } catch (error) {
      process.stderr.write(`  opportunity.prospect failed for ${candidate.id}: ${error.message}\n`);
    }
  }
}

main().catch((error) => {
  process.stderr.write(`Prospect promotion failed: ${error.message}\n`);
  process.exitCode = 1;
});
