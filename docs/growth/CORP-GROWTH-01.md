# CORP-GROWTH-01 — Campaign policy, spend ledger and kill switch

Disabled by default. Existing instances are unchanged (no `acquisition` block ⇒ every path refuses/inert; tested).

## What shipped
- `lib/growth/campaignPolicy.js` — strict validation (unknown fields, non-USD, non-integer money, bad ranges, unbounded billing rejected), policy digest (excludes `enabled`), optional `acquisition` config block wired into `validateInstanceConfig`.
- `lib/growth/ledger.js` — campaign/spend events folded from the existing hash-chained store; atomic `reserveSpend` (+ `reserveSpendWithinLock` for code already inside the events lock), `settleSpend`, `releaseReservation` (needs `confirmedNoCharge: true` + actor), `resolveUnknownSpend`, `pauseCampaign`/`resumeCampaign`, `checkCampaignActive` (kill-switch guard for later phases' sends), `getCampaignLedger`.
- `lib/growth/activation.js`, `lib/proposals/growthCampaignSchema.js` — new action type `growth-campaign-activation` (**level 3**, policy v10): approve, then `proposals confirm`. Payload bound to the policy digest and exact cap; config edits after approval refuse activation and spend.
- `lib/growthCli.js` — `growth status|propose-activation|pause|resume|release|resolve|reservations`. The CLI adds no authority.

## Acceptance criteria → tests
| Criterion | Test (file) |
|---|---|
| Parallel workers cannot overspend / exceed quotas | in-process ×20 and 4 OS processes ×4 racing for a 6-unit cap grant exactly 6 (`growthLedger`) |
| Exact cap OK, one unit over refused | `exact cap is granted…` |
| Stale pricing | stale / missing / future / zero-TTL quotes refused |
| Retries | same idempotency key replays; changed params throw |
| Crash recovery / restart | reservation without settlement survives (fresh fold) and still counts; retry replays |
| Pause / kill switch | pause blocks paid and free reservations; in-flight settlement still reconciles; resume explicit |
| Unknown billing | `unknown` keeps worst case reserved; only a human resolve/confirmed release frees it |
| Account-wide contention | two campaigns on one provider account stop at the account cap |
| Zero-budget dry run | paid refused (`dry-run`), free zero-cost allowed |
| Existing instances unchanged | example config + config with no block validate; full suite still green |
| Authority | approval does not activate; confirm required; executor refuses unapproved/unconfirmed; digest drift refuses |

Baseline 512 → 552 tests, all passing. Three older tests asserted `ACTION_POLICY_VERSION === 9`; relaxed to `>= 9` because the version legitimately advanced to 10.

## Independent review (E3D Pilot, quick debate, 4 vendors, majority / proceed-with-caution, 286 credits)
Findings and what was done:
- **Stale-lock theft needs fencing** (Gemini/xAI: unsafe; OpenAI/Anthropic: acceptable only with fencing) → implemented: lockfile carries an owner token, `assertLockHeld` runs before every append, and release only deletes a lock it still owns (previously a resumed stalled holder would delete the *new* holder's lock). Test: `lockFencing.test.js`. Applies to the whole event store (small shared-primitive change; full suite green). The 30 s stale threshold itself is unchanged; a measured fold+append time on the real log is still worth recording before live use.
- **Careless "no charge"/resolve** → `release`/`resolve` now require cited `--evidence` (≥ 8 chars), stored in the event.
- **Retry loops minting new keys** → `deriveIdempotencyKey(campaign, operation, intentRef)`; callers must derive keys from the intent.
- **Direct provider calls outside the ledger / unverified prepaid caps / overrun detected only after settle / log rewrite** → not code-fixable here; documented below. Dissent recorded: xAI wanted theft disabled outright; not adopted because fencing now prevents the fork it feared, but a human should weigh that.

## Known limitations (honest)
- **Bypass:** any code holding a provider key can charge without the ledger. Mitigation is operational: provider keys live only in the adapter process; adapters must reserve first (Phase 2 will enforce this in the provider interface and test it).
- **Overrun is detected after the fact** (settle > reserve records truth and pauses); only provider-side caps prevent it, hence the "no activation without a declared cap" rule.
- **Provider-side caps are operator attestations.** The ledger enforces `accountCapMicrousd`/`maxCallMicrousd` from config; it cannot verify the provider actually has that prepaid limit. A real adapter must not be enabled until the owner confirms it (Phase 2).
- **Same-host only.** The lock is a local lockfile; stale locks are stolen after 30 s. Critical sections do only fold+append (no network I/O). Multi-host is unsupported.
- **Append cost is O(events).** Each reservation re-reads the log (existing store design); fine at pilot scale (≤ a few hundred ledger events).
- **No enforcement yet over callers that never call the ledger.** Phase 2 adapters and Phase 4 sends must call `reserveSpend`/`checkCampaignActive`; this ticket provides the guard, not the callers. The existing `send-outreach` is untouched and is not campaign-governed.
- Resume is a CLI act by any local operator (no second factor); it is logged with actor and reason.

## Rollback
`growth pause <id>` or remove the `acquisition` block. History is retained; nothing is deleted.
