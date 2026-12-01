// CORP-GROWTH-02a: protected per-instance contact payload store (the only place raw prospect PII lives).
// Files are mode 0600 in a 0700 directory under <dataDir>/growth/contacts, written atomically. Deleting a contact
// removes the payload; the hash chain keeps only the opaque ref plus a `growth.contact.deleted` marker.
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent } from '../events/store.js';
import { ensureProtectedDir, growthDir } from './identity.js';

const contactsDir = (dataDir) => path.join(growthDir(dataDir), 'contacts');
const fileFor = (dataDir, ref) => {
  if (!/^ct_[0-9a-f]{24}$/.test(ref)) throw new Error('Invalid contactRef');
  return path.join(contactsDir(dataDir), `${ref}.json`);
};

export function putContact(dataDir, record) {
  ensureProtectedDir(contactsDir(dataDir));
  const file = fileFor(dataDir, record.contactRef);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return record;
}

export function getContact(dataDir, ref) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(dataDir, ref), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function listContactRefs(dataDir) {
  try {
    return fs.readdirSync(contactsDir(dataDir)).filter((f) => /^ct_[0-9a-f]{24}\.json$/.test(f)).map((f) => f.slice(0, -5));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function deleteContact(dataDir, ref, { reason, actor }) {
  if (!reason || !actor) throw new Error('deleteContact requires reason and actor');
  const file = fileFor(dataDir, ref);
  const existed = fs.existsSync(file);
  if (existed) fs.rmSync(file, { force: true });
  appendEvent(dataDir, {
    type: 'growth.contact.deleted', source: `growth:${actor}`, subject: { type: 'contact', id: ref },
    payload: { contactRef: ref, reason, existed }, correlationId: `contact:${ref}`
  });
  return { deleted: existed };
}

// Retention: remove payloads untouched for `olderThanDays` (proposed default 90). Suppression tokens are separate and
// are never purged here (minimal suppression retention is the point).
export function purgeInactiveContacts(dataDir, { olderThanDays = 90, now = new Date(), actor = 'retention' } = {}) {
  const cutoff = now.getTime() - olderThanDays * 86_400_000;
  const purged = [];
  for (const ref of listContactRefs(dataDir)) {
    const c = getContact(dataDir, ref);
    if (c && Date.parse(c.lastTouchedAt) < cutoff) {
      deleteContact(dataDir, ref, { reason: `inactive > ${olderThanDays} days`, actor });
      purged.push(ref);
    }
  }
  return { purged };
}
