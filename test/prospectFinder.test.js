import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateProspectCandidate,
  readProspectInbox,
  collectProspectCandidates,
  recordProspectSignal,
  PROSPECT_SIGNAL_EVENT_TYPE
} from '../lib/event-sources/prospectFinder.js';
import { queryEvents, verifyEventChain } from '../lib/events/store.js';

function good(overrides = {}) {
  return {
    id: 'cand-001',
    company: 'Example Logistics Co',
    website: 'https://example.com',
    segment: 'regional logistics',
    painPoints: ['manual dispatch triage'],
    evidence: [{ url: 'https://example.com/careers', summary: 'hiring three dispatchers' }],
    claim: { probability: 0.3 },
    ...overrides
  };
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prospect-'));
}

test('valid candidate passes; contact fields and bad values are rejected', () => {
  assert.equal(validateProspectCandidate(good()).valid, true);
  assert.equal(validateProspectCandidate(good({ email: 'a@b.co' })).valid, false);
  assert.equal(validateProspectCandidate(good({ id: 'bad id!' })).valid, false);
  assert.equal(validateProspectCandidate(good({ painPoints: [] })).valid, false);
  assert.equal(validateProspectCandidate(good({ evidence: [{ url: 'javascript:alert(1)', summary: 'x' }] })).valid, false);
  assert.equal(validateProspectCandidate(good({ claim: { probability: 1.5 } })).valid, false);
});

test('inbox reports invalid lines instead of dropping them silently', () => {
  const dir = tmp();
  const file = path.join(dir, 'inbox.jsonl');
  fs.writeFileSync(file, [JSON.stringify(good()), 'not json', JSON.stringify(good({ id: 'x y' }))].join('\n'));
  const { candidates, invalid } = readProspectInbox(file);
  assert.equal(candidates.length, 1);
  assert.deepEqual(invalid.map((i) => i.line), [2, 3]);
  assert.deepEqual(readProspectInbox(path.join(dir, 'missing.jsonl')), { candidates: [], invalid: [] });
});

test('recording writes evidence then signal in one chain, and dedups on rerun', () => {
  const dir = tmp();
  const file = path.join(dir, 'inbox.jsonl');
  fs.writeFileSync(file, [JSON.stringify(good()), JSON.stringify(good({ id: 'cand-002' }))].join('\n'));

  const first = collectProspectCandidates(dir, file);
  assert.equal(first.fresh.length, 2);
  const { evidenceEvent, signalEvent } = recordProspectSignal(dir, first.fresh[0]);
  assert.equal(signalEvent.correlationId, evidenceEvent.correlationId);
  assert.equal(signalEvent.causationId, evidenceEvent.id);
  assert.equal(signalEvent.type, PROSPECT_SIGNAL_EVENT_TYPE);
  assert.equal(queryEvents(dir, { type: PROSPECT_SIGNAL_EVENT_TYPE }).length, 1);

  const second = collectProspectCandidates(dir, file);
  assert.deepEqual(second.fresh.map((c) => c.id), ['cand-002']);
  assert.equal(verifyEventChain(dir).valid, true);
});

test('max caps how many candidates are promoted per run', () => {
  const dir = tmp();
  const file = path.join(dir, 'inbox.jsonl');
  fs.writeFileSync(file, [1, 2, 3].map((n) => JSON.stringify(good({ id: `c${n}` }))).join('\n'));
  assert.equal(collectProspectCandidates(dir, file, { max: 2 }).fresh.length, 2);
});
