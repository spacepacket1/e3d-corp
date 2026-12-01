// CORP-GROWTH-03a: content-addressed store for exact outgoing messages. The digest covers recipient, subject, body,
// destination host, campaign and policy version, so ANY edit yields a different digest and therefore needs a new
// proposal and a new human decision. Lives in the protected growth dir (0600): it holds the recipient address.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalizeJson } from '../store/appendOnlyLog.js';
import { ensureProtectedDir, growthDir } from './identity.js';

const dirFor = (dataDir) => path.join(growthDir(dataDir), 'drafts');

export function computePayloadDigest({ campaignId, contactRef, to, subject, body, ctaHost, policyDigest, policyVersion }) {
  return crypto.createHash('sha256').update(canonicalizeJson({ campaignId, contactRef, to, subject, body, ctaHost, policyDigest, policyVersion })).digest('hex');
}

export function saveDraft(dataDir, draft) {
  const digest = computePayloadDigest(draft);
  ensureProtectedDir(dirFor(dataDir));
  const file = path.join(dirFor(dataDir), `${digest}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...draft, digest }), { mode: 0o600 });
  return digest;
}

// Re-derives the digest from the stored content: a file edited after approval no longer matches its own name.
export function loadDraft(dataDir, digest) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid draft digest');
  let record;
  try {
    record = JSON.parse(fs.readFileSync(path.join(dirFor(dataDir), `${digest}.json`), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Draft not found (deleted or never stored)');
    throw error;
  }
  if (computePayloadDigest(record) !== digest || record.digest !== digest) throw new Error('Draft digest mismatch: content was altered after approval; a new decision is required');
  return record;
}
