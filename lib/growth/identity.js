// CORP-GROWTH-02a: identity normalization and opaque references. Pure + one tiny protected salt file.
//
// Raw addresses never go into the hash-chained event log. Events carry `contactRef` (a keyed hash) and suppression
// tokens (also keyed hashes). The key (salt) lives in the instance's protected growth directory, mode 0600.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Personal mailbox providers. The spec forbids personal addresses: a contact must be at the company's own domain.
export const FREE_MAIL_DOMAINS = Object.freeze(new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com',
  'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'yandex.com'
]));

export function growthDir(dataDir) {
  return path.join(dataDir, 'growth');
}

export function ensureProtectedDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort on exotic filesystems */ }
}

// Registrable-ish domain from a URL or bare host. Deliberately simple (no public-suffix list): lowercases, strips
// scheme, credentials, port, path, a leading "www.". Returns null for anything that is not a plain DNS name.
export function canonicalDomain(input) {
  if (typeof input !== 'string') return null;
  let host = input.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  host = host.split(/[/?#]/)[0].replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
  if (host.length > 253 || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return null;
  return host;
}

export function normalizeEmail(input) {
  if (typeof input !== 'string') return null;
  const email = input.trim().toLowerCase();
  if (email.length > 254 || /\s/.test(email)) return null;
  const at = email.lastIndexOf('@');
  if (at < 1 || at > 64) return null;
  return canonicalDomain(email.slice(at + 1)) === email.slice(at + 1) ? email : null;
}

export const emailDomain = (email) => email.slice(email.lastIndexOf('@') + 1);

export function getInstanceSalt(dataDir) {
  const dir = growthDir(dataDir);
  ensureProtectedDir(dir);
  const file = path.join(dir, '.salt');
  try {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return fs.readFileSync(file, 'utf8').trim();
}

const hmac = (dataDir, label, value) => crypto.createHmac('sha256', getInstanceSalt(dataDir)).update(`${label}:${value}`).digest('hex');

export const emailToken = (dataDir, email) => hmac(dataDir, 'email', email);
export const domainToken = (dataDir, domain) => hmac(dataDir, 'domain', domain);
export const contactRefFor = (dataDir, email) => `ct_${emailToken(dataDir, email).slice(0, 24)}`;
