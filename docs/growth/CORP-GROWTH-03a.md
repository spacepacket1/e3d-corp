# CORP-GROWTH-03a — Skills, reviewable proposals, payload-digest binding

Stacked on 02b. **Nothing here can send email.** The new send proposal type has no executor until CORP-GROWTH-04; approval alone cannot send (tested). Mock models only in tests; no network.

## What shipped
- **Skills** (`lib/growth/skills/*`, versioned, no tools/secrets/state access): `company-research` (facts must cite a supplied source and quote it verbatim), `message-draft`, `independent-review`, `reply-classification` (deterministic opt-out regex runs first and wins). Existing structured-role pattern used; the Pilot-skills interface is unverified, so none is assumed.
- Output is accepted only with **exact keys** (any extra field rejects the whole response); external text is wrapped `<untrusted>` with embedded closing tags stripped.
- **Draft validation:** one `{{CTA}}` token, no URLs/emails/placeholders/markup, deny-lists (false familiarity/affiliation, overclaims, sensitive attributes, fake `Re:`), length limits, citations must be the contact's real evidence. **Code, not the model,** inserts the CTA URL (`https` policy host + opaque HMAC `?c=` token — no address in the URL) and appends sender identity, postal address and opt-out line (new required `messaging` policy block).
- **Independent review:** a *different provider* must return `pass`; reviewer cannot approve; pass-with-block-finding ⇒ block; invalid output/unavailable reviewer ⇒ no proposal.
- **Proposal type `growth-campaign-send`, level 4** (approve + separate confirm; policy v11), payload = opaque refs + sha256 digest, no address/body. Exact message in a content-addressed 0600 store, re-verified on load. Edits change the digest, so need a new proposal and decision.
- `assertSendableDraft` — the check Phase 4 must run immediately before transport: approved proposal, digest intact, policy digest unchanged, campaign active (not paused), human `pursue` still current, contact still verified/eligible/**unsuppressed**.
- `renderPreview` / `growth preview <proposalId>`: exact rendered email for the human, control characters made visible.
- Model calls are metered through the ledger (paid models settle at their declared per-call max; refused ⇒ model never called; retries need an explicit new attempt).

## Acceptance → tests (`growthSkills`, `growthDrafting`: 20 tests)
Schemas validated (every unsafe draft pattern); prompt-injection fixtures (hostile evidence, manipulated drafter and reviewer) change no state, write only a rejection event, trigger no send; review failure (block/revise/invalid/overreach/unavailable) blocks the proposal; altered body/recipient/subject ⇒ digest mismatch; post-approval suppression, policy change and pause each refuse; mock skills run with no external dependency. Suite 579 → 600.

## Independent review (E3D Pilot quick debate, 4 vendors, majority / proceed-with-caution, 283 credits)
Consensus: the pipeline protects **integrity, not truth**. Attacker-authored page text can be quoted verbatim into a draft; regexes and the verbatim check are partial and give some false confidence; digests do not prove claims are accurate.
Done in this PR: human preview of the exact message; sanitizing reviewer findings (addresses, links, markup, control/bidi chars) before storage.
**Required before any live send (not done here):**
1. A human actually reads the preview (approver-fatigue risk: log approval latency; consider sampling).
2. Red-team/canary suite incl. paraphrased and non-English injection; canary tokens in prospect data.
3. Per-domain and global rate caps and the kill switch wired into the send path (CORP-GROWTH-04).
4. Prefer reviewer and drafter from **different vendor families** — this code only enforces different provider *names*.
Dissent: Gemini/xAI wanted an extra LLM-judge/third classifier before `pursue`; Gemini also wanted zero-trust URL generation (already satisfied: the model cannot emit URLs). Extra judge not adopted; owner call.

## Known limitations
- CLI to run drafting against real LLM providers is not wired (needs owner's provider choice, and the paid-model price-quote story is an operator attestation). Library API is complete and tested.
- Deny-lists are English-only and brittle by nature.
- Facts' truth is unverified beyond provenance; scoring and the human decision still gate them.
