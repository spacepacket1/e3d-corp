// CORP-GROWTH-07: Hunter adapter (findContact via Domain Search, verifyAddress via Email Verifier).
// Built from Hunter's OFFICIAL v2 reference (hunter.io/api-documentation), read 2026-11-30:
//   auth        X-API-KEY header (the key is never put in a URL)
//   find        GET /v2/domain-search?domain=..&limit=10&type=personal   (results ranked by job title in code; no seniority filter)
//   verify      GET /v2/email-verifier?email=..   (HTTP 202 = still running, 222 = SMTP oddity; both => unknown)
//   cost        X-Credits-Used response header (0 on a free repeat); no result => no charge
//   errors      401 bad key | 403 RATE limit | 429 USAGE limit (reversed from convention) | 451 owner asked Hunter to stop
// Billing is in credits, not USD: the operator attests `creditValueMicrousd` in the approved policy. Hunter's API docs
// do not mention auto-recharge/overage defaults: the operator must confirm in the Hunter console that none is enabled.
// NOT verified against a live account: this adapter has only ever run against recorded/synthetic fixtures.
import { AdapterError, cleanText, httpUrlOrNull, isoOrNull, requestJson, requireCreditValue, requireSecret, retryAfter } from './http.js';
import { canonicalDomain } from '../identity.js';

const BASE = 'https://api.hunter.io/v2';
// Worst case reserved per call. Verification is documented at 0.5 credit on a single pool; we reserve a whole credit.
// Job titles that suggest a person who can decide to try a developer tool (matched on Hunter's own `position` text).
const ROLE_PATTERN = /\b(founder|co-?founder|ceo|cto|cpo|coo|chief|president|owner|head|vp|vice president|director|principal|lead|engineering|product)\b/i;
const RESERVE_CREDITS = Object.freeze({ findContact: 1, verifyAddress: 1 });

export const HUNTER_VERIFY_STATUS = Object.freeze({
  valid: 'valid', invalid: 'invalid', accept_all: 'catch-all', webmail: 'risky', disposable: 'disposable', unknown: 'unknown'
});

export function createHunterProvider({ id = 'hunter', apiKey, creditValueMicrousd, fetch: fetchImpl = globalThis.fetch, now = () => new Date(), outreachPermitted = false, timeoutMs } = {}) {
  const key = requireSecret(apiKey, 'hunter');
  const creditValue = requireCreditValue(creditValueMicrousd, 'hunter');
  const headers = { 'X-API-KEY': key, Accept: 'application/json' };

  const creditsToMicrousd = (res) => {
    // A missing header is `null`, and Number(null) is 0: that would book an unreported charge as free. Absent => unknown.
    const raw = res.headers?.get?.('x-credits-used');
    if (raw === null || raw === undefined || String(raw).trim() === '') return undefined;
    const used = Number(raw);
    return Number.isFinite(used) && used >= 0 ? Math.round(used * creditValue) : undefined;
  };

  // Maps a non-2xx status to an AdapterError carrying the documented charge semantics.
  const failure = (res) => {
    const base = { status: res.status, retryAfterSeconds: retryAfter(res.headers) };
    if (res.status === 401) return new AdapterError('hunter rejected the API key', { ...base, code: 'auth', notCharged: true });
    if (res.status === 403) return new AdapterError('hunter rate limit reached', { ...base, code: 'rate-limited', notCharged: true });
    if (res.status === 429) return new AdapterError('hunter usage limit reached (out of credits)', { ...base, code: 'usage-limit', notCharged: true });
    if ([400, 404, 422].includes(res.status)) return new AdapterError(`hunter rejected the request (${res.status})`, { ...base, code: 'bad-request', notCharged: true });
    return new AdapterError(`hunter returned HTTP ${res.status}`, { ...base, code: 'unexpected-status' }); // ambiguous
  };

  const call = (path, params) => {
    const url = `${BASE}${path}?${new URLSearchParams(params).toString()}`;
    return requestJson({ fetchImpl, url, headers, timeoutMs });
  };

  return {
    id,
    billing: 'prepaid',
    estimateMaxCostMicrousd: (op) => (RESERVE_CREDITS[op] ?? 0) * creditValue,
    getPriceQuote: () => ({ asOf: now().toISOString(), ttlSeconds: 300 }),

    // args: { companyDomain, jurisdiction?, seniority?, department? }. Returns one best-evidenced contact or null.
    // `jurisdiction` is passed through ONLY when the operator supplies it; Hunter does not report one and none is inferred.
    async findContact(args) {
      const domain = canonicalDomain(args?.companyDomain ?? '');
      if (!domain) throw new AdapterError('findContact: invalid companyDomain', { code: 'bad-request', notCharged: true });
      // No seniority filter by default: at very small companies founders carry no seniority tag, so filtering on it hides
      // exactly the people we want. One search returns up to 10 addresses for the same credit; we rank them by job title.
      const params = { domain, limit: '10', type: 'personal' };
      if (args.seniority) params.seniority = args.seniority;
      if (args.department) params.department = args.department;
      const res = await call('/domain-search', params);
      if (res.status !== 200) throw failure(res);

      const data = res.json?.data ?? {};
      const emails = Array.isArray(data.emails) ? data.emails : [];
      // Only addresses Hunter actually found on a public source. `inferred` addresses are pattern guesses: never used.
      const found = emails.filter((e) => e && e.provenance === 'found' && typeof e.value === 'string' && e.value.includes('@'));
      const cost = creditsToMicrousd(res) ?? (emails.length === 0 ? 0 : undefined);
      if (found.length === 0) return { value: null, actualCostMicrousd: cost };

      const rank = (e) => (ROLE_PATTERN.test(`${e.position ?? ''} ${e.position_raw ?? ''}`) ? 100 : 0) + (e.decision_maker === true ? 50 : 0) + (Number(e.confidence) || 0);
      const best = [...found].sort((a, b) => rank(b) - rank(a) || String(a.value).localeCompare(String(b.value)))[0];
      const source = (Array.isArray(best.sources) ? best.sources : []).map((s) => httpUrlOrNull(s?.uri)).find(Boolean) ?? null;
      const status = HUNTER_VERIFY_STATUS[best.verification?.status];
      const verifiedAt = isoOrNull(best.verification?.date);
      const retrievedAt = now().toISOString();
      const name = [cleanText(best.first_name, 80), cleanText(best.last_name, 80)].filter(Boolean).join(' ') || null;
      return {
        actualCostMicrousd: cost,
        value: {
          companyName: cleanText(data.organization, 120),
          companyDomain: domain,
          email: best.value.trim(),
          name,
          title: cleanText(best.position, 120),
          jurisdiction: args.jurisdiction ?? null,
          verification: status && verifiedAt ? { status, verifiedAt, provider: id } : null,
          evidence: [{
            providerId: id, sourceUrl: source, retrievedAt, companyDomain: domain,
            permittedUse: outreachPermitted ? 'business-contact-outreach' : 'market-research-only',
            license: { id: `provider-terms:${id}` }, excerpt: null
          }]
        }
      };
    },

    // args: { email }. Returns { status, verifiedAt, provider } plus doNotProcess:true if Hunter says the owner opted out (451).
    async verifyAddress(args) {
      const email = typeof args?.email === 'string' ? args.email.trim() : '';
      if (!email.includes('@')) throw new AdapterError('verifyAddress: invalid email', { code: 'bad-request', notCharged: true });
      const res = await call('/email-verifier', { email });
      const verifiedAt = now().toISOString();
      if (res.status === 202 || res.status === 222) return { value: { status: 'unknown', verifiedAt, provider: id }, actualCostMicrousd: creditsToMicrousd(res) };
      if (res.status === 451) return { value: { status: 'invalid', verifiedAt, provider: id, doNotProcess: true }, actualCostMicrousd: creditsToMicrousd(res) };
      if (res.status !== 200) throw failure(res);
      const status = HUNTER_VERIFY_STATUS[res.json?.data?.status] ?? 'unknown';
      return { value: { status, verifiedAt, provider: id }, actualCostMicrousd: creditsToMicrousd(res) };
    }
  };
}
