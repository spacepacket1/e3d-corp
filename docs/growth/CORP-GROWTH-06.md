# CORP-GROWTH-06 — Pilot pack (dry run, decision gate, audit) — stops at the live gate

No live cohort was run, nothing was sent, nothing was spent. See `LIVE-PILOT-GATE.md`.

## What shipped
- `growth dry-run` / `lib/growth/dryRun.js`: a SIMULATION of the full pipeline on synthetic prospects (11 valid + deliberately bad rows: unverified, personal address, foreign, research-only, suppressed, second contact at one company) in a throwaway directory. Operator steps are played by the harness and labelled SIMULATED. Ten checks, including the daily cap (10 accepted, 11th refused), sandbox-only delivery, required postal address / opt-out / opaque link, zero spend and no PII in the chain.
- `growth gate [--record]` / `lib/growth/gate.js`: the spec's *proposed* decision gate (≥3 attributable registrations, ≥1 activated, zero complaints, ≤$50, 14 days after the last send) returning `no-data | too-early | unmeasured | targets-met | targets-missed` with caveats (trial targets, directional only, compare with inbound). It informs a human; it never expands a cohort or raises a budget. `--record` stores an aggregate-only `growth.experiment.reviewed` event.
- `growth audit <contactRef>`: replayable per-prospect trail from signal to outcome (refs and hashes only).
- `examples/acquisition.live-pilot.example.json` (sanitized, inactive template), README section, `LIVE-PILOT-GATE.md`.

## Real bugs the dry run caught (that 640 unit tests had not)
1. Namespaced provider ids such as `transport:ses` were rejected by the config validator, so **sending could never have been enabled through a validated real config** (my fixtures bypassed validation). Fixed; test now runs the real validators on a realistic policy.
2. One dry-run check was vacuous on an empty outbox ("every message…"); fixed and an explicit non-empty check added. Another check I wrote was a no-op (`|| true`); replaced with a real log scan.

## Acceptance → tests (`growthPilotPack`, 8; suite 648 → 656)
Dry run passes end to end and cleans up · kept directory has a valid chain and no `@` · CLI dry-run needs no instance · realistic policy passes real validators · gate verdict ladder with caveats · complaint/over-budget/unresolved each block "targets-met" · review recorded aggregate-only and needs a reviewer · audit replay in order with refs only.

## Not done (needs a human; see the gate doc)
Live research cohort, any send, provider/domain/SES setup, Pilot telemetry change, Brief/Brain consumer interfaces, Experience assembly of the experiment outcome (the gate event is recorded; mapping it into `lib/experience` is left for when there is a real outcome to map).
