# CORP-GROWTH-04b — Authenticated feedback ingestion, opt-out/bounce/complaint handling

Stacked on 04a. Route: `POST /webhooks/growth-feedback` (machine-to-machine, before the basic-auth gate, like the other webhooks). Disabled unless `acquisition.feedback.secretEnvVar` names an env var that holds a secret (the config stores only the *name*).

## Trust model
- Valid `x-growth-signature: t=<unix>,v1=<hmac>` over `<t>.<rawBody>` (reuses the Stripe webhook's constant-time verifier), within ±5 minutes. Forged/unsigned/stale/tampered ⇒ 401 and **nothing is written** (no log spam from attackers).
- Strict schema (unknown fields ⇒ 400). Provider event ids are processed **at most once**, including under concurrent duplicate delivery (check + effects in one events-lock section).
- Provider message id must match an *accepted* send; otherwise 202, no state change.

## Effects (suppression first, all inside one critical section)
| Event | Effect |
|---|---|
| `delivered` | `growth.feedback.delivered` (accepted ≠ delivered) |
| soft bounce | `growth.feedback.soft-bounce`, no suppression |
| hard bounce | suppress address (instance-wide) → `hard-bounce`; auto-pause at policy threshold (default 2) |
| complaint | suppress → `complaint` → **immediate pause** regardless of configured threshold |
| auth-failure | `auth-failure` → **immediate pause** |
| reply | text kept only in `<dataDir>/growth/replies/` (0600, never in the chain); deterministic opt-out regex ⇒ suppress + `opt-out`; otherwise `replied` (unclassified). **No automatic response is ever sent.** |
| suppression write fails | `unsubscribe-failure` recorded, campaign paused, HTTP 500 so the provider retries |

Suppression is instance-wide and plus-tag-aware, so an opt-out applies to every campaign and blocks re-import (tested) and any queued send (send path re-checks suppression; 04a tests).

## Acceptance → tests (`test/growthFeedback.test.js`, 13 tests)
Forged/unsigned/wrong-secret/tampered/stale ⇒ rejected, log unchanged · 503 when unconfigured, 202 unmatched · strict schema · replay + 5 concurrent duplicates ⇒ one effect · accepted/delivered/bounce/reply stay separate facts · two hard bounces pause, one doesn't · complaint/auth-failure pause immediately despite high thresholds · opt-out suppresses across campaigns, text private, no PII in chain, no auto-reply · complaint blocks a queued approved send · non-opt-out reply recorded, not answered · suppression failure ⇒ pause + 500 · config validation · real HTTP round trip (no browser login, signature required, replay harmless). Suite 617 → 630.

## Known limitations
- No inbound-email or provider-specific parsing (SES/SNS format, etc.): the endpoint takes the normalized JSON above. A thin adapter per provider is needed once a transport is approved.
- Replies are not model-classified here (model calls cannot run inside the lock); `reply-classification` remains available for a separate non-blocking pass. The deterministic opt-out regex is English-only and can miss unusual phrasings — a human reads every reply.
- Hard-bounce threshold uses the policy value; "two" is the spec's proposed default, not a validated number.
- Domain-level suppression for repeat complaints is a manual `growth suppress --domain`.
- No independent E3D Pilot debate was run for this ticket: it reuses the existing signature verifier and adds no new authority; the main residual risks (forgery, replay) are covered by tests. A review is still recommended before enabling it against a real provider.
