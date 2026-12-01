// CORP-GROWTH-07: private provider-key file. Lets the operator keep data-provider API keys on disk (instead of retyping an
// export) without ever putting them in config, the event chain, output or errors.
//
// <dataDir>/growth-keys.env, lines of NAME=value, # comments, optional `export `. Rules (all fail closed):
//  - must be a regular file (not a symlink), owned by the current user, mode 0600 (no group/other access);
//  - only the known provider variables are accepted; an unknown name is an error (typos must not silently do nothing);
//  - errors and logs name the file and the LINE NUMBER only, never a value or the content of a line;
//  - a real environment variable overrides the file; an empty one is ignored.
// The loader returns values to the caller (the provider factory); nothing here prints or records them.
import fs from 'node:fs';
import path from 'node:path';

export const KEY_FILE_NAME = 'growth-keys.env';
// OPENAI_MODEL / ANTHROPIC_MODEL are not secrets; they live here so a model id is always an explicit operator choice.
export const KEY_VARIABLES = Object.freeze(['HUNTER_API_KEY', 'APOLLO_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_MODEL', 'OPENAI_MODEL']);

export const keyFilePath = (dataDir) => path.join(dataDir, KEY_FILE_NAME);

export function loadProviderKeys(dataDir) {
  const file = keyFilePath(dataDir);
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e?.code === 'ENOENT') return { keys: {}, file: null };
    throw new Error(`Cannot inspect ${file}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${file} must be a regular file (symlinks and directories are refused)`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${file} is not owned by the current user`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); run: chmod 600 ${file}`);

  const keys = {};
  fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const m = /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) throw new Error(`${file} line ${i + 1}: expected NAME=value`);
    const [, name, rest] = m;
    if (!KEY_VARIABLES.includes(name)) throw new Error(`${file} line ${i + 1}: unknown variable (allowed: ${KEY_VARIABLES.join(', ')})`);
    const value = rest.replace(/^(['"])(.*)\1$/, '$2').trim();
    if (value !== '') keys[name] = value;
  });
  return { keys, file };
}

// Environment wins over the file; empty environment values are ignored.
export function resolveProviderEnv(dataDir, env = process.env) {
  const { keys } = loadProviderKeys(dataDir);
  const merged = { ...keys };
  for (const name of KEY_VARIABLES) if (typeof env[name] === 'string' && env[name].trim() !== '') merged[name] = env[name];
  return merged;
}
