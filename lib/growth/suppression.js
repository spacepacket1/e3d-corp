// CORP-GROWTH-02a: suppression list, instance-wide (applies across every campaign). Stored as events holding only
// keyed-hash tokens, so it is auditable, tamper-evident and carries no raw address.
import { appendEvent, queryEvents } from '../events/store.js';
import { domainToken, emailDomain, emailToken, normalizeEmail, canonicalDomain } from './identity.js';

export const SUPPRESSION_REASONS = Object.freeze(['opt-out', 'hard-bounce', 'complaint', 'manual', 'do-not-contact']);

function addToken(dataDir, kind, token, reason, source, append = (e) => appendEvent(dataDir, e)) {
  if (!SUPPRESSION_REASONS.includes(reason)) throw new Error(`reason must be one of ${SUPPRESSION_REASONS.join(', ')}`);
  return append({
    type: 'growth.suppression.added', source: `growth:${source ?? 'system'}`, subject: { type: 'suppression', id: token.slice(0, 16) },
    payload: { kind, token, reason }, correlationId: 'suppression'
  });
}

// Plus-addressing (name+tag@domain) reaches the same mailbox as name@domain, so suppression covers both forms.
export function stripPlusTag(email) {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const plus = local.indexOf('+');
  return plus > 0 ? `${local.slice(0, plus)}${email.slice(at)}` : email;
}

// `append` lets a caller already inside the events lock (the feedback webhook) write without re-taking it.
export function suppressEmail(dataDir, email, reason, source, append) {
  const e = normalizeEmail(email);
  if (!e) throw new Error('suppressEmail: invalid address');
  const forms = [...new Set([e, stripPlusTag(e)])];
  let last;
  for (const form of forms) last = addToken(dataDir, 'email', emailToken(dataDir, form), reason, source, append);
  return last;
}

export function suppressDomain(dataDir, domain, reason, source, append) {
  const d = canonicalDomain(domain);
  if (!d) throw new Error('suppressDomain: invalid domain');
  return addToken(dataDir, 'domain', domainToken(dataDir, d), reason, source, append);
}

// True if the address (or its whole domain) is suppressed. Append-only: there is no un-suppress in this ticket.
export function isSuppressed(dataDir, email) {
  const e = normalizeEmail(email);
  if (!e) return true; // an unparseable address is never contactable
  const tokens = new Set(queryEvents(dataDir, { type: 'growth.suppression.added' }).map((ev) => ev.payload.token));
  return tokens.has(emailToken(dataDir, e)) || tokens.has(emailToken(dataDir, stripPlusTag(e))) || tokens.has(domainToken(dataDir, emailDomain(e)));
}
