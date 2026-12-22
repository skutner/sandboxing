// The lock, the saved records and the kept output.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runPaths } from '../../src/contracts.mjs';
import { newRef } from '../../src/limits/index.mjs';
import { createEventLog, createOutput, createRecord, listRuns, readRecord, takeLock } from '../../src/runs/store.mjs';
import { createRunFolders, openStateRoot } from '../../src/workspace/state-root.mjs';

const ID = '0123456789abcdef';

async function openRoot(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return (await openStateRoot({ base })).root;
}

const goodRecord = () => ({
  state: 'running', refs: [newRef()], request: { source: { kind: 'folder', path: '/x' }, command: 'true', readable: [] },
});

test('only one app can hold the lock, and releasing it lets the next one in', async (t) => {
  const root = await openRoot(t);
  const lock = takeLock(root);
  assert.throws(() => takeLock(root), { code: 'busy' });
  lock.release();
  lock.release(); // safe to repeat
  takeLock(root).release();
});

test('the lock of a killed app is free at once, also while a program it started still runs', async (t) => {
  const root = await openRoot(t);
  const store = JSON.stringify(new URL('../../src/runs/store.mjs', import.meta.url).href);
  const app = spawn(process.execPath, ['--input-type=module', '-e', `
    const { takeLock } = await import(${store});
    const { spawn } = await import('node:child_process');
    takeLock(${JSON.stringify(root)});
    // Ends by itself when this test closes its input.
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); console.log("alive")'], { stdio: ['inherit', 'inherit', 'inherit'], detached: true });
    setInterval(() => {}, 1000);`], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => {
    app.kill('SIGKILL');
    app.stdin.destroy();
  });
  await once(app.stdout, 'data');
  assert.throws(() => takeLock(root), { code: 'busy' });
  const gone = once(app, 'exit');
  app.kill('SIGKILL');
  await gone;
  let childEnded = false;
  app.stdout.on('end', () => { childEnded = true; });
  app.stdout.resume();
  takeLock(root).release();
  assert.equal(childEnded, false, 'the child still ran while the lock was taken');
});

test('a link in place of the lock file is refused', { skip: process.platform === 'win32' && 'needs POSIX files' }, async (t) => {
  const root = await openRoot(t);
  const target = path.join(path.dirname(root), 'target');
  fs.symlinkSync(target, path.join(root, 'app.lock'));
  assert.throws(() => takeLock(root), { code: 'failed' });
  assert.equal(fs.existsSync(target), false);
});

test('a record is read back; a missing one is null; a damaged one is an error', async (t) => {
  const root = await openRoot(t);
  const { paths } = await createRunFolders(root, ID);
  assert.deepEqual(listRuns(root), [ID]);
  assert.equal(await readRecord(paths), null);
  const data = goodRecord();
  await createRecord(paths, data).save();
  assert.deepEqual(await readRecord(paths), data);
  const saved = fs.readFileSync(paths.record, 'utf8');
  const { refs, ...rest } = JSON.parse(saved);
  const damaged = {
    'cut off': saved.slice(0, -5), empty: '', null: 'null', 'a list': '[]', 'no refs': JSON.stringify(rest),
    'a bad marker': JSON.stringify({ ...rest, refs: [{ marker: 'x' }] }), 'another run': JSON.stringify({ ...rest, refs, id: 'fedcba9876543210' }),
    'an unknown state': JSON.stringify({ ...rest, refs, state: 'asleep' }), 'another version': JSON.stringify({ ...rest, refs, version: 2 }),
  };
  for (const [name, text] of Object.entries(damaged)) {
    fs.writeFileSync(paths.record, text);
    await assert.rejects(readRecord(paths), { code: 'failed' }, name);
  }
});

test('many saves at once leave the last value, and saving after the deletion brings nothing back', async (t) => {
  const root = await openRoot(t);
  const { paths } = await createRunFolders(root, ID);
  const record = createRecord(paths, goodRecord());
  const saves = [];
  for (let i = 0; i < 50; i += 1) {
    record.data.problem = `number ${i}`;
    saves.push(record.save());
  }
  await Promise.all(saves);
  assert.equal((await readRecord(paths)).problem, 'number 49');
  assert.deepEqual(fs.readdirSync(paths.run).filter((name) => name.endsWith('.tmp')), []);
  await Promise.all([record.save(), record.remove(), record.save()]);
  assert.equal(fs.existsSync(runPaths(root, ID).run), false);
});

// ---------------------------------------------------------------------------

function readAll(log, after = 0) {
  const reader = log.readFrom(after);
  const events = [];
  for (let event = reader.next(); event; event = reader.next()) events.push(event);
  return events;
}
const textOf = (events) => events.filter((event) => event.type === 'output').map((event) => event.text).join('');
const line = (i) => `${String(i).padStart(9, '0')}\n`;

test('events are numbered from 1, and a reader goes on after any of them', () => {
  const log = createEventLog({ now: () => 7 });
  log.add({ type: 'state', state: 'preparing' });
  log.add({ type: 'output', phase: 'run', stream: 'stdout', text: 'a' });
  log.add({ type: 'state', state: 'sealing' });
  assert.deepEqual(readAll(log).map(({ n, at, type }) => [n, at, type]), [[1, 7, 'state'], [2, 7, 'output'], [3, 7, 'state']]);
  assert.deepEqual(readAll(log, 2).map(({ n }) => n), [3]);
  assert.deepEqual(readAll(log, 99), []);
});

test('the first 1 MB and the last 4 MB of output stay, and the gap says how much is missing', () => {
  const log = createEventLog({ now: () => 0 });
  const piece = (i) => line(i).repeat(1000); // 10 KB
  const pieces = 2000; // 20 MB
  const live = log.readFrom(0);
  let seenLive = 0;
  for (let i = 0; i < pieces; i += 1) {
    log.add({ type: 'output', phase: 'run', stream: 'stdout', text: piece(i) });
    if (i === 1000) log.add({ type: 'state', state: 'stopping' });
    for (let event = live.next(); event; event = live.next()) {
      assert.notEqual(event.type, 'dropped', 'a reader that keeps up misses nothing');
      seenLive += event.type === 'output' ? 1 : 0;
    }
  }
  assert.equal(seenLive, pieces);
  const events = readAll(log);
  const [gap, ...more] = events.filter((event) => event.type === 'dropped');
  assert.deepEqual(more, []);
  const at = events.indexOf(gap);
  const before = textOf(events.slice(0, at));
  const after = textOf(events.slice(at));
  assert.ok(before.length >= 1024 ** 2 * 0.99 && before.length < 1024 ** 2 * 1.02, `${before.length} at the start`);
  assert.ok(after.length >= 4 * 1024 ** 2 * 0.99 && after.length < 4 * 1024 ** 2 * 1.02, `${after.length} at the end`);
  assert.equal(before.length + after.length + gap.bytes, pieces * 10000);
  assert.ok(before.startsWith(line(0)) && after.endsWith(line(pieces - 1)));
  assert.equal(events.filter((event) => event.type === 'state').length, 1, 'a change of state is never dropped');
  assert.deepEqual(events.map(({ n }) => n), events.map(({ n }) => n).toSorted((a, b) => a - b));
});

test('a reader that falls behind hears of each missing byte once', () => {
  const log = createEventLog({ now: () => 0, firstBytes: 1000, lastBytes: 2000 });
  const reader = log.readFrom(0);
  let [heard, missed, written] = [0, 0, 0];
  for (let i = 0; i < 500; i += 1) {
    log.add({ type: 'output', phase: 'run', stream: 'stdout', text: 'x'.repeat(50) });
    log.add({ type: 'usage', diskMb: i });
    written += 50;
    if (i % 40 !== 0 && i !== 499) continue;
    for (let event = reader.next(); event; event = reader.next()) {
      if (event.type === 'output') heard += event.text.length;
      if (event.type === 'dropped') missed += event.bytes;
    }
  }
  assert.ok(missed > 0);
  assert.equal(heard + missed, written);
});

test('of the usage only the latest stays', () => {
  const log = createEventLog({ now: () => 0 });
  for (let i = 0; i < 10; i += 1) log.add({ type: 'usage', diskMb: i });
  assert.deepEqual(readAll(log).map(({ n, diskMb }) => [n, diskMb]), [[10, 9]]);
});

test('very many tiny pieces stay bounded too', () => {
  const log = createEventLog({ now: () => 0 });
  for (let i = 0; i < 200000; i += 1) log.add({ type: 'output', phase: 'run', stream: i % 2 ? 'stdout' : 'stderr', text: 'x' });
  assert.ok(readAll(log).length < 60000);
});

test('output is cleaned across pieces, keeps its line breaks, and is complete at the end', () => {
  const log = createEventLog({ now: () => 0 });
  const output = createOutput(log, 'install');
  output.write('stdout', Buffer.from('red \x1b[3'));
  output.write('stdout', Buffer.from('1mtext\n\u202Eabc\n'));
  const half = Buffer.from('€');
  output.write('stderr', half.subarray(0, 1));
  output.write('stderr', half.subarray(1));
  output.write('stdout', Buffer.from('\x1b[')); // never finished
  output.end();
  output.end(); // safe to repeat
  const events = readAll(log);
  const of = (stream) => events.filter((event) => event.stream === stream).map(({ text }) => text).join('');
  assert.equal(of('stdout'), 'red text\n\\u{202E}abc\n\\u{1B}[');
  assert.equal(of('stderr'), '€');
  assert.ok(events.every((event) => event.phase === 'install'));
});

test('a huge piece is split without cutting a character', () => {
  const log = createEventLog({ now: () => 0 });
  const output = createOutput(log, 'run');
  const text = `a${'😀'.repeat(100000)}`;
  output.write('stdout', Buffer.from(text));
  output.end();
  const events = readAll(log);
  assert.ok(events.length > 1 && events.every((event) => event.text.isWellFormed()));
  assert.equal(textOf(events), text);
});
