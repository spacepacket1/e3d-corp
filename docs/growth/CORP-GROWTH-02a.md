# CORP-GROWTH-02a — Contact/evidence model, suppression, intake, provider wrapper

Stacked on CORP-GROWTH-01. No network calls, no paid calls, no email. Real Hunter/Apollo adapters are **not** included (license/AUP/pricing unverified — see CORP-GROWTH-00 §5); only a free operator-CSV source and a deterministic mock exist.

## What shipped (`lib/growth/`)
- `identity.js` — domain/address normalization, personal-mailbox (free-mail) list, keyed-hash `contactRef`/suppression tokens (salt in `<dataDir>/growth/.salt`, 0600).
- `contactStore.js` — the only home of raw prospect PII: `<dataDir>/growth/contacts/<ref>.json`, 0600 in a 0700 dir, atomic writes; `deleteContact` (payload removed, chain keeps only the ref + a marker) and `purgeInactiveContacts` (default 90 days).
- `suppression.js` — instance-wide suppression by address or domain, stored as hash tokens in the event chain (no raw address); append-only.
- `evidence.js` — evidence items require provider/source, retrievedAt, permittedUse, license id, company domain; staleness by age and by license retention.
- `eligibility.js` — pure deterministic gate (verified `valid` and fresh only; unknown/catch-all/risky/stale blocked; business domain only; jurisdiction and source allow-lists; permitted-use must include outreach; one contact per company; `maxContacts`).
- `intake.js` — normalize → dedupe → store privately → opaque-ref events → eligibility; queue = latest eligible assessment. `assessContact` is exported so Phase 4 re-checks immediately before sending.
- `providers.js` — `runProviderOperation`, the sanctioned way to call any provider: reserves worst-case cost first (ledger), never calls a refused provider, never repeats a paid call for the same intent, settles actual cost, treats ambiguous failure as an unknown charge (only an adapter-vouched `notCharged` settles at zero), records failures.
- `csvSource.js`, `mockProvider.js`; CLI: `growth import-csv|candidates|suppress|delete-contact`.

## Acceptance → tests (`test/growthContacts.test.js`, 17 tests)
| Criterion | Test |
|---|---|
| Duplicate contacts collapse | same address merges once; second contact at a company blocked |
| Invalid/unlicensed/stale evidence cannot enter the queue | no-license/bad-URL, research-only, stale evidence, stale/unknown/catch-all verification |
| Provider failure recorded | `growth.provider.failed`, ambiguous vs notCharged |
| No live data in tests | synthetic `.example` domains only |
| No PII in the hash chain | log grep for address/name; file modes 0600/0700 |
| Privacy deletion | payload removed, chain still verifies, contact unassessable |
| Suppression across campaigns / at re-check | two campaigns; opt-out after queueing blocks re-assessment |
| Paid calls governed | provider never invoked when cap/dry-run/paused/disabled; unknown cost/quote refused |
| Max 50 qualified, never fill with weak leads | `maxContacts` cap; blockers never overridden |

Suite: 552 → 569 passing.

## Known limitations
- Suppression has no un-suppress (deliberate). Domain handling uses no public-suffix list (`co.uk`-style suffixes are treated as plain DNS names).
- Hashed addresses are pseudonymous, not anonymous: anyone with the salt can test a known address. Keep the salt private; deleting it unlinks all refs.
- Salt/payload files are not encrypted at rest (relies on filesystem permissions/disk encryption); documented gap.
- Fit **scoring** and the human pursue/no-value choice are CORP-GROWTH-02b; jurisdiction is operator-supplied, not inferred.
- No independent Pilot debate was run for this ticket (no new authority/spend surface beyond the reviewed ledger); the Phase 4 send ticket will get one.
