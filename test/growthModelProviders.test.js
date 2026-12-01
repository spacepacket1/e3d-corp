// CORP-GROWTH-07: Anthropic/OpenAI model callers and `growth draft`. Fake network only; synthetic prospect.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildModelCaller } from '../lib/growth/modelProviders.js';
import { growthCommand } from '../lib/growthCli.js';
import { foldSpend } from '../lib/growth/ledger.js';
import { readAllEventRecords, queryEvents } from '../lib/events/store.js';
import { USD } from './helpers/growthFixtures.js';
import { pursuedProspect, goodDraft, passReview } from './helpers/growthFlow.js';

const AKEY = 'ANTHROPIC-KEY-1234567890';
const OKEY = 'OPENAI-KEY-1234567890';
const models = [
  { providerId: 'anthropic', accountId: 'acct-a', billing: 'prepaid', accountCapMicrousd: 2 * USD, maxCallMicrousd: 50_000 },
  { providerId: 'openai', accountId: 'acct-o', billing: 'prepaid', accountCapMicrousd: 2 * USD, maxCallMicrousd: 50_000 },
  { providerId: 'transport:mock', accountId: 'acct-t', billing: 'free' }
];
const env = { ANTHROPIC_API_KEY: AKEY, OPENAI_API_KEY: OKEY, OPENAI_MODEL: 'test-openai-model' };
const policyOnly = { campaignId: 'camp-a', allowedProviders: models };

// A fake network: routes by host, records every request, never touches a real one.
function network(handlers) {
  const seen = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    seen.push({ host: u.host, headers: init.headers ?? {}, body, url: String(url) });
    const out = handlers[u.host]?.(body) ?? { status: 500, json: {} };
    return new Response(JSON.stringify(out.json ?? {}), { status: out.status ?? 200 });
  };
  fetch.seen = seen;
  return fetch;
}
const anthropicText = (text) => ({ json: { content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } } });
const openaiText = (text) => ({ json: { choices: [{ message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 10 } } });

test('model callers: keys travel in headers only; OpenAI model is explicit; both reach the right host', async () => {
  const net = network({ 'api.anthropic.com': () => anthropicText('hello'), 'api.openai.com': () => openaiText('hi') });
  const a = buildModelCaller('anthropic', policyOnly, { env, fetch: net });
  const o = buildModelCaller('openai', policyOnly, { env, fetch: net });
  assert.equal((await a.call({ systemPrompt: 's', userPrompt: 'u' })).text, 'hello');
  assert.equal((await o.call({ systemPrompt: 's', userPrompt: 'u' })).text, 'hi');
  assert.equal(net.seen[0].headers['x-api-key'], AKEY);
  assert.equal(net.seen[1].headers.authorization, `Bearer ${OKEY}`);
  assert.equal(net.seen[1].body.model, 'test-openai-model');
  assert.equal('temperature' in net.seen[1].body, false, 'newer OpenAI models reject an explicit temperature, so none is sent');
  for (const r of net.seen) { assert.ok(!r.url.includes('KEY')); assert.ok(!JSON.stringify(r.body).includes('KEY')); }
});

test('model callers: refuse undeclared providers, missing keys, a missing OpenAI model, and uncapped paid providers', () => {
  assert.throws(() => buildModelCaller('anthropic', { ...policyOnly, allowedProviders: [] }, { env }), /not in campaign/);
  assert.throws(() => buildModelCaller('anthropic', policyOnly, { env: {} }), /ANTHROPIC_API_KEY/);
  assert.throws(() => buildModelCaller('openai', policyOnly, { env: { OPENAI_API_KEY: OKEY } }), /OPENAI_MODEL/);
  assert.throws(() => buildModelCaller('nope', policyOnly, { env }), /Unknown model provider/);
  const uncapped = { ...policyOnly, allowedProviders: [{ providerId: 'anthropic', accountId: 'a', billing: 'prepaid', accountCapMicrousd: USD }] };
  assert.throws(() => buildModelCaller('anthropic', uncapped, { env }), /maxCallMicrousd/);
});

test('model callers: errors are status-only (no provider text, no key) and uncharged statuses are marked', async () => {
  for (const [status, notCharged] of [[401, true], [429, true], [400, true], [500, false], [529, false]]) {
    const net = network({ 'api.anthropic.com': () => ({ status, json: { error: { message: `echo ${AKEY}` } } }) });
    const a = buildModelCaller('anthropic', policyOnly, { env, fetch: net });
    await assert.rejects(() => a.call({ systemPrompt: 's', userPrompt: 'u' }), (e) => {
      assert.equal(e.notCharged, notCharged, `status ${status}`);
      assert.ok(!e.message.includes(AKEY) && !e.message.includes('echo'));
      assert.match(e.message, new RegExp(`HTTP ${status}`));
      return true;
    });
  }
});

function draftDeps(s, net, dataDir = s.dataDir) {
  let out = ''; let err = '';
  return {
    deps: {
      out: { write: (t) => { out += t; } }, err: { write: (t) => { err += t; } }, fetch: net, env,
      parseFlags: (a) => Object.fromEntries(a.filter((x) => x.startsWith('--')).map((x) => [x.slice(2), a[a.indexOf(x) + 1]])),
      loadInstance: () => ({ config: s.cfg, dataDir })
    },
    text: () => out + err
  };
}

test('growth draft end to end: Anthropic drafts, OpenAI reviews, a send PROPOSAL is created, nothing is sent, nothing personal leaves', async () => {
  const s = pursuedProspect({ policyOverrides: { allowedProviders: models } });
  const net = network({ 'api.anthropic.com': () => anthropicText(goodDraft(s.evidenceId)), 'api.openai.com': () => openaiText(passReview) });
  const { deps, text } = draftDeps(s, net);
  const code = await growthCommand('draft', [s.contactRef, '--campaign', 'camp-a', '--drafter', 'anthropic', '--reviewer', 'openai', '--instance', 'x'], deps);
  assert.equal(code, 0, text());
  assert.match(text(), /Nothing has been sent/);
  assert.deepEqual(net.seen.map((r) => r.host), ['api.anthropic.com', 'api.openai.com']);

  // Neither provider is ever sent the contact's address or personal name.
  for (const r of net.seen) {
    const sent = JSON.stringify(r.body);
    assert.ok(!sent.includes('cto@acme.example') && !sent.includes('Pat Example'), `${r.host} must not receive personal data`);
  }
  // Both calls were reserved and settled in the ledger at the declared per-call max; keys never reach output or the chain.
  const settled = foldSpend(readAllEventRecords(s.dataDir), { campaignId: 'camp-a' }).reservations.filter((x) => x.state === 'settled' && ['anthropic', 'openai'].includes(x.providerId));
  assert.equal(settled.length, 2);
  assert.ok(settled.every((x) => x.actualMicrousd === 50_000));
  const chain = fs.readFileSync(path.join(s.dataDir, 'events.jsonl'), 'utf8');
  for (const t of [text(), chain]) assert.ok(!t.includes(AKEY) && !t.includes(OKEY));
  assert.equal(queryEvents(s.dataDir, { type: 'growth.send.completed' }).length, 0);
});

test('growth draft: the drafter and reviewer must differ; a failing provider creates no proposal and retains the worst case', async () => {
  const s = pursuedProspect({ policyOverrides: { allowedProviders: models } });
  const net = network({ 'api.anthropic.com': () => anthropicText(goodDraft(s.evidenceId)), 'api.openai.com': () => openaiText(passReview) });
  const same = draftDeps(s, net);
  const c1 = await growthCommand('draft', [s.contactRef, '--campaign', 'camp-a', '--drafter', 'anthropic', '--reviewer', 'anthropic', '--instance', 'x'], same.deps).catch((e) => e);
  assert.ok(c1 instanceof Error || c1 !== 0);
  assert.equal(net.seen.length, 0, 'same-provider review is refused before any call');

  const down = network({ 'api.anthropic.com': () => anthropicText(goodDraft(s.evidenceId)), 'api.openai.com': () => ({ status: 503, json: {} }) });
  const d = draftDeps(s, down);
  const code = await growthCommand('draft', [s.contactRef, '--campaign', 'camp-a', '--drafter', 'anthropic', '--reviewer', 'openai', '--instance', 'x'], d.deps);
  assert.equal(code, 2);
  assert.match(d.text(), /No proposal created/);
  const unknown = foldSpend(readAllEventRecords(s.dataDir), { campaignId: 'camp-a' }).reservations.filter((x) => x.providerId === 'openai' && x.state === 'unknown');
  assert.equal(unknown.length, 1, 'an ambiguous 503 keeps the worst case reserved');
});


test('growth draft: a "revise" verdict shows the operator the draft and findings (sanitized) but stores none of it in the chain', async () => {
  const s = pursuedProspect({ policyOverrides: { allowedProviders: models } });
  const review = JSON.stringify({ verdict: 'revise', findings: [{ severity: 'warn', text: 'Too salesy; see https://evil.example/x or mail boss@evil.example ‮ now' }], suggestedEdits: ['Lead with their own work'] });
  const net = network({ 'api.anthropic.com': () => anthropicText(goodDraft(s.evidenceId)), 'api.openai.com': () => openaiText(review) });
  const { deps, text } = draftDeps(s, net);
  const code = await growthCommand('draft', [s.contactRef, '--campaign', 'camp-a', '--drafter', 'anthropic', '--reviewer', 'openai', '--instance', 'x'], deps);
  assert.equal(code, 2);
  assert.match(text(), /Reviewer: revise/);
  assert.match(text(), /Too salesy/);
  assert.match(text(), /suggested edit: Lead with their own work/);
  assert.ok(!text().includes('evil.example') && !text().includes('‮'), 'untrusted links, addresses and bidi characters are defanged');
  const chain = fs.readFileSync(path.join(s.dataDir, 'events.jsonl'), 'utf8');
  assert.ok(!chain.includes('Too salesy') && !chain.includes('second pair of eyes'), 'findings and draft text stay out of the chain');
});

test('review prompt carries the sender\'s own statements; a model-added signature is dropped so the footer appears once', async () => {
  const s = pursuedProspect({ policyOverrides: { allowedProviders: models } });
  const signed = JSON.stringify({ ...JSON.parse(goodDraft(s.evidenceId)), body: `${JSON.parse(goodDraft(s.evidenceId)).body}\n\nBest,\nExample Sender, Example Co` });
  const net = network({ 'api.anthropic.com': () => anthropicText(signed), 'api.openai.com': () => openaiText(passReview) });
  const { deps, text } = draftDeps(s, net);
  const code = await growthCommand('draft', [s.contactRef, '--campaign', 'camp-a', '--drafter', 'anthropic', '--reviewer', 'openai', '--instance', 'x'], deps);
  assert.equal(code, 0, text());
  const reviewReq = JSON.parse(net.seen[1].body.messages[1].content);
  assert.ok(reviewReq.senderStatements.some((t) => t.includes('independent AI review of agent-written code')), 'the sender\'s product statement is supplied to the reviewer');
  assert.ok(reviewReq.senderStatements.some((t) => t.includes('1 Example Street')), 'and the postal address');
  const id = /Draft proposal (\S+) created/.exec(text())[1];
  const preview = [];
  await growthCommand('preview', [id, '--instance', 'x'], { ...deps, out: { write: (t) => preview.push(t) } });
  const shown = preview.join('');
  assert.equal(shown.split('Example Sender, Example Co').length - 1, 1, 'sender name appears exactly once (the footer)');
  assert.ok(!/Best,/.test(shown));
});
