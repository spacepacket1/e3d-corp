import assert from 'node:assert/strict';
import test from 'node:test';
import { readAllEventRecords, queryEvents } from '../lib/events/store.js';
import { candidatesFromCsv } from '../lib/growth/csvSource.js';
import { ingestCandidates } from '../lib/growth/intake.js';
import { getContact } from '../lib/growth/contactStore.js';
import { DEFAULT_WEIGHTS, DIMENSIONS, evidenceIdOf, scoreFit, qualify, validateScoringConfig } from '../lib/growth/fitScoring.js';
import { applyFitFacts, rankProspects, decideProspect } from '../lib/growth/qualification.js';
import { validateCampaignPolicy } from '../lib/growth/campaignPolicy.js';
import { suppressEmail } from '../lib/growth/suppression.js';
import { NOW, tmpDir, policy, config } from './helpers/growthFixtures.js';

const cfg = (extra = {}) => config([policy({ allowedSources: ['operator-csv'], ...extra })]);
const CSV = (rows) => `company,domain,email,name,title,source_url,jurisdiction,verification_status,verified_at,permitted\n${rows.join('\n')}`;
const line = (d) => `Co ${d},${d},cto@${d},Pat Example,CTO,https://${d}/about,US,valid,${NOW.toISOString()},yes`;

function seed(dir, domains, c = cfg()) {
  const rs = ingestCandidates(dir, c, 'camp-a', candidatesFromCsv(CSV(domains.map(line)), { importedAt: NOW }).candidates, { now: NOW });
  return Object.fromEntries(domains.map((d, i) => [d, rs[i].contactRef]));
}
// Facts citing the contact's real stored evidence.
function facts(dir, ref, spec) {
  const eid = evidenceIdOf(getContact(dir, ref).evidence[0]);
  return Object.entries(spec).map(([dimension, v]) => (dimension === 'teamFit'
    ? { dimension, teamSize: v, evidenceId: eid, excerpt: 'team page lists headcount' }
    : { dimension, level: v, evidenceId: eid, excerpt: `public statement about ${dimension}` }));
}
const FULL = { documentedAiCodingUse: 'documented', multiModelUse: 'documented', agenticSoftware: 'documented', teamFit: 12, reviewNeed: 'documented', expansionSignal: 'documented' };

test('spec weights sum to 100 and score exactly: full evidence = 100; partial = half; none/unknown = 0', () => {
  assert.equal(DIMENSIONS.reduce((n, d) => n + DEFAULT_WEIGHTS[d], 0), 100);
  const dir = tmpDir(); const ref = seed(dir, ['a.example'])['a.example'];
  const byId = new Map(getContact(dir, ref).evidence.map((e) => [evidenceIdOf(e), e]));
  const f = (spec) => scoreFit({ facts: facts(dir, ref, spec), evidenceById: byId });
  assert.equal(f(FULL).score, 100);
  assert.equal(f({ ...FULL, documentedAiCodingUse: 'partial' }).score, 87.5);
  assert.equal(f({ documentedAiCodingUse: 'none', multiModelUse: 'unknown' }).score, 0);
  assert.equal(f({ teamFit: 51 }).score, 0);
  assert.equal(f({ teamFit: 1 }).score, 0);
  assert.equal(f({ teamFit: 2 }).score, 15);
  assert.equal(f({ teamFit: 50 }).score, 15);
  assert.equal(scoreFit({ facts: [], evidenceById: byId }).score, 0);
});

test('a positive claim with no valid citation or excerpt earns zero (nothing fabricated)', () => {
  const dir = tmpDir(); const ref = seed(dir, ['a.example'])['a.example'];
  const byId = new Map(getContact(dir, ref).evidence.map((e) => [evidenceIdOf(e), e]));
  const eid = evidenceIdOf(getContact(dir, ref).evidence[0]);
  const bad = [
    { dimension: 'agenticSoftware', level: 'documented', evidenceId: 'deadbeefdead', excerpt: 'x' },
    { dimension: 'multiModelUse', level: 'documented', evidenceId: eid, excerpt: '' },
    { dimension: 'reviewNeed', level: 'documented', evidenceId: eid, excerpt: 'y'.repeat(301) },
    { dimension: 'expansionSignal', level: 'sure!', evidenceId: eid, excerpt: 'z' },
    { dimension: 'documentedAiCodingUse', level: 'documented' }
  ];
  const r = scoreFit({ facts: bad, evidenceById: byId });
  assert.equal(r.score, 0);
  assert.ok(r.breakdown.every((b) => b.points === 0));
});

test('qualification needs threshold AND documented agentic fit AND an eligible contact', () => {
  const full = { score: 80, breakdown: [{ dimension: 'agenticSoftware', level: 'documented' }], threshold: 60, eligible: true };
  assert.equal(qualify(full).qualified, true);
  assert.equal(qualify({ ...full, score: 59.99 }).qualified, false);
  assert.equal(qualify({ ...full, breakdown: [{ dimension: 'agenticSoftware', level: 'partial' }] }).qualified, false);
  assert.equal(qualify({ ...full, eligible: false }).qualified, false);
});

test('fixture dataset ranks reproducibly regardless of input order; weak leads are never queued', () => {
  const domains = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example', 'f.example'];
  const profile = {
    'a.example': FULL,
    'b.example': { ...FULL, documentedAiCodingUse: 'partial', reviewNeed: 'none' },
    'c.example': { ...FULL, teamFit: 200, expansionSignal: 'unknown' },
    'd.example': { documentedAiCodingUse: 'documented', agenticSoftware: 'partial' },
    'e.example': { ...FULL, multiModelUse: 'documented', teamFit: 5 },
    'f.example': {}
  };
  const run = (order) => {
    const dir = tmpDir(); const refs = seed(dir, order);
    // refs are salt-dependent, so compare by domain
    for (const d of order) applyFitFacts(dir, cfg(), 'camp-a', refs[d], facts(dir, refs[d], profile[d]), { now: NOW });
    return rankProspects(dir, 'camp-a').map((r) => [r.companyDomain, r.score]);
  };
  const one = run(domains);
  const two = run([...domains].reverse());
  assert.deepEqual(one, two);
  assert.deepEqual(one.map(([d]) => d), ['a.example', 'e.example', 'b.example', 'c.example'].filter((d) => one.some(([x]) => x === d)));
  assert.ok(one.every(([, s]) => s >= 60));
  assert.ok(!one.some(([d]) => ['d.example', 'f.example'].includes(d)), 'weak leads must not fill the quota');
  assert.equal(one[0][1], 100);
});

test('equal scores tie-break deterministically by company domain, independent of the instance salt', () => {
  const dir = tmpDir(); const refs = seed(dir, ['p.example', 'q.example', 'r.example']);
  for (const d of Object.keys(refs)) applyFitFacts(dir, cfg(), 'camp-a', refs[d], facts(dir, refs[d], FULL), { now: NOW });
  assert.deepEqual(rankProspects(dir, 'camp-a').map((r) => r.companyDomain), ['p.example', 'q.example', 'r.example']);
});

test('an ineligible contact cannot qualify however good the fit; suppression after scoring is caught on re-score', () => {
  const dir = tmpDir();
  const unverified = `Co u.example,u.example,cto@u.example,Pat,CTO,https://u.example,US,unknown,,yes`;
  const [r] = ingestCandidates(dir, cfg(), 'camp-a', candidatesFromCsv(CSV([unverified]), { importedAt: NOW }).candidates, { now: NOW });
  const res = applyFitFacts(dir, cfg(), 'camp-a', r.contactRef, facts(dir, r.contactRef, FULL), { now: NOW });
  assert.equal(res.score, 100);
  assert.equal(res.qualified, false);
  assert.ok(res.reasons.includes('no permitted, verified contact'));

  const refs = seed(dir, ['ok.example']);
  assert.equal(applyFitFacts(dir, cfg(), 'camp-a', refs['ok.example'], facts(dir, refs['ok.example'], FULL), { now: NOW }).qualified, true);
  suppressEmail(dir, 'cto@ok.example', 'opt-out', 't');
  assert.equal(applyFitFacts(dir, cfg(), 'camp-a', refs['ok.example'], facts(dir, refs['ok.example'], FULL), { now: NOW }).qualified, false);
  assert.equal(rankProspects(dir, 'camp-a').some((x) => x.companyDomain === 'ok.example'), false);
});

test('human decision: only qualified prospects can be pursued; no-value always allowed; decision shows in the ranking', () => {
  const dir = tmpDir(); const refs = seed(dir, ['good.example', 'weak.example']);
  applyFitFacts(dir, cfg(), 'camp-a', refs['good.example'], facts(dir, refs['good.example'], FULL), { now: NOW });
  applyFitFacts(dir, cfg(), 'camp-a', refs['weak.example'], facts(dir, refs['weak.example'], {}), { now: NOW });
  assert.throws(() => decideProspect(dir, cfg(), 'camp-a', refs['weak.example'], 'pursue', 'hunch', 'chris'), /only a qualified/);
  assert.throws(() => decideProspect(dir, cfg(), 'camp-a', refs['good.example'], 'pursue', '', 'chris'), /reason/);
  assert.throws(() => decideProspect(dir, cfg(), 'camp-a', refs['good.example'], 'maybe', 'r', 'chris'), /decision/);
  decideProspect(dir, cfg(), 'camp-a', refs['good.example'], 'pursue', 'fits the ICP', 'chris');
  assert.deepEqual(rankProspects(dir, 'camp-a').map((r) => r.decision), ['pursue']);
  decideProspect(dir, cfg(), 'camp-a', refs['good.example'], 'no-value', 'changed mind', 'chris');
  assert.equal(rankProspects(dir, 'camp-a')[0].decision, 'no-value');
  decideProspect(dir, cfg(), 'camp-a', refs['weak.example'], 'no-value', 'weak', 'chris');
});

test('events carry scores, levels and evidence ids only: no excerpts, names or addresses; every score is explainable', () => {
  const dir = tmpDir(); const refs = seed(dir, ['a.example']);
  applyFitFacts(dir, cfg(), 'camp-a', refs['a.example'], facts(dir, refs['a.example'], FULL), { now: NOW });
  const log = JSON.stringify(readAllEventRecords(dir));
  assert.doesNotMatch(log, /public statement|cto@|Pat Example/);
  const ev = queryEvents(dir, { type: 'growth.fit.assessed' })[0].payload;
  assert.equal(ev.scorerVersion, 'fit-v1');
  assert.equal(ev.breakdown.reduce((n, b) => n + b.points, 0), ev.score);
  assert.ok(ev.breakdown.filter((b) => b.points > 0).every((b) => typeof b.evidenceId === 'string'));
  assert.ok(getContact(dir, refs['a.example']).fit.facts[0].excerpt, 'excerpts live in the protected payload');
});

test('scoring config is validated and per-campaign (weights must sum to 100); defaults apply when absent', () => {
  assert.deepEqual(validateScoringConfig(undefined), []);
  assert.match(validateScoringConfig({ weights: { teamFit: 50 } }).join(), /sum to 100/);
  assert.match(validateScoringConfig({ weights: { nonsense: 1 } }).join(), /unknown dimension/);
  assert.match(validateScoringConfig({ threshold: 0 }).join(), /threshold/);
  assert.match(validateScoringConfig({ extra: 1 }).join(), /not supported/);
  assert.equal(validateCampaignPolicy(policy({ icp: { scoring: { threshold: 70, weights: { teamFit: 10, reviewNeed: 15 } } } })).valid, true);
  assert.equal(validateCampaignPolicy(policy({ icp: { scoring: { threshold: 101 } } })).valid, false);
  const dir = tmpDir();
  const strict = cfg({ icp: { scoring: { threshold: 95 } } });
  const refs = seed(dir, ['a.example'], strict);
  const r = applyFitFacts(dir, strict, 'camp-a', refs['a.example'], facts(dir, refs['a.example'], { ...FULL, expansionSignal: 'partial' }), { now: NOW });
  assert.equal(r.score, 95);
  assert.equal(r.qualified, true);
  const r2 = applyFitFacts(dir, strict, 'camp-a', refs['a.example'], facts(dir, refs['a.example'], { ...FULL, expansionSignal: 'none' }), { now: NOW });
  assert.equal(r2.qualified, false);
});

test('disabled / paused campaigns refuse scoring and decisions', () => {
  const dir = tmpDir();
  assert.throws(() => applyFitFacts(dir, { name: 'x' }, 'camp-a', 'ct_' + '0'.repeat(24), []), /Refused/);
  assert.throws(() => decideProspect(dir, { name: 'x' }, 'camp-a', 'ct_x', 'no-value', 'r', 'c'), /Refused/);
});
