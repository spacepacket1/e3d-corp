// CORP-GROWTH-07: private provider-key file. Synthetic keys only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadProviderKeys, resolveProviderEnv, keyFilePath } from '../lib/growth/adapters/keyFile.js';
import { growthCommand } from '../lib/growthCli.js';
import { USD, tmpDir, config } from './helpers/growthFixtures.js';
import { activate, campaignPolicy } from './helpers/growthFlow.js';

const KEY = 'FILEKEY-abcdef123456';
const write = (dir, text, mode = 0o600) => { const f = keyFilePath(dir); fs.writeFileSync(f, text, { mode }); fs.chmodSync(f, mode); return f; };

test('key file: absent is fine; a 0600 file loads; comments, export and quotes are handled', () => {
  const dir = tmpDir();
  assert.deepEqual(loadProviderKeys(dir), { keys: {}, file: null });
  write(dir, `# keys\n\nexport HUNTER_API_KEY="${KEY}"\nAPOLLO_API_KEY=\n`);
  const { keys } = loadProviderKeys(dir);
  assert.equal(keys.HUNTER_API_KEY, KEY);
  assert.equal(keys.APOLLO_API_KEY, undefined, 'an empty value is treated as unset');
});

test('key file: refuses group/world-readable, symlinked, and unknown-variable files without echoing contents', () => {
  const open = tmpDir();
  write(open, `HUNTER_API_KEY=${KEY}\n`, 0o644);
  assert.throws(() => loadProviderKeys(open), (e) => /readable by other users/.test(e.message) && !e.message.includes(KEY));

  const link = tmpDir();
  const real = path.join(tmpDir(), 'real.env');
  fs.writeFileSync(real, `HUNTER_API_KEY=${KEY}\n`, { mode: 0o600 });
  fs.symlinkSync(real, keyFilePath(link));
  assert.throws(() => loadProviderKeys(link), (e) => /regular file/.test(e.message) && !e.message.includes(KEY));

  const typo = tmpDir();
  write(typo, `HUNTR_API_KEY=${KEY}\n`);
  assert.throws(() => loadProviderKeys(typo), (e) => /line 1: unknown variable/.test(e.message) && !e.message.includes(KEY));

  const junk = tmpDir();
  write(junk, `this is ${KEY} not an assignment\n`);
  assert.throws(() => loadProviderKeys(junk), (e) => /line 1: expected NAME=value/.test(e.message) && !e.message.includes(KEY));
});

test('key file: a real environment variable overrides the file; an empty one does not', () => {
  const dir = tmpDir();
  write(dir, `HUNTER_API_KEY=${KEY}\n`);
  assert.equal(resolveProviderEnv(dir, {}).HUNTER_API_KEY, KEY);
  assert.equal(resolveProviderEnv(dir, { HUNTER_API_KEY: 'ENVKEY-0987654321' }).HUNTER_API_KEY, 'ENVKEY-0987654321');
  assert.equal(resolveProviderEnv(dir, { HUNTER_API_KEY: '  ' }).HUNTER_API_KEY, KEY);
});

test('end to end: a CLI discovery run from the key file never writes the key to output, errors or the event chain', async () => {
  const dataDir = tmpDir();
  const p = campaignPolicy({
    allowedSources: ['hunter'], lifetimeBudgetMicrousd: 5 * USD,
    allowedProviders: [{ providerId: 'hunter', accountId: 'acct-h', billing: 'prepaid', accountCapMicrousd: 2 * USD, maxCallMicrousd: USD / 2, creditValueMicrousd: 100_000, outreachPermitted: true }]
  });
  activate(dataDir, p);
  write(dataDir, `HUNTER_API_KEY=${KEY}\n`);
  const domains = path.join(dataDir, 'domains.txt');
  fs.writeFileSync(domains, 'acme.example\n');

  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url: String(url), key: init.headers['X-API-KEY'] });
    return new Response(JSON.stringify({ data: { domain: 'acme.example', emails: [] } }), { status: 200, headers: { 'x-credits-used': '0' } });
  };
  let out = ''; let err = '';
  const deps = {
    out: { write: (t) => { out += t; } }, err: { write: (t) => { err += t; } }, fetch, env: {},
    parseFlags: (a) => Object.fromEntries(a.filter((x) => x.startsWith('--')).map((x) => [x.slice(2), a[a.indexOf(x) + 1]])),
    loadInstance: () => ({ config: config([p]), dataDir })
  };
  const code = await growthCommand('discover', [domains, '--campaign', 'camp-a', '--finder', 'hunter', '--instance', 'x'], deps);
  assert.equal(code, 0, err);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].key, KEY, 'the key reached the provider as a header');
  assert.ok(!seen[0].url.includes(KEY), 'and never the URL');
  for (const text of [out, err, fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8')]) assert.ok(!text.includes(KEY));

  // Without a key file or environment variable the run is refused before any provider is built.
  const bare = tmpDir();
  activate(bare, p);
  const code2 = await growthCommand('discover', [domains, '--campaign', 'camp-a', '--finder', 'hunter', '--instance', 'x'], { ...deps, loadInstance: () => ({ config: config([p]), dataDir: bare }) });
  assert.notEqual(code2, 0);
});

