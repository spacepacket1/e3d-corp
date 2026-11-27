import crypto from 'node:crypto';
import fs from 'node:fs';
import { appendEvent, queryEvents } from '../events/store.js';

// Event source for externally researched prospect candidates (for example the
// CogniChain prospect finder). Candidates arrive as JSON lines in an inbox file;
// this module validates them strictly, dedups against the event store, and
// records them as evidence + a signal so the normal opportunity engine turns
// them into Opportunities (web UI, daily digest). It never sends anything and
// never stores contact data: v1 deliberately rejects contact fields.

export const PROSPECT_SIGNAL_EVENT_TYPE = 'prospect.candidate.detected';

const MAX_TEXT = 2000;
const MAX_LIST = 20;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const FORBIDDEN_KEYS = ['email', 'emails', 'phone', 'phones', 'contact', 'contacts', 'linkedin', 'address'];

function isText(value, max = MAX_TEXT) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max;
}

function isHttpUrl(value) {
  if (!isText(value, 500)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export function validateProspectCandidate(candidate) {
  const errors = [];
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { valid: false, errors: ['candidate: must be an object'] };
  }
  for (const key of Object.keys(candidate)) {
    if (FORBIDDEN_KEYS.includes(key.toLowerCase())) {
      errors.push(`${key}: contact data is not accepted in v1`);
    }
  }
  if (typeof candidate.id !== 'string' || !ID_PATTERN.test(candidate.id)) errors.push('id: 1-128 chars of A-Za-z0-9._:-');
  if (!isText(candidate.company, 200)) errors.push('company: non-empty string up to 200 chars');
  if (candidate.website !== undefined && !isHttpUrl(candidate.website)) errors.push('website: must be an http(s) URL');
  if (candidate.segment !== undefined && !isText(candidate.segment, 200)) errors.push('segment: non-empty string up to 200 chars');
  if (!Array.isArray(candidate.painPoints) || candidate.painPoints.length === 0 || candidate.painPoints.length > MAX_LIST || !candidate.painPoints.every((p) => isText(p))) {
    errors.push('painPoints: 1-20 non-empty strings');
  }
  if (!Array.isArray(candidate.evidence) || candidate.evidence.length === 0 || candidate.evidence.length > MAX_LIST) {
    errors.push('evidence: 1-20 items required');
  } else if (!candidate.evidence.every((e) => e && typeof e === 'object' && isHttpUrl(e.url) && isText(e.summary))) {
    errors.push('evidence: each item needs an http(s) url and a summary');
  }
  if (candidate.claim !== undefined) {
    const claim = candidate.claim;
    const okProbability = claim && typeof claim.probability === 'number' && claim.probability >= 0 && claim.probability <= 1;
    if (!okProbability) errors.push('claim.probability: number between 0 and 1');
    if (claim && claim.claimId !== undefined && !isText(claim.claimId, 200)) errors.push('claim.claimId: non-empty string');
  }
  return { valid: errors.length === 0, errors };
}

// Reads the inbox. Invalid lines are reported, never silently dropped.
export function readProspectInbox(inboxPath) {
  if (!inboxPath || !fs.existsSync(inboxPath)) return { candidates: [], invalid: [] };
  const candidates = [];
  const invalid = [];
  const lines = fs.readFileSync(inboxPath, 'utf8').split('\n');
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalid.push({ line: index + 1, errors: ['not valid JSON'] });
      return;
    }
    const result = validateProspectCandidate(parsed);
    if (result.valid) candidates.push(parsed);
    else invalid.push({ line: index + 1, errors: result.errors });
  });
  return { candidates, invalid };
}

export function alreadyDetectedProspectIds(dataDir) {
  return new Set(queryEvents(dataDir, { type: PROSPECT_SIGNAL_EVENT_TYPE }).map((event) => event.subject?.id).filter(Boolean));
}

export function collectProspectCandidates(dataDir, inboxPath, { max = 20 } = {}) {
  const { candidates, invalid } = readProspectInbox(inboxPath);
  const seen = alreadyDetectedProspectIds(dataDir);
  const fresh = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    fresh.push(candidate);
    if (fresh.length >= Math.max(0, max)) break;
  }
  return { fresh, invalid };
}

// One candidate, one causal chain: its own correlationId, evidence first.
export function recordProspectSignal(dataDir, candidate) {
  const correlationId = crypto.randomUUID();
  const evidenceEvent = appendEvent(dataDir, {
    type: 'evidence.gathered',
    source: 'research.prospectFinder',
    subject: { type: 'research', id: crypto.randomUUID() },
    payload: {
      kind: 'prospect-finder-candidate',
      query: { candidateId: candidate.id },
      resultSummary: `prospect candidate ${candidate.id}: ${candidate.evidence.length} evidence item(s)`,
      result: { status: 'ok', provider: 'prospect-finder', candidate },
      degraded: false
    },
    causationId: null,
    correlationId
  });
  const signalEvent = appendEvent(dataDir, {
    type: PROSPECT_SIGNAL_EVENT_TYPE,
    source: 'prospect.finder',
    subject: { type: 'prospect-candidate', id: candidate.id },
    payload: {
      candidateId: candidate.id,
      company: candidate.company,
      website: candidate.website ?? null,
      segment: candidate.segment ?? null,
      painPoints: candidate.painPoints,
      evidenceUrls: candidate.evidence.map((e) => e.url),
      claim: candidate.claim ?? null
    },
    causationId: evidenceEvent.id,
    correlationId
  });
  return { evidenceEvent, signalEvent };
}
