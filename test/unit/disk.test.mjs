// The disk watch: it counts growth, stops once, and does not follow links.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startDiskWatch } from '../../src/workspace/disk.mjs';

const MB = 1048576;
const posix = { skip: process.platform === 'win32' && 'needs POSIX files', timeout: 20000 };

function setUp(t) {
  const run = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  const box = path.join(run, 'box');
  fs.mkdirSync(path.join(box, 'work'), { recursive: true });
  t.after(() => fs.rmSync(run, { recursive: true, force: true }));
  const calls = [];
  const start = (limitMb, settings) => {
    const watch = startDiskWatch({ paths: { run, box }, limitMb, onExceeded: (why) => calls.push(why), settings: { intervalMs: 20, minFreeMb: 0, ...settings } });
    t.after(watch.stop);
    return watch;
  };
  return { run, work: path.join(box, 'work'), calls, start };
}

async function until(condition) {
  for (const end = Date.now() + 10000; !condition(); await sleep(5)) assert.ok(Date.now() < end, 'this never happened');
}

describe('disk watch', { concurrency: true }, () => {
  test('counts growth only, and reports going over once', posix, async (t) => {
    const { work, calls, start } = setUp(t);
    fs.writeFileSync(path.join(work, 'before'), Buffer.alloc(5 * MB));
    const watch = start(2);
    await watch.ready;
    fs.writeFileSync(path.join(work, 'a'), Buffer.alloc(MB));
    await until(() => watch.usedMb() >= 1);
    assert.deepEqual(calls, []);
    fs.writeFileSync(path.join(work, 'b'), Buffer.alloc(2 * MB));
    await until(() => calls.length > 0);
    await sleep(100);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].reason, 'limit');
    assert.ok(calls[0].usedMb >= 3 && calls[0].usedMb < 3.1);
  });

  test('the first count is done before `ready`, so early growth is seen', posix, async (t) => {
    const { work, calls, start } = setUp(t);
    await start(1, { intervalMs: 50 }).ready;
    fs.writeFileSync(path.join(work, 'a'), Buffer.alloc(2 * MB));
    await until(() => calls.length === 1);
  });

  test('stops at too many entries and at too little free space', posix, async (t) => {
    const many = setUp(t);
    for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(many.work, `${i}`), '');
    await many.start(100, { maxEntries: 10 }).ready;
    assert.equal(many.calls[0].reason, 'entries');
    const full = setUp(t);
    await full.start(100, { minFreeMb: 1024, freeMb: async () => 1023 }).ready;
    assert.equal(full.calls[0].reason, 'free-space');
    const real = setUp(t);
    await real.start(100, { minFreeMb: Number.MAX_SAFE_INTEGER }).ready;
    assert.equal(real.calls[0].reason, 'free-space', 'the free space of the real disk is read');
    const broken = setUp(t);
    await broken.start(100, { freeMb: async () => { throw new Error('no answer'); } }).ready;
    assert.equal(broken.calls[0].reason, 'failed');
  });

  test('does not count what a link leads to', posix, async (t) => {
    const { run, work, calls, start } = setUp(t);
    fs.mkdirSync(path.join(run, 'elsewhere'));
    fs.writeFileSync(path.join(run, 'elsewhere/big'), Buffer.alloc(3 * MB));
    const watch = start(1);
    await watch.ready;
    fs.symlinkSync(path.join(run, 'elsewhere'), path.join(work, 'folder'));
    fs.symlinkSync(path.join(run, 'elsewhere/big'), path.join(work, 'file'));
    await sleep(150);
    assert.deepEqual(calls, []);
    assert.ok(watch.usedMb() < 0.1);
  });

  test('stops when a part of the folder stays hidden, but not when it happens once', { ...posix, skip: posix.skip || (process.getuid?.() === 0 && 'root can read everything') }, async (t) => {
    const locked = setUp(t);
    fs.mkdirSync(path.join(locked.work, 'closed'));
    fs.chmodSync(path.join(locked.work, 'closed'), 0o300); // files can still be written into it
    await locked.start(100).ready;
    assert.deepEqual(locked.calls, []);
    await until(() => locked.calls.length > 0);
    assert.equal(locked.calls[0].reason, 'hidden');
    fs.chmodSync(path.join(locked.work, 'closed'), 0o700);

    const once = setUp(t);
    fs.mkdirSync(path.join(once.work, 'closed'));
    fs.chmodSync(path.join(once.work, 'closed'), 0);
    await once.start(100, { intervalMs: 60 }).ready;
    fs.chmodSync(path.join(once.work, 'closed'), 0o700);
    await sleep(200);
    assert.deepEqual(once.calls, []);

    const deep = setUp(t);
    execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs'); process.chdir(process.argv[1]);
      for (let i = 0; i < 25; i += 1) { const name = 'd'.repeat(200); fs.mkdirSync(name); process.chdir(name); }
      fs.writeFileSync('big', Buffer.alloc(3 * ${MB}));`, deep.work]);
    deep.start(1);
    await until(() => deep.calls.length > 0);
    assert.equal(deep.calls[0].reason, 'hidden');
    execFileSync('/bin/rm', ['-rf', '--', path.join(deep.work, 'd'.repeat(200))]); // Node cannot delete such a path
  });

  test('is silent after stop, also in the middle of a count', posix, async (t) => {
    const { work, calls, start } = setUp(t);
    const watch = start(1);
    await watch.ready;
    fs.writeFileSync(path.join(work, 'a'), Buffer.alloc(2 * MB));
    watch.stop();
    const early = start(0, { minFreeMb: Number.MAX_SAFE_INTEGER });
    early.stop();
    await early.ready;
    await sleep(100);
    assert.deepEqual(calls, []);
  });
});

describe('disk watch, when something changes in between', () => {
  test('a folder that is swapped for a link while it is counted does not count', posix, async (t) => {
    const { run, work, calls, start } = setUp(t);
    const outside = path.join(run, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'big'), Buffer.alloc(3 * MB));
    let swapped = false;
    let countsAfter = 0;
    const real = fs.promises.opendir;
    fs.promises.opendir = (folder, ...rest) => {
      if (swapped && String(folder) === path.join(run, 'box')) countsAfter += 1;
      if (String(folder) === path.join(work, 'dir') && !swapped) {
        swapped = true;
        fs.rmdirSync(path.join(work, 'dir'));
        fs.symlinkSync(outside, path.join(work, 'dir'));
      }
      return real(folder, ...rest);
    };
    syncBuiltinESMExports();
    t.after(() => { fs.promises.opendir = real; syncBuiltinESMExports(); });
    const watch = start(1);
    await watch.ready; // before the folder exists, so that it counts as growth
    fs.mkdirSync(path.join(work, 'dir'));
    await until(() => countsAfter >= 2 || calls.length > 0);
    assert.deepEqual(calls, []);
    assert.ok(watch.usedMb() < 0.1);
  });
});
