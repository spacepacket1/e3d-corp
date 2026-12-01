# CORP-GROWTH-02b — Deterministic fit scoring, qualification, human pursue/no-value

Stacked on 02a. No model calls, network, spend or email. A model/operator supplies **facts**; code applies the weights.

## What shipped
- `lib/growth/fitScoring.js` — spec weights (AI coding use 25, multi-model 20, agentic 20, team fit 15, review need 10, expansion 10; sum 100), level `documented`=full / `partial`=half / `none`,`unknown`=0; team fit full only for 2–50. A positive claim needs a valid `evidenceId` from the contact's stored evidence and a ≤300-char excerpt, otherwise it earns **zero** with a recorded reason. Weights/threshold overridable in private `icp.scoring` (validated; weights sum to 100). Default threshold 60.
- Qualification = score ≥ threshold **and** documented agentic fit **and** a currently eligible (permitted, verified, unsuppressed) contact.
- `lib/growth/qualification.js` — `applyFitFacts` (re-checks eligibility every time, so a later opt-out disqualifies), `rankProspects` (qualified only; ties by company domain, then ref — reproducible and salt-independent), `decideProspect` (`pursue` only if qualified; `no-value` always; reason + actor required; logs `growth.prospect.decided`). Nothing is sent.
- Chain events hold scores, levels, evidence ids and scorer version only; excerpts/names/addresses stay in the protected payload.
- CLI: `growth facts|rank|decide`.

## Mapping to existing score semantics
Prospect fit is a **separate explainable subscore** (`growth.fit.assessed`), not an Opportunity: creating one opportunity per prospect would distort generic opportunity ranking. Phase 3 turns `pursue` decisions into reviewable proposals, so the existing Event → Opportunity → Proposal → Decision chain is preserved there.

## Acceptance → tests (`test/growthQualification.test.js`, 10 tests)
Fixture dataset ranks identically for forward/reversed input; weak leads (partial agentic, empty facts) never queued; unknown earns zero; uncited/oversized/invalid facts earn zero; per-campaign weights/threshold; ineligible contact never qualifies; opt-out after scoring disqualifies on re-score; pursue refused for unqualified; chain has no excerpts/PII. Suite 569 → 579.

## Known limitations
- Who produces facts is Phase 3 (model skill, untrusted-input handling, review). Until then facts are operator-supplied JSON.
- `partial` is half credit by design (spec gave weights, not partial semantics) — flag for owner review.
- Evidence ids are hashes of provider/url/time; an evidence item re-imported at a later time gets a new id (old facts then cite stale ids and score zero until re-applied).
- Candidate-expansion limits come from `maxContacts` and the ledger; there is no separate per-run discovery cap yet.
