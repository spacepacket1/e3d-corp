// Child-process worker: each invocation tries to reserve spend against a shared dataDir and prints the outcome.
// Argv: dataDir, configJson, count, maxMicrousd, workerId
import { reserveSpend } from '../lib/growth/ledger.js';

const [dataDir, configJson, count, maxMicrousd, workerId] = process.argv.slice(2);
const instanceConfig = JSON.parse(configJson);
const out = [];
for (let i = 0; i < Number(count); i += 1) {
  const r = await reserveSpend(dataDir, instanceConfig, {
    campaignId: instanceConfig.acquisition.campaigns[0].campaignId,
    providerId: 'mock-enrich',
    operation: 'find-contact',
    maxMicrousd: Number(maxMicrousd),
    idempotencyKey: `w${workerId}-${i}`,
    priceQuote: { asOf: new Date().toISOString(), ttlSeconds: 300 }
  });
  out.push(r.granted ? 'granted' : r.code);
}
process.stdout.write(JSON.stringify(out));
