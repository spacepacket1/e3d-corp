# LIVE PILOT GATE — what must be true before any real prospect is contacted or any money is spent

**Status: NOT APPROVED. This work stops here.** Everything in CORP-GROWTH-00…06 is disabled by default and was exercised only with synthetic data, mock providers and a local sandbox sink. Nothing below has been done by Claude; each item needs a human.

## 0. Rehearse first (free, safe)
`node bin/e3d-corp growth dry-run` — simulates the whole pipeline on synthetic prospects in a throwaway directory ($0, nothing leaves the machine, needs no instance). Every line must read PASS.

## 1. Owner decisions (from the spec's "open decisions")
| # | Decision | Needed because |
|---|---|---|
| 1 | **Email transport — SES is not permitted for this use (see [SES-AUP-FINDING.md](SES-AUP-FINDING.md)).** AWS defines mail the recipient did not explicitly ask for as unsolicited, and SES reviewers ask whether addresses came from people who requested mail. Cold outreach to researched addresses cannot pass that test, and a pause could hit production mail. `aupVerified` stays **false**. Choose another transport (human-reviewed 1:1 from a business mailbox on a dedicated subdomain, needs a new adapter) or a consent-based/non-email channel. | An SES suspension can take down production transactional mail. |
| 2 | **Dedicated outreach domain** with SPF, DKIM, DMARC; verified SES identity; SES out of sandbox with realistic limits; monitored reply inbox; real postal address. | CAN-SPAM identity/opt-out requirements; deliverability; replies are how opt-outs arrive (no hosted unsubscribe yet). |
| 3 | **Budget.** $50 lifetime cap proposed. Set provider-side caps/prepaid limits at each provider *first* and put the same numbers in `accountCapMicrousd`; the ledger cannot verify them. | The hard cap is only as real as the provider-side limit. |
| 4 | **Contact source.** Operator CSV only is built. Hunter/Apollo adapters are *not* implemented: licence, permitted use, US applicability, per-call price and retention are unverified. | No unverified provider is enabled. |
| 5 | **Pilot telemetry.** Ticket drafted: [PILOT-TELEMETRY-TICKET.md](PILOT-TELEMETRY-TICKET.md) (spec only; no production change). Pilot must capture the opaque `?c=` token at signup and emit `registration / first-collaboration / repeat-use / paid-conversion` events (contract in CORP-GROWTH-05). Until then outcomes are *unmeasured*, and the gate will say so. | Without it the experiment cannot be evaluated. |
| 6 | **Approval semantics.** Sends are level 4 (approve, then separate confirm) as a *new* type; existing `send-outreach` is unchanged. Confirm that is what you want. | Spec asked not to change existing policy silently. |
| 7 | **Privacy/retention.** 90-day inactive-contact purge is available but not scheduled; encryption at rest is filesystem-level only. | Keeps prospect PII deletable. |
| 8 | **Review before first send.** Independent Pilot panel advice: red-team/canary tests for paraphrased and non-English injection; prefer reviewer and drafter from different vendor families; crash-injection test against the real transport; operator procedure and SLA for ambiguous sends. | Residual risks recorded in the 03a/04a docs. |

## 2. Activation sequence (each step is yours)
1. Merge PRs #4–#12 in order after your own review.
2. In the **private** instance config, add the `acquisition` block (template: `examples/acquisition.live-pilot.example.json`), `enabled:false` at first. `config validate` must pass.
3. `growth import-csv` your real research cohort (≤50). Review `growth candidates` / `growth rank`; supply facts (`growth facts`); decide `pursue`/`no-value`. **No spend, no email at this stage.**
4. Set `enabled:true`, `mode:"live"`; `growth propose-activation <id>`; approve; **confirm** (level 3). This authorises the budget cap only.
5. Draft proposals; read the **exact** message on the proposal page; approve; confirm (level 4) — at most 10 per day.
6. Watch `/growth` and `growth report`. `growth pause` is always available. Any complaint, auth failure or unsubscribe failure pauses automatically; two hard bounces pause.
7. 14 days after the last send: `growth gate <id>` (informs you; changes nothing). Only you approve any next cohort or budget.

## 3. What is explicitly NOT approved
Spending money · contacting real prospects · enabling SES · enabling any real provider · scheduled/automatic runs · follow-ups or auto-replies (none exist) · expanding beyond 50 contacts or the cap.
