// CORP-GROWTH-07: shared HTTP plumbing for data-provider adapters. Never called by campaign code directly; adapters
// are only reachable through runProviderOperation (reserve -> call -> settle).
//
// Rules enforced here:
//  - the fetch implementation is INJECTED (tests pass a fake; no test ever touches the network);
//  - a secret never appears in an error message, URL or log line (headers are the only place a key goes);
//  - a failure is `notCharged` only when the provider's documented behaviour proves no charge (auth/validation/limit
//    errors). Timeouts, network errors, 5xx and unparseable bodies are AMBIGUOUS: the worst case stays reserved.
const MAX_BODY_CHARS = 1_000_000;

export class AdapterError extends Error {
  constructor(message, { code = 'error', status = null, notCharged = false, retryAfterSeconds = null } = {}) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.status = status;
    this.notCharged = notCharged === true;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function requireSecret(value, label) {
  if (typeof value !== 'string' || value.trim().length < 8) throw new Error(`${label}: an API key is required (read it from the environment, never from config)`);
  return value.trim();
}

export function requireCreditValue(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label}: creditValueMicrousd must be a positive integer (the operator-attested value of one credit)`);
  return value;
}

// Returns { status, headers, json }. `json` is null for an empty body. Never throws on HTTP status; throws AdapterError
// (ambiguous) on timeout, network failure or an unparseable body.
export async function requestJson({ fetchImpl, url, method = 'GET', headers = {}, body, timeoutMs = 15_000 }) {
  if (typeof fetchImpl !== 'function') throw new Error('requestJson: a fetch implementation is required');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { method, headers, body, signal: controller.signal, redirect: 'error' });
  } catch (cause) {
    // Deliberately do not include `cause.message`: some fetch errors echo the request URL.
    throw new AdapterError(controller.signal.aborted ? 'provider request timed out' : 'provider request failed (network)', { code: controller.signal.aborted ? 'timeout' : 'network' });
  } finally {
    clearTimeout(timer);
  }
  let text = '';
  try { text = await res.text(); } catch { throw new AdapterError('provider response could not be read', { code: 'bad-response', status: res.status }); }
  if (text.length > MAX_BODY_CHARS) throw new AdapterError('provider response too large', { code: 'bad-response', status: res.status });
  let json = null;
  if (text.trim() !== '') {
    try { json = JSON.parse(text); } catch {
      if (res.status >= 200 && res.status < 300) throw new AdapterError('provider returned a non-JSON success body', { code: 'bad-response', status: res.status });
    }
  }
  return { status: res.status, headers: res.headers, json };
}

export const retryAfter = (headers) => {
  const raw = headers?.get?.('retry-after');
  if (raw === null || raw === undefined || String(raw).trim() === '') return null; // Number(null) would be 0
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : null;
};

// Untrusted provider text: strings only, trimmed, length-capped, control characters removed.
export function cleanText(value, max = 200) {
  if (typeof value !== 'string') return null;
  const t = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return t === '' ? null : t.slice(0, max);
}

export const httpUrlOrNull = (value) => (typeof value === 'string' && /^https?:\/\/[^\s]+$/i.test(value.trim()) ? value.trim().slice(0, 500) : null);

export const isoOrNull = (value) => {
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
