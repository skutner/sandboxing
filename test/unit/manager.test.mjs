// The run manager with a fake engine: nothing is sandboxed here, but every file is real.
// test/sandbox/lifecycle.test.mjs does the same with real sandboxes and real crashes.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { AppError, CONTROLS, EngineError, FILE_CAPS, runPaths } from '../../src/contracts.mjs';
import { newRef } from '../../src/limits/index.mjs';
import { openManager } from '../../src/runs/manager.mjs';
import { keep } from '../../src/workspace/keep.mjs';
import { openStateRoot } from '../../src/workspace/state-root.mjs';

const LIMITS = Object.freeze({ memoryMb: 512, cpuPercent: 100, maxProcesses: 64, timeSeconds: 60, diskMb: 100 });
const DAY = 24 * 60 * 60 * 1000;

const able = ({ unavailable = [], ...more } = {}) => ({
  canRun: true,
  refusals: [],
  controls: Object.fromEntries(CONTROLS.map((id) => [id, { label: unavailable.includes(id) ? 'unavailable' : 'enforced' }])),
  notes: [], setup: [], tools: [], npmAvailable: true, computer: { platform: 'a test', engine: 'none', engineVersion: '0' },
  ...more,
});

/**
 * An engine whose programs are functions. A program gets `{ spec, print, stopped }` and may
 * return parts of the result. `confirm` decides whether killRun can confirm the end.
 */
function fakeEngine(programs, { confirm = () => true } = {}) {
  const starts = [];
  const kills = [];
  return {
    starts,
    kills,
    newRef,
    startRunner({ ref, spec, limits, onOutput, onUsage }) {
      const runFolder = path.resolve(spec.cwd, '..', '..');
      const record = JSON.parse(fs.readFileSync(path.join(runFolder, 'run.json'), 'utf8'));
      const boxMode = fs.statSync(path.join(runFolder, 'box')).mode & 0o777;
      starts.push({ ref, spec, limits, boxMode, saved: record.refs.some((other) => other.marker === ref.marker) });
      const program = programs[starts.length - 1] ?? (() => {});
      if (program instanceof Error) throw program;
      const stopped = Promise.withResolvers();
      let asked;
      const work = async () => {
        await null; // like a real program, it does nothing before startRunner returned
        const result = await program({ spec, work: spec.cwd, use: onUsage, print: (text, stream = 'stdout') => onOutput(stream, Buffer.from(text)), stopped: stopped.promise });
        return { ending: asked ?? 'exited', exitCode: 0, usage: {}, warnings: [], confirmed: confirm(ref), log: '', ...result };
      };
      return { pid: 1, ready: Promise.resolve({}), stop(why) { asked ??= why; stopped.resolve(why); }, done: work() };
    },
    async killRun(ref) {
      kills.push(ref.marker);
      return { confirmed: confirm(ref) };
    },
  };
}

function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}

/** A private state root, a project, and `open()`, which can be called again like a restart. */
async function setUp(t, { files = { 'a.txt': 'one\n', 'b.txt': 'two\n' }, ...defaults } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  const project = path.join(base, 'project');
  fs.mkdirSync(project);
  write(project, files);
  const { root } = await openStateRoot({ base });
  const managers = [];
  t.after(async () => {
    await Promise.all(managers.map((manager) => manager.close()));
    // After a failure in the middle of a run, `box` is still locked.
    if (process.platform !== 'win32') execFileSync('/bin/chmod', ['-R', 'u+rwx', base]);
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    root,
    project,
    runs: () => fs.readdirSync(path.join(root, 'runs')),
    async open({ programs = [], confirm, ...more } = {}) {
      const engine = fakeEngine(programs, { confirm });
      const manager = await openManager({ root, version: '0.0.0-test', engine, selfTest: async () => able(), ...defaults, ...more });
      managers.push(manager);
      return { manager, engine };
    },
    request: (more = {}) => ({
      source: { kind: 'folder', path: project }, command: 'build', network: false, readable: [], limits: LIMITS, acknowledged: [], ...more,
    }),
  };
}

/** A folder that may be shared. The system's own folders for temporary files never may. */
function shareable(t) {
  const folder = fs.mkdtempSync(path.join(import.meta.dirname, '.tmp-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

const stateOf = (manager) => manager.state().run?.state;

/** Waits until the run is over or stuck, and returns all of its events. */
async function follow(manager, id = manager.state().run.id) {
  await until(() => !['preparing', 'installing', 'running', 'stopping', 'sealing'].includes(stateOf(manager)), 'the end of the run');
  const events = [];
  // The stream of a stuck run stays open, because the run can still go on.
  const signal = AbortSignal.timeout(stateOf(manager) === 'stuck' ? 50 : 5000);
  for await (const event of manager.events(id, 0, signal)) events.push(event);
  if (stateOf(manager) !== 'stuck') assert.equal(signal.aborted, false, 'the stream ends with the run');
  return events;
}
async function until(condition, what) {
  for (let i = 0; i < 2000; i += 1) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail(`never happened: ${what}`);
}
const statesIn = (events) => events.filter((event) => event.type === 'state').map((event) => event.state);
const outputIn = (events) => events.filter((event) => event.type === 'output').map((event) => event.text).join('');
const edit = ({ work }) => write(work, { 'a.txt': 'changed\n', 'new.txt': 'new\n' });

async function review(env, options = {}, request = {}) {
  const opened = await env.open({ programs: [edit], ...options });
  const { id } = await opened.manager.start(env.request(request));
  await follow(opened.manager);
  return { ...opened, id, run: opened.manager.state().run };
}

describe('the run manager', { concurrency: true }, () => {
  test('a run, from the copy to Keep', async (t) => {
    const env = await setUp(t, { files: { 'a.txt': 'one\n', 'b.txt': 'two\n', '.env': 'SECRET=1' } });
    const { manager, engine } = await env.open({
      programs: [({ work, print }) => {
        assert.equal(fs.existsSync(path.join(work, '.env')), false);
        edit({ work });
        fs.rmSync(path.join(work, 'b.txt'));
        print('\x1b[31mred\x1b[0m \u202E\nsecond line\n');
        return { exitCode: 3, usage: { peakMemoryMb: 12, peakProcesses: 2 }, warnings: ['care\x07ful'] };
      }],
    });
    const { id } = await manager.start(env.request());
    const events = await follow(manager);
    assert.deepEqual(statesIn(events), ['preparing', 'running', 'sealing', 'review']);
    assert.equal(outputIn(events), 'red \\u{202E}\nsecond line\nThe sandbox warns: care\\u{7}ful\n');
    assert.deepEqual(events.filter((event) => event.type === 'usage').map(({ memoryMb, processes }) => ({ memoryMb, processes })), [{ memoryMb: 12, processes: 2 }]);
    assert.equal(events[0].n, 1);

    const { run } = manager.state();
    assert.deepEqual([run.ending, run.exitCode, run.heldBack, run.counts, run.problem], ['exited', 3, ['.env'], { added: 1, changed: 1, deleted: 1 }, undefined]);
    const page = manager.changes(id, 0);
    assert.deepEqual([page.sealId, page.next, page.changes.map((change) => change.path)], [run.sealId, null, ['a.txt', 'b.txt', 'new.txt']]);
    assert.deepEqual((await manager.change(id, 1)).diff.lines.map(({ type, text }) => [type, text]), [['removed', 'one'], ['added', 'changed'], ['same', '']]);
    await assert.rejects(manager.change(id, 0), { code: 'not-found' });
    await assert.rejects(manager.change(id, 4), { code: 'not-found' });

    const [start] = engine.starts;
    assert.deepEqual([start.spec.network, start.spec.timeoutMs, start.saved, start.limits], ['off', 60000, true, LIMITS]);
    if (process.platform !== 'win32') assert.equal(start.boxMode, 0o500, 'the folders cannot be replaced during a run');

    const choice = { sealId: run.sealId, changes: [2, 1] };
    assert.deepEqual(await manager.keep(id, choice), { written: ['a.txt', 'b.txt'], conflicts: [] });
    assert.deepEqual(fs.readdirSync(env.project).sort(), ['.env', 'a.txt']);
    assert.equal(fs.readFileSync(path.join(env.project, 'a.txt'), 'utf8'), 'changed\n');
    const done = manager.state().run;
    assert.equal(done.state, 'done');
    assert.equal(fs.readFileSync(path.join(done.backupFolder, '1', 'a.txt'), 'utf8'), 'one\n', 'the original is where the page says');
    // Replays change nothing.
    fs.writeFileSync(path.join(env.project, 'a.txt'), 'mine\n');
    assert.deepEqual(await manager.keep(id, { ...choice, changes: [1, 2] }), { written: ['a.txt', 'b.txt'], conflicts: [] });
    assert.deepEqual(await manager.keep(id, { ...choice, changes: [] }), { written: ['a.txt', 'b.txt'], conflicts: [] });
    await assert.rejects(manager.keep(id, { ...choice, changes: [3] }), { code: 'busy' });
    await manager.discard(id);
    await manager.stop(id);
    assert.equal(fs.readFileSync(path.join(env.project, 'a.txt'), 'utf8'), 'mine\n');
    assert.ok(fs.existsSync(path.join(done.backupFolder, '1', 'a.txt')), 'Discard after Keep does not delete the originals');
  });

  test('an install command gets the network and no extra folders, and then the main command runs', async (t) => {
    const env = await setUp(t);
    const extra = shareable(t);
    const { manager, engine } = await env.open({ programs: [({ work, print }) => { write(work, { 'dep.js': '1' }); print('installed\n'); }, ({ work }) => { assert.ok(fs.existsSync(path.join(work, 'dep.js'))); }] });
    await manager.start(env.request({ install: 'get', readable: [extra] }));
    const events = await follow(manager);
    assert.deepEqual(statesIn(events), ['preparing', 'installing', 'running', 'sealing', 'review']);
    assert.equal(manager.state().run.ending, 'exited');
    const [install, main] = engine.starts;
    assert.deepEqual([install.spec.network, install.spec.readable.includes(extra)], ['on', false]);
    assert.deepEqual([main.spec.network, main.spec.readable.includes(extra)], ['off', true]);
    assert.notEqual(install.ref.marker, main.ref.marker);
    assert.ok(install.saved && main.saved);
  });

  test('after a failed install the main command does not run, and the changes can be reviewed', async (t) => {
    const env = await setUp(t);
    const { manager, engine } = await env.open({ programs: [({ work }) => { edit({ work }); return { exitCode: 1 }; }] });
    await manager.start(env.request({ install: 'get' }));
    await follow(manager);
    const { state, ending, exitCode, counts } = manager.state().run;
    assert.deepEqual({ state, ending, exitCode, counts }, { state: 'review', ending: 'install-failed', exitCode: 1, counts: { added: 1, changed: 1 } });
    assert.equal(engine.starts.length, 1);
  });

  test('two starts at once: one gets the run, the other hears that it is busy', async (t) => {
    const env = await setUp(t);
    const { manager, engine } = await env.open({ programs: [({ stopped }) => stopped] });
    const results = await Promise.allSettled([manager.start(env.request()), manager.start(env.request())]);
    assert.deepEqual(results.map(({ status, reason }) => reason?.code ?? status), ['fulfilled', 'busy']);
    await until(() => engine.starts.length === 1, 'the program starts');
    await assert.rejects(manager.start(env.request()), { code: 'busy' });
    await assert.rejects(manager.checkAgain(), { code: 'busy' });
    const { id } = manager.state().run;
    await assert.rejects(manager.discard(id), { code: 'busy' });
    await manager.stop(id);
    await follow(manager);
    await assert.rejects(manager.start(env.request()), { code: 'busy' }, 'the last run was not reviewed yet');
    assert.equal(engine.starts.length, 1);
    assert.deepEqual(env.runs(), [id]);
  });

  test('a second app is refused, does not touch the run of the first, and can start after it', async (t) => {
    const env = await setUp(t);
    const { manager, engine } = await env.open({ programs: [({ stopped }) => stopped] });
    await manager.start(env.request());
    await until(() => engine.starts.length === 1, 'the program starts');
    const second = fakeEngine([]);
    await assert.rejects(openManager({ root: env.root, engine: second, selfTest: async () => able() }), { code: 'busy' });
    assert.deepEqual(second.kills, []);
    assert.equal(stateOf(manager), 'running');
    await manager.close();
    await env.open();
  });

  test('Stop can be repeated, and does nothing during and after the review', async (t) => {
    const env = await setUp(t);
    const { manager, engine } = await env.open({ programs: [async ({ work, stopped }) => { edit({ work }); await stopped; }] });
    const { id } = await manager.start(env.request());
    await until(() => engine.starts.length === 1 && fs.existsSync(path.join(runPaths(env.root, id).work, 'new.txt')), 'the program works');
    await Promise.all([manager.stop(id), manager.stop(id)]);
    let stoppedDuringSealing = false;
    for await (const event of manager.events(id, 0, AbortSignal.timeout(20000))) {
      if (event.state !== 'sealing') continue;
      assert.equal(stateOf(manager), 'sealing');
      await manager.stop(id);
      stoppedDuringSealing = true;
    }
    assert.ok(stoppedDuringSealing);
    await manager.stop(id);
    const { state, ending, counts } = manager.state().run;
    assert.deepEqual({ state, ending, counts }, { state: 'review', ending: 'stopped', counts: { added: 1, changed: 1 } });
    await manager.discard(id);
    await manager.discard(id);
    await manager.stop(id);
    assert.equal(stateOf(manager), 'done');
    assert.deepEqual(env.runs(), []);
    assert.equal(fs.readFileSync(path.join(env.project, 'a.txt'), 'utf8'), 'one\n');
  });

  test('Stop during the copy deletes the copy, and nothing starts', async (t) => {
    const env = await setUp(t, { files: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}`, 'x'.repeat(5000)])) });
    const { manager, engine } = await env.open();
    const { id } = await manager.start(env.request());
    await manager.stop(id);
    assert.equal(stateOf(manager), 'stopping');
    await follow(manager);
    const { state, problem } = manager.state().run;
    assert.equal(state, 'failed');
    assert.match(problem, /You stopped the run before/);
    assert.deepEqual([engine.starts.length, env.runs()], [0, []]);
    await manager.discard(id); // harmless
    await manager.start(env.request()); // and a new run is possible
    await follow(manager);
  });

  test('unknown runs and changes are refused', async (t) => {
    const env = await setUp(t);
    const { manager, id, run } = await review(env);
    const other = 'ffffffffffffffff';
    for (const call of [manager.stop(other), manager.discard(other), manager.change(other, 1), manager.keep(other, { sealId: run.sealId, changes: [1] })]) {
      await assert.rejects(call, { code: 'not-found' });
    }
    assert.throws(() => manager.changes(other, 0), { code: 'not-found' });
    assert.throws(() => manager.events(other, 0, AbortSignal.timeout(1000)), { code: 'not-found' });
    await assert.rejects(manager.keep(id, { sealId: run.sealId, changes: [99] }), { code: 'bad-request' });
    await assert.rejects(manager.keep(id, { sealId: run.sealId, changes: [] }), { code: 'bad-request' });
    await assert.rejects(manager.keep(id, { sealId: 'f'.repeat(64), changes: [1] }), { code: 'wrong-seal' });
    await assert.rejects(manager.keep(id, { sealId: run.sealId, changes: [1], destination: env.base }), { code: 'bad-request', field: 'destination' });
    assert.equal(stateOf(manager), 'review', 'a refused Keep changes nothing');
    assert.equal(fs.readFileSync(path.join(env.project, 'a.txt'), 'utf8'), 'one\n');
  });

  test('a conflict writes nothing, and Keep can be tried again', async (t) => {
    const env = await setUp(t);
    const { manager, id, run } = await review(env);
    fs.writeFileSync(path.join(env.project, 'a.txt'), 'mine\n');
    const { written, conflicts } = await manager.keep(id, { sealId: run.sealId, changes: [1, 2] });
    assert.deepEqual([written, conflicts.map((conflict) => conflict.path)], [[], ['a.txt']]);
    assert.equal(stateOf(manager), 'review');
    assert.deepEqual((await manager.keep(id, { sealId: run.sealId, changes: [2] })).written, ['new.txt']);
    assert.equal(fs.readFileSync(path.join(env.project, 'a.txt'), 'utf8'), 'mine\n');
  });

  test('Discard and another Keep are refused while Keep writes; the same Keep gets the same answer', async (t) => {
    const env = await setUp(t);
    const { manager, id, run } = await review(env);
    const choice = { sealId: run.sealId, changes: [1, 2] };
    const first = manager.keep(id, choice);
    assert.equal(stateOf(manager), 'keeping');
    const others = [manager.discard(id), manager.keep(id, { ...choice, changes: [1] })].map((call) => assert.rejects(call, { code: 'busy' }));
    const same = [manager.keep(id, choice), manager.keep(id, { ...choice, changes: [] })];
    await Promise.all(others);
    const result = { written: ['a.txt', 'new.txt'], conflicts: [] };
    assert.deepEqual(await Promise.all([first, ...same]), [result, result, result]);
  });

  test('an interrupted Keep is offered again after a restart, cannot be discarded, and can be finished', async (t) => {
    const env = await setUp(t);
    const { manager, id, run } = await review(env);
    await manager.close();
    const paths = runPaths(env.root, id);
    const seal = JSON.parse(fs.readFileSync(paths.seal, 'utf8'));
    await assert.rejects(keep({
      paths, seal, sealId: run.sealId, numbers: [1, 2], destination: env.project,
      onStep: (name) => { if (name === 'placed') throw new Error('crash'); },
    }), /crash/);
    // Even a record that says "discarding" may not cost the user the only copy of a file.
    const original = path.join(paths.backup, '1', 'a.txt');
    fs.writeFileSync(paths.record, JSON.stringify({ ...JSON.parse(fs.readFileSync(paths.record, 'utf8')), state: 'discarding' }));
    const { manager: again } = await env.open();
    assert.equal(stateOf(again), 'keeping');
    await assert.rejects(again.discard(id), { code: 'busy' });
    await assert.rejects(again.keep(id, { sealId: run.sealId, changes: [2] }), { code: 'busy' });
    // While the project is away nothing can be written, and nothing is lost.
    fs.renameSync(env.project, `${env.project}-away`);
    await assert.rejects(again.keep(id, { sealId: run.sealId, changes: [] }), { code: 'failed' });
    fs.renameSync(`${env.project}-away`, env.project);
    assert.equal(stateOf(again), 'keeping');
    assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
    assert.deepEqual(await again.keep(id, { sealId: run.sealId, changes: [] }), { written: ['a.txt', 'new.txt'], conflicts: [] });
    assert.equal(fs.readFileSync(path.join(env.project, 'new.txt'), 'utf8'), 'new\n');
    assert.equal(stateOf(again), 'done');
  });

  test('a run whose end cannot be confirmed is stuck: nothing is read, nothing else starts, Stop tries again', async (t) => {
    const env = await setUp(t);
    let ended = false;
    const { manager, engine } = await env.open({ programs: [edit], confirm: () => ended });
    const { id } = await manager.start(env.request());
    await follow(manager);
    assert.equal(stateOf(manager), 'stuck');
    assert.match(manager.state().run.problem, /could not confirm/);
    assert.ok(fs.existsSync(runPaths(env.root, id).box), 'not sealed');
    await assert.rejects(manager.start(env.request()), { code: 'busy' });
    await assert.rejects(manager.checkAgain(), { code: 'busy' });
    await assert.rejects(manager.discard(id), { code: 'busy' });
    await manager.stop(id);
    await until(() => stateOf(manager) === 'stuck', 'the second try fails too');
    assert.ok(engine.kills.length >= 2);
    ended = true;
    await manager.stop(id);
    await follow(manager);
    const { state, ending, counts, problem } = manager.state().run;
    assert.deepEqual({ state, ending, counts, problem }, { state: 'review', ending: 'exited', counts: { added: 1, changed: 1 }, problem: undefined });
  });

  test('when nothing could be started, the run fails and its copy is gone', async (t) => {
    const env = await setUp(t);
    // As when the network launcher is removed between the check and the run, or the engine refuses.
    const failures = [
      new EngineError('unavailable', 'The network is not \x1b[1mavailable here.'),
      () => ({ ending: 'runner-lost', exitCode: null, error: { kind: 'refused', message: 'The network is not \x1b[1mavailable here.' } }),
    ];
    const { manager } = await env.open({ programs: failures });
    for (const _ of failures) {
      await manager.start(env.request());
      await follow(manager);
      const { state, problem } = manager.state().run;
      assert.deepEqual({ state, problem }, { state: 'failed', problem: 'The network is not available here.' });
      assert.deepEqual(env.runs(), []);
    }
  });

  test('when the install command cannot be confirmed as ended, the main command does not start', async (t) => {
    const env = await setUp(t);
    let asked = 0;
    const { manager, engine } = await env.open({ programs: [edit], confirm: () => { asked += 1; return asked > 1; } });
    await manager.start(env.request({ install: 'get' }));
    await follow(manager);
    assert.equal(engine.starts.length, 1, 'only the install ran');
    const { state, problem, counts } = manager.state().run;
    assert.deepEqual([state, counts], ['review', { added: 1, changed: 1 }]);
    assert.match(problem, /did not end in time/);
  });

  test('when only the main command could not start, what the install changed can be reviewed', async (t) => {
    const env = await setUp(t);
    const { manager } = await env.open({ programs: [edit, new EngineError('unavailable', 'No network.')] });
    await manager.start(env.request({ install: 'get' }));
    await follow(manager);
    const { state, problem, counts, ending } = manager.state().run;
    assert.deepEqual({ state, problem, counts, ending }, { state: 'review', problem: 'No network.', counts: { added: 1, changed: 1 }, ending: 'runner-lost' });
  });

  test('when the marker cannot be saved, nothing starts', { skip: process.platform === 'win32' && 'needs POSIX files' }, async (t) => {
    const env = await setUp(t);
    let folder;
    const { manager, engine } = await env.open({ programs: [({ work }) => {
      folder = path.resolve(work, '..', '..');
      fs.chmodSync(folder, 0o500); // stands in for a full disk
    }] });
    await manager.start(env.request({ install: 'get' }));
    await follow(manager);
    fs.chmodSync(folder, 0o700);
    assert.equal(engine.starts.length, 1, 'the main command did not start');
    assert.equal(stateOf(manager), 'review');
    assert.match(manager.state().run.problem, /EACCES/);
  });

  test('an engine that fails in the middle leads to a review with the reason', async (t) => {
    const env = await setUp(t);
    const { manager } = await env.open({ programs: [({ work }) => { edit({ work }); return { ending: 'runner-lost', exitCode: null, error: { kind: 'failed', message: 'It broke.' } }; }] });
    await manager.start(env.request());
    await follow(manager);
    const { state, problem, ending, counts } = manager.state().run;
    assert.deepEqual({ state, problem, ending, counts }, { state: 'review', problem: 'It broke.', ending: 'runner-lost', counts: { added: 1, changed: 1 } });
  });

  // -------------------------------------------------------------------------
  // Limits and requests

  test('one disk watch covers both commands, and nothing starts before its first count', async (t) => {
    const env = await setUp(t);
    const watches = [];
    const counted = Promise.withResolvers();
    const watchDisk = ({ limitMb, onExceeded }) => {
      const watch = { limitMb, onExceeded, stopped: false };
      watches.push(watch);
      return { usedMb: () => 42, stop: () => { watch.stopped = true; }, ready: counted.promise };
    };
    const { manager, engine } = await env.open({
      watchDisk,
      programs: [() => {}, async ({ work, stopped }) => { edit({ work }); watches[0].onExceeded({ reason: 'free-space', usedMb: 42 }); await stopped; }],
    });
    await manager.start(env.request({ install: 'get' }));
    await until(() => watches.length === 1, 'the count begins');
    await sleep(100);
    // The next state is claimed without waiting for the disk, so this does not depend on speed.
    assert.deepEqual([stateOf(manager), engine.starts.length], ['preparing', 0], 'nothing starts before the first count');
    counted.resolve();
    const events = await follow(manager);
    const { state, ending, problem } = manager.state().run;
    assert.deepEqual({ state, ending, problem }, { state: 'review', ending: 'disk', problem: 'This computer has less than 1 GB of free disk space.' });
    assert.deepEqual(watches.map(({ limitMb, stopped }) => ({ limitMb, stopped })), [{ limitMb: LIMITS.diskMb, stopped: true }]);
    assert.ok(events.some((event) => event.type === 'usage' && event.diskMb === 42));
  });

  test('memory and processes are shown while the program runs', { timeout: 20000 }, async (t) => {
    const env = await setUp(t);
    const { manager } = await env.open({ programs: [async ({ use }) => { use({ memoryMb: 77, processes: 3 }); await sleep(2600); }] });
    const { id } = await manager.start(env.request());
    // Listens during the run, as the page does: afterwards only the latest numbers are kept.
    const during = [];
    for await (const event of manager.events(id, 0, AbortSignal.timeout(15000))) {
      if (event.state === 'sealing') break;
      if (event.type === 'usage') during.push(event);
    }
    assert.ok(during.some(({ memoryMb, processes }) => memoryMb === 77 && processes === 3), JSON.stringify(during));
  });

  test('a limit that is out of range, a bad command and a bad folder start nothing', async (t) => {
    const env = await setUp(t);
    const { manager, engine } = await env.open();
    const { ranges, defaults } = manager.state();
    for (const [name, { min, max }] of Object.entries(ranges)) {
      assert.ok(defaults[name] >= min && defaults[name] <= max, name);
      for (const value of [0, -1, min - 1, max + 1000000, Number.MAX_SAFE_INTEGER, 1.5, NaN, null, '60']) {
        await assert.rejects(manager.start(env.request({ limits: { ...LIMITS, [name]: value } })), { code: 'bad-request', field: `limits.${name}` }, `${name} ${value}`);
      }
    }
    fs.writeFileSync(path.join(env.base, 'file'), '');
    const wrong = [
      ['command', { command: '' }], ['command', { command: ' \n' }], ['command', { command: 'a\0b' }], ['install', { install: '' }],
      ['source.path', { source: { kind: 'folder', path: path.join(env.base, 'missing') } }], ['source.path', { source: { kind: 'folder', path: path.join(env.base, 'file') } }],
      ['source.url', { source: { kind: 'github', url: 'https://github.com.evil.example/a/b' } }], ['source', { source: { kind: 'zip' } }],
      ['readable', { readable: [path.join(env.base, 'missing')] }], ['readable', { readable: [os.homedir()] }], ['readable', { readable: [env.root] }],
      ['readable', { readable: [env.project, path.join(env.project)] }],
    ];
    for (const [field, request] of wrong) await assert.rejects(manager.start(env.request(request)), { code: 'bad-request', field }, JSON.stringify(request));
    assert.deepEqual([engine.starts.length, env.runs(), manager.state().run], [0, [], null]);
  });

  test('on a small computer the suggested limits are lower, and a run with them starts', async (t) => {
    const env = await setUp(t);
    const { manager } = await env.open({ computer: { memoryMb: 1024, cores: 1, freeDiskMb: 1500 } });
    const { defaults } = manager.state();
    assert.deepEqual([defaults.memoryMb, defaults.cpuPercent, defaults.diskMb], [1024, 100, 476]);
    await manager.start(env.request({ limits: defaults }));
    await follow(manager);
    assert.equal(stateOf(manager), 'review');
  });

  test('a shared folder with a socket in it is refused, also when the socket appears later', { skip: process.platform === 'win32' && 'needs POSIX files' }, async (t) => {
    const env = await setUp(t);
    const shared = shareable(t);
    fs.mkdirSync(path.join(shared, 'deep'));
    const server = net.createServer();
    t.after(() => server.close());
    const listen = () => new Promise((resolve) => { server.listen(path.join(shared, 'deep', 'x.sock'), resolve); });
    const close = () => new Promise((resolve) => { server.close(resolve); });
    const { manager, engine } = await env.open({ programs: [listen] });
    await listen();
    await assert.rejects(manager.start(env.request({ readable: [shared] })), { code: 'bad-request', field: 'readable', message: /x\.sock/ });
    await close();
    await manager.start(env.request({ install: 'get', readable: [shared] }));
    await follow(manager);
    await close();
    assert.equal(engine.starts.length, 1, 'the main command did not start');
    assert.match(manager.state().run.problem, /x\.sock/);
  });

  test('a long command and Unicode paths work', async (t) => {
    const env = await setUp(t, { files: { 'ä 漢字/😀.txt': 'x' } });
    const command = `echo ${'a'.repeat(100000)}`;
    const { manager, engine } = await env.open({ programs: [({ work }) => write(work, { 'ä 漢字/😀.txt': 'y' })] });
    const { id } = await manager.start(env.request({ command }));
    await follow(manager);
    assert.equal(engine.starts[0].spec.command, command);
    assert.deepEqual(manager.changes(id, 0).changes.map((change) => change.path), ['ä 漢字/😀.txt']);
  });

  test('what this computer cannot do is refused, or must be accepted first', async (t) => {
    const env = await setUp(t);
    let capabilities = { ...able(), canRun: false, refusals: [{ code: 'x', message: 'No sandbox here.' }] };
    const { manager, engine } = await env.open({ selfTest: async () => capabilities });
    await assert.rejects(manager.start(env.request()), { code: 'unavailable', message: /No sandbox here/ });
    capabilities = able({ unavailable: ['networkOn', 'memory'] });
    await manager.checkAgain();
    await assert.rejects(manager.start(env.request({ network: true })), { code: 'bad-request', field: 'network' });
    await assert.rejects(manager.start(env.request({ install: 'get' })), { code: 'bad-request', field: 'install' });
    await assert.rejects(manager.start(env.request()), { code: 'needs-acknowledgement', gaps: ['memory'] });
    await manager.start(env.request({ acknowledged: ['memory'] }));
    await follow(manager);
    const { memoryMb, ...rest } = LIMITS;
    assert.deepEqual(engine.starts[0].limits, rest, 'a limit that cannot be set is not asked for');
  });

  test('a self-test that breaks refuses all runs, and can be repeated; no run starts meanwhile', async (t) => {
    const env = await setUp(t);
    let result = async () => { throw new Error('broken'); };
    const { manager } = await env.open({ selfTest: () => result() });
    assert.equal(manager.state().capabilities.canRun, false);
    assert.deepEqual(Object.keys(manager.state().capabilities.controls).sort(), [...CONTROLS].sort());
    await assert.rejects(manager.start(env.request()), { code: 'unavailable' });
    const test_ = Promise.withResolvers();
    result = () => test_.promise;
    const checks = [manager.checkAgain(), manager.checkAgain()];
    await assert.rejects(manager.start(env.request()), { code: 'busy' });
    test_.resolve(able());
    await Promise.all(checks);
    assert.equal(manager.state().capabilities.canRun, true);
  });

  test('too much to review leaves only Discard, with the reason', async (t) => {
    const env = await setUp(t, { caps: { ...FILE_CAPS, entries: 5 } });
    const { manager, id, run } = await review(env, { programs: [({ work }) => write(work, Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`n${i}`, ''])))] });
    assert.equal(run.state, 'review');
    assert.equal(run.sealId, undefined);
    assert.match(run.problem, /more than 5 files/);
    assert.throws(() => manager.changes(id, 0), { code: 'busy' });
    await assert.rejects(manager.keep(id, { sealId: 'x', changes: [1] }), { code: 'busy' });
    await manager.discard(id);
    assert.deepEqual(env.runs(), []);
  });

  const sparse = (mb) => [({ work }) => {
    fs.writeFileSync(path.join(work, 'sparse.bin'), '');
    fs.truncateSync(path.join(work, 'sparse.bin'), mb * 1048576);
  }];

  test('a file that only looks huge does not fill the disk when the run is stored', async (t) => {
    const env = await setUp(t);
    const { run } = await review(env, { programs: sparse(LIMITS.diskMb + 1100) });
    assert.deepEqual([run.state, run.sealId], ['review', undefined]);
    assert.match(run.problem, /disk limit/);
    const { blobs } = runPaths(env.root, run.id);
    const stored = fs.readdirSync(blobs).reduce((sum, name) => sum + fs.statSync(path.join(blobs, name)).size, 0);
    assert.ok(stored <= 1048576, `${stored} bytes`); // refused by its size, before it is read
  });

  test('a run that went somewhat over its disk limit can still be reviewed', async (t) => {
    const env = await setUp(t);
    const { run } = await review(env, { programs: sparse(LIMITS.diskMb + 30) });
    assert.equal(run.state, 'review');
    assert.ok(run.sealId, run.problem);
  });

  // -------------------------------------------------------------------------
  // GitHub

  const archiveOf = (text) => async () => new Response(gzipSync(text), { status: 200 });
  const github = { source: { kind: 'github', url: 'https://github.com/owner/project' } };

  test('a GitHub project is unpacked offline, read, run, and kept in a new folder', async (t) => {
    const env = await setUp(t);
    const unpack = ({ spec, work, print }) => {
      assert.match(spec.command, /extract\.mjs/);
      assert.ok(spec.readable.some((folder) => folder.startsWith(path.join(env.root, 'tools'))));
      write(work, { 'README.md': 'hello', '.gitignore': 'x' });
      print(`${JSON.stringify({ ok: true, files: 2, folders: 0, bytes: 6, skippedCount: 5, skipped: [{ path: 'link', reason: 'li\x07nk' }] })}\n`);
    };
    const { manager, engine } = await env.open({ fetch: archiveOf('x'), programs: [unpack, ({ work }) => write(work, { 'out.txt': '1' })] });
    const { id } = await manager.start(env.request({ ...github, network: true }));
    const events = await follow(manager);
    assert.equal(outputIn(events), '', 'the report is not program output');
    const { run } = manager.state();
    assert.deepEqual(run.counts, { added: 1, unchanged: 2 });
    assert.deepEqual(run.skipped, [{ path: 'link', reason: 'li\\u{7}nk' }, { path: '…', reason: '4 more entries of the archive were left out.' }]);
    assert.deepEqual(engine.starts.map(({ spec, saved }) => [spec.network, saved]), [['off', true], ['on', true]]);
    assert.equal(engine.starts[1].spec.readable.some((folder) => folder.startsWith(env.root)), false);
    const destination = path.join(env.base, 'kept');
    await assert.rejects(manager.keep(id, { sealId: run.sealId, changes: [1] }), { code: 'bad-request', field: 'destination' });
    assert.deepEqual((await manager.keep(id, { sealId: run.sealId, changes: [1, 2, 3], destination })).written, ['.gitignore', 'README.md', 'out.txt']);
    assert.equal(manager.state().run.backupFolder, undefined, 'nothing was replaced');
  });

  test('a refused, damaged or lying archive is discarded, and its text is harmless', async (t) => {
    const env = await setUp(t);
    const line = (report) => `${JSON.stringify(report)}\n`;
    const answers = [
      [line({ ok: false, code: 'unsafe-name', message: 'A name is\x1b]0;x\x07 bad.', path: '../\u202Ex' }), 1, /refused it\. A name is bad\. \.\.\/\\u\{202E\}x$/],
      [line({ ok: true, files: 1, skipped: [] }), 1, /refused it/],
      ['', 0, /refused it/], ['{"ok":true', 0, /refused it/], ['[]\n', 0, /refused it/], ['null', 0, /refused it/],
      [line({ ok: false, message: { toString: 'x' }, path: 7 }), 1, /refused it\.$/],
    ];
    const { manager } = await env.open({
      fetch: archiveOf('x'),
      programs: answers.map(([text, exitCode]) => ({ work, print }) => { write(work, { 'half.txt': 'x' }); print(text); return { exitCode }; }),
    });
    for (const [text, , expected] of answers) {
      await manager.start(env.request(github));
      await follow(manager);
      const { state, problem } = manager.state().run;
      assert.equal(state, 'failed', text);
      assert.match(problem, expected);
      assert.deepEqual(env.runs(), []);
    }
  });

  test('unpacking that cannot be confirmed as ended is stuck, and a later Stop deletes it', async (t) => {
    const env = await setUp(t);
    let ended = false;
    const { manager, engine } = await env.open({
      fetch: archiveOf('x'), confirm: () => ended, programs: [({ work, print }) => { write(work, { a: 'x' }); print('{"ok":true,"skipped":[]}\n'); }],
    });
    const { id } = await manager.start(env.request(github));
    await follow(manager);
    assert.equal(stateOf(manager), 'stuck');
    assert.equal(engine.starts.length, 1, 'the main command did not start');
    assert.deepEqual(fs.readdirSync(runPaths(env.root, id).blobs), [], 'nothing was read');
    ended = true;
    await manager.stop(id);
    await follow(manager);
    assert.equal(stateOf(manager), 'failed');
    assert.deepEqual(env.runs(), []);
  });

  // -------------------------------------------------------------------------
  // Restarts

  test('closing the app ends the run, and the next start shows its changes', async (t) => {
    const env = await setUp(t);
    const { manager, engine } = await env.open({ programs: [async ({ work, stopped }) => { edit({ work }); await stopped; }] });
    const { id } = await manager.start(env.request());
    await until(() => engine.starts.length === 1, 'the program starts');
    const reading = (async () => { for await (const event of manager.events(id, 0, new AbortController().signal)) assert.ok(event); })();
    await manager.close();
    await manager.close();
    await reading; // no reader waits forever
    await assert.rejects(manager.start(env.request()), { code: 'unavailable' });
    const { manager: again } = await env.open();
    await follow(again, id);
    const { state, ending, counts } = again.state().run;
    assert.deepEqual({ state, ending, counts }, { state: 'review', ending: 'interrupted', counts: { added: 1, changed: 1 } });
  });

  /** Leaves a run on disk exactly as a crash in `state` would, and returns its marker. */
  async function crashIn(env, state, { phase = 'run', ending } = {}) {
    const { manager, id } = await review(env, { programs: [edit] });
    await manager.close();
    const paths = runPaths(env.root, id);
    fs.renameSync(paths.sealed, paths.box);
    fs.rmSync(paths.seal);
    const record = JSON.parse(fs.readFileSync(paths.record, 'utf8'));
    const ref = newRef();
    fs.writeFileSync(paths.record, JSON.stringify({ ...record, state, phase, refs: [ref], ending, sealId: undefined, counts: undefined }));
    return { id, paths, marker: ref.marker };
  }

  for (const state of ['installing', 'running', 'stopping', 'sealing', 'stuck']) {
    test(`a crash while ${state}: the processes are ended first, then the changes are collected`, async (t) => {
      const env = await setUp(t);
      const { id, marker, paths } = await crashIn(env, state, { ending: state === 'sealing' ? 'time' : undefined });
      let boxAtKill;
      const { manager, engine } = await env.open({ confirm: () => { boxAtKill = fs.existsSync(paths.box); return true; } });
      assert.deepEqual(engine.kills, [marker], 'ended before the app accepts anything');
      assert.equal(boxAtKill, true);
      await follow(manager, id);
      const { run } = manager.state();
      assert.deepEqual([run.state, run.ending, run.counts], ['review', state === 'sealing' ? 'time' : 'interrupted', { added: 1, changed: 1 }]);
    });
  }

  for (const phase of [null, 'extract']) {
    test(`a crash while preparing (${phase ?? 'copying'}): the processes are ended, then the run is deleted`, async (t) => {
      const env = await setUp(t);
      const { marker } = await crashIn(env, 'preparing', { phase });
      let ended = false;
      const { manager, engine } = await env.open({ confirm: () => ended });
      assert.deepEqual(engine.kills, [marker]);
      assert.equal(stateOf(manager), 'stuck');
      assert.equal(env.runs().length, 1, 'nothing is deleted before the end is confirmed');
      await manager.close();
      ended = true;
      const { manager: again } = await env.open();
      assert.equal(stateOf(again), 'failed');
      assert.deepEqual(env.runs(), []);
      await again.start(env.request());
      await follow(again);
    });
  }

  test('a review survives a restart, and an interrupted Discard goes on', async (t) => {
    const env = await setUp(t);
    const { manager, id, run } = await review(env);
    await manager.close();
    const { manager: again, engine } = await env.open();
    assert.deepEqual(engine.kills, []);
    assert.deepEqual([stateOf(again), again.state().run.sealId], ['review', run.sealId]);
    assert.equal((await again.change(id, 1)).diff.kind, 'text');
    await again.close();
    const { record } = runPaths(env.root, id);
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), state: 'discarding' }));
    const { manager: third } = await env.open();
    assert.deepEqual([third.state().run, env.runs()], [null, []]);
  });

  test('a damaged record blocks new runs and deletes nothing, because the processes cannot be found', async (t) => {
    const env = await setUp(t);
    const { manager, id } = await review(env);
    await manager.close();
    const paths = runPaths(env.root, id);
    fs.writeFileSync(paths.record, '{"state":"runn');
    const { manager: again } = await env.open();
    const { run } = again.state();
    assert.equal(run.state, 'stuck');
    assert.ok(run.problem.includes(paths.run));
    await again.stop(id);
    assert.equal(stateOf(again), 'stuck');
    await assert.rejects(again.start(env.request()), { code: 'busy' });
    assert.ok(fs.existsSync(paths.sealed));
    assert.equal(fs.readFileSync(paths.record, 'utf8'), '{"state":"runn');
    fs.rmSync(paths.run, { recursive: true });
    await again.stop(id);
    assert.equal(stateOf(again), 'done');
    await again.start(env.request());
    await follow(again);
  });

  test('a folder without a record is removed, because nothing was started in it', async (t) => {
    const env = await setUp(t);
    const paths = runPaths(env.root, '0123456789abcdef');
    fs.mkdirSync(paths.work, { recursive: true });
    fs.writeFileSync(path.join(env.root, 'runs', 'notes.txt'), 'not ours');
    const { manager } = await env.open();
    assert.deepEqual([env.runs(), manager.state().run], [['notes.txt'], null]);
  });

  test('the folder of a self-test that may still run is left alone', async (t) => {
    const env = await setUp(t);
    const paths = runPaths(env.root, '0123456789abcdef');
    fs.mkdirSync(paths.work, { recursive: true });
    fs.writeFileSync(path.join(env.root, 'self-test.json'), JSON.stringify({ runId: '0123456789abcdef', refs: [{ marker: 'damaged' }], homeFile: '' }));
    await env.open();
    assert.ok(fs.existsSync(paths.work));
  });

  test('backups are deleted seven days after Keep, not before', async (t) => {
    const env = await setUp(t);
    let time = Date.now();
    const now = () => time;
    const { manager, id, run } = await review(env, { now });
    await manager.keep(id, { sealId: run.sealId, changes: [1] });
    await manager.close();
    assert.deepEqual(fs.readdirSync(runPaths(env.root, id).run).sort(), ['backup', 'keep.json', 'run.json', 'seal.json'], 'the copies are gone');
    time += 7 * DAY - 1;
    await (await env.open({ now })).manager.close();
    assert.ok(fs.existsSync(path.join(runPaths(env.root, id).backup, '1', 'a.txt')));
    time += 1;
    await env.open({ now });
    assert.deepEqual(env.runs(), []);
  });

  test('changes that could not be collected are collected after a restart', { skip: process.platform === 'win32' && 'needs POSIX files' }, async (t) => {
    const env = await setUp(t);
    let paths;
    const { manager, id } = await review(env, { programs: [({ work }) => {
      edit({ work });
      paths = runPaths(env.root, path.basename(path.resolve(work, '..', '..')));
      fs.chmodSync(paths.blobs, 0o500); // stands in for a full disk
    }] });
    const { state, sealId, problem } = manager.state().run;
    assert.deepEqual([state, sealId], ['review', undefined]);
    assert.match(problem, /could not be collected/);
    await assert.rejects(manager.start(env.request()), { code: 'busy' });
    await manager.close();
    fs.chmodSync(paths.blobs, 0o700);
    const { manager: again } = await env.open();
    await follow(again, id);
    const { run } = again.state();
    assert.deepEqual([run.state, run.counts, run.problem], ['review', { added: 1, changed: 1 }, undefined]);
  });

  test('several unfinished runs from earlier are all ended, and shown one after the other', async (t) => {
    const env = await setUp(t);
    const first = await crashIn(env, 'running');
    fs.renameSync(path.join(env.root, 'runs'), path.join(env.root, 'aside'));
    fs.mkdirSync(path.join(env.root, 'runs'), { mode: 0o700 });
    const second = await crashIn(env, 'running');
    fs.renameSync(path.join(env.root, 'aside', first.id), path.join(env.root, 'runs', first.id));
    const { manager, engine } = await env.open();
    assert.deepEqual(engine.kills.toSorted(), [first.marker, second.marker].toSorted());
    const shown = [];
    for (let i = 0; i < 2; i += 1) {
      await until(() => stateOf(manager) === 'review', 'the changes are collected');
      shown.push(manager.state().run.id);
      await manager.discard(shown[i]);
      if (i === 0) await assert.rejects(manager.start(env.request()), { code: 'busy' });
    }
    assert.deepEqual(shown.toSorted(), [first.id, second.id].toSorted());
    await manager.start(env.request());
    await follow(manager);
  });

  test('a reader that goes away ends, and errors carry their code', async (t) => {
    const env = await setUp(t);
    const { manager, engine } = await env.open({ programs: [({ stopped }) => stopped] });
    const { id } = await manager.start(env.request());
    const leave = new AbortController();
    const seen = [];
    until(() => engine.starts.length === 1, 'the program starts').then(() => leave.abort());
    for await (const event of manager.events(id, 0, leave.signal)) seen.push(event);
    assert.deepEqual(statesIn(seen), ['preparing', 'running']);
    assert.equal(stateOf(manager), 'running');
    await assert.rejects(manager.discard(id), AppError);
    await manager.stop(id);
    await follow(manager);
  });
});
