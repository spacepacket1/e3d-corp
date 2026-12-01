// CORP-GROWTH-07: write an approved message to a local file so the HUMAN can paste it into their mail client and press Send.
// Why: Gmail's draft save rewrites every link into a google.com/url redirect (observed 2026-12-01); a message pasted into a
// fresh compose window is not rewritten. This sends nothing and contacts no one.
// The file holds the message BODY only (paste-ready, exactly as previewed); the recipient and subject are returned for display.
// It sits in the protected growth dir (0600) because the recipient is a real person's address; it is never committed.
import fs from 'node:fs';
import path from 'node:path';
import { getProposal } from '../proposals/store.js';
import { GROWTH_SEND_TYPE } from '../proposals/growthSendSchema.js';
import { loadDraft } from './draftStore.js';
import { getContact } from './contactStore.js';
import { isSuppressed } from './suppression.js';
import { ensureProtectedDir, growthDir } from './identity.js';

export const outboxDir = (dataDir) => path.join(growthDir(dataDir), 'outbox');

export function exportMessage(dataDir, { proposalId }) {
  const proposal = getProposal(dataDir, proposalId);
  if (!proposal) throw new Error(`No proposal ${proposalId}`);
  if (proposal.type !== GROWTH_SEND_TYPE) throw new Error(`Proposal ${proposalId} is not a campaign send proposal`);
  const p = proposal.payload;
  const draft = loadDraft(dataDir, p.payloadDigest); // throws if missing or altered since it was reviewed
  const contact = getContact(dataDir, p.contactRef);
  if (contact?.email && isSuppressed(dataDir, contact.email)) throw new Error('Refused: this contact is suppressed; do not send');
  if (/google\.com\/url\?/i.test(draft.body)) throw new Error('Refused: the stored body already contains a google.com/url wrapper');

  ensureProtectedDir(outboxDir(dataDir));
  const file = path.join(outboxDir(dataDir), `${proposalId}.txt`);
  fs.writeFileSync(file, `${draft.body.replace(/\s+$/, '')}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const links = draft.body.match(/https?:\/\/[^\s<>"')]+/g) ?? [];
  return { file, to: draft.to, subject: draft.subject, links, contactRef: p.contactRef };
}
