// Sealing: blobs and the list of changes are the only truth, whatever happens to the files.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { copyIn, readBaseline } from '../../src/workspace/copy-in.mjs';
import { diffOf } from '../../src/workspace/diff.mjs';
import { keep } from '../../src/workspace/keep.mjs';
import { seal } from '../../src/workspace/seal.mjs';
import { createRunFolders, lockBox, openStateRoot } from '../../src/workspace/state-root.mjs';

const posix = { skip: process.platform === 'win32' && 'needs POSIX files', timeout: 60000 };
const notRoot = { ...posix, skip: posix.skip || (process.getuid?.() === 0 && 'root can read everything') };
const sha = (data) => createHash('sha256').update(data).digest('hex');

function tempFolder(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}

/** A run whose project was copied in, or for GitHub extracted, and is ready to be changed. */
async function setUp(t, files, { github = false, prepare = () => {} } = {}) {
  const base = tempFolder(t);
  const project = path.join(base, 'project');
  fs.mkdirSync(project);
  const { root } = await openStateRoot({ base });
  const { paths, identities } = await createRunFolders(root, randomBytes(8).toString('hex'));
  write(github ? paths.work : project, files);
  prepare(github ? paths.work : project);
  const { baseline } = github ? await readBaseline({ paths }) : await copyIn({ source: { kind: 'folder', path: project }, paths });
  const request = { paths, identities, baseline, sourceKind: github ? 'github' : 'folder' };
  return { base, project, paths, work: paths.work, request, seal: (more) => seal({ ...request, ...more }) };
}

const brief = ({ changes }) => Object.fromEntries(changes.map((change) => [change.path, `${change.kind}${change.keepable ? '' : ' (not keepable)'}`]));
const find = ({ changes }, name) => changes.find((change) => change.path === name);
const shown = ({ lines }) => lines.map(({ type, text }) => `${{ same: ' ', added: '+', removed: '-' }[type]}${text}`);

function checkBlobs(paths, { changes }) {
  for (const { hash, before } of changes) {
    for (const name of [hash, before]) if (name !== null) assert.equal(sha(fs.readFileSync(path.join(paths.blobs, name))), name);
  }
}

describe('seal', { concurrency: true }, () => {
  test('lists what changed, and a diff shows both sides', posix, async (t) => {
    const run = await setUp(t, { 'same.txt': 'same', 'edit.txt': 'one\ntwo\nthree\n', 'gone.txt': 'old\n', 'bit.sh': 'echo\n', 'src/x.js': 'x' });
    write(run.work, { 'edit.txt': 'one\n2\nthree\n', 'new/file.txt': 'new\n', tool: '#!/bin/sh\n', 'x.bin': Buffer.from('cffaedfe00', 'hex') });
    fs.rmSync(path.join(run.work, 'gone.txt'));
    fs.chmodSync(path.join(run.work, 'bit.sh'), 0o755);
    await lockBox(run.paths);
    const result = await run.seal();
    assert.deepEqual(brief(result), { 'bit.sh': 'changed', 'edit.txt': 'changed', 'gone.txt': 'deleted', 'new/file.txt': 'added', tool: 'added', 'x.bin': 'added' });
    assert.deepEqual(result.changes.map((change) => change.n), [1, 2, 3, 4, 5, 6]);
    assert.equal(result.tooLarge, false);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(run.paths.seal)), result);
    checkBlobs(run.paths, result);
    const diff = async (name) => shown(await diffOf({ paths: run.paths, change: find(result, name) }));
    assert.deepEqual(await diff('edit.txt'), [' one', '-two', '+2', ' three', ' ']);
    assert.deepEqual(await diff('gone.txt'), ['-old', '-']);
    assert.deepEqual(await diff('new/file.txt'), ['+new', '+']);
    // The program bit and the content decide, not the name.
    assert.equal(find(result, 'bit.sh').risks.length, 1);
    assert.equal(find(result, 'tool').risks.length, 1);
    assert.equal(find(result, 'x.bin').risks.length, 1);
    assert.equal(find(result, 'new/file.txt').risks.length, 0);
    assert.equal(fs.existsSync(run.paths.box), false);
  });

  test('a GitHub project lists every file; an unchanged one can be kept', posix, async (t) => {
    const run = await setUp(t, { 'same.txt': 'same', 'edit.txt': 'a', 'gone.txt': 'b' }, { github: true, prepare: (work) => fs.symlinkSync('same.txt', path.join(work, 'link')) });
    write(run.work, { 'edit.txt': 'c', 'new.txt': 'd' });
    fs.rmSync(path.join(run.work, 'gone.txt'));
    const result = await run.seal();
    assert.deepEqual(brief(result), { 'edit.txt': 'changed', 'gone.txt': 'deleted (not keepable)', link: 'unchanged (not keepable)', 'new.txt': 'added', 'same.txt': 'unchanged' });
    const destination = path.join(run.base, 'kept');
    const kept = await keep({ paths: run.paths, seal: result, sealId: result.sealId, numbers: [find(result, 'same.txt').n, find(result, 'edit.txt').n], destination });
    assert.deepEqual(kept, { written: ['edit.txt', 'same.txt'], conflicts: [] });
    assert.deepEqual(fs.readdirSync(destination).sort(), ['edit.txt', 'same.txt']);
    assert.equal(fs.readFileSync(path.join(destination, 'same.txt'), 'utf8'), 'same');
  });

  test('a process that keeps writing to an open file changes nothing that was reviewed', posix, async (t) => {
    // Reading the large file takes long enough that a second read would see other bytes.
    const run = await setUp(t, { 'large.bin': 'x', 'small.txt': 'start\n' });
    fs.writeFileSync(path.join(run.work, 'large.bin'), Buffer.alloc(24 << 20, 'a'));
    const writer = spawn(process.execPath, ['-e', `
      const fs = require('node:fs'); process.chdir(process.argv[1]);
      const large = fs.openSync('large.bin', 'r+'); const small = fs.openSync('small.txt', 'r+');
      let n = 0; console.log('open');
      for (;;) {
        const line = String(n++).padStart(9) + '\\n';
        for (let at = 0; at < 24; at += 1) fs.writeSync(large, line, (at << 20) + (n % 100000) * 10);
        fs.writeSync(small, line, ((n - 1) % 1000) * 10); // leaves no gap
      }`, run.work], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => writer.kill('SIGKILL'));
    await new Promise((resolve) => writer.stdout.once('data', resolve));
    await sleep(50);
    const result = await run.seal();
    assert.deepEqual(brief(result), { 'large.bin': 'changed', 'small.txt': 'changed' });
    checkBlobs(run.paths, result);
    const diffs = () => Promise.all(result.changes.map((change) => diffOf({ paths: run.paths, change })));
    const first = await diffs();
    assert.deepEqual(first.map((diff) => diff.kind), ['too-large', 'text']);

    // The writer is still alive and still reaches the moved files.
    const moved = () => ['large.bin', 'small.txt'].map((name) => sha(fs.readFileSync(path.join(run.paths.sealed, 'work', name))));
    const early = moved();
    await sleep(50);
    for (const [i, hash] of moved().entries()) assert.notEqual(hash, early[i], 'the writer must be writing for this test to mean anything');

    checkBlobs(run.paths, result);
    assert.deepEqual(await diffs(), first);
    const kept = await keep({ paths: run.paths, seal: result, sealId: result.sealId, numbers: [1, 2], destination: run.project });
    assert.deepEqual(kept, { written: ['large.bin', 'small.txt'], conflicts: [] });
    for (const change of result.changes) assert.equal(sha(fs.readFileSync(path.join(run.project, change.path))), change.hash);
  });

  test('works from the blobs alone once the seal exists', posix, async (t) => {
    const run = await setUp(t, { 'a.txt': 'old', 'b.txt': 'gone' });
    write(run.work, { 'a.txt': 'new' });
    fs.rmSync(path.join(run.work, 'b.txt'));
    const result = await run.seal();
    fs.rmSync(run.paths.sealed, { recursive: true });
    assert.deepEqual(await run.seal(), result, 'sealing again returns the saved seal');
    assert.deepEqual(shown(await diffOf({ paths: run.paths, change: find(result, 'a.txt') })), ['-old', '+new']);
    const kept = await keep({ paths: run.paths, seal: result, sealId: result.sealId, numbers: [1, 2], destination: run.project });
    assert.deepEqual(kept.written, ['a.txt', 'b.txt']);
    assert.deepEqual(fs.readdirSync(run.project), ['a.txt']);
    assert.equal(fs.readFileSync(path.join(run.project, 'a.txt'), 'utf8'), 'new');
  });

  test('can be repeated after a crash at any moment', posix, async (t) => {
    const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f/${i}`, `${i}`]));
    const changed = Object.fromEntries(Object.keys(files).map((name) => [name, `${files[name]} changed`]));
    const reference = await setUp(t, files);
    write(reference.work, changed);
    const expected = await reference.seal();
    const url = (name) => JSON.stringify(new URL(`../../src/workspace/${name}`, import.meta.url).href);
    const seen = new Set();
    for (const delay of [0, 3, 6, 10, 15, 20, 30, 45, 60, 90, 130, 200]) {
      const run = await setUp(t, files);
      write(run.work, changed);
      await lockBox(run.paths);
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { seal } from ${url('seal.mjs')}; console.log('ready');
        await seal(JSON.parse(process.argv[1]));`, JSON.stringify(run.request)], { stdio: ['ignore', 'pipe', 'inherit'] });
      const ended = new Promise((resolve) => child.once('exit', resolve));
      await new Promise((resolve) => child.stdout.once('data', resolve));
      await sleep(delay);
      child.kill('SIGKILL');
      await ended;
      seen.add(fs.existsSync(run.paths.seal) ? 'sealed' : fs.existsSync(run.paths.sealed) ? 'moved' : 'not moved');
      const again = await run.seal();
      assert.deepEqual(again, expected);
      checkBlobs(run.paths, again);
      assert.deepEqual(fs.readdirSync(run.paths.blobs).filter((name) => name.startsWith('partial-')), []);
    }
    t.diagnostic(`crashed when: ${[...seen].join(', ')}`);
    assert.ok(seen.has('moved'), 'at least one crash must fall inside sealing');
  });

  test('resumes from each state that a crash can leave', posix, async (t) => {
    for (const state of ['unlocked', 'moved', 'partial blob']) {
      const run = await setUp(t, { a: '1' });
      write(run.work, { a: '2' });
      if (state !== 'unlocked') fs.renameSync(run.paths.box, run.paths.sealed);
      if (state === 'partial blob') fs.writeFileSync(path.join(run.paths.blobs, 'partial-x'), 'half');
      assert.deepEqual(brief(await run.seal()), { a: 'changed' }, state);
      assert.deepEqual(fs.readdirSync(run.paths.blobs).sort(), [sha('1'), sha('2')].sort());
    }
  });

  test('refuses folders that were replaced, and reads nothing through them', posix, async (t) => {
    const outside = tempFolder(t);
    write(outside, { 'work/id': 'SECRET', id: 'SECRET' });
    const replace = {
      'work is a link': (paths) => { fs.renameSync(paths.work, `${paths.work}2`); fs.symlinkSync(outside, paths.work); },
      'work is another folder': (paths) => { fs.renameSync(paths.work, `${paths.work}2`); fs.mkdirSync(paths.work); },
      'home is a link': (paths) => { fs.rmdirSync(paths.home); fs.symlinkSync(outside, paths.home); },
      'box is a link': (paths) => { fs.renameSync(paths.box, `${paths.box}2`); fs.symlinkSync(`${paths.box}2`, paths.box); },
      'work is missing': (paths) => { fs.renameSync(paths.work, `${paths.work}2`); },
      'both places exist': (paths) => { fs.mkdirSync(paths.sealed); },
      'replaced after the move': (paths) => { fs.renameSync(paths.box, paths.sealed); fs.renameSync(path.join(paths.sealed, 'work'), path.join(paths.sealed, 'old')); fs.symlinkSync(outside, path.join(paths.sealed, 'work')); },
    };
    replace['another folder after the move'] = (paths) => { fs.renameSync(paths.box, paths.sealed); fs.renameSync(path.join(paths.sealed, 'work'), path.join(paths.sealed, 'old')); fs.mkdirSync(path.join(paths.sealed, 'work')); };
    for (const [name, change] of Object.entries(replace)) {
      const run = await setUp(t, { a: '1' });
      change(run.paths);
      await assert.rejects(run.seal(), { code: 'failed' }, name);
      if (!name.includes('after')) assert.ok(fs.lstatSync(run.paths.box, { throwIfNoEntry: false }), `${name}: nothing may be moved`);
      assert.equal(fs.existsSync(run.paths.seal), false, name);
      assert.deepEqual(fs.readdirSync(run.paths.blobs), [sha('1')], name);
    }
  });

  test('a new device number after a restart does not lose the run', posix, async (t) => {
    const run = await setUp(t, { a: '1' });
    write(run.work, { a: '2' });
    for (const identity of Object.values(run.request.identities)) identity.dev = String(BigInt(identity.dev) + 1n);
    assert.deepEqual(brief(await run.seal()), { a: 'changed' });
  });

  test('what cannot be read is listed, never called deleted', notRoot, async (t) => {
    const run = await setUp(t, { 'dir/a': 'x', 'dir/deep/b': 'x', 'directory.txt': 'x', locked: 'x', pipe: 'x', gone: 'x' });
    fs.chmodSync(path.join(run.work, 'dir'), 0);
    fs.chmodSync(path.join(run.work, 'locked'), 0);
    fs.rmSync(path.join(run.work, 'pipe'));
    execFileSync('mkfifo', [path.join(run.work, 'pipe')]);
    fs.rmSync(path.join(run.work, 'gone'));
    fs.rmSync(path.join(run.work, 'directory.txt'));
    const result = await run.seal();
    fs.chmodSync(path.join(run.paths.sealed, 'work/dir'), 0o700);
    assert.deepEqual(brief(result), { 'directory.txt': 'deleted', gone: 'deleted' });
    assert.deepEqual(result.skipped.map((entry) => entry.path), ['dir', 'locked', 'pipe']);
    const whole = await setUp(t, { a: 'x' });
    fs.chmodSync(whole.work, 0);
    const nothing = await whole.seal();
    fs.chmodSync(path.join(whole.paths.sealed, 'work'), 0o700);
    assert.deepEqual([nothing.changes, nothing.skipped.length], [[], 1]);
  });

  test('links are listed, never followed and never keepable', posix, async (t) => {
    const outside = tempFolder(t);
    write(outside, { secret: 'SECRET', 'folder/x': 'SECRET' });
    const prepare = (project) => { for (const name of ['moved', 'dropped', 'filled', 'kept']) fs.symlinkSync('file', path.join(project, name)); };
    const run = await setUp(t, { file: '1', swapped: '2', 'folder/x': '3' }, { prepare });
    const at = (name) => path.join(run.work, name);
    fs.symlinkSync(path.join(outside, 'secret'), at('new'));
    fs.rmSync(at('swapped')); fs.symlinkSync(path.join(outside, 'secret'), at('swapped'));
    fs.rmSync(at('folder'), { recursive: true }); fs.symlinkSync(path.join(outside, 'folder'), at('folder'));
    fs.rmSync(at('moved')); fs.symlinkSync('/etc/passwd', at('moved'));
    fs.rmSync(at('dropped'));
    fs.rmSync(at('filled')); fs.writeFileSync(at('filled'), 'text');
    const result = await run.seal();
    assert.deepEqual(brief(result), {
      dropped: 'deleted (not keepable)', filled: 'changed (not keepable)', folder: 'added (not keepable)', 'folder/x': 'deleted',
      moved: 'changed (not keepable)', new: 'added (not keepable)', swapped: 'changed (not keepable)',
    });
    for (const name of fs.readdirSync(run.paths.blobs)) assert.ok(!fs.readFileSync(path.join(run.paths.blobs, name)).includes('SECRET'));
    for (const name of ['dropped', 'folder', 'moved', 'new', 'swapped']) assert.equal((await diffOf({ paths: run.paths, change: find(result, name) })).kind, 'link', name);
    assert.ok(find(result, 'new').reason.includes(path.join(outside, 'secret')));
  });

  test('over a cap only Discard is left', posix, async (t) => {
    for (const caps of [{ entries: 2, bytes: 1000, depth: 10 }, { entries: 100, bytes: 3, depth: 10 }, { entries: 100, bytes: 1000, depth: 1 }]) {
      const run = await setUp(t, { a: '1' });
      write(run.work, { 'd/b': '12', 'd/c': '34' });
      const result = await run.seal({ caps });
      assert.deepEqual([result.tooLarge, result.changes], [true, []]);
      await assert.rejects(keep({ paths: run.paths, seal: result, sealId: result.sealId, numbers: [1], destination: run.project }), { code: 'bad-request' });
    }
  });

  test('a path too long for the system is listed', posix, async (t) => {
    const run = await setUp(t, { a: '1' });
    execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs'); process.chdir(process.argv[1]);
      for (let i = 0; i < 25; i += 1) { const name = 'd'.repeat(200); fs.mkdirSync(name); process.chdir(name); }
      fs.writeFileSync('hidden', 'x');`, run.work]);
    const result = await run.seal();
    assert.deepEqual(result.changes, []);
    assert.equal(result.skipped.length, 1);
    execFileSync('/bin/rm', ['-rf', '--', path.join(run.paths.sealed, 'work')]); // Node cannot delete such a path
  });

  test('the id covers everything that is reviewed', posix, async (t) => {
    const ids = new Set();
    for (const files of [{ a: '2' }, { a: '3' }, { b: '2' }, {}]) {
      const run = await setUp(t, { a: '1' });
      write(run.work, files);
      ids.add((await run.seal()).sealId);
    }
    assert.equal(ids.size, 4);
  });
});
