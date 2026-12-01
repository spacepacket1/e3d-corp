// CORP-GROWTH-03a: model calls are chargeable operations. This adapter makes any `call({systemPrompt,userPrompt})`
// look like a provider so it goes through runProviderOperation (reserve -> call -> settle). Cost accounting is
// conservative: a paid model settles at its declared per-call maximum (no usage-based billing is representable).
import { runProviderOperation } from './providers.js';

export function modelProviderAdapter({ providerId, call, policy, now = () => new Date() }) {
  const entry = policy.allowedProviders.find((p) => p.providerId === providerId);
  const paid = Boolean(entry) && entry.billing !== 'free';
  const estimate = !paid ? 0 : Number.isSafeInteger(entry.maxCallMicrousd) ? entry.maxCallMicrousd : undefined;
  return {
    id: providerId,
    estimateMaxCostMicrousd: () => estimate,
    getPriceQuote: () => ({ asOf: now().toISOString(), ttlSeconds: 300 }),
    async modelCall(args) {
      const response = await call(args);
      return { value: response?.text ?? response, actualCostMicrousd: estimate };
    }
  };
}

export class ModelCallRefused extends Error {
  constructor(result) {
    super(`model call not made: ${result.refused?.code ?? (result.ambiguous ? 'ambiguous failure' : 'failed')}`);
    this.result = result;
  }
}

// Returns a `call` function for skills that is metered through the ledger and throws ModelCallRefused otherwise.
export function meteredCall({ dataDir, instanceConfig, campaignId, policy, providerId, call, intentBase, attempt = 1, now = new Date() }) {
  const provider = modelProviderAdapter({ providerId, call, policy, now: () => now });
  return async (args) => {
    const r = await runProviderOperation({
      dataDir, instanceConfig, provider, campaignId, operation: 'modelCall', args,
      intentRef: `${intentBase}:attempt${attempt}`, now
    });
    if (!r.ok) throw new ModelCallRefused(r);
    return { text: r.value };
  };
}
