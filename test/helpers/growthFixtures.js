// Synthetic campaign fixtures for CORP-GROWTH tests. No real company, contact or provider data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NOW = new Date('2026-12-01T12:00:00.000Z');
export const USD = 1_000_000;

export const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'e3d-corp-growth-'));

export function policy(overrides = {}) {
  return {
    campaignId: 'camp-a',
    productId: 'example-product',
    enabled: true,
    mode: 'live',
    policyVersion: 1,
    currency: 'USD',
    icp: { note: 'synthetic' },
    allowedSources: ['operator-csv'],
    allowedJurisdictions: ['US'],
    lifetimeBudgetMicrousd: 50 * USD,
    dailySendLimit: 10,
    totalSendLimit: 50,
    maxContacts: 50,
    allowedProviders: [
      { providerId: 'mock-enrich', accountId: 'acct-1', billing: 'per-call-max', accountCapMicrousd: 50 * USD, maxCallMicrousd: 1 * USD },
      { providerId: 'mock-free', accountId: 'acct-free', billing: 'free' }
    ],
    stopThresholds: { hardBounces: 2, complaints: 1, unsubscribeFailures: 1, authFailures: 1 },
    ...overrides
  };
}

export const config = (campaigns = [policy()], extra = {}) => ({ name: 'test', dataDir: 'x', acquisition: { enabled: true, campaigns }, ...extra });

export const quote = (now = NOW) => ({ asOf: now.toISOString(), ttlSeconds: 300 });

export const req = (overrides = {}) => ({
  campaignId: 'camp-a',
  providerId: 'mock-enrich',
  operation: 'find-contact',
  maxMicrousd: 1 * USD,
  idempotencyKey: `k-${Math.random().toString(36).slice(2)}`,
  priceQuote: quote(),
  ...overrides
});
