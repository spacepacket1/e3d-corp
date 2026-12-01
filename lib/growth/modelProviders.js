// CORP-GROWTH-07: real model callers for drafting and independent review (Anthropic, OpenAI), reusing the repo's existing
// clients. Each is a `call({systemPrompt,userPrompt})` that only ever runs inside meteredCall -> runProviderOperation, so it is
// reserved against the ledger first and a refused reservation never reaches the network.
//
// What these providers are sent: company name/domain, the product pitch, the sender name, verbatim PUBLIC quotes from the
// company's own site, and (reviewer) the finished message. They are never sent the contact's name or email address.
// A model id is never guessed: ANTHROPIC_MODEL defaults to the client's default, OPENAI_MODEL must be set by the operator.
import { callAnthropicLlm, DEFAULT_ANTHROPIC_MODEL } from '../llm/anthropicClient.js';
import { callOpenAiCompatibleLlm } from '../llm/openaiCompatibleClient.js';

const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const MODEL_PROVIDERS = Object.freeze({ anthropic: { keyVar: 'ANTHROPIC_API_KEY' }, openai: { keyVar: 'OPENAI_API_KEY' } });
const NOT_CHARGED_STATUS = new Set([400, 401, 403, 404, 422, 429]);

// Provider error text can echo request details, so callers get a status-only message. A request the provider rejected
// before doing work is provably uncharged; anything else stays ambiguous (worst case reserved).
function sanitize(name, error) {
  const status = Number(/HTTP (\d{3})/.exec(String(error?.message ?? ''))?.[1]);
  const timedOut = /timed out/i.test(String(error?.message ?? ''));
  return Object.assign(new Error(`${name} call failed${status ? ` (HTTP ${status})` : timedOut ? ' (timeout)' : ''}`), { notCharged: NOT_CHARGED_STATUS.has(status) });
}

export function buildModelCaller(name, policy, { env = process.env, fetch: fetchImpl } = {}) {
  const meta = MODEL_PROVIDERS[name];
  if (!meta) throw new Error(`Unknown model provider "${name}". Supported: ${Object.keys(MODEL_PROVIDERS).join(', ')}`);
  const entry = (policy.allowedProviders ?? []).find((p) => p.providerId === name);
  if (!entry) throw new Error(`Model provider "${name}" is not in campaign ${policy.campaignId}'s allowedProviders (declare it with a cap and maxCallMicrousd, then re-approve)`);
  if (entry.billing !== 'free' && !Number.isSafeInteger(entry.maxCallMicrousd)) throw new Error(`Model provider "${name}" needs maxCallMicrousd in the policy`);
  const apiKey = env[meta.keyVar];
  if (typeof apiKey !== 'string' || apiKey.trim() === '') throw new Error(`Set ${meta.keyVar} in the environment or in the instance's growth-keys.env (mode 0600)`);

  if (name === 'anthropic') {
    const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
    return { providerId: name, call: async ({ systemPrompt, userPrompt }) => {
      try { return await callAnthropicLlm({ apiKey, model, systemPrompt, userPrompt, maxTokens: 1500, timeoutMs: 60_000, fetchImpl }); } catch (e) { throw sanitize(name, e); }
    } };
  }
  const model = env.OPENAI_MODEL?.trim();
  if (!model) throw new Error('Set OPENAI_MODEL in growth-keys.env: a model id is always an explicit choice, never guessed');
  return { providerId: name, call: async ({ systemPrompt, userPrompt }) => {
    try { return await callOpenAiCompatibleLlm({ baseUrl: OPENAI_BASE_URL, model, apiKey, systemPrompt, userPrompt, temperature: null, timeoutMs: 60_000, fetchImpl }); } catch (e) { throw sanitize(name, e); }
  } };
}
