# CORP-GROWTH-07 — Hunter and Apollo discovery adapters

Status: built and tested against **synthetic fixtures only**. No live call has ever been made. Nothing here is enabled.

## What it adds

| Piece | Path |
|---|---|
| Hunter adapter (`findContact` via Domain Search, `verifyAddress` via Email Verifier) | `lib/growth/adapters/hunter.js` |
| Apollo adapter (`discoverCompanies` via Organization Search, `findContact` via People Search + People Match) | `lib/growth/adapters/apollo.js` |
| Shared HTTP plumbing (injected fetch, timeout, no secret in errors, charge semantics) | `lib/growth/adapters/http.js` |
| Provider factory (secrets from the environment only) | `lib/growth/adapters/index.js` |
| Discovery orchestrator: find → verify → ingest | `lib/growth/discovery.js` |
| CLI: `growth discover`, `growth discover-companies` | `lib/growthCli.js` |
| Two new per-provider policy fields: `creditValueMicrousd`, `outreachPermitted` | `lib/growth/campaignPolicy.js` |
| Tests (20) | `test/growthAdapters.test.js` |

## How it stays inside the existing controls

- Adapters are reachable only through `runProviderOperation`: reserve worst case → call → settle. A refused reservation never reaches the network (tested: zero fetch calls).
- Both providers bill in **credits**. The operator attests what one credit is worth (`creditValueMicrousd`) and the provider-side balance cap (`accountCapMicrousd`) in the approved policy. Both are in the policy digest: editing either after approval refuses spend.
- Cost is booked from the provider's own report where it gives one (Hunter `X-Credits-Used`; Apollo's documented flat rates). **A missing or empty header is "unknown", not zero**; the worst case then stays reserved until a human resolves it. (A test caught my first version booking a missing header as free: `Number(null) === 0`.)
- `notCharged` is set only where the documented behaviour proves no charge (bad key, validation, rate/usage limit, the free Apollo search step). Timeouts, network errors, 5xx and unparseable bodies are ambiguous.
- Keys come from `HUNTER_API_KEY` / `APOLLO_API_KEY` only. A key in config is rejected as an unsupported field. Hunter's key goes in the `X-API-KEY` header, never a URL; errors never contain the URL, headers or provider body.
- **No inferred addresses.** Hunter returns pattern-guessed addresses marked `provenance: "inferred"`; they are ignored. Only addresses found on a public source are used.
- **Evidence defaults to `market-research-only`.** A contact becomes outreach-eligible only if the operator set `outreachPermitted: true` for that provider after reading its terms (this repo does not claim to have read them).
- **Jurisdiction is never inferred.** Hunter reports none (stays `null`, the gate blocks it unless the operator passes `--jurisdiction`). Apollo's own `country` maps only for exact known names; anything else stays `null`.
- Apollo's `email_status` is undated, so an Apollo contact carries **no verification** and must pass a verifier (Hunter) before it can be eligible.
- Hunter HTTP 451 (the owner asked Hunter to stop processing their data) suppresses the address instance-wide and nothing is ingested.
- The run never pays twice for a domain (already ingested or already searched) and **stops at the first refusal or provider failure**; the remaining domains are reported `not-attempted`. Results carry opaque refs only.
- Apollo contact lookup never requests phones, personal emails or waterfall enrichment (the large credit multipliers).

## Facts taken from the official docs (read 2026-11-30)

Hunter: header auth officially supported; `GET /v2/domain-search`, `GET /v2/email-verifier`; `X-Credits-Used` header; no result → no charge; 401 bad key, **403 = rate limit, 429 = usage limit**, 451 = opted-out owner; verifier statuses `valid|invalid|accept_all|webmail|disposable|unknown`; 202/222 on slow verifications.
Apollo: `x-api-key` header (scoped key recommended); `POST /mixed_companies/search` (1 credit/page); `POST /mixed_people/api_search` (0 credits, **no emails**); `POST /people/match` (1 credit if email found, +8 if a phone is returned); 429 with `retry-after`.

## NOT verified (read these before any live use)

1. **No live account has been used.** Every response shape is from the docs, reproduced as a synthetic fixture. Expect to fix field names on first contact.
2. Apollo `people/match` parameters are sent as **query parameters** per the OpenAPI listing; confirm with one sandbox call.
3. **Neither provider's terms of use were read** (only their API docs, which say nothing on cold email, GDPR or CCPA). Apollo's API terms live at `apollo.io/terms/api`; Hunter's terms were not fetched. `outreachPermitted` must stay `false` until a human has read them.
4. **Neither API documents auto-recharge or default overage.** The operator must confirm in each console that none is enabled and that the plan cannot exceed the attested cap. The code can reserve against the cap; it cannot see the provider's billing settings.
5. Hunter's `/v2/usage` and Apollo's usage-stats endpoints are not used, so the ledger cannot cross-check the provider's own balance.
6. Hunter Discover/Multi-Domain Search and the enrichment endpoints, and Apollo email validation, are not implemented.

## Operator flow (nothing below has been run)

1. Declare the providers in the private instance config: `billing: "prepaid"`, `accountCapMicrousd`, `creditValueMicrousd`, and `outreachPermitted` (false until terms are read); add the provider ids to `allowedSources`; set jurisdictions.
2. `growth propose-activation` → `proposals approve` → `proposals confirm` (level 3, as before).
3. `export HUNTER_API_KEY=…` (a key whose plan is capped), then `growth discover domains.txt --campaign <id> --finder hunter --verifier hunter --jurisdiction US`.
4. Review `growth candidates`; continue with rank/decide/preview exactly as for CSV imports.

## Limits

- A suppressed domain is only discovered after its lookup has been paid for (suppression is checked at ingest because the address is unknown before the call).
- One contact per company by design; `discover` does not rotate through alternates.
- Hunter's pricing pages conflict on per-call credits; we reserve a whole credit for both operations and book the reported amount.
