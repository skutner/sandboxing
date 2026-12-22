// A computer can freeze while the app waits for the end of a run, for example a laptop that goes
// to sleep. Afterwards the time is over, but that says nothing about the run. In a file of its
// own, because it blocks everything else in the process.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newRef } from '../../src/limits/index.mjs';

const freeze = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('a run whose processes are gone is not stuck when the computer froze meanwhile', async () => {
  const ref = newRef(); // nothing was ever started with it
  const end = {
    darwin: async (options) => (await import('../../src/limits/macos.mjs')).stopRun(ref.marker, options),
    linux: async (options) => (await import('../../src/limits/linux.mjs')).stopScope(ref.scope, options),
    win32: async (options) => (await import('../../src/limits/windows.mjs')).stopJob(ref.job, options),
  }[process.platform];
  assert.equal(await end({ lookForMs: 0, limitMs: 5000 }), true); // also loads the module
  const began = performance.now();
  setTimeout(freeze, 200, 1500);
  assert.equal(await end({ lookForMs: 500, limitMs: 1000 }), true);
  assert.ok(performance.now() - began > 1500, 'it did freeze');
});
