import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { appendEventWithinLock, withEventsLockAsync, readAllEventRecords, verifyEventChain, appendEvent } from '../lib/events/store.js';
import { tmpDir } from './helpers/growthFixtures.js';

const ev = (n) => ({ type: 'x', source: 't', subject: { type: 's', id: 'i' }, payload: { n }, correlationId: 'c' });

test('a holder whose lock was stolen as stale cannot append, and cannot delete the new holder\'s lock', async () => {
  const dataDir = tmpDir();
  const lockPath = path.join(dataDir, '.events.lock');
  await assert.rejects(withEventsLockAsync(dataDir, async () => {
    appendEventWithinLock(dataDir, ev(1));
    // Simulate theft: another process replaced the lock with its own token after we stalled.
    fs.writeFileSync(lockPath, 'someone-elses-token');
    assert.throws(() => appendEventWithinLock(dataDir, ev(2)), /Lock lost/);
    throw new Error('stalled holder gives up');
  }), /stalled holder gives up/);
  // Our release must not have removed the thief's lock.
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'someone-elses-token');
  assert.equal(readAllEventRecords(dataDir).length, 1);
  fs.writeFileSync(lockPath, 'x'); // cleanup so the dir is reusable
  fs.unlinkSync(lockPath);
  appendEvent(dataDir, ev(3));
  assert.equal(verifyEventChain(dataDir).valid, true);
});
