// Real runs that go over a limit, are stopped, or lose the program that watches them.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { computerFacts, grantsFor } from '../../src/engine/policy.mjs';
import { killRun, newRef, startRunner } from '../../src/limits/index.mjs';
import { startDiskWatch } from '../../src/workspace/disk.mjs';
import { makePlace } from '../fixtures/sandbox.mjs';

const windows = process.platform === 'win32';
const linux = process.platform === 'linux';
const ENOUGH = Object.freeze({ memoryMb: 512, cpuPercent: 200, maxProcesses: linux ? 1024 : 64, timeSeconds: 40 });

// Keeps writing until it is really dead. It appends, because a program that is killed while it
// rewrites a file leaves it empty.
const HEARTBEAT = "setInterval(() => require('fs').appendFileSync('heartbeat', '.'), 50);";
const ORPHAN = `const child = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(HEARTBEAT)}], { detached: true, stdio: 'ignore' }); child.unref();`;

describe('limits', { concurrency: true }, () => {
  let place;
  before(() => { place = makePlace('limits'); });
  after(() => place.remove());

  /** Starts `program` (JavaScript) or `command` with the grants of a real run. */
  function begin({ program, command, limits = {}, timeoutMs = 30000 }) {
    const paths = place.makeRun();
    if (program) fs.writeFileSync(path.join(paths.work, 'program.cjs'), program);
    const computer = computerFacts();
    const ref = newRef();
    const output = { stdout: [], stderr: [] };
    const options = {
      ref,
      spec: { ...grantsFor({ phase: 'run', stateRoot: place.root, paths }, computer), command: command ?? `"${computer.node}" program.cjs`, timeoutMs },
      limits: { ...ENOUGH, ...limits },
    };
    const seen = [];
    const run = startRunner({ ...options, onOutput: (stream, data) => output[stream].push(data), onUsage: (now) => seen.push(now) });
    return { ...run, seen, ref, paths, options, text: (stream = 'stdout') => Buffer.concat(output[stream]).toString() };
  }

  const beats = (paths) => fs.statSync(path.join(paths.work, 'heartbeat'), { throwIfNoEntry: false })?.size ?? 0;
  async function untilAlive(paths) {
    for (let i = 0; i < 600 && beats(paths) < 5; i += 1) await sleep(50); // a busy Windows computer can take 15 seconds
    assert.ok(beats(paths) >= 5, 'the program runs');
  }
  async function assertDead(paths) {
    const before_ = beats(paths);
    await sleep(500);
    assert.equal(beats(paths), before_, 'nothing of the run is left');
  }

  test('a normal end: exit code, output and read-back limits', async () => {
    const run = begin({ program: "console.log('out'); console.error('err'); process.exitCode = 3;" });
    const applied = await run.ready;
    const { ending, exitCode, confirmed, error } = await run.done;
    assert.equal(error, undefined);
    assert.deepEqual({ ending, exitCode, confirmed }, { ending: 'exited', exitCode: 3, confirmed: true });
    assert.deepEqual([run.text().trim(), run.text('stderr').trim()], ['out', 'err']);
    for (const name of ['memoryMb', 'cpuPercent', 'maxProcesses']) assert.equal(Math.round(applied[name]), ENOUGH[name], name);
  });

  test('current memory and processes are reported while the command runs', async () => {
    const run = begin({ program: "const held = Buffer.alloc(200 << 20, 1); setTimeout(() => console.log(held.length), 3500);" });
    const { ending } = await run.done;
    assert.equal(ending, 'exited');
    assert.ok(run.seen.length >= 2, JSON.stringify(run.seen));
    // The last report can come just after the program ended, so the highest one counts.
    const { memoryMb, processes } = run.seen.reduce((most, now) => (now.memoryMb > most.memoryMb ? now : most));
    assert.ok(memoryMb >= 200 && memoryMb < 512, JSON.stringify(run.seen));
    assert.ok(processes >= 1 && processes < 64, JSON.stringify(run.seen));
  });

  test('memory', async () => {
    const run = begin({ limits: { memoryMb: 256 }, program: `
      const held = [];
      const more = () => { if (held.length < 48) { held.push(Buffer.alloc(16 << 20, 1)); setTimeout(more, 10); } };
      more();` });
    const { ending, confirmed, usage, error, log } = await run.done;
    assert.deepEqual({ ending, confirmed, error }, { ending: 'memory', confirmed: true, error: undefined }, JSON.stringify({ usage, log }));
  });

  // Linux and Windows refuse the next process instead of ending the run. The ending still
  // names the limit on Linux, because the program could not do what it wanted. Windows does
  // not say that it refused anything.
  test('processes', async () => {
    const run = begin({ limits: { maxProcesses: linux ? 100 : 16 }, program: `
      const { spawn } = require('child_process');
      for (let i = 0; i < 40; i += 1) spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore' }).on('error', () => {});` });
    const { ending, confirmed, usage, error } = await run.done;
    assert.deepEqual({ ending, confirmed, error }, { ending: windows && ending === 'exited' ? 'exited' : 'processes', confirmed: true, error: undefined }, JSON.stringify(usage));
    if (windows) assert.ok(usage.processesEver <= 17, JSON.stringify(usage)); // 16 and the console host
  });

  test('time', async () => {
    // Starting can take seconds on a busy Windows computer.
    const run = begin({ program: HEARTBEAT, timeoutMs: windows ? 15000 : 2000 });
    const { ending, confirmed } = await run.done;
    assert.deepEqual({ ending, confirmed }, { ending: 'time', confirmed: true });
    assert.ok(beats(run.paths) > 5, 'the program ran until then');
    await assertDead(run.paths);
  });

  test('disk', async () => {
    const run = begin({ program: `const fs = require('fs'); setInterval(() => fs.appendFileSync('big', Buffer.alloc(4 << 20)), 100);` });
    const watch = startDiskWatch({ paths: run.paths, limitMb: 50, onExceeded: () => run.stop('disk'), settings: { intervalMs: 300, minFreeMb: 100 } });
    const { ending, confirmed } = await run.done;
    watch.stop();
    assert.deepEqual({ ending, confirmed }, { ending: 'disk', confirmed: true });
    const mb = fs.statSync(path.join(run.paths.work, 'big')).size / 1048576;
    assert.ok(mb > 50 && mb < 200, `${mb} MB`);
  });

  test('Stop ends the program, and one that left its parent', async () => {
    const run = begin({ program: `${ORPHAN} process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);` });
    await untilAlive(run.paths);
    const began = Date.now();
    run.stop();
    run.stop(); // safe to repeat
    const { ending, confirmed } = await run.done;
    assert.deepEqual({ ending, confirmed }, { ending: 'stopped', confirmed: true });
    assert.ok(Date.now() - began < 5000);
    await assertDead(run.paths);
  });

  test('a program that ends leaves nothing behind', async () => {
    const run = begin({ program: `${ORPHAN} setTimeout(() => process.exit(0), 1500);` });
    await untilAlive(run.paths);
    const { ending, confirmed } = await run.done;
    assert.deepEqual({ ending, confirmed }, { ending: 'exited', confirmed: true });
    await assertDead(run.paths);
  });

  test('when the runner is killed, the run is found and ended', async () => {
    const run = begin({ program: `${ORPHAN} setInterval(() => {}, 1000);` });
    await untilAlive(run.paths);
    process.kill(run.pid, 'SIGKILL');
    const { ending, confirmed } = await run.done;
    assert.deepEqual({ ending, confirmed }, { ending: 'runner-lost', confirmed: true });
    await assertDead(run.paths);
    assert.deepEqual(await killRun(run.ref), { confirmed: true }, 'safe to repeat');
  });

  test('when the app is killed, the runner ends the run within 5 seconds', async () => {
    // A separate process plays the app, because it has to die.
    const model = begin({ program: `${ORPHAN} setInterval(() => {}, 1000);`, command: `"${computerFacts().node}" --version` });
    await model.done;
    const ref = newRef();
    const options = { ...model.options, ref, spec: { ...model.options.spec, command: `"${computerFacts().node}" program.cjs` } };
    const limits = JSON.stringify(new URL('../../src/limits/index.mjs', import.meta.url).href);
    const app = spawn(process.execPath, ['--input-type=module', '-e', `
      const { startRunner } = await import(${limits});
      console.log(startRunner(${JSON.stringify(options)}).pid);`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const runner = Number(await new Promise((resolve) => { app.stdout.once('data', resolve); }));
    await untilAlive(model.paths);
    app.kill('SIGKILL');
    const isAlive = () => { try { return process.kill(runner, 0); } catch { return false; } };
    const began = Date.now();
    while (isAlive() && Date.now() - began < 8000) await sleep(50);
    assert.ok(Date.now() - began < 5000, 'the runner is gone');
    // Windows ends the programs a moment after the runner is gone. The last sign of life counts.
    let count = beats(model.paths);
    let lastSign = Date.now();
    while (Date.now() - lastSign < 500 && Date.now() - began < 8000) {
      await sleep(20);
      if (beats(model.paths) === count) continue;
      count = beats(model.paths);
      lastSign = Date.now();
    }
    assert.ok(lastSign - began < 5000, 'the program is gone');
    await assertDead(model.paths);
    assert.deepEqual(await killRun(ref), { confirmed: true });
  });

  test('a run that is stopped before it starts never starts', async () => {
    const run = begin({ program: HEARTBEAT });
    run.stop('interrupted');
    const { ending, confirmed } = await run.done;
    assert.deepEqual({ ending, confirmed }, { ending: 'interrupted', confirmed: true });
    assert.equal(await run.ready, null, 'the runner never heard of the command');
    assert.equal(beats(run.paths), 0, 'the program never ran');
    await assertDead(run.paths);
  });

  test('much output arrives complete and in order', async () => {
    const lines = 200000;
    const run = begin({ program: `let text = ''; for (let i = 0; i < ${lines}; i += 1) text += i + ' ${'x'.repeat(60)}\\n'; process.stdout.write(text);` });
    const { ending, log } = await run.done;
    assert.equal(ending, 'exited');
    assert.equal(log, '', 'the runner itself has nothing to complain about');
    let expected = '';
    for (let i = 0; i < lines; i += 1) expected += `${i} ${'x'.repeat(60)}\n`;
    const hash = (text) => createHash('sha256').update(text).digest('hex');
    assert.equal(run.text().length, expected.length);
    assert.equal(hash(run.text()), hash(expected));
  });

  test('a very long command works', { skip: windows && 'cmd.exe allows 8191 characters' }, async () => {
    const run = begin({ command: `echo ${'a'.repeat(100000)} | wc -c` });
    await run.done;
    assert.equal(run.text().trim(), '100001');
  });

  test('an engine that refuses to start is reported, not lost', async () => {
    const run = begin({ command: ' ' });
    const { error, confirmed } = await run.done;
    assert.equal(error.kind, 'refused');
    assert.equal(confirmed, true);
  });

  test('a limit that would mean "no limit" is refused before anything starts', () => {
    for (const [name, value] of [['memoryMb', 0], ['memoryMb', -1], ['cpuPercent', NaN], ['maxProcesses', 1.5], ['timeSeconds', '5'], ['memoryMb', null]]) {
      assert.throws(() => begin({ command: 'true', limits: { [name]: value } }), { kind: 'refused' }, `${name} ${value}`);
    }
  });
});
