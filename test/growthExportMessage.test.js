// CORP-GROWTH-07: exporting an approved message to a private file. Synthetic prospect, scripted models, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { exportMessage } from '../lib/growth/exportMessage.js';
import { createDraftProposal } from '../lib/growth/drafting.js';
import { suppressEmail } from '../lib/growth/suppression.js';
import { loadDraft } from '../lib/growth/draftStore.js';
import { readAllEventRecords } from '../lib/events/store.js';
import { NOW } from './helpers/growthFixtures.js';
import { pursuedProspect, scriptedModel, goodDraft, passReview } from './helpers/growthFlow.js';

async function drafted() {
  const s = pursuedProspect();
  const r = await createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef,
    drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) }, now: NOW });
  assert.equal(r.created, true);
  return { ...s, proposal: r.proposal };
}

test('export: writes the exact reviewed body, private, and sends/records nothing', async () => {
  const s = await drafted();
  const before = readAllEventRecords(s.dataDir).length;
  const r = exportMessage(s.dataDir, { proposalId: s.proposal.id });
  const draft = loadDraft(s.dataDir, s.proposal.payload.payloadDigest);
  assert.equal(fs.readFileSync(r.file, 'utf8').trimEnd(), draft.body.trimEnd());
  assert.equal(r.to, draft.to);
  assert.equal(r.subject, draft.subject);
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  assert.ok(r.links.length >= 1, 'lists the links so the operator can see them');
  assert.equal(readAllEventRecords(s.dataDir).length, before, 'writes no events');
  assert.ok(!fs.readFileSync(`${s.dataDir}/events.jsonl`, 'utf8').includes(draft.to));
});

test('export: refuses a suppressed contact, an unknown proposal and a tampered draft', async () => {
  const s = await drafted();
  assert.throws(() => exportMessage(s.dataDir, { proposalId: 'nope' }), /No proposal/);
  const draft = loadDraft(s.dataDir, s.proposal.payload.payloadDigest);
  const file = `${s.dataDir}/growth/drafts/${s.proposal.payload.payloadDigest}.json`;
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace(draft.subject, `${draft.subject} edited`));
  assert.throws(() => exportMessage(s.dataDir, { proposalId: s.proposal.id }), /digest mismatch|altered/i);
  fs.writeFileSync(file, original);
  suppressEmail(s.dataDir, draft.to, 'opt-out', 'test');
  assert.throws(() => exportMessage(s.dataDir, { proposalId: s.proposal.id }), /suppressed/);
});
