// When the app may say that nothing of a run is left. The answers of macOS are made up here;
// test/sandbox/limits.test.mjs uses the real ones.
//
// Measured on macOS 27.3: a process of the run answers 0 to its marker and 1 to another name.
// A zombie or an unused process ID answers 1 to both and has no info. A failed question: -1.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openProcessTable, stopRun } from '../../src/limits/macos.mjs';

const posix = { skip: process.platform === 'win32' && 'needs user IDs' };
const marker = 'dev.sandboxing.run.00000000-0000-4000-8000-000000000000';
const ME = process.getuid?.();
const MEMBER = { own: 0, other: 1, uid: ME };
const OUTSIDER = { own: 0, other: 0, uid: ME };
const SANDBOXED_APP = { own: 1, other: 1, uid: ME };
const ZOMBIE = { own: 1, other: 1, uid: undefined };
const APP = { [process.pid]: OUTSIDER };

/** A computer with these processes, by process ID. */
function table(processes, { count } = {}) {
  const asked = [];
  const lib = {
    ticksToMs: 1,
    listPids(buffer) {
      const pids = Object.keys(processes());
      pids.forEach((pid, i) => buffer.writeInt32LE(Number(pid), i * 4));
      return count ?? pids.length;
    },
    sandboxCheck(pid, operation, type, kind, name) {
      asked.push(pid);
      assert.equal(operation, 'mach-lookup');
      return processes()[pid][name === marker ? 'own' : 'other'];
    },
    pidInfo(pid, flavor, argument, buffer, size) {
      const { uid } = processes()[pid];
      if (uid === undefined) return 0;
      buffer.writeUInt32LE(uid, 36);
      return size;
    },
    rusage: () => -1,
  };
  return { ...openProcessTable(marker, lib), asked };
}
const look = (processes, options) => table(() => processes, options).look({ everything: true });

test('only processes that carry the marker are selected', posix, () => {
  const result = look({ ...APP, 1: OUTSIDER, 200: MEMBER, 201: OUTSIDER, 202: SANDBOXED_APP, 203: ZOMBIE, 204: { ...OUTSIDER, uid: 0 }, 205: MEMBER });
  assert.deepEqual(result, { members: [200, 205], complete: true });
});

test('this process and launchd are never selected, whatever they answer', posix, () => {
  assert.deepEqual(look({ [process.pid]: MEMBER, 0: MEMBER, 1: MEMBER }), { members: [], complete: true });
});

test('a look counts only when nothing could have been missed', posix, () => {
  const complete = (processes, options) => look(processes, options).complete;
  assert.equal(complete({ ...APP, 300: OUTSIDER }), true);
  assert.equal(complete({}), false, 'the list is empty');
  assert.equal(complete(APP, { count: -1 }), false, 'the list failed');
  assert.equal(complete(APP, { count: 65536 }), false, 'the list may be cut off');
  assert.equal(complete({ 300: OUTSIDER }), false, 'the list lacks the app itself');
  for (const failed of [{ own: -1, other: -1 }, { own: 0, other: -1 }, { own: 2, other: 1 }]) {
    assert.equal(complete({ ...APP, 300: { ...failed, uid: ME } }), false, 'a question about a live process of this user failed');
    assert.equal(complete({ ...APP, 300: { ...failed, uid: undefined } }), true, 'a zombie does not matter');
    assert.equal(complete({ ...APP, 300: { ...failed, uid: ME + 1 } }), true, 'a run cannot change user');
  }
});

test('a known outsider is asked again at least every second, because process IDs are reused', posix, async () => {
  const processes = { ...APP, 300: OUTSIDER };
  const watched = table(() => processes);
  watched.look();
  await new Promise((resolve) => { setTimeout(resolve, 1100); });
  processes[300] = MEMBER; // another process with the same ID, between two looks
  assert.deepEqual(watched.look().members, [300]);
});

/** Runs stopRun on a made-up computer. `react` changes it when a signal is sent. */
async function stop(processes, react = () => {}, options = {}) {
  const sent = [];
  const send = (pids, name) => pids.forEach((pid) => { sent.push(`${name} ${pid}`); react(pid, name, processes); });
  const confirmed = await stopRun(marker, { table: table(() => processes), send, lookForMs: 0, limitMs: 400, ...options });
  return { confirmed, sent };
}
const dies = (pid, name, processes) => { if (name === 'SIGKILL') delete processes[pid]; };
const freeze = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('stopping: everything is frozen before anything is killed', posix, async () => {
  const { confirmed, sent } = await stop({ ...APP, 300: MEMBER, 301: MEMBER, 302: OUTSIDER }, dies);
  assert.equal(confirmed, true);
  assert.deepEqual(sent, ['SIGSTOP 300', 'SIGSTOP 301', 'SIGKILL 300', 'SIGKILL 301']);
});

test('stopping is not confirmed when a process stays, or when the answers fail', posix, async () => {
  assert.equal((await stop({ ...APP, 300: MEMBER })).confirmed, false);
  assert.equal((await stop({ ...APP, 300: { own: -1, other: -1, uid: ME } })).confirmed, false);
  assert.equal((await stop({ 300: OUTSIDER })).confirmed, false);
  assert.equal((await stop({})).confirmed, false);
});

test('a computer that freezes right after the kill still gets its looks', posix, async () => {
  const freezes = (pid, name, processes) => {
    dies(pid, name, processes);
    if (name === 'SIGKILL') freeze(1000);
  };
  const { confirmed, sent } = await stop({ ...APP, 300: MEMBER }, freezes, { lookForMs: 100, limitMs: 800 });
  assert.equal(confirmed, true);
  assert.deepEqual(sent, ['SIGSTOP 300', 'SIGKILL 300']);
});

test('after a lost runner, a process that shows up late is still found', posix, async () => {
  const processes = { ...APP };
  setTimeout(() => { processes[300] = MEMBER; }, 150);
  const { confirmed, sent } = await stop(processes, dies, { lookForMs: 300, limitMs: 2000 });
  assert.equal(confirmed, true);
  assert.deepEqual(sent, ['SIGSTOP 300', 'SIGKILL 300']);
});

test('time in which the computer was frozen does not count as time without a process', posix, async () => {
  const processes = { ...APP };
  setTimeout(() => {
    freeze(1000);
    setTimeout(() => { processes[300] = MEMBER; }, 100);
  }, 50);
  const { confirmed, sent } = await stop(processes, dies, { lookForMs: 800, limitMs: 4000 });
  assert.equal(confirmed, true);
  assert.deepEqual(sent, ['SIGSTOP 300', 'SIGKILL 300']);
});

test('one look is never enough', posix, async () => {
  const quiet = table(() => APP);
  assert.equal(await stopRun(marker, { table: quiet, lookForMs: 0, send() {} }), true);
  let looks = 0;
  const counted = { look: () => { looks += 1; return { members: [], complete: true }; } };
  await stopRun(marker, { table: counted, lookForMs: 0, send() {} });
  assert.equal(looks, 2);
});

test('a marker that is not one of ours is refused, so that no other process can match', () => {
  for (const bad of ['', 'com.apple.FSEvents', undefined, `${marker}.other`]) assert.throws(() => openProcessTable(bad, {}));
});
