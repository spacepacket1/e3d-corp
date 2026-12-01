import assert from 'node:assert/strict';
import test from 'node:test';
import { listProposals, getProposal } from '../lib/proposals/store.js';
import { decideProposal, confirmAndExecute } from '../lib/decisions/decide.js';
import { registerActionExecutor } from '../lib/actions/registry.js';
import { activateGrowthCampaign, proposeCampaignActivation } from '../lib/growth/activation.js';
import { createProposal } from '../lib/proposals/create.js';
import { getCampaignLedger, reserveSpend } from '../lib/growth/ledger.js';
import { ACTION_POLICY, AUTHORITY_LEVELS } from '../lib/authority/policy.js';
import { verifyEventChain, queryEvents } from '../lib/events/store.js';
import { growthCommand } from '../lib/growthCli.js';
import { NOW, USD, tmpDir, policy, config, req } from './helpers/growthFixtures.js';

registerActionExecutor('growth-campaign-activation', activateGrowthCampaign);

test('activation is a level-3 action: approval alone does not activate; spend stays refused until confirm', async () => {
  assert.equal(ACTION_POLICY['growth-campaign-activation'], AUTHORITY_LEVELS.FINANCIAL_ACTION);
  const dataDir = tmpDir(); const cfg = config([policy()]);
  const { proposal } = proposeCampaignActivation(dataDir, cfg, 'camp-a');
  assert.equal(proposal.authorityLevel, 3);

  const decided = await decideProposal(dataDir, proposal.id, 'approved', 'cap is right', 'chris', 'cli', cfg);
  assert.equal(decided.executed, false);
  assert.equal((await reserveSpend(dataDir, cfg, req(), { now: NOW })).code, 'not-activated');

  await confirmAndExecute(dataDir, proposal.id, 'chris', 'cli', cfg);
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').approvedCapMicrousd, 50 * USD);
  assert.equal((await reserveSpend(dataDir, cfg, req(), { now: NOW })).granted, true);
  assert.equal(verifyEventChain(dataDir).valid, true);
});

test('the executor refuses an unapproved proposal and a missing confirmation', async () => {
  const dataDir = tmpDir(); const cfg = config([policy()]);
  const { proposal } = proposeCampaignActivation(dataDir, cfg, 'camp-a');
  await assert.rejects(activateGrowthCampaign(proposal, { dataDir, instanceConfig: cfg, confirmedBy: 'x' }), /not approved/);
  await assert.rejects(activateGrowthCampaign({ ...proposal, status: 'approved' }, { dataDir, instanceConfig: cfg }), /separate confirmation/);
});

test('raising the cap in config after the proposal was made refuses activation', async () => {
  const dataDir = tmpDir(); const cfg = config([policy()]);
  const { proposal } = proposeCampaignActivation(dataDir, cfg, 'camp-a');
  await decideProposal(dataDir, proposal.id, 'approved', 'ok', 'chris', 'cli', cfg);
  const tampered = config([policy({ lifetimeBudgetMicrousd: 500 * USD })]);
  await assert.rejects(confirmAndExecute(dataDir, proposal.id, 'chris', 'cli', tampered), /policy changed/);
  assert.equal(getCampaignLedger(dataDir, cfg, 'camp-a').activated, false);
});

test('a budget increase is a new proposal; the old approval cannot cover it, and re-activation is idempotent per proposal', async () => {
  const dataDir = tmpDir();
  const cfg1 = config([policy({ lifetimeBudgetMicrousd: 10 * USD })]);
  const p1 = proposeCampaignActivation(dataDir, cfg1, 'camp-a').proposal;
  await decideProposal(dataDir, p1.id, 'approved', 'ok', 'chris', 'cli', cfg1);
  await confirmAndExecute(dataDir, p1.id, 'chris', 'cli', cfg1);
  await confirmAndExecute(dataDir, p1.id, 'chris', 'cli', cfg1); // replay: no second activation
  assert.equal(queryEvents(dataDir, { type: 'campaign.activated' }).length, 1);

  const cfg2 = config([policy({ lifetimeBudgetMicrousd: 20 * USD })]);
  assert.equal((await reserveSpend(dataDir, cfg2, req(), { now: NOW })).code, 'policy-changed');
  const p2 = proposeCampaignActivation(dataDir, cfg2, 'camp-a').proposal;
  assert.notEqual(p2.id, p1.id);
  await decideProposal(dataDir, p2.id, 'approved', 'more', 'chris', 'cli', cfg2);
  await confirmAndExecute(dataDir, p2.id, 'chris', 'cli', cfg2);
  assert.equal(getCampaignLedger(dataDir, cfg2, 'camp-a').approvedCapMicrousd, 20 * USD);
});

test('proposing is deterministic from config: invalid, dry-run and zero-budget campaigns cannot be proposed; duplicates collapse', () => {
  const dataDir = tmpDir();
  assert.throws(() => proposeCampaignActivation(dataDir, config([policy({ currency: 'EUR' })]), 'camp-a'), /invalid/);
  assert.throws(() => proposeCampaignActivation(dataDir, config([policy({ mode: 'dry-run' })]), 'camp-a'), /dry-run/);
  assert.throws(() => proposeCampaignActivation(dataDir, config([policy()]), 'missing'), /not configured/);
  const cfg = config([policy()]);
  const a = proposeCampaignActivation(dataDir, cfg, 'camp-a');
  const b = proposeCampaignActivation(dataDir, cfg, 'camp-a');
  assert.equal(b.alreadyProposed, true);
  assert.equal(listProposals(dataDir, { type: 'growth-campaign-activation' }).length, 1);
  assert.equal(getProposal(dataDir, a.proposal.id).status, 'pending');
});

test('a hand-built proposal payload with extra fields or a zero cap is rejected', () => {
  const dataDir = tmpDir();
  const base = { campaignId: 'camp-a', productId: 'p', policyVersion: 1, policyDigest: 'a'.repeat(64), lifetimeBudgetMicrousd: USD, mode: 'live' };
  const mk = (payload) => createProposal(dataDir, { type: 'growth-campaign-activation', payload, proposedBy: { role: 'r', provider: 'p', model: 'm' }, correlationId: 'c' });
  assert.throws(() => mk({ ...base, autoRefill: true }), /unsupported field/);
  assert.throws(() => mk({ ...base, lifetimeBudgetMicrousd: 0 }), /positive integer/);
  assert.throws(() => mk({ ...base, lifetimeBudgetMicrousd: 1.5 }), /positive integer/);
  assert.doesNotThrow(() => mk(base));
});

test('CLI: status and pause go through the library; resume needs a reason; disabled instances say so', async () => {
  const dataDir = tmpDir(); const cfg = config([policy()]);
  const lines = []; const errs = [];
  const deps = {
    parseFlags: (a) => Object.fromEntries(a.filter((x) => x.startsWith('--')).map((x, i, arr) => [x.slice(2), a[a.indexOf(x) + 1]?.startsWith('--') || a[a.indexOf(x) + 1] === undefined ? true : a[a.indexOf(x) + 1]])),
    loadInstance: () => ({ config: cfg, dataDir }),
    out: { write: (t) => lines.push(t) }, err: { write: (t) => errs.push(t) }
  };
  assert.equal(await growthCommand('status', ['--instance', 'x'], deps), 0);
  assert.match(lines.join(''), /camp-a.*activated=false/);
  assert.equal(await growthCommand('pause', ['camp-a', '--instance', 'x', '--reason', 'stop'], deps), 0);
  assert.equal((await reserveSpend(dataDir, cfg, req(), { now: NOW })).code, 'paused');
  assert.equal(await growthCommand('resume', ['camp-a', '--instance', 'x'], deps), 1);
  assert.match(errs.join(''), /--reason/);

  lines.length = 0;
  deps.loadInstance = () => ({ config: { name: 'x' }, dataDir });
  await growthCommand('status', ['--instance', 'x'], deps);
  assert.match(lines.join(''), /DISABLED/);
});
