# CORP-GROWTH-05 — Attribution, funnel report, operator surfaces, Brief/Brain export (05a + 05b)

Stacked on 04b. Shipped as one PR because both halves touch the same server/CLI wiring; sections below keep them separate. No sends, no spend.

## 05a — attribution, report, exports
**Telemetry contract (PROPOSED, not verified against Pilot):** the product side posts `{ events: [{ eventId, token, kind, occurredAt }] }` to `POST /webhooks/growth-attribution` (HMAC `x-growth-signature`, same secret/verifier as the feedback webhook, ≤500 events), or the operator runs `growth attribution-import <file>`. `kind` ∈ registration | first-collaboration | repeat-use | paid-conversion. Today Pilot's metrics are aggregate-only (`lib/event-sources/pilotMetrics.js`); **a Pilot-side change is required** to capture the opaque `?c=` token at signup and emit these events.

**Rules enforced (`lib/growth/attribution.js`):**
- Attribution is by the opaque token only, and only to a message a transport actually **accepted**; an event that predates that message, an unknown token, or a token of an unsent draft is **unattributed** (counted separately, never inferred from coincident visits).
- Idempotent on `eventId`; replays and same-user repeats do not inflate counts (unique contacts per stage).
- Activation and paid conversion require a registration; retained = repeat use within 7 days **after** registration.

**Report (`lib/growth/report.js`, `growth report [--json]`):** discovered → eligible → qualified → approved → attempted → accepted → delivered, bounces, complaints, replies, opt-outs, unresolved sends, registrations, activated, retained, paid, committed/reserved spend, cost per activated user, unattributed-by-kind. Zero denominators are `n/a`. If no telemetry has ever arrived the report says outcomes are **unmeasured, not zero**. Cohort < 30 is flagged directional.

**Exports:** `buildBriefExport` is an allow-list projection (aggregate numbers only — no refs, domains, addresses, tokens or text). `growth export-brief --sink <dir>` writes it (0600); **without a sink the result is marked degraded** and the report still runs. `buildBrainLearning` requires an operator hypothesis scanned for addresses/links/refs and a minimum cohort (10). Brief/Brain consumer interfaces are **proposed, unverified**.

## 05b — operator surfaces (shared library only)
- `/growth` (basic auth): per-campaign ledger, funnel, unresolved-send warning, pending decisions linking to the existing proposal pages; says "disabled" when `acquisition.enabled` is not true.
- `POST /growth/:id/pause` — CSRF-protected kill switch, reason required, recorded as `web:<user>`. **Resume is CLI-only by design.** No new approval endpoint: approve/confirm happen only on the existing `/proposals/:id` pages.
- The proposal page for `growth-campaign-send` now shows the **exact rendered message** (escaped); a missing/tampered draft shows "PREVIEW UNAVAILABLE - do not approve". This satisfies the "human must read the exact text" requirement from the 03a review.
- Webhook routes stay signature-gated and outside browser auth; `/growth` is always behind auth.

## Acceptance → tests (`growthReport` 12, `growthWeb` 6; suite 630 → 648)
Synthetic funnel reconciles stage by stage · duplicate/replayed telemetry doesn't inflate · unattributed separate, tokens of unsent drafts/pre-send events/other instances never attributed · activation/retention rules · n/a on zero denominators and "no telemetry" notice · cost per activated user · report and exports contain no PII/tokens/refs · Brief degraded without sink · Brain learning guards · privacy deletion keeps report and chain valid · cross-instance isolation · signed endpoint (forged/stale/oversize/extra-field) · UI auth, CSRF, escaping, pause recorded, CLI/UI parity, approve-sends-nothing/confirm-sends-once via the web.

A bug caught on the way: my first UI edit inserted the preview block into the *opportunity* page template (identical text), which would have crashed that page; fixed and covered by the existing opportunity-page tests.

## Known limitations
- Attribution accuracy depends on the unverified product-side telemetry; until Pilot emits tokened events, outcome numbers will be absent.
- `acceptedAt` for human-resolved "sent" intents falls back to the event time.
- The dashboard reads full event logs per request (existing store design); fine at pilot scale.
- No independent Pilot debate for this ticket (no new send/spend authority; display and aggregation only).
