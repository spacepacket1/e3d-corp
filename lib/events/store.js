import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  computeRecordHash,
  resolveNextPrevHash,
  verifyHashChain,
  assertLockHeld,
  withAsyncFileLock,
  withFileLock
} from '../store/appendOnlyLog.js';

export function eventsFilePath(dataDir) {
  return path.join(dataDir, 'events.jsonl');
}

function eventsLockPath(dataDir) {
  return path.join(dataDir, '.events.lock');
}

function ensureDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
}

function appendEventUnlocked(dataDir, event) {
  const causationId = event.causationId ?? null;
  const existing = readAllEvents(dataDir);

  if (causationId !== null) {
    const found = existing.some((prior) => prior.id === causationId);
    if (!found) {
      throw new Error(
        `Invalid event: causationId "${causationId}" does not reference an existing event`
      );
    }
  }

  const record = {
    id: event.id ?? crypto.randomUUID(),
    type: event.type,
    occurredAt: event.occurredAt ?? new Date().toISOString(),
    source: event.source,
    subject: { type: event.subject.type, id: event.subject.id },
    payload: event.payload,
    causationId,
    correlationId: event.correlationId,
    prevHash: resolveNextPrevHash(existing)
  };
  record.hash = computeRecordHash(record);

  // Fencing: refuse to write if our lock was stolen while we stalled (it would fork the chain).
  assertLockHeld(eventsLockPath(dataDir));
  fs.appendFileSync(eventsFilePath(dataDir), `${JSON.stringify(record)}\n`, {
    encoding: 'utf8',
    flag: 'a'
  });

  return record;
}

export function withEventsLock(dataDir, fn) {
  ensureDataDir(dataDir);
  return withFileLock(eventsLockPath(dataDir), fn);
}

export async function withEventsLockAsync(dataDir, fn) {
  ensureDataDir(dataDir);
  return await withAsyncFileLock(eventsLockPath(dataDir), fn);
}

export function appendEventWithinLock(dataDir, event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('Event must be an object');
  }

  const errors = [];
  validateEventInput(event, errors);
  if (errors.length > 0) {
    throw new Error(`Invalid event:\n- ${errors.join('\n- ')}`);
  }

  ensureDataDir(dataDir);
  return appendEventUnlocked(dataDir, event);
}

// Every record in file order, hash-chain fields included. queryEvents sorts
// by occurredAt, which is right for reading history but wrong for anything
// verifying the chain — append order is what the hashes commit to.
export function readAllEventRecords(dataDir) {
  return readAllEvents(dataDir);
}

function readAllEvents(dataDir) {
  const filePath = eventsFilePath(dataDir);
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function validateEventInput(event, errors) {
  if (!isNonEmptyString(event.type)) {
    errors.push('type: must be a non-empty string');
  }
  if (!isNonEmptyString(event.source)) {
    errors.push('source: must be a non-empty string');
  }
  if (event.subject === undefined || event.subject === null || typeof event.subject !== 'object') {
    errors.push('subject: must be an object with { type, id }');
  } else {
    if (!isNonEmptyString(event.subject.type)) {
      errors.push('subject.type: must be a non-empty string');
    }
    if (!isNonEmptyString(event.subject.id)) {
      errors.push('subject.id: must be a non-empty string');
    }
  }
  if (event.payload === undefined) {
    errors.push('payload: is required');
  }
  if (!isNonEmptyString(event.correlationId)) {
    errors.push('correlationId: must be a non-empty string');
  }
  if (
    event.causationId !== null &&
    event.causationId !== undefined &&
    !isNonEmptyString(event.causationId)
  ) {
    errors.push('causationId: must be a non-empty string or null');
  }
}

export function appendEvent(dataDir, event) {
  // Reading the tail to resolve prevHash and validating causationId both have
  // to see the same log the append lands on, so the whole read-then-append
  // runs under one lock. O_APPEND keeps concurrent writes from interleaving
  // but cannot make a read-modify-write atomic on its own.
  return withEventsLock(dataDir, () => appendEventWithinLock(dataDir, event));
}

// Walks the whole log and reports the first tampered or missing record.
// Events written before chaining existed are counted as `unchained` rather
// than failures — they are sealed by the first chained record's prevHash, so
// they still cannot be altered silently.
export function verifyEventChain(dataDir) {
  return verifyHashChain(readAllEvents(dataDir));
}

export function queryEvents(dataDir, { type, subject, correlationId, since } = {}) {
  let events = readAllEvents(dataDir);

  if (type) {
    events = events.filter((event) => event.type === type);
  }
  if (subject) {
    events = events.filter((event) => {
      if (!event.subject) return false;
      if (subject.type !== undefined && event.subject.type !== subject.type) return false;
      if (subject.id !== undefined && event.subject.id !== subject.id) return false;
      return true;
    });
  }
  if (correlationId) {
    events = events.filter((event) => event.correlationId === correlationId);
  }
  if (since) {
    const sinceTime = new Date(since).getTime();
    events = events.filter((event) => new Date(event.occurredAt).getTime() >= sinceTime);
  }

  return events.sort((a, b) => new Date(a.occurredAt) - new Date(b.occurredAt));
}
