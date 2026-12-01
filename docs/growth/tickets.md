# CORP-GROWTH ticket breakdown

Each ticket = one focused PR, tests green (`npm test`), no live sends/spend, flag off by default. "Pilot review" = independent E3D-Pilot debate on the PR's diff/design (spends the owner's credits; quoted first).

| Ticket | Scope | Depends | Testable acceptance (summary) |
|---|---|---|---|
| 00 | Gap analysis + threat model (this doc) | — | Baseline green; blockers listed |
| 01a | Campaign policy schema/validation/digest; optional `acquisition` config; authority type `growth-campaign-activation` (L3); activation proposal + executor; pause/resume | 00 | Invalid ranges/currencies/unknown fields rejected; existing configs unchanged; activation needs approve+confirm; digest mismatch refuses |
| 01b | USD micro-unit spend ledger: atomic reserve/settle/release/unknown/resolve; account-scoped caps; stale price; idempotency; kill switch; `growth` CLI | 01a | Exact cap ok, +1 unit refused; multi-process race; crash/restart; unknown retains reserve; zero-budget dry run; pause blocks |
| 02a | Contact/evidence model, protected payload store, suppression list, dedupe, provider interface + mock/CSV adapters | 01 | Dup collapse; stale/unlicensed/unverified evidence cannot enter send queue; no PII in log |
| 02b | Deterministic fit scoring (weights per spec, config-driven), qualification queue, human pursue/no-value | 02a | Fixture ranks reproducibly; unknown = 0; <60 never queued |
| 03a | Draft/review roles with schema validation + injection fixtures; payload digest binding | 02 | Injection can't mutate state; review failure blocks; edit invalidates approval |
| 04a | Governed send action (`growth-campaign-send`), caps, suppression recheck, durable intent/ambiguity handling, mock transport | 01–03 | No double send; kill switch; unauthorized direct call refused |
| 04b | Feedback webhook (HMAC+replay), opt-out/bounce/complaint handling, auto-pause thresholds | 04a | Forged rejected; opt-out blocks all campaigns |
| 05a | Attribution join + aggregate report + Brief/Brain export (redacted, degraded-safe) | 03–04 | Synthetic funnel reconciles; replay-safe; deletion test |
| 05b | Operator CLI/web surfaces over the shared library | 05a | CLI/UI parity; CSRF/auth preserved |
| 06 | FutCo dry-run + experiment review pack | 00–05 | **Gate: human approval before any spend or real contact** |
