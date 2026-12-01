# Feature ticket: campaign-token attribution events from Pilot (pilot.e3d.ai)

Status: **proposed spec, not implemented, no production change made.** Following the spec-first workflow: refine with reviewers, then hand to the spec runner. Nothing here should be deployed without explicit approval.

## Why
E3D-Corp's acquisition experiment can only judge outcomes if the product reports which signups came from which outreach message. Today Pilot's metrics reach Corp as aggregates only (`lib/event-sources/pilotMetrics.js`), so registrations/activation from a campaign are *unmeasurable*; the funnel report and the experiment gate say so rather than showing zeros.

## Contract (already built on the Corp side; see CORP-GROWTH-05)
Pilot sends a signed batch to Corp: `POST <corp>/webhooks/growth-attribution`, header `x-growth-signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<rawBody>">`, body `{"events":[{"eventId":"<8-128 safe chars, unique & stable>","token":"a<20 hex>","kind":"registration|first-collaboration|repeat-use|paid-conversion","occurredAt":"<ISO>"}]}` (≤500 events). Corp attributes only tokens it issued for messages actually sent, ignores events older than the message, dedupes on `eventId`, and reports everything else as *unattributed*.

## Scope (Pilot side; repo location of the browser routes to be confirmed — `e3d-pilot-cloud` owns accounts/ledger/billing, the `/signup` page lives in the platform repository)
1. **Capture:** on landing, if the URL has `?c=<token>` matching `^a[0-9a-f]{20}$`, keep it in a first-party, same-site cookie (≤30 days) or `sessionStorage`; discard anything else. Never log or forward the raw query string; keep the existing `Referrer-Policy: no-referrer`.
2. **Bind at signup:** send the token with `POST /auth/signup`; store it on the account row as `campaign_token` (nullable, opaque, no email, written once).
3. **Emit** (outbox table → worker → signed POST, retried with the same `eventId`):
   - `registration` — email verified (not merely submitted).
   - `first-collaboration` — first successfully completed debate/review or MCP workflow.
   - `repeat-use` — each later successful use (Corp counts one within 7 days after registration).
   - `paid-conversion` — first paid pack/subscription.
4. **Safety:** behind a feature flag, default off; secret from an env var; payload carries no email/name/IP; accounts without a token emit nothing; deletion of an account removes `campaign_token` and any pending outbox rows.
5. **Privacy copy:** a one-line disclosure wherever the first-party cookie is set, if one is used.

## Acceptance
Unit tests for token validation (malformed/oversized/injected values dropped); signup binds the token once; each event kind emitted exactly once per account/kind (idempotent `eventId`); retry after a 5xx re-sends the same ids; forged-secret and clock-skew behaviour against a stub receiver; no PII in payloads; flag off ⇒ zero outbound calls; end-to-end against Corp's `growth-attribution` handler in a sandbox with a test secret.

## Open questions
Where exactly the signup page and cookie logic live; whether a cookie banner already exists; whether "first successful collaboration" has an existing event to hang on; secret rotation; whether Corp should be reached over its public URL or the existing ssh metrics channel.
