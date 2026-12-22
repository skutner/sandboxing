// What the runner reads about its own scope, with made-up files, so that it runs on every system.
// test/sandbox/limits.test.mjs does the same with real limits.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { applyInRunner, stopScope } from '../../src/limits/linux.mjs';

const SCOPE = 'sandboxing-test';
const ALL = {
  'memory.current': '104857600', 'memory.peak': '209715200', 'memory.events': 'low 0\noom_kill 0', 'pids.current': '7', 'pids.peak': '9', 'pids.events': 'max 0',
};

/** The scope as a computer shows it that has only `files`. */
function scopeWith(files) {
  const group = `/user.slice/${SCOPE}.scope`;
  return applyInRunner(SCOPE, (file) => (file === '/proc/self/cgroup' ? `0::${group}` : files[file.replace(`/sys/fs/cgroup${group}/`, '')]));
}

test('Linux: the use of a run is read from its scope', () => {
  const scope = scopeWith(ALL);
  assert.deepEqual(scope.current(), { memoryMb: 100, processes: 7 });
  assert.deepEqual(scope.usage(), { stoppedFor: null, peakMemoryMb: 200, peakProcesses: 9 });
  assert.equal(scopeWith({ ...ALL, 'memory.events': 'oom_kill 1' }).usage().stoppedFor, 'memory');
});

test('Linux: what a computer does not measure is left out, never shown as 0', () => {
  const without = (part) => scopeWith(Object.fromEntries(Object.entries(ALL).filter(([name]) => !name.startsWith(part))));
  assert.deepEqual(without('memory').current(), { processes: 7 });
  assert.deepEqual(without('memory').usage(), { stoppedFor: null, peakProcesses: 9 });
  assert.deepEqual(without('pids').current(), { memoryMb: 100 });
  assert.deepEqual(without('pids').usage(), { stoppedFor: null, peakMemoryMb: 200 });
  assert.deepEqual(without('').current(), {});
});

test('Linux: a systemd that never answers does not stretch the time in which a run is ended', async () => {
  const scope = `sandboxing-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
  const asked = [];
  const systemd = async (question) => { asked.push(question); await sleep(700); return { ok: false, stdout: '', timedOut: true }; };
  const began = performance.now();
  assert.equal(await stopScope(scope, { lookForMs: 0, limitMs: 2000, systemd }), false);
  assert.deepEqual(asked, ['show', 'kill', 'show', 'kill']);
  assert.ok(performance.now() - began < 5000);
});
