// Stops that must happen before a command starts, without starting one.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ownedByRoot, start } from '../../src/engine/mxc.mjs';
import { confirmLimits, newRef } from '../../src/limits/index.mjs';

const spec = () => ({ command: 'true', cwd: '/nowhere', writable: ['/nowhere'], readable: [], network: 'off', env: {}, timeoutMs: 1000, marker: newRef().marker });

test('a limit that does not read back as it was set stops the run', () => {
  const asked = { memoryMb: 512, cpuPercent: 50, maxProcesses: 20 };
  confirmLimits(asked, { ...asked });
  confirmLimits({ memoryMb: 512 }, { memoryMb: 512, cpuPercent: NaN, maxProcesses: NaN }); // the others were not asked for
  for (const name of Object.keys(asked)) {
    for (const actual of [NaN, undefined, Infinity, 0, asked[name] + 1]) {
      assert.throws(() => confirmLimits(asked, { ...asked, [name]: actual }), { kind: 'refused' }, `${name}: ${actual}`);
    }
  }
});

// A computer that ignores a limit cannot be made up here, so this one reads the source.
test('the runner confirms the limits before it starts the command, and its membership right after', () => {
  const source = fs.readFileSync(new URL('../../src/runner/runner.mjs', import.meta.url), 'utf8');
  const places = ['await applyInRunner(marker, limits)', 'confirmLimits(limits, applied.readBack', 'await start(spec)', 'if (!applied.includes(run.pid))'].map((text) => source.indexOf(text));
  assert.ok(places.every((place, i) => place > (places[i - 1] ?? 0)), JSON.stringify(places));
});

test('the engine checks its own files before every start, not only at the self-test', async () => {
  process.env.MXC_FFI_DIR = '/tmp';
  try {
    await assert.rejects(start(spec()), { kind: 'unavailable', message: /MXC_FFI_DIR/ });
  } finally {
    delete process.env.MXC_FFI_DIR;
  }
  await assert.rejects(start(spec()), { kind: 'refused' }); // the folder is missing, so the check above came first
});

test('Windows: a command of several lines is refused, because only the first would run', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  await assert.rejects(start({ ...spec(), command: 'echo one\necho two' }), { kind: 'refused', message: /single line/ });
});

test('a folder counts as owned by root only when every folder above it is, too', { skip: process.platform === 'win32' && 'needs POSIX paths' }, () => {
  const owners = (others) => (file) => others[file] ?? 0;
  assert.equal(ownedByRoot('/a/b/c', owners({})), true);
  for (const place of ['/a/b/c', '/a/b', '/a', '/']) assert.equal(ownedByRoot('/a/b/c', owners({ [place]: 501 })), false, place);
});
