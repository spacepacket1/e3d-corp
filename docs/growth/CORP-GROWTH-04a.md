# CORP-GROWTH-04a — Governed campaign send (sandbox transport only)

Stacked on 03a. **No real email can be sent by this ticket's default configuration.** Transport must be configured (`acquisition.transport`); `mock` writes to a protected local outbox file; `ses` is refused unless the owner sets `aupVerified: true`, an attestation that the AWS acceptable-use/consent basis for this outreach was verified (it has **not** been — see CORP-GROWTH-00 §5). No test uses `ses`.

## What shipped (`lib/growth/send.js`, registered for `growth-campaign-send`)
Reuses the existing level-4 flow (`decideProposal` → approve; `confirmAndExecute` → separate confirmation) and `sendEmailViaSes` as the only real transport; there is no second sender.

1. **Under one events lock (local I/O only):** `assertSendableDraft` (digest, policy digest, campaign active, human `pursue`, contact verified/eligible/**unsuppressed**), transport allowed, `fromEmail`/`replyTo` configured, message contains sender identity + postal address + opt-out + CTA, stop thresholds not tripped, no prior attempt for this digest **or contact** (one initial message), no unresolved earlier send, daily/total caps → durable `growth.send.intent` (consumes a slot), **fsynced** before anything leaves.
2. **Outside the lock:** kill switch re-checked; worst-case cost reserved through the ledger (refused ⇒ intent voided, nothing sent); a final `assertSendableDraft` immediately before the transport call (late opt-out/pause/policy change still stops it); transport called once with `intentId` as idempotency key.
3. **Outcome:** `accepted` (provider accepted — *not* delivered); definite pre-send failure (`notSent`) ⇒ `voided` (slot freed); anything else, or a crash after step 1 ⇒ **ambiguous/pending**: blocks automatic retry and *all* further sends until `resolveSend` (human, with cited evidence, as `sent` or `not-sent`).

Also: `acquisition.transport` config block + validation; plus-tag-aware suppression (`pat+x@d` ≡ `pat@d`); `growth.send.accepted` appears in the executed-actions log without PII.

## Acceptance → tests (`test/growthSend.test.js`, 17 tests)
Sandbox end-to-end (approve sends nothing; confirm sends exactly one) · unauthorized direct calls refused (pending, unconfirmed, in-lock/level-2 style, wrong type/level) · duplicate confirm refused · ambiguous blocks retry and other contacts until resolved; evidence required · definite failure voids and frees slot · crash-after-intent behaves as ambiguous · daily/total limits (not bypassable by approving more proposals) · kill switch · suppression after approval · stop thresholds · transport policy (none / SES without attestation / caller cannot override SES) · sender identity mandatory · paid transport reserved and settled, refusal voids · one message per contact · TOCTOU race (suppression, plus-tag opt-out, pause between intent and transport) · intent durable before send. Suite 600 → 617.

## Independent review (E3D Pilot quick debate, 4 vendors, majority / proceed-with-caution, 271 credits)
Fixed here: check-to-send race (final recheck right before transport); plus-tag bypass of suppression; intent not fsynced. The race test also exposed a real misclassification bug in my first fix (recheck failure was treated as ambiguous), now fixed and covered.
Kept, with dissent recorded: **global** block on any unresolved send (Anthropic/Gemini/xAI agree; OpenAI would prefer per-campaign/per-recipient) — right at pilot volume; needs a resolve SLA.
**Still required before the first live send (not done):** SPF/DKIM/DMARC and dedicated domain; verified SES (or alternative) acceptable-use basis, then `aupVerified`; crash-injection testing against a real transport; confirm real SES honours/ignores idempotency (it does not dedupe retries, which is why retries are never automatic); an operator procedure and SLA for resolving ambiguous sends; confirm no adapter marks a timeout as `notSent` (the SES path never does).

## Known limitations
- A microsecond-scale window remains between the final recheck and the network call; an opt-out in that window cannot be prevented by any design.
- Soft bounces, delivery receipts, complaints and replies are CORP-GROWTH-04b (stop-threshold counters already read those event types).
- Opt-out is reply-based (no hosted unsubscribe endpoint, no List-Unsubscribe header — `sendEmailViaSes` does not support custom headers).
