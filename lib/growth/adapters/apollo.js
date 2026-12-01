// CORP-GROWTH-07: Apollo adapter (discoverCompanies via Organization Search, findContact via People Search + People Match).
// Built from Apollo's OFFICIAL API docs (docs.apollo.io), read 2026-11-30:
//   auth        x-api-key header (scoped key recommended; only mixed_companies/search, mixed_people/api_search, people/match needed)
//   companies   POST /api/v1/mixed_companies/search        1 credit per page
//   people      POST /api/v1/mixed_people/api_search       0 credits; returns NO emails and obfuscated last names
//   enrich      POST /api/v1/people/match                  1 credit if an email is found; +8 if a phone is returned (we never ask)
//   errors      401 bad key | 403 plan/endpoint/scope | 429 rate limit (+ retry-after)
// Billing is in credits; the operator attests `creditValueMicrousd`. Apollo's API docs say nothing about auto-recharge:
// the operator must confirm in the Apollo console that none is enabled. Apollo's own email_status is UNDATED, so a
// contact from Apollo carries NO verification: it must pass a verifier (e.g. Hunter) before it can be eligible.
// UNVERIFIED against a live account: request parameters of people/match are sent as query parameters per the
// OpenAPI listing; confirm with one sandbox call before any live use. Only synthetic fixtures have run.
import { AdapterError, cleanText, httpUrlOrNull, requestJson, requireCreditValue, requireSecret, retryAfter } from './http.js';
import { canonicalDomain } from '../identity.js';

const BASE = 'https://api.apollo.io/api/v1';
const RESERVE_CREDITS = Object.freeze({ discoverCompanies: 1, findContact: 1 });
const SENIORITIES = ['founder', 'owner', 'c_suite', 'vp', 'head', 'director'];

// Country names are taken from Apollo's own `country` field; only these exact names map to a code. Anything else stays
// null (the eligibility gate then blocks it) rather than being guessed.
const COUNTRY_CODES = Object.freeze({ 'united states': 'US', canada: 'CA', 'united kingdom': 'GB' });

export function createApolloProvider({ id = 'apollo', apiKey, creditValueMicrousd, fetch: fetchImpl = globalThis.fetch, now = () => new Date(), outreachPermitted = false, timeoutMs } = {}) {
  const key = requireSecret(apiKey, 'apollo');
  const creditValue = requireCreditValue(creditValueMicrousd, 'apollo');
  const headers = { 'x-api-key': key, Accept: 'application/json', 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' };

  const failure = (res, { searchStep = false } = {}) => {
    const base = { status: res.status, retryAfterSeconds: retryAfter(res.headers) };
    // The people search step is documented as 0 credits, so any failure there is provably uncharged.
    if (searchStep) return new AdapterError(`apollo people search failed (${res.status})`, { ...base, code: 'search-failed', notCharged: true });
    if (res.status === 401) return new AdapterError('apollo rejected the API key', { ...base, code: 'auth', notCharged: true });
    if (res.status === 403) return new AdapterError('apollo denied access (plan, scope or endpoint)', { ...base, code: 'forbidden', notCharged: true });
    if (res.status === 429) return new AdapterError('apollo rate limit reached', { ...base, code: 'rate-limited', notCharged: true });
    if ([400, 404, 422].includes(res.status)) return new AdapterError(`apollo rejected the request (${res.status})`, { ...base, code: 'bad-request', notCharged: true });
    return new AdapterError(`apollo returned HTTP ${res.status}`, { ...base, code: 'unexpected-status' }); // ambiguous
  };

  const post = (path, params) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) for (const item of Array.isArray(v) ? v : [v]) q.append(k, String(item));
    return requestJson({ fetchImpl, url: `${BASE}${path}?${q.toString()}`, method: 'POST', headers, timeoutMs });
  };

  return {
    id,
    billing: 'prepaid',
    estimateMaxCostMicrousd: (op) => (RESERVE_CREDITS[op] ?? 0) * creditValue,
    getPriceQuote: () => ({ asOf: now().toISOString(), ttlSeconds: 300 }),

    // args: { keywordTags?: string[], employeeRanges?: string[] ("11,50"), locations?: string[], page?, perPage? }.
    // Returns companies only (no people). One page = 1 credit, documented flat.
    async discoverCompanies(args = {}) {
      const params = { page: Math.max(1, Number(args.page) || 1), per_page: Math.min(100, Math.max(1, Number(args.perPage) || 25)) };
      if (args.keywordTags?.length) params['q_organization_keyword_tags[]'] = args.keywordTags;
      if (args.employeeRanges?.length) params['organization_num_employees_ranges[]'] = args.employeeRanges;
      if (args.locations?.length) params['organization_locations[]'] = args.locations;
      const res = await post('/mixed_companies/search', params);
      if (res.status !== 200) throw failure(res);
      const retrievedAt = now().toISOString();
      const companies = (Array.isArray(res.json?.organizations) ? res.json.organizations : []).map((o) => {
        const domain = canonicalDomain(o?.primary_domain ?? o?.website_url ?? '');
        return domain ? { companyName: cleanText(o.name, 120), companyDomain: domain, sourceUrl: httpUrlOrNull(o.linkedin_url) ?? httpUrlOrNull(o.website_url), providerId: id, retrievedAt } : null;
      }).filter(Boolean);
      return { value: companies, actualCostMicrousd: creditValue };
    },

    // args: { companyDomain, jurisdiction?, titles?: string[] }. Search (free) -> match (<=1 credit, only if an email exists).
    // We never request phones, personal emails or waterfall enrichment (those carry the large credit multipliers).
    async findContact(args) {
      const domain = canonicalDomain(args?.companyDomain ?? '');
      if (!domain) throw new AdapterError('findContact: invalid companyDomain', { code: 'bad-request', notCharged: true });
      const search = { 'q_organization_domains_list[]': [domain], 'person_seniorities[]': SENIORITIES, per_page: 10, page: 1 };
      if (args.titles?.length) search['person_titles[]'] = args.titles;
      const s = await post('/mixed_people/api_search', search);
      if (s.status !== 200) throw failure(s, { searchStep: true });
      const people = Array.isArray(s.json?.people) ? s.json.people : [];
      const candidate = people.find((p) => p && p.has_email === true && typeof p.id === 'string');
      if (!candidate) return { value: null, actualCostMicrousd: 0 }; // search is documented at 0 credits

      const m = await post('/people/match', { id: candidate.id, domain, reveal_personal_emails: false, reveal_phone_number: false, run_waterfall_email: false, run_waterfall_phone: false });
      if (m.status !== 200) throw failure(m);
      const person = m.json?.person ?? null;
      // Documented: match_confidence "none" (or no email) consumes 0 credits.
      if (!person || person.match_confidence === 'none' || typeof person.email !== 'string' || !person.email.includes('@')) return { value: null, actualCostMicrousd: 0 };

      const name = cleanText(person.name, 160) ?? ([cleanText(person.first_name, 80), cleanText(person.last_name, 80)].filter(Boolean).join(' ') || null);
      return {
        actualCostMicrousd: creditValue, // documented: 1 credit for an email (flat); we reserved exactly this
        value: {
          companyName: cleanText(person.organization?.name, 120),
          companyDomain: domain,
          email: person.email.trim(),
          name,
          title: cleanText(person.title, 120),
          jurisdiction: args.jurisdiction ?? COUNTRY_CODES[String(person.country ?? '').toLowerCase()] ?? null,
          verification: null,
          evidence: [{
            providerId: id, sourceUrl: httpUrlOrNull(person.linkedin_url), retrievedAt: now().toISOString(), companyDomain: domain,
            permittedUse: outreachPermitted ? 'business-contact-outreach' : 'market-research-only',
            license: { id: `provider-terms:${id}` }, excerpt: null
          }]
        }
      };
    }
  };
}
