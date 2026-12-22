// The run manager with a fake engine: nothing is sandboxed here, but every file is real.
// test/sandbox/lifecycle.test.mjs does the same with real sandboxes and real crashes.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { AppError, CONTROLS, EngineError, FILE_CAPS, runPaths } from '../../src/contracts.mjs';
import { newRef } from '../../src/limits/index.mjs';
import { openManager } from '../../src/runs/manager.mjs';
import { startServer } from '../../src/server/http.mjs';
import { keep } from '../../src/workspace/keep.mjs';
import { openStateRoot } from '../../src/workspace/state-root.mjs';
import { openTab } from '../fixtures/page-stand-in.mjs';

const LIMITS = Object.freeze({ memoryMb: 512, cpuPercent: 100, maxProcesses: 64, timeSeconds: 60, diskMb: 100 });
const MB = 1048576;
const DAY = 24 * 60 * 60 * 1000;
const posix = { skip: process.platform === 'win32' && 'needs POSIX files' };
const notRoot = { skip: posix.skip || (process.getuid?.() === 0 && 'root can read everything') };

/**
 * What a state root is told by the file system, instead of the truth: `freeMb` for its free disk
 * space, `onCopy` before each file that is copied into a run, `full` when no state file can be
 * saved, and `unreadable` for one file that cannot be read. Set once for all tests, because they
 * run at the same time.
 */
const pretend = new Map();
const pretended = (file) => [...pretend].find(([root]) => String(file).startsWith(root))?.[1];
const { statfs, copyFile, open, readFile } = fs.promises;
const failure = (code) => Object.assign(new Error(`${code}: made up by a test`), { code, syscall: 'open' });
fs.promises.statfs = async (folder, ...rest) => {
  const freeMb = pretended(folder)?.freeMb;
  return freeMb === undefined ? statfs(folder, ...rest) : { bsize: 1, bavail: freeMb * MB };
};
fs.promises.copyFile = async (from, to, ...rest) => {
  pretended(to)?.onCopy?.();
  return copyFile(from, to, ...rest);
};
fs.promises.open = async (file, flags, ...rest) => {
  if (flags === 'w' && pretended(file)?.full) throw failure('ENOSPC');
  return open(file, flags, ...rest);
};
fs.promises.readFile = async (file, ...rest) => {
  if (pretended(file)?.unreadable === file) throw failure('EACCES');
  return readFile(file, ...rest);
};
syncBuiltinESMExports();

/** The clean-up of each manager, so that a test need not wait an hour for it. */
const hourly = [];
const { setInterval: realInterval } = globalThis;
globalThis.setInterval = (run, ms, ...rest) => {
  if (ms === 60 * 60 * 1000) hourly.push(run);
  return realInterval(run, ms, ...rest);
};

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
async function setUp(t, { files = { 'a.txt': 'one\n', 'b.txt': 'two\n' }, parent = os.tmpdir(), ...defaults } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'sbx-')));
  const project = path.join(base, 'project');
  fs.mkdirSync(project);
  write(project, files);
  const { root } = await openStateRoot({ base });
  const managers = [];
  const cleanUp = async () => {
    await Promise.all(managers.map((manager) => manager.close()));
    pretend.delete(root);
    if (!fs.existsSync(base)) return;
    // After a failure in the middle of a run, `box` is still locked.
    if (process.platform !== 'win32') execFileSync('/bin/chmod', ['-R', 'u+rwx', base]);
    fs.rmSync(base, { recursive: true, force: true });
  };
  t.after(cleanUp);
  return {
    base,
    root,
    project,
    cleanUp,
    pretend: (values) => pretend.set(root, values),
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

/** The Windows machines of the tests can be several times slower. */
const SLOW = process.platform === 'win32' ? 4 : 1;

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

  test('Stop ends the copy and the download at once', { timeout: SLOW * 20000 }, async (t) => {
    const env = await setUp(t, { files: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`f${i}`, 'x'])) });
    const { manager } = await env.open({ fetch: (_, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }) });
    let copied = 0;
    env.pretend({ onCopy() { copied += 1; if (copied === 1) manager.stop(manager.state().run.id); } });
    await manager.start(env.request());
    await follow(manager);
    assert.equal(stateOf(manager), 'failed');
    assert.ok(copied > 0 && copied < 100, `${copied} of 400 files were copied`);
    const { id } = await manager.start(env.request({ source: { kind: 'github', url: 'https://github.com/owner/project' } }));
    await manager.stop(id);
    await follow(manager); // the download itself never ends
    assert.equal(stateOf(manager), 'failed');
  });

  test('the first reason to stop counts', async (t) => {
    for (const first of ['user', 'disk']) {
      const env = await setUp(t);
      let watch;
      const watchDisk = ({ onExceeded }) => { watch = onExceeded; return { usedMb: () => 0, stop: () => {}, ready: Promise.resolve() }; };
      const { manager, engine } = await env.open({ watchDisk, programs: [({ stopped }) => stopped] });
      const { id } = await manager.start(env.request());
      await until(() => engine.starts.length === 1, 'the program starts');
      const reasons = [() => manager.stop(id), () => watch({ reason: 'limit', usedMb: 1 })];
      for (const stop of first === 'user' ? reasons : reasons.reverse()) stop();
      await follow(manager);
      const { ending, problem } = manager.state().run;
      assert.deepEqual([ending, problem], first === 'user' ? ['stopped', undefined] : ['disk', 'The run wrote more than its disk limit.']);
    }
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

  /** Reviews a run, closes the app, and starts a Keep that is cut off after the step `when`. */
  async function interruptKeep(env, when, changes = [1, 2]) {
    const { manager, id, run } = await review(env);
    await manager.close();
    const paths = runPaths(env.root, id);
    await assert.rejects(keep({
      paths, seal: JSON.parse(fs.readFileSync(paths.seal, 'utf8')), sealId: run.sealId, numbers: changes, destination: env.project,
      onStep: (name) => { if (name === when) throw new Error('crash'); },
    }), /crash/);
    return { id, paths, sealId: run.sealId, original: path.join(paths.backup, '1', 'a.txt') };
  }

  test('a Finish that changes nothing leads back to the review, where other changes can be kept', async (t) => {
    const env = await setUp(t);
    const { id, sealId } = await interruptKeep(env, 'backed-up', [1]);
    fs.writeFileSync(path.join(env.project, 'a.txt'), 'mine\n');
    const { manager } = await env.open();
    assert.equal(stateOf(manager), 'keeping');
    const { written, conflicts } = await manager.keep(id, { sealId, changes: [] });
    assert.deepEqual([written, conflicts.map((conflict) => conflict.path)], [[], ['a.txt']]);
    const { run, backups } = manager.state();
    assert.deepEqual([run.state, run.sealId, run.counts, backups], ['review', sealId, { added: 1, changed: 1 }, []]);
    assert.equal(manager.changes(id, 0).changes.length, 2);
    await manager.close();
    const { manager: again } = await env.open();
    assert.equal(stateOf(again), 'review', 'also after a restart');
    assert.deepEqual((await again.keep(id, { sealId, changes: [2] })).written, ['new.txt']);
    assert.equal(fs.readFileSync(path.join(env.project, 'a.txt'), 'utf8'), 'mine\n');
    assert.deepEqual([again.state().run.backupFolder, again.state().backups], [undefined, []], 'nothing was replaced, so there is no original to copy back');
  });

  test('a Finish that only finds its own change edited ends the run, and the original is listed', async (t) => {
    const env = await setUp(t);
    const { id, sealId, original, paths } = await interruptKeep(env, 'placed', [1]);
    fs.writeFileSync(path.join(env.project, 'a.txt'), 'mine\n');
    const { manager } = await env.open();
    assert.deepEqual((await manager.keep(id, { sealId, changes: [] })).written, []);
    assert.equal(stateOf(manager), 'done', 'Discard would delete the only copy of the original');
    await manager.discard(id);
    assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
    assert.deepEqual(manager.state().backups.map(({ folder }) => folder), [paths.backup]);
  });

  test('the copies stay when something could not be kept, and go when all was', async (t) => {
    for (const edited of [true, false]) {
      const env = await setUp(t);
      const { id, sealId, paths } = await interruptKeep(env, 'journal');
      // A folder without permissions must not stop the deletion.
      if (process.platform !== 'win32') { fs.mkdirSync(path.join(paths.sealed, 'work', 'closed', 'in'), { recursive: true }); fs.chmodSync(path.join(paths.sealed, 'work', 'closed'), 0); }
      if (edited) fs.writeFileSync(path.join(env.project, 'a.txt'), 'mine\n');
      const { manager } = await env.open();
      const { conflicts } = await manager.keep(id, { sealId, changes: [] });
      await manager.close(); // waits for the deletion
      assert.equal(conflicts.length, edited ? 1 : 0);
      assert.deepEqual([paths.sealed, paths.blobs, paths.baseline].map((copy) => fs.existsSync(copy)), [edited, edited, edited]);
    }
  });

  test('copies whose deletion was cut off go at the next start; those of a Keep with conflicts stay and are named', async (t) => {
    for (const edited of [true, false]) {
      const env = await setUp(t);
      const { id, sealId, paths, original } = await interruptKeep(env, 'placed');
      if (edited) fs.writeFileSync(path.join(env.project, 'new.txt'), 'mine\n');
      const { manager } = await env.open();
      await manager.keep(id, { sealId, changes: [] });
      const { copyFolder } = manager.state().run;
      assert.equal(copyFolder, edited ? path.join(paths.sealed, 'work') : undefined);
      if (edited) assert.equal(fs.readFileSync(path.join(copyFolder, 'new.txt'), 'utf8'), 'new\n', 'the version that was not written');
      await manager.close();
      if (!edited) write(paths.run, { 'sealed/work/a.txt': 'left', 'blobs/left': 'left', 'baseline.json': '{}' }); // as after a crash in the middle
      const { manager: again } = await env.open();
      assert.deepEqual([again.state().run, again.state().backups.map(({ folder }) => folder)], [null, [paths.backup]]);
      await again.close(); // waits for the deletion
      assert.deepEqual([paths.sealed, paths.blobs, paths.baseline].map((copy) => fs.existsSync(copy)), [edited, edited, edited]);
      assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
    }
  });

  test('copies that cannot be deleted do not turn a Keep into a failure', posix, async (t) => {
    const env = await setUp(t);
    const { manager, id, run } = await review(env);
    fs.chmodSync(path.join(env.root, 'runs'), 0o755); // the deletion refuses to work in a folder that others can open
    assert.deepEqual((await manager.keep(id, { sealId: run.sealId, changes: [1, 2] })).conflicts, []);
    await manager.close();
    assert.equal(stateOf(manager), 'done');
    assert.ok(fs.existsSync(runPaths(env.root, id).sealed), 'this test means nothing when it was deleted');
  });

  test('an interrupted Keep can be closed when its folder is gone, and only then', async (t) => {
    let time = Date.now();
    const now = () => time;
    const env = await setUp(t, { now });
    const { id, sealId, paths, original } = await interruptKeep(env, 'placed');
    const { manager } = await env.open();
    const offer = () => { const { destinationGone, backupFolder } = manager.state().run; return [destinationGone, backupFolder]; };
    assert.deepEqual(offer(), [undefined, undefined]);
    await assert.rejects(manager.endKeep(id), { code: 'busy' });
    const away = `${env.project}-away`;
    fs.renameSync(env.project, away);
    assert.deepEqual(offer(), [env.project, paths.backup], 'noticed at once');
    await assert.rejects(manager.keep(id, { sealId, changes: [] }), { code: 'failed', message: /no longer there/ });
    await assert.rejects(manager.discard(id), { code: 'busy' });
    fs.renameSync(away, env.project);
    assert.deepEqual(offer(), [undefined, undefined], 'never offered while the folder is there');
    await assert.rejects(manager.endKeep(id), { code: 'busy' });
    assert.equal(stateOf(manager), 'keeping');
    fs.renameSync(env.project, away);

    const [result, same] = await Promise.all([manager.endKeep(id), manager.endKeep(id)]);
    assert.deepEqual(result, { written: [], conflicts: [
      { path: 'a.txt', reason: 'The app was interrupted at this file, so it may have been changed. The original is in the backup folder.' },
      { path: 'new.txt', reason: 'It was not written, as far as the app knows.' },
    ] });
    assert.equal(same, result);
    const { run, backups } = manager.state();
    assert.deepEqual([run.state, run.backupFolder, run.destinationGone], ['done', paths.backup, env.project]);
    assert.deepEqual(backups, [{ folder: paths.backup, project: env.project, deletedAt: time + 7 * DAY }]);
    await assert.rejects(manager.endKeep(id), { code: 'busy' });
    assert.equal(fs.existsSync(env.project), false);
    await manager.close();
    time += 7 * DAY - 1;
    const { manager: later } = await env.open();
    assert.deepEqual(later.state().backups, backups);
    assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
    await later.close();
    time += 1;
    const { manager: last } = await env.open();
    assert.deepEqual([last.state().backups, env.runs()], [[], []]);
  });

  const damagedSteps = (text, steps) => JSON.stringify({ ...JSON.parse(text), steps });
  /** What can happen to `keep.json` from outside. Undefined means that the file is gone. */
  const DAMAGE = {
    'cut off': (text) => text.slice(0, -20),
    empty: () => '',
    'an empty object': () => '{}',
    'the text null': () => 'null',
    missing: () => undefined,
    'a list': () => '[]',
    'only a state': () => '{"state":"working"}',
    'an end without a result': () => '{"state":"done"}',
    'no steps': (text) => damagedSteps(text, []),
    'a step without anything': (text) => damagedSteps(text, [{}]),
    'a step that leads out of the folder': (text) => damagedSteps(text, JSON.parse(text).steps.map((step) => ({ ...step, path: '../x' }))),
    'a step with another temporary file': (text) => damagedSteps(text, JSON.parse(text).steps.map((step) => ({ ...step, temp: 'b.txt' }))),
  };
  /** @returns the damaged text */
  function damage({ journal }, kind) {
    const text = DAMAGE[kind](fs.readFileSync(journal, 'utf8'));
    if (text === undefined) fs.rmSync(journal);
    else fs.writeFileSync(journal, text);
    return text;
  }
  const filesIn = (folder) => Object.fromEntries(fs.readdirSync(folder).sort().map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]));

  test('an interrupted Keep with a damaged journal blocks nothing for good: it can be closed, and the original stays', async (t) => {
    let time = Date.now();
    const now = () => time;
    for (const kind of Object.keys(DAMAGE)) {
      const env = await setUp(t, { now });
      const { id, sealId, paths, original } = await interruptKeep(env, 'placed');
      const text = damage(paths, kind);
      const before = filesIn(env.project);
      assert.equal(before['a.txt'], 'changed\n', 'the only copy of the original is in the backup');
      for (const restart of [1, 2]) {
        const { manager } = await env.open();
        const { run } = manager.state();
        assert.deepEqual([run.state, run.journal, run.backupFolder, run.destinationGone], ['keeping', 'damaged', paths.backup, undefined], `${kind}, start ${restart}`);
        assert.match(run.problem, /does not know which of the chosen files are in your folder.*can hold the only copy/, kind);
        assert.ok(run.problem.includes(paths.backup), kind);
        await assert.rejects(manager.keep(id, { sealId, changes: [] }), AppError, kind);
        await assert.rejects(manager.keep(id, { sealId, changes: [2] }), AppError, kind);
        await assert.rejects(manager.discard(id), { code: 'busy' }, kind);
        await assert.rejects(manager.start(env.request()), { code: 'busy' }, kind);
        assert.equal(manager.state().run.journal, 'damaged', kind);
        await manager.close();
      }

      const { manager } = await env.open();
      const [result, same] = await Promise.all([manager.endKeep(id), manager.endKeep(id)]);
      assert.equal(same, result);
      assert.deepEqual([result.written, result.conflicts.length], [[], 1], kind);
      assert.match(result.conflicts[0].reason, /does not know/);
      const { run, backups } = manager.state();
      assert.deepEqual([run.state, run.journal, run.backupFolder], ['done', 'damaged', paths.backup], kind);
      assert.deepEqual(backups, [{ folder: paths.backup, project: env.project, deletedAt: time + 7 * DAY }], kind);
      assert.deepEqual(filesIn(env.project), before, 'closing changes nothing in the folder of the user');
      assert.equal(text, text === undefined ? undefined : fs.readFileSync(path.join(paths.run, 'keep-damaged.json'), 'utf8'), kind);
      await manager.discard(id);
      assert.equal(fs.readFileSync(original, 'utf8'), 'one\n', kind);
      await manager.start(env.request());
      await follow(manager);
      await manager.discard(manager.state().run.id);
      await manager.close();

      time += 7 * DAY - 1;
      const { manager: later } = await env.open();
      assert.deepEqual([later.state().run, later.state().backups], [null, backups], kind);
      assert.equal(fs.readFileSync(original, 'utf8'), 'one\n', kind);
      await later.close();
      time += 1;
      await env.open();
      assert.deepEqual(env.runs(), [], kind);
    }
  });

  test('a damaged journal before anything was replaced: the app says that it has no originals', async (t) => {
    for (const kind of ['cut off', 'the text null']) {
      const env = await setUp(t);
      const { id, paths } = await interruptKeep(env, 'journal');
      damage(paths, kind);
      const { manager } = await env.open();
      const { run } = manager.state();
      assert.deepEqual([run.state, run.journal, run.backupFolder], ['keeping', 'damaged', undefined]);
      assert.ok(run.problem.includes(`There are no saved originals in ${paths.backup}`), run.problem);
      await manager.endKeep(id);
      assert.deepEqual([manager.state().run.state, manager.state().run.journal, manager.state().backups], ['done', 'damaged', []]);
    }
    // Without a journal and without originals nothing was replaced, and the review goes on.
    const env = await setUp(t);
    const { paths } = await interruptKeep(env, 'journal');
    damage(paths, 'missing');
    assert.equal(stateOf((await env.open()).manager), 'review');
  });

  test('a journal that only cannot be read is not called damaged: another try finishes, or the user gives it up', async (t) => {
    for (const comesBack of [true, false]) {
      const env = await setUp(t);
      const { id, sealId, paths, original } = await interruptKeep(env, 'placed');
      env.pretend({ unreadable: paths.journal });
      const { manager } = await env.open();
      const { run } = manager.state();
      assert.deepEqual([run.state, run.journal, run.backupFolder], ['keeping', 'unreadable', paths.backup]);
      for (const part of ['does not know', 'EACCES', paths.journal, paths.backup, 'try again']) assert.ok(run.problem.includes(part), `${part} in ${run.problem}`);
      assert.doesNotMatch(run.problem, /damaged/);
      await assert.rejects(manager.keep(id, { sealId, changes: [] }), { code: 'failed', message: /EACCES/ });
      await assert.rejects(manager.endKeep(id), { code: 'failed', message: /EACCES/ }, 'it may be fine, so it is never replaced');
      await assert.rejects(manager.discard(id), { code: 'busy' });
      assert.deepEqual([stateOf(manager), manager.state().run.journal], ['keeping', 'unreadable']);
      env.pretend({});
      if (comesBack) {
        assert.deepEqual(await manager.keep(id, { sealId, changes: [] }), { written: ['a.txt', 'new.txt'], conflicts: [] });
        assert.equal(manager.state().run.journal, undefined);
      } else {
        assert.match(manager.state().run.problem, /replace it with an empty file of the same name/);
        fs.writeFileSync(paths.journal, ''); // what the page suggests when it can never be read again
        await assert.rejects(manager.keep(id, { sealId, changes: [] }), AppError);
        assert.deepEqual([stateOf(manager), manager.state().run.journal], ['keeping', 'damaged']);
        await manager.endKeep(id);
      }
      assert.equal(stateOf(manager), 'done');
      assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
      assert.deepEqual(manager.state().backups.map(({ folder }) => folder), [paths.backup]);
    }
  });

  test('the advice for an unreadable journal never makes the app say that nothing was written', async (t) => {
    // Only a new file was chosen, so there is no saved original that tells of a lost journal.
    const env = await setUp(t);
    const { id, sealId, paths } = await interruptKeep(env, 'placed', [2]);
    assert.deepEqual([fs.existsSync(path.join(env.project, 'new.txt')), fs.readdirSync(paths.backup)], [true, []]);
    fs.writeFileSync(paths.journal, '');
    const { manager } = await env.open();
    assert.deepEqual([stateOf(manager), manager.state().run.journal], ['keeping', 'damaged']);
    await assert.rejects(manager.keep(id, { sealId, changes: [] }), AppError);
    const { conflicts } = await manager.endKeep(id);
    assert.equal(conflicts.length, 1);
    assert.deepEqual([stateOf(manager), manager.state().run.journal], ['done', 'damaged']);
  });

  test('files that could not be reviewed are counted', { skip: process.platform === 'win32' && 'needs POSIX permissions' }, async (t) => {
    const env = await setUp(t);
    const { run } = await review(env, { programs: [({ work }) => { edit({ work }); fs.writeFileSync(path.join(work, 'locked.txt'), 'x'); fs.chmodSync(path.join(work, 'locked.txt'), 0); }] });
    assert.equal(run.notReviewed, 1);
    assert.ok(run.skipped.some(({ path: name, reason }) => name === 'locked.txt' && /could not be reviewed/.test(reason)));
  });

  test('a journal that is whole again since the page looked is finished, not closed', async (t) => {
    const env = await setUp(t);
    const { id, sealId, paths } = await interruptKeep(env, 'placed');
    const text = fs.readFileSync(paths.journal);
    damage(paths, 'cut off');
    const { manager } = await env.open();
    fs.writeFileSync(paths.journal, text);
    await assert.rejects(manager.endKeep(id), { code: 'busy' });
    assert.deepEqual([stateOf(manager), manager.state().run.journal, manager.state().run.problem], ['keeping', undefined, undefined]);
    assert.deepEqual((await manager.keep(id, { sealId, changes: [] })).written, ['a.txt', 'new.txt']);
  });

  /** The stored copy of a file that a Keep writes. */
  const storedCopy = (paths, name) => path.join(paths.blobs, JSON.parse(fs.readFileSync(paths.seal, 'utf8')).changes.find((change) => change.path === name).hash);

  test('a stored copy that is missing does not keep an interrupted Keep from being finished', async (t) => {
    const env = await setUp(t);
    const { id, sealId, paths, original } = await interruptKeep(env, 'placed');
    fs.rmSync(storedCopy(paths, 'new.txt'));
    const { manager } = await env.open();
    const { written, conflicts } = await manager.keep(id, { sealId, changes: [] });
    assert.deepEqual([written, conflicts], [['a.txt'], [{ path: 'new.txt', reason: 'The stored copy of this file is missing.' }]]);
    assert.equal(stateOf(manager), 'done');
    assert.deepEqual(filesIn(env.project), { 'a.txt': 'changed\n', 'b.txt': 'two\n' }, 'no temporary file is left');
    assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
    await manager.start(env.request());
    await follow(manager);
  });

  // Every change that closing makes on the disk is one step. The app is killed before each of them.
  for (const kind of ['cut off', 'empty', 'an empty object', 'the text null', 'missing', 'a missing stored copy']) {
    test(`a crash before each step of closing a run never loses the original: ${kind}`, { ...posix, timeout: 120000 }, async (t) => {
      const program = `
        import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
        import { openManager } from ${JSON.stringify(new URL('../../src/runs/manager.mjs', import.meta.url).href)};
        const { root, id, sealId, at, close } = JSON.parse(process.argv[1]);
        let left = Infinity;
        const step = () => { if (left === 0) process.kill(process.pid, 'SIGKILL'); left -= 1; };
        const before = (target, names) => { for (const name of names) { const real = target[name].bind(target); target[name] = (...args) => { step(); return real(...args); }; } };
        const { open } = fs.promises;
        before(fs.promises, ['open', 'copyFile', 'rename', 'rm', 'unlink', 'mkdir', 'rmdir', 'link', 'appendFile', 'writeFile']);
        const opened = fs.promises.open;
        fs.promises.open = async (...args) => { const handle = await opened(...args); before(handle, ['write', 'writeFile', 'sync', 'close']); return handle; };
        syncBuiltinESMExports();
        const manager = await openManager({ root, version: 'test', selfTest: async () => ({ controls: {} }), engine: { killRun: async () => ({ confirmed: true }) } });
        left = at;
        if (close) await manager.endKeep(id); else await manager.keep(id, { sealId, changes: [] });
        await manager.close();`;
      const close = kind !== 'a missing stored copy';
      const env = await setUp(t);
      const { id, sealId, paths, original } = await interruptKeep(env, 'placed');
      if (close) damage(paths, kind);
      else fs.rmSync(storedCopy(paths, 'new.txt'));
      // Every try starts from the same files.
      const places = [paths.run, env.project].map((folder) => [folder, `${path.join(env.base, 'saved')}-${path.basename(folder)}`]);
      for (const [folder, saved] of places) fs.cpSync(folder, saved, { recursive: true });
      let steps = 0;
      const outcomes = new Set();
      for (let done = false; !done; steps += 1) {
        for (const [folder, saved] of places) { fs.rmSync(folder, { recursive: true }); fs.cpSync(saved, folder, { recursive: true }); }
        const child = spawn(process.execPath, ['--input-type=module', '-e', program, JSON.stringify({ root: env.root, id, sealId, at: steps, close })], { stdio: 'inherit' });
        const [code, signal] = await new Promise((resolve) => child.once('exit', (...how) => resolve(how)));
        done = code === 0;
        if (!done) assert.equal(signal, 'SIGKILL', `step ${steps}`);
        const label = `${kind}, killed before step ${steps}${done ? ', which does not exist' : ''}`;
        // Without one the run would look as if nothing was written.
        if (kind !== 'missing') assert.ok(fs.existsSync(paths.journal), `${label}: there is always a journal`);

        // The next start either offers a way to end it, or it is over and the originals are listed.
        for (const forced of [false, true]) {
          // The worst that the record could say. It may still not cost the only copy of a file.
          if (forced) fs.writeFileSync(paths.record, JSON.stringify({ ...JSON.parse(fs.readFileSync(paths.record, 'utf8')), state: 'discarding' }));
          const { manager } = await env.open();
          assert.equal(fs.readFileSync(original, 'utf8'), 'one\n', label);
          const { run, backups } = manager.state();
          if (run === null) {
            assert.deepEqual(backups.map(({ folder }) => folder), [paths.backup], label);
            outcomes.add('over');
          } else {
            assert.equal(run.state, 'keeping', label);
            if (close) assert.deepEqual([run.journal, run.backupFolder], ['damaged', paths.backup], label);
            await assert.rejects(manager.discard(id), { code: 'busy' }, label);
            outcomes.add('offered');
            if (forced) {
              const result = await (close ? manager.endKeep(id) : manager.keep(id, { sealId, changes: [] }));
              assert.deepEqual([result.written, result.conflicts.length], [close ? [] : ['a.txt'], 1], label);
              assert.deepEqual([stateOf(manager), manager.state().run.backupFolder, manager.state().backups.length], ['done', paths.backup, 1], label);
            }
          }
          await manager.close();
          assert.equal(fs.readFileSync(original, 'utf8'), 'one\n', label);
        }
      }
      t.diagnostic(`killed at ${steps - 1} places`);
      assert.ok(steps > 8, 'closing has more steps than that');
      assert.deepEqual([...outcomes].sort(), ['offered', 'over']);
    });
  }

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
    // Programs that went on after the command and were ended later can leave files that are cut off.
    // The command itself had ended before, so this does not count as a run that the user stopped.
    const { state, ending, counts, problem } = manager.state().run;
    assert.deepEqual({ state, ending, counts }, { state: 'review', ending: undefined, counts: { added: 1, changed: 1 } });
    assert.match(problem, /may be cut off/);
  });

  test('a run whose last programs are ended only at the next start does not count as ended by itself', async (t) => {
    const env = await setUp(t);
    const { manager } = await env.open({ programs: [edit], confirm: () => false });
    const { id } = await manager.start(env.request());
    await follow(manager);
    assert.equal(stateOf(manager), 'stuck');
    await manager.close();
    const { manager: again } = await env.open();
    await follow(again, id);
    const { state, ending, problem } = again.state().run;
    assert.deepEqual([state, ending], ['review', 'interrupted']);
    assert.match(problem, /may be cut off/);
  });

  test('a run whose last programs are ended at the second try does not count as ended by itself', async (t) => {
    const env = await setUp(t);
    let asked = 0;
    const { manager } = await env.open({ programs: [edit], confirm: () => { asked += 1; return asked > 1; } });
    await manager.start(env.request());
    await follow(manager);
    const { state, ending, problem } = manager.state().run;
    assert.deepEqual([state, ending], ['review', undefined]);
    assert.match(problem, /may be cut off/);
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

  test('when only the main command could not start, the page hears that, and what the install changed can be reviewed', async (t) => {
    // The app notices it before the start, or the engine refuses.
    for (const refusal of [
      new EngineError('unavailable', 'No network.'),
      () => ({ ending: 'runner-lost', exitCode: null, error: { kind: 'refused', message: 'No network.' } }),
    ]) {
      const env = await setUp(t);
      const { manager } = await env.open({ programs: [edit, refusal] });
      const { id } = await manager.start(env.request({ install: 'get' }));
      await follow(manager);
      const expected = { state: 'review', problem: 'No network. The main command did not run.', counts: { added: 1, changed: 1 }, ending: undefined };
      const shown = ({ state, problem, counts, ending }) => ({ state, problem, counts, ending });
      assert.deepEqual(shown(manager.state().run), expected);
      await manager.close();
      const { record } = runPaths(env.root, id);
      for (const state of ['review', 'sealing']) { // the second as after a crash while the changes were collected
        fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), state }));
        const { manager: again } = await env.open();
        await follow(again, id);
        assert.deepEqual(shown(again.state().run), expected, 'a restart does not invent another reason');
        await again.close();
      }
    }
  });

  test('after an install that was stopped, the main command does not run, and the page hears that', async (t) => {
    const env = await setUp(t);
    for (const [result, ending] of [[{ ending: 'time', exitCode: null }, 'time'], [{ ending: 'memory', exitCode: 0 }, 'memory']]) {
      const { manager, engine } = await env.open({ programs: [() => result] });
      const { id } = await manager.start(env.request({ install: 'get' }));
      await follow(manager);
      const { run } = manager.state();
      assert.deepEqual([run.state, run.ending, run.problem], ['review', ending, 'The main command did not run.']);
      assert.equal(engine.starts.length, 1);
      await manager.discard(id);
      await manager.close();
    }
  });

  test('a Stop that arrives while the start is prepared is in time', async (t) => {
    const env = await setUp(t);
    const engine = fakeEngine([]);
    let manager;
    // The marker is made after the first look at Stop, and before the last one.
    ({ manager } = await env.open({ engine: { ...engine, newRef() { manager.stop(manager.state().run.id); return newRef(); } } }));
    await manager.start(env.request());
    await follow(manager);
    assert.equal(engine.starts.length, 0);
    const { state, problem } = manager.state().run;
    assert.deepEqual([state, problem], ['failed', 'You stopped the run before the program started.']);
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

  test('memory and processes are shown while the program runs', { timeout: SLOW * 20000 }, async (t) => {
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

  test('a higher limit is suggested only when that limit was the reason', async (t) => {
    for (const [reason, expected, advice] of [
      ['limit', /wrote more than its disk limit\. That is too much/, true], ['entries', /more than 250000 files and folders\. That is too much to review\.$/, false],
      ['free-space', /less than 1 GB of free disk space\. The run left too much/, false], ['failed', /could not measure/, false],
    ]) {
      const env = await setUp(t);
      let exceed;
      const watchDisk = ({ onExceeded }) => { exceed = onExceeded; return { usedMb: () => 0, stop: () => {}, ready: Promise.resolve() }; };
      const [fill] = sparse(LIMITS.diskMb + 1100);
      const { run } = await review(env, { watchDisk, programs: [async (tools) => { fill(tools); exceed({ reason, usedMb: 1 }); await tools.stopped; }] });
      assert.deepEqual([run.state, run.sealId, run.canRetry], ['review', undefined, false], reason);
      assert.match(run.problem, expected);
      assert.equal(/raise the limit/.test(run.problem), advice, reason);
    }
  });

  test('a run that was stopped with less than 1 GB free can be reviewed, and with even less, once there is more', async (t) => {
    const env = await setUp(t);
    const lose = (freeMb) => [async ({ work, stopped }) => { edit({ work }); env.pretend({ freeMb }); assert.equal(await stopped, 'disk'); }];
    env.pretend({ freeMb: 5000 });
    const { manager, id, run } = await review(env, { programs: lose(700) }); // the real disk watch
    assert.deepEqual([run.state, run.ending, run.counts, run.problem], ['review', 'disk', { added: 1, changed: 1 }, 'This computer has less than 1 GB of free disk space.']);
    await manager.discard(id);
    await manager.close();

    env.pretend({ freeMb: 5000 });
    const low = await review(env, { programs: lose(200) });
    const { seal } = runPaths(env.root, low.id);
    const isWaiting = () => {
      const now = low.manager.state().run;
      assert.deepEqual([now.state, now.sealId, now.canRetry, fs.existsSync(seal)], ['review', undefined, true, false]);
      assert.match(now.problem, /could not be collected yet\. There is too little free disk space: 200 MB/);
    };
    isWaiting();
    await low.manager.collect(low.id);
    assert.equal(stateOf(low.manager), 'sealing');
    await low.manager.collect(low.id); // a second click
    await follow(low.manager);
    isWaiting();
    env.pretend({ freeMb: 300 });
    await low.manager.collect(low.id);
    const states = statesIn(await follow(low.manager)).filter((state, i, all) => state !== all[i - 1]);
    assert.deepEqual(states.slice(-6), ['sealing', 'review', 'sealing', 'review', 'sealing', 'review'], 'the page can follow each try');
    const { state, sealId, counts, problem, canRetry } = low.manager.state().run;
    assert.deepEqual([state, counts, problem, canRetry], ['review', { added: 1, changed: 1 }, 'This computer has less than 1 GB of free disk space.', undefined]);
    await assert.rejects(low.manager.collect(low.id), { code: 'busy' }, 'there is nothing left to collect');
    assert.deepEqual((await low.manager.keep(low.id, { sealId, changes: [1] })).written, ['a.txt']);
  });

  test('the same on a disk that is really nearly full', { skip: process.platform !== 'darwin' && 'needs a macOS disk image', timeout: 120000 }, async (t) => {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-disk-')));
    const [image, mount] = [path.join(folder, 'disk.sparseimage'), path.join(folder, 'mount')];
    const hdiutil = (...args) => execFileSync('hdiutil', [...args, '-quiet'], { timeout: 60000 });
    fs.mkdirSync(mount);
    // On this file system a file takes its space at once, but the image itself stays small.
    hdiutil('create', '-size', '1300m', '-type', 'SPARSE', '-fs', 'HFS+', '-volname', 'SBXTEST', image);
    hdiutil('attach', image, '-nobrowse', '-mountpoint', mount);
    let env;
    try {
      env = await setUp(t, { parent: mount });
      const free = () => { const disk = fs.statfsSync(mount); return (disk.bavail * disk.bsize) / MB; };
      const filler = path.join(mount, 'filler');
      const leave = (mb) => { fs.writeFileSync(filler, ''); fs.truncateSync(filler, Math.floor((free() - mb) * MB)); assert.ok(Math.abs(free() - mb) < 20, `${free()} MB are free`); };
      const { manager, id, run } = await review(env, { programs: [async ({ work, stopped }) => { edit({ work }); leave(150); await stopped; }] });
      assert.deepEqual([run.state, run.ending, run.sealId, run.canRetry], ['review', 'disk', undefined, true]);
      leave(600); // still less than the 1 GB that stopped the run
      await manager.collect(id);
      await follow(manager);
      const now = manager.state().run;
      assert.deepEqual([now.state, now.counts], ['review', { added: 1, changed: 1 }], now.problem);
    } finally {
      await env?.cleanUp();
      hdiutil('detach', mount, '-force');
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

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

  test('unpacking has a disk watch of its own', async (t) => {
    const env = await setUp(t);
    const watches = [];
    const watchDisk = ({ limitMb, onExceeded }) => { watches.push({ limitMb, onExceeded }); return { usedMb: () => 0, stop: () => {}, ready: Promise.resolve() }; };
    const { manager, engine } = await env.open({
      watchDisk, fetch: archiveOf('x'), programs: [async ({ stopped }) => { watches[0]?.onExceeded({ reason: 'entries', usedMb: 1 }); await Promise.race([stopped, sleep(1000)]); }],
    });
    await manager.start(env.request(github));
    await follow(manager);
    assert.deepEqual(watches.map(({ limitMb }) => limitMb), [FILE_CAPS.bytes / MB], 'the project itself is not under the limit of the run');
    assert.equal(engine.starts.length, 1);
    const { state, problem } = manager.state().run;
    assert.equal(state, 'failed');
    assert.match(problem, /more than 250000 files/);
  });

  test('the reason why unpacking failed is still shown after a restart, and after another Stop', async (t) => {
    for (const next of ['restart', 'stop']) {
      const env = await setUp(t);
      let ended = false;
      const options = { fetch: archiveOf('x'), confirm: () => ended, programs: [() => ({ ending: 'runner-lost', exitCode: null, error: { kind: 'failed', message: 'The engine broke.' } })] };
      let { manager } = await env.open(options);
      const { id } = await manager.start(env.request(github));
      await follow(manager);
      assert.equal(stateOf(manager), 'stuck');
      ended = true;
      if (next === 'restart') {
        await manager.close();
        ({ manager } = await env.open(options));
      } else await manager.stop(id);
      await follow(manager);
      const { state, problem } = manager.state().run;
      assert.deepEqual([state, problem], ['failed', 'The project could not be unpacked. The engine broke.'], next);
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

  test('with a damaged or missing record, the user is told to save the originals before anything is deleted', async (t) => {
    const damage = {
      'after an interrupted Keep': { when: 'placed', text: '{"state":"runn' },
      'before the first original was saved': { when: 'journal', text: '' },
      'without a record': { when: 'placed' },
    };
    for (const [name, { when, text }] of Object.entries(damage)) {
      const env = await setUp(t);
      const { id, paths, original } = await interruptKeep(env, when);
      if (text === undefined) fs.rmSync(paths.record);
      else fs.writeFileSync(paths.record, text);
      const { manager } = await env.open();
      const { run } = manager.state();
      assert.deepEqual([run.state, run.canRetry], ['stuck', false], name);
      assert.match(run.problem, /damaged.*First save a copy.*only copy.*restart.*delete/);
      assert.ok(run.problem.indexOf(paths.backup) < run.problem.indexOf('delete this folder'), 'the backup comes first');
      await assert.rejects(manager.start(env.request()), { code: 'busy' });
      await manager.stop(id);
      assert.equal(stateOf(manager), 'stuck');
      if (when === 'placed') assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
    }
  });

  test('a finished Keep whose record is damaged also names its originals', async (t) => {
    const env = await setUp(t);
    const { manager, id, run } = await review(env);
    await manager.keep(id, { sealId: run.sealId, changes: [1] });
    await manager.close();
    const { record, backup } = runPaths(env.root, id);
    fs.writeFileSync(record, 'null');
    const { manager: again } = await env.open();
    assert.ok(again.state().run.problem.includes(`First save a copy of this folder in another place: ${backup}`), again.state().run.problem);
  });

  test('a record that only cannot be read is not called damaged, and Stop reads it again', notRoot, async (t) => {
    for (const finished of [true, false]) {
      const env = await setUp(t);
      const { id, paths, sealId } = await interruptKeep(env, 'placed');
      if (finished) {
        const { manager } = await env.open();
        await manager.keep(id, { sealId, changes: [] });
        await manager.close();
      }
      fs.chmodSync(paths.record, 0);
      const { manager } = await env.open();
      const { run } = manager.state();
      assert.deepEqual([run.state, run.canRetry], ['stuck', true]);
      assert.match(run.problem, /could not read the record.*EACCES.*do not delete it/);
      assert.doesNotMatch(run.problem, /damaged|delete this folder/);
      assert.ok(run.problem.includes(paths.backup));
      await assert.rejects(manager.start(env.request()), { code: 'busy' });
      await Promise.all([manager.stop(id), manager.stop(id)]);
      assert.equal(stateOf(manager), 'stuck');
      fs.chmodSync(paths.record, 0o600);
      const reading = follow(manager, id);
      await manager.stop(id);
      await reading;
      assert.equal(stateOf(manager), finished ? 'done' : 'keeping');
      if (finished) assert.deepEqual(manager.state().backups.map(({ folder }) => folder), [paths.backup]);
      else assert.deepEqual((await manager.keep(id, { sealId, changes: [] })).conflicts, []);
      await manager.start(env.request());
      await follow(manager);
    }
  });

  test('originals that cannot be looked at are treated as the only copies', notRoot, async (t) => {
    const env = await setUp(t);
    const { manager, id } = await review(env);
    await manager.close();
    const { record, backup } = runPaths(env.root, id);
    fs.writeFileSync(record, '');
    fs.chmodSync(backup, 0);
    const { manager: again } = await env.open();
    assert.ok(again.state().run.problem.includes(`First save a copy of this folder in another place: ${backup}`));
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

  test('every backup is listed until it is deleted: after the Keep, after the next run and after a restart', async (t) => {
    const env = await setUp(t);
    let time = Date.now();
    const now = () => time;
    const { manager, id, run } = await review(env, { now, programs: [edit, ({ work }) => write(work, { 'b.txt': 'changed too\n', 'other.txt': '' })] });
    assert.deepEqual(manager.state().backups, []);
    await manager.keep(id, { sealId: run.sealId, changes: [1] });
    const first = { folder: runPaths(env.root, id).backup, project: env.project, deletedAt: time + 7 * DAY };
    assert.deepEqual(manager.state().backups, [first]);
    time += DAY;
    const { id: next } = await manager.start(env.request());
    await follow(manager);
    assert.deepEqual([manager.state().run.id, manager.state().backups], [next, [first]]);
    await manager.keep(next, { sealId: manager.state().run.sealId, changes: [1] });
    const second = { folder: runPaths(env.root, next).backup, project: env.project, deletedAt: time + 7 * DAY };
    assert.deepEqual(manager.state().backups, [second, first], 'the latest comes first');
    await manager.close();
    const { manager: again } = await env.open({ now });
    assert.deepEqual([again.state().run, again.state().backups], [null, [second, first]]);
    await again.close();
    time = first.deletedAt;
    const { manager: later } = await env.open({ now });
    assert.deepEqual([later.state().backups, env.runs()], [[second], [next]]);
    // A Keep that replaced nothing leaves nothing to list.
    await later.close();
    const { manager: last, id: third, run: added } = await review(env, { now, programs: [({ work }) => write(work, { 'third.txt': '3' })] });
    await last.keep(third, { sealId: added.sealId, changes: [1] });
    assert.deepEqual(last.state().backups, [second]);
    time = second.deletedAt; // while the app goes on
    for (const cleanUp of hourly) cleanUp();
    await until(() => last.state().backups.length === 0, 'the backup is off the list');
    await until(() => env.runs().length === 1, 'and deleted');
  });

  test('a Discard is on disk before anything is deleted, so it goes on after a crash', posix, async (t) => {
    const env = await setUp(t);
    const { manager, id } = await review(env);
    const runs = path.join(env.root, 'runs');
    fs.chmodSync(runs, 0o755); // the deletion refuses to work here, as if the app died before it
    await assert.rejects(manager.discard(id), { code: 'unavailable' });
    assert.equal(JSON.parse(fs.readFileSync(runPaths(env.root, id).record, 'utf8')).state, 'discarding');
    await manager.close();
    fs.chmodSync(runs, 0o700);
    const { manager: again } = await env.open();
    assert.deepEqual([again.state().run, env.runs()], [null, []]);
  });

  test('a Discard that cannot be saved deletes nothing, and works later', async (t) => {
    const env = await setUp(t);
    const { manager, id } = await review(env);
    const paths = runPaths(env.root, id);
    env.pretend({ full: true });
    await assert.rejects(manager.discard(id), { code: 'failed', message: /disk is full/ });
    assert.equal(stateOf(manager), 'review');
    assert.ok(fs.existsSync(path.join(paths.sealed, 'work', 'new.txt')) && fs.existsSync(paths.seal));
    assert.equal((await manager.change(id, 1)).diff.kind, 'text', 'the review goes on');
    env.pretend({});
    // One that is on disk already goes on, also when nothing can be saved: half of it may be gone.
    await manager.close();
    fs.writeFileSync(paths.record, JSON.stringify({ ...JSON.parse(fs.readFileSync(paths.record, 'utf8')), state: 'discarding' }));
    env.pretend({ full: true });
    const { manager: again } = await env.open();
    assert.deepEqual([again.state().run, env.runs()], [null, []]);
  });

  test('a run that failed says whether it never started, cannot be reviewed or could not be deleted', async (t) => {
    const env = await setUp(t);
    const replace = ({ work }) => { fs.chmodSync(path.dirname(work), 0o700); fs.renameSync(work, `${work}-old`); fs.mkdirSync(work); };
    const { manager } = await env.open({ programs: [new EngineError('unavailable', 'No sandbox.'), replace] });
    for (const [failure, problem] of [['start', /No sandbox/], ['review', /was replaced/]]) {
      await manager.start(env.request());
      await follow(manager);
      const { run } = manager.state();
      assert.deepEqual([run.state, run.failure], ['failed', failure]);
      assert.match(run.problem, problem);
    }
    await manager.close();
    assert.equal((await env.open()).manager.state().run.failure, 'review', 'also after a restart');
  });

  test('a Discard that fails names its own reason, also when the run was too large to review', posix, async (t) => {
    for (const caps of [FILE_CAPS, { ...FILE_CAPS, entries: 2 }]) {
      const env = await setUp(t);
      const { manager, id, run } = await review(env, { caps });
      assert.equal(run.sealId === undefined, caps !== FILE_CAPS);
      fs.chmodSync(path.join(env.root, 'runs'), 0o755); // the deletion refuses to work here
      await assert.rejects(manager.discard(id), { code: 'unavailable' });
      const { state, failure, problem } = manager.state().run;
      assert.deepEqual([state, failure], ['failed', 'discard']);
      assert.match(problem, /^Other users can open/);
      fs.chmodSync(path.join(env.root, 'runs'), 0o700);
    }
  });

  test('closing the app cuts sealing short, and the next start collects the changes', async (t) => {
    const env = await setUp(t);
    const many = ({ work }) => write(work, Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`n${i}`, `${i}`])));
    const { manager } = await env.open({ programs: [many] });
    const { id } = await manager.start(env.request());
    const { seal, blobs } = runPaths(env.root, id);
    await until(() => stateOf(manager) === 'sealing' && fs.readdirSync(blobs).length > 20, 'the app is sealing');
    await manager.close();
    assert.equal(fs.existsSync(seal), false, 'the seal was not finished');
    const { manager: again } = await env.open();
    await follow(again, id);
    const { state, ending, counts } = again.state().run;
    assert.deepEqual([state, ending, counts], ['review', 'exited', { added: 4000 }], 'the program had ended by itself, whatever the app did');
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

  /** The page, the server and the manager together. Only the sandbox and the browser are stand-ins. */
  async function openPage(t, manager) {
    const server = await startServer({ manager, print: () => {} });
    const page = openTab(server);
    t.after(async () => { page.close(); await server.close(); });
    page.$('code').value = server.newCode();
    page.$('code').pressEnter();
    await until(() => page.view() !== 'signin', 'signed in');
    return page;
  }
  const ticks = (page) => Object.fromEntries(page.document.querySelectorAll('.file').filter((row) => row.querySelector('[data-n]'))
    .map((row) => [row.querySelector('.path').textContent, row.querySelector('[data-n]').checked]));
  const listed = (page) => page.$('result-lists').textContent;

  test('the real page, server and manager together: from a run to Keep, and what was not ticked', async (t) => {
    const env = await setUp(t, { files: { 'a.txt': 'one\n', 'b.txt': 'two\n', 'package.json': '{}' } });
    const { manager } = await env.open({ programs: [({ work, print }) => {
      edit({ work });
      fs.rmSync(path.join(work, 'b.txt'));
      write(work, { 'package.json': '{"scripts":{}}' });
      print('built\n');
    }] });
    const page = await openPage(t, manager);
    page.$('source-path').value = env.project;
    page.$('command').value = 'build';
    page.$('start').click();
    await until(() => page.view() === 'review' && Object.keys(ticks(page)).length === 4, 'the review');
    await until(() => /built/.test(page.text('review-output')), 'the output');
    assert.deepEqual(ticks(page), { 'package.json': false, 'a.txt': true, 'b.txt': true, 'new.txt': true });
    assert.equal(page.text('keep-count'), '3 files are ticked.');
    assert.equal(page.text('keep-rest'), '1 change is not ticked. It is deleted with the copy once the ticked files are kept.');
    const { id } = manager.state().run;
    page.$('keep').click();
    await until(() => page.view() === 'result', 'the result');
    assert.equal(page.text('result-title'), 'The changes are in your folder');
    assert.equal(page.text('result-text'), '2 files written and 1 file deleted in your folder.');
    assert.equal(page.text('result-rest'), '1 change was not ticked. It is deleted with the copy.');
    assert.deepEqual(filesIn(env.project), { 'a.txt': 'changed\n', 'new.txt': 'new\n', 'package.json': '{}' });
    const { backup, sealed } = runPaths(env.root, id);
    assert.ok(page.text('result-backup').endsWith(backup));
    assert.equal(page.shows('result-copy'), false);
    await until(() => !fs.existsSync(sealed), 'the copy is deleted');
    page.$('again').click();
    await until(() => page.view() === 'setup', 'the start page');
    assert.ok(page.$('view-setup').textContent.includes(backup), 'the originals are listed');
  });

  test('the real page, server and manager together: an interrupted Keep that can only be closed', async (t) => {
    const env = await setUp(t);
    const { paths, original } = await interruptKeep(env, 'placed');
    damage(paths, 'the text null');
    const { manager } = await env.open();
    const page = await openPage(t, manager);
    assert.equal(page.text('result-title'), 'Keeping files was interrupted');
    assert.match(page.text('result-text'), /does not know which of the chosen files.*You can only close this run/);
    assert.ok(page.text('result-text').includes(paths.backup));
    assert.doesNotMatch(page.text('result-text'), /can finish/);
    assert.equal(page.text('again'), 'Close this run');
    page.$('again').click();
    await until(() => page.text('result-title') === 'The run is closed', 'the run is closed');
    assert.match(page.text('result-text'), /does not know which of the chosen files/);
    assert.equal(listed(page), '');
    assert.ok(page.text('result-backup').endsWith(paths.backup));
    assert.ok(page.text('result-copy').endsWith(path.join(paths.sealed, 'work')));
    page.$('again').click();
    await until(() => page.view() === 'setup', 'the start page');
    assert.ok(page.$('view-setup').textContent.includes(paths.backup));
    assert.equal(fs.readFileSync(original, 'utf8'), 'one\n');
  });

  test('the real page, server and manager together: a missing stored copy is the reason that is given, before and after a change', async (t) => {
    for (const [when, view] of [['backed-up', 'review'], ['announced', 'result']]) {
      const env = await setUp(t);
      const { paths, original } = await interruptKeep(env, when, [1]);
      fs.rmSync(storedCopy(paths, 'a.txt'));
      const { manager } = await env.open();
      const page = await openPage(t, manager);
      assert.equal(page.text('again'), 'Finish');
      page.$('again').click();
      await until(() => /The stored copy of this file is missing/.test(page.$(`view-${view}`).textContent), 'the reason');
      const text = page.$(`view-${view}`).textContent;
      assert.doesNotMatch(text, /in the way|have changed/);
      assert.equal(stateOf(manager), view === 'review' ? 'review' : 'done');
      assert.equal(fs.readFileSync(path.join(env.project, 'a.txt'), 'utf8'), 'one\n');
      assert.equal(fs.existsSync(original), when === 'announced');
    }
  });
});
