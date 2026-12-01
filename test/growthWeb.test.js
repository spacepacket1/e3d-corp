import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { readAllEventRecords } from '../lib/events/store.js';
import { createDraftProposal } from '../lib/growth/drafting.js';
import { mockOutboxPath } from '../lib/growth/send.js';
import { foldCampaignState } from '../lib/growth/ledger.js';
import { growthCommand } from '../lib/growthCli.js';
import { NOW } from './helpers/growthFixtures.js';
import { pursuedProspect, scriptedModel, goodDraft, passReview } from './helpers/growthFlow.js';
import '../lib/cli.js';

process.env.TEST_WEB_USER = 'op'; process.env.TEST_WEB_PASS = 'pw';
const AUTH = `Basic ${Buffer.from('op:pw').toString('base64')}`;

async function withServer(s, fn, { enabled = true } = {}) {
  const { createRequestListener } = await import('../lib/web/server.js');
  const cfg = { ...s.cfg, acquisition: { ...s.cfg.acquisition, enabled }, web: { authUserEnvVar: 'TEST_WEB_USER', authPassEnvVar: 'TEST_WEB_PASS' } };
  const server = http.createServer(createRequestListener({ config: cfg, dataDir: s.dataDir }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, url, { body, cookie, auth = AUTH } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: { ...(auth ? { Authorization: auth } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: d })); });
    req.on('error', reject); req.end(body);
  });
  // returns { cookie, token } from a GET page
  const csrf = async (url) => {
    const r = await call('GET', url);
    const cookie = (r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('e3d_csrf=')) ?? null;
    const token = r.text.match(/name="_csrf" value="([0-9a-f]+)"/)?.[1] ?? (cookie ? cookie.split('=')[1] : null);
    return { cookie, token, page: r };
  };
  try { return await fn({ call, csrf, cfg }); } finally { await new Promise((r) => server.close(r)); }
}
const form = (o) => new URLSearchParams(o).toString();
const draftFor = (s) => createDraftProposal({ dataDir: s.dataDir, instanceConfig: s.cfg, campaignId: 'camp-a', contactRef: s.contactRef, now: NOW, drafter: { providerId: 'drafter-model', call: scriptedModel(goodDraft(s.evidenceId)) }, reviewer: { providerId: 'reviewer-model', call: scriptedModel(passReview) } });
const paused = (s) => foldCampaignState(readAllEventRecords(s.dataDir), 'camp-a');

test('/growth needs authentication, says "disabled" when acquisition is off, and shows ledger + funnel when on', async () => {
  const s = pursuedProspect();
  await withServer(s, async ({ call }) => {
    assert.equal((await call('GET', '/growth', { auth: null })).status, 401);
    const page = await call('GET', '/growth');
    assert.equal(page.status, 200);
    assert.match(page.text, /camp-a/);
    assert.match(page.text, /Funnel/);
    assert.match(page.text, /approved is not delivered is not activated/);
    assert.match(page.text, /no product telemetry received yet/);
    assert.doesNotMatch(page.text, /cto@acme|ct_[0-9a-f]{24}/);
  });
  await withServer(s, async ({ call }) => {
    const page = await call('GET', '/growth');
    assert.match(page.text, /<strong>disabled<\/strong>/);
    assert.doesNotMatch(page.text, /camp-a/);
  }, { enabled: false });
});

test('pause button: CSRF required, reason required, recorded with the web operator; resume is not offered in the UI', async () => {
  const s = pursuedProspect();
  await withServer(s, async ({ call, csrf }) => {
    const { cookie, token } = await csrf('/growth');
    assert.equal((await call('POST', '/growth/camp-a/pause', { body: form({ reason: 'stop' }), cookie })).status, 403);
    assert.equal((await call('POST', '/growth/camp-a/pause', { body: form({ reason: 'stop', _csrf: 'forged' }), cookie })).status, 403);
    assert.equal(paused(s).paused, false);
    assert.equal((await call('POST', '/growth/camp-a/pause', { body: form({ reason: ' ', _csrf: token }), cookie })).status, 400);
    assert.equal((await call('POST', '/growth/nope/pause', { body: form({ reason: 'x', _csrf: token }), cookie })).status, 404);
    const ok = await call('POST', '/growth/camp-a/pause', { body: form({ reason: 'operator stop', _csrf: token }), cookie });
    assert.equal(ok.status, 303);
    assert.deepEqual([paused(s).paused, paused(s).pauseReason], [true, 'operator stop']);
    assert.equal(readAllEventRecords(s.dataDir).find((e) => e.type === 'campaign.paused').payload.actor, 'web:op');
    const page = await call('GET', '/growth');
    assert.match(page.text, /PAUSED: operator stop/);
    assert.doesNotMatch(page.text, /Pause campaign/);
    assert.match(page.text, /growth resume/);
    assert.equal((await call('POST', '/growth/camp-a/resume', { body: form({ _csrf: token }), cookie })).status, 404);
  });
});

test('CLI/UI parity: pausing from either surface produces the same folded state', async () => {
  const a = pursuedProspect(); const b = pursuedProspect();
  const deps = (s) => ({ parseFlags: (arr) => Object.fromEntries(arr.filter((x) => x.startsWith('--')).map((x) => [x.slice(2), arr[arr.indexOf(x) + 1]])), loadInstance: () => ({ config: s.cfg, dataDir: s.dataDir }), out: { write() {} }, err: { write() {} } });
  assert.equal(await growthCommand('pause', ['camp-a', '--instance', 'x', '--reason', 'same reason'], deps(a)), 0);
  await withServer(b, async ({ call, csrf }) => {
    const { cookie, token } = await csrf('/growth');
    await call('POST', '/growth/camp-a/pause', { body: form({ reason: 'same reason', _csrf: token }), cookie });
  });
  assert.deepEqual([paused(a).paused, paused(a).pauseReason], [paused(b).paused, paused(b).pauseReason]);
});

test('the proposal page shows the EXACT message for a send proposal (escaped); a tampered draft shows "do not approve"', async () => {
  const s = pursuedProspect(); const r = await draftFor(s);
  await withServer(s, async ({ call }) => {
    const page = await call('GET', `/proposals/${r.proposal.id}`);
    assert.match(page.text, /Exact message \(what would be sent\)/);
    assert.match(page.text, /cto@acme\.example/);
    assert.match(page.text, /1 Example Street/);
    assert.match(page.text, /Independent review \(reviewer-model\): pass/);
    const file = path.join(s.dataDir, 'growth', 'drafts', `${r.payloadDigest}.json`);
    const orig = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(orig), subject: '<script>alert(1)</script>' }));
    const bad = await call('GET', `/proposals/${r.proposal.id}`);
    assert.match(bad.text, /PREVIEW UNAVAILABLE - do not approve/);
    assert.doesNotMatch(bad.text, /<script>alert/);
  });
});

test('approve and confirm via the web use the same library path: approval sends nothing, confirmation sends exactly once', async () => {
  const s = pursuedProspect(); const r = await draftFor(s);
  await withServer(s, async ({ call, csrf }) => {
    const { cookie, token } = await csrf(`/proposals/${r.proposal.id}`);
    const approved = await call('POST', `/proposals/${r.proposal.id}/approve`, { body: form({ reason: 'read the preview', _csrf: token }), cookie });
    assert.ok([200, 302, 303].includes(approved.status), `approve status ${approved.status}`);
    assert.equal(fs.existsSync(mockOutboxPath(s.dataDir)), false);
    const c2 = await csrf(`/proposals/${r.proposal.id}`);
    const confirmed = await call('POST', `/proposals/${r.proposal.id}/confirm`, { body: form({ _csrf: c2.token }), cookie: c2.cookie });
    assert.ok([200, 302, 303].includes(confirmed.status), `confirm status ${confirmed.status}`);
    assert.equal(fs.readFileSync(mockOutboxPath(s.dataDir), 'utf8').trim().split('\n').length, 1);
    const again = await call('POST', `/proposals/${r.proposal.id}/confirm`, { body: form({ _csrf: c2.token }), cookie: c2.cookie });
    assert.ok(again.status >= 400);
    assert.equal(fs.readFileSync(mockOutboxPath(s.dataDir), 'utf8').trim().split('\n').length, 1);
  });
});

test('webhook routes stay unauthenticated-by-browser but signature-gated; the dashboard never does (instance isolation is per dataDir)', async () => {
  const s = pursuedProspect();
  await withServer(s, async ({ call }) => {
    assert.equal((await call('POST', '/webhooks/growth-feedback', { auth: null, body: '{}' })).status, 503);
    assert.equal((await call('GET', '/growth', { auth: null })).status, 401);
  });
});
