# CORP-GROWTH-00 — Repository discovery and design reconciliation

Status: complete for code inspection. Provider/legal checks are listed as **blockers**, not resolved.
Spec: `e3d-corp-futco-customer-acquisition-spec.md` v0.1 (2026-11-30). Baseline: `npm test` → 512 pass / 0 fail (Node v26.7.0, no network, no paid calls, no sends).

No `CLAUDE.md`/`AGENTS.md` exists in this repo (only the user's global one). The README is accurate where checked against code; deviations are called out below.

## 1. Verified current contracts (paths inspected)

| Area | Path | What the code actually does |
|---|---|---|
| Event store | `lib/events/store.js`, `lib/store/appendOnlyLog.js` | One `events.jsonl` per instance, sha256 hash chain, `causationId` must reference an existing event. **Every append re-reads the whole file** (O(n)) under an exclusive `wx` lockfile (`.events.lock`). |
| Lock semantics | `appendOnlyLog.js` `withFileLock` | Non-reentrant; 5 s acquire timeout; a lock older than 30 s is **stolen**. Single-host only (local filesystem). |
| Authority | `lib/authority/policy.js` | `ACTION_POLICY` (version 9) maps type → level; `assertProposalAuthorized` fails closed on unknown type/mismatch/non-approved. Level 2 executes in the approving call; 3–4 need `confirmAndExecute`. |
| Decisions | `lib/decisions/decide.js` | `decideProposal` runs the level-2 executor **inside** `withEventsLockAsync`, passing `ctx.appendEvent` (within-lock variant). `confirmAndExecute` runs level-3/4 executors **outside** the lock. |
| Proposals | `lib/proposals/{create,schema,store}.js` | `createProposal` derives level from policy; per-type payload normalizers live in `schema.js` and refuse unknown fields (pattern: `pilotRetentionNudgeSchema.js`). Payload is not digest-bound today. |
| Executors | `lib/actions/registry.js`, wired in `lib/cli.js:47-56` | In-process registry; each executor calls `assertProposalAuthorized` first. |
| Outreach | `lib/actions/sendOutreach.js`, `lib/outreach/sesTransport.js` | Level 2. Dedupe only by `correlationId` (`outreach.sent`). Sender from `outreach.fromEmail`. **No** suppression list, daily/total caps, opt-out text, identity validation, feedback ingestion, ambiguity handling (an SES error after a possible send is simply thrown) or digest binding. |
| Send payload in log | `sendOutreach.js` | `outreach.sent` stores raw `to`, `subject`, `body` in the hash-chained log. Incompatible with the spec's deletable-PII requirement for campaigns. |
| Outreach drafting | `lib/roles/communicator.js`, `prospectOutreachDraft.js`, `ops/reports/runProspectSequence.js` | Communicator drafts a single level-2 `send-outreach`. The HVAC prospect scripts (hard-coded `hvac-sandbox`, `outreach@e3d.ai`) draft Day 4/6/8/11/15 **follow-ups** — contradicts "one message, no follow-ups". Not reused. |
| Scoring | `lib/opportunities/scoring.js`, `lib/research/icpScoring.js` | Generic score = confidence/evidence/recency × type weight. `icpScoring.js` is deterministic but HVAC-specific. Phase 2 needs its own rubric with the same pattern (model returns facts, code scores). |
| Research | `lib/research/adapter.js`, `webSearch.js`, `knowledgeBaseMcp.js` | Adapter appends `evidence.gathered`; degraded providers recorded. No contact-enrichment adapter exists. |
| Budget | `lib/llm/budget.js` | Reserve/settle/fold under the events lock — the right *pattern*, but units are **tokens**, period is **daily**, unlimited providers allowed, reservation size is a constant. Not usable for a USD lifetime cap. |
| Ad spend | `lib/actions/adMandate*.js`, `lib/decisions/autoDecideUnderMandate.js`, `adRiskPolicy` | Mandate/ceiling concept for Meta ads. Reusable *concept* (hard ceiling checked in code, level-3 activation); different currency/units and scope. Not reused directly. |
| Pilot telemetry | `lib/event-sources/pilotMetrics.js`, `lib/pilot/*` | Read-only **aggregate** metrics over ssh. No per-visitor/campaign-token attribution contract. Blocker for Phase 5 attribution (see §5). |
| Config | `lib/config.js` `validateInstanceConfig` | Hand-rolled validator; **unknown top-level keys are accepted** → a new optional `acquisition` section is backward compatible. `.e3d-corp/config.schema.json` is a parallel (documentation) schema. |
| CLI / web | `lib/cli.js`, `lib/pilotCli.js`, `lib/web/server.js` | Subcommand modules take injected `{parseFlags, loadInstance}` (pattern for `growthCli.js`). Web: basic auth + CSRF, POST-only mutations, shared lib functions. |
| Instances | `.e3d-corp/instance/futco` (gitignored) | The FutCo instance. Real data stays there; this work never reads or commits it. |
| Evaluation | `lib/evaluation/metrics.js` | Counts from events, `n/a` on zero denominators — compatible with the spec's reporting rules. |

## 2. Reuse vs. build

**Reuse as-is:** event store + hash chain + lock; `createProposal`/`decideProposal`/`confirmAndExecute`; `assertProposalAuthorized`; action registry; role/LLM provider registry; research adapter; `n/a` metrics convention; Brief/Pilot hand-off conventions; web/CLI shared-library rule.

**Extend (additive):** `ACTION_POLICY` (new types, version bump); proposal schema (new payload normalizers); config validator (optional `acquisition` block); `ACTION_FIRED_EVENT_TYPES`; evaluation report (growth section, Phase 5).

**Build new (generic, company-agnostic, `lib/growth/`):** campaign policy + digest; USD micro-unit spend ledger with reservations; kill switch / pause fold; contact/evidence model with provenance and retention; suppression list; eligibility gate; message-digest binding; webhook ingestion; attribution join.

**Not built:** a new app, database, queue, CRM or second state machine. `lib/growth/` is a library inside this repo; state lives in the existing event log (plus, in Phase 2/5, an access-controlled instance-side payload store for PII — see §3.2).

## 3. Design reconciliation (decisions)

1. **Ledger lives in the existing event store.** New event types `campaign.activated`, `campaign.paused`, `campaign.resumed`, `campaign.spend.reserved|settled|released|unknown|resolved`. Same hash chain, same lock, folded on read (like Opportunities). No parallel source of truth.
2. **PII never enters the hash chain.** `outreach.sent` already does; campaign events carry opaque `contactRef`s only. Raw prospect payloads go to a protected per-instance store (`<dataDir>/growth/contacts/`, mode 0600) with retention/deletion (Phase 2/5). Existing events are not rewritten.
3. **Concurrency.** Reservation = fold + append inside one `withEventsLock*` critical section (the `llm/budget.js` pattern). Caveats found in review that the design must respect:
   - The lock is non-reentrant and `decideProposal` already holds it when level-2 executors run → every growth guard has a **within-lock sync core** (`…WithinLock`) plus an async wrapper that takes the lock. A guard that tried to re-take the lock from an executor would deadlock for 5 s then fail.
   - Stale-lock theft after 30 s means a stalled holder could permit a double grant. Critical sections must therefore do **no network I/O**; they only fold and append. Documented as an invariant and tested (reserve never awaits a provider).
   - Single host only. Multi-host deployment is out of scope and is a blocker if ever needed.
4. **Authority mapping.** Campaign activation and every budget increase = new action type `growth-campaign-activation`, **level 3** (approve, then separate `confirm`), bound to a digest of the exact policy. Spec §3 says level-2 `send-outreach` semantics must not silently change; sends are Phase 4 and will be a *distinct* `growth-campaign-send` type (level decided then, recommendation: 4-style separate confirmation), leaving `send-outreach` untouched.
5. **Config alone cannot enable spending.** Config declares the policy (`enabled:false` default). Effective authority = config policy **and** a matching approved `campaign.activated` event (digest equality) **and** not paused. Editing the config afterwards invalidates the approval (fail closed).
6. **Fail closed everywhere:** unknown billing, stale price quote, unbounded/async provider without provider-side cap, shared-account uncertainty, lock timeout, and ambiguous settlement all refuse new spend and retain the worst-case reserve.

## 4. Authority & cost threat model

| # | Threat | Control (phase) |
|---|---|---|
| T1 | Parallel workers/cron overspend the cap | Reserve inside the events lock; integer micro-USD; multi-process test (P1) |
| T2 | Retry/crash double-charges or double-reserves | Stable idempotency key → same reservation; crash leaves reserve outstanding (P1) |
| T3 | Unknown provider response treated as free | `unknown` keeps worst-case reserved until a human resolves (P1) |
| T4 | Stale/incorrect price | Quote `asOf`+TTL required per reserve; stale refused (P1) |
| T5 | Shared provider account used by several campaigns | Account-scoped cap summed across campaigns (P1) |
| T6 | Usage-based/unbounded billing, auto top-up | Provider must declare `prepaid` or `per-call-max`; `unbounded`/auto-refill rejected by validation; no refill code path exists (P1) |
| T7 | Config edit raises cap silently | Approval digest binds cap; mismatch → refuse (P1) |
| T8 | Kill switch bypassed via CLI/UI/cron/direct executor | Single guard in library, called inside reserve and (P4) send; pause is a log event, checked immediately before each external operation (P1) |
| T9 | Overspend discovered after the fact | Actual > reserved is recorded truthfully and auto-pauses (P1) |
| T10 | Model prompt injection causes a send/state change | Skills have no tools/secrets; output validated; only deterministic code acts (P3) |
| T11 | Approval reused for edited message/recipient | Immutable payload digest; edit → new decision (P3/P4) |
| T12 | Emailing a suppressed/opted-out/bounced contact | Suppression checked at execution time, across campaigns (P4) |
| T13 | Forged feedback webhook / replay | HMAC + timestamp + nonce store (P4) |
| T14 | PII in tamper-evident log | Opaque refs only; protected payload store; deletion test (P2/P5) |
| T15 | Fabricated contacts/evidence | Only provider/operator-supplied records enter; unknown scores 0; provenance mandatory (P2) |
| T16 | Attribution inflated by coincident visits | Opaque token join only; dedupe; unattributed reported separately (P5) |

## 5. Blockers and unknowns (documented, not invented)

- **SES acceptable use:** unsolicited cold outreach through SES is likely not permitted (AWS AUP / SES policies). Unverified. Until the owner confirms a permitted transport or a consent-based channel, **Phase 4 live sending stays disabled**; sandbox/mock transport only.
- **Hunter / Apollo:** license, permitted use, US-only applicability, per-call max cost, rate limits, retention not verified. No real adapter ships; mock/manual-CSV first (P2).
- **Dedicated outreach domain, SPF/DKIM/DMARC, reply inbox, postal address:** not configured; owner decision.
- **Pilot telemetry per-campaign contract:** none exists (`pilot-metrics` is aggregate). Phase 5 attribution needs a pilot-side change (opaque `?c=<token>` capture and an extended metrics document); proposed, unverified.
- **E3D-Pilot skills integration / Brain / Brief interfaces:** not verifiable from this repo. Phase 3 uses existing structured roles with mock provider; Brain/Brief remain optional with a degraded flag.
- **Existing `outreach.sent` PII** and the `hvac-sandbox` scripts are out of scope and left unchanged.
- Spec ambiguity: "$50 includes … sending and incremental subscriptions" — implemented as: any chargeable operation, including mailbox/subscription purchases, must be reserved before purchase; sunk infrastructure is disclosed, not counted.

## 6. Feature flag, migration, rollback

- New optional `acquisition` config block; absent ⇒ all code paths inert; existing instances validate and behave identically (tested).
- `acquisition.enabled` default false; campaign `mode` default `dry-run`; live also needs an approved activation event.
- No data migration. Rollback = `growth pause` (or remove the block): history and ledger are retained, nothing is deleted.

## 7. Ticket plan

See `docs/growth/tickets.md`. Each ticket is a stacked, individually testable PR, disabled by default.
