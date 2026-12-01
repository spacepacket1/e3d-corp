// CORP-GROWTH-07: builds a data provider from the campaign policy. Secrets come from the environment only (never from
// config, never logged). A provider that the policy does not declare (with its cap) cannot be constructed here, and the
// ledger independently refuses any provider that is not in allowedProviders.
import { createHunterProvider } from './hunter.js';
import { createApolloProvider } from './apollo.js';

export const ADAPTERS = Object.freeze({
  hunter: { envVar: 'HUNTER_API_KEY', create: createHunterProvider },
  apollo: { envVar: 'APOLLO_API_KEY', create: createApolloProvider }
});

export function buildProvider(name, policy, { env = process.env, fetch: fetchImpl, now } = {}) {
  const adapter = ADAPTERS[name];
  if (!adapter) throw new Error(`Unknown provider "${name}". Supported: ${Object.keys(ADAPTERS).join(', ')}`);
  const entry = (policy.allowedProviders ?? []).find((p) => p.providerId === name);
  if (!entry) throw new Error(`Provider "${name}" is not in campaign ${policy.campaignId}'s allowedProviders (declare it with a cap and creditValueMicrousd, then re-approve)`);
  if (entry.billing === 'free') throw new Error(`Provider "${name}" must be declared prepaid/per-call-max with a provider-side cap`);
  if (!Number.isSafeInteger(entry.creditValueMicrousd)) throw new Error(`Provider "${name}" needs creditValueMicrousd in the policy`);
  const apiKey = env[adapter.envVar];
  if (typeof apiKey !== 'string' || apiKey.trim() === '') throw new Error(`Set ${adapter.envVar} in the environment or in the instance's growth-keys.env (mode 0600); a key is never read from campaign config`);
  return adapter.create({ id: name, apiKey, creditValueMicrousd: entry.creditValueMicrousd, outreachPermitted: entry.outreachPermitted === true, fetch: fetchImpl, now });
}
