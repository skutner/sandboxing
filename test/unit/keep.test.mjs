// Keep writes exactly what was reviewed, or nothing, and can be finished after any crash.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { copyIn, readBaseline } from '../../src/workspace/copy-in.mjs';
import { endKeep, finishKeep, isDestinationGone, keep } from '../../src/workspace/keep.mjs';
import { seal, sealIdOf } from '../../src/workspace/seal.mjs';
import { createRunFolders, openStateRoot, removeRun } from '../../src/workspace/state-root.mjs';

const posix = { skip: process.platform === 'win32' && 'needs POSIX files', timeout: 60000 };
const notRoot = { ...posix, skip: posix.skip || (process.getuid?.() === 0 && 'root can write everywhere') };
const mac = { skip: process.platform !== 'darwin' && 'needs a macOS disk image', timeout: 180000 };

function tempFolder(t) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name);
    if (content === null) { fs.rmSync(full, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

// What a new file, program and folder get from the account that runs the tests. Ubuntu's desktop
// accounts use 002 and most others 022, and Keep has to respect both.
const fresh = (mode) => (mode & ~process.umask()).toString(8);
const [FILE, PROGRAM, NEW_FOLDER] = [fresh(0o666), fresh(0o777), `folder ${fresh(0o777)}`];

/** Everything in a folder, with contents, link targets and permissions. */
function tree(root, at = '') {
  const result = {};
  for (const name of fs.readdirSync(path.join(root, at)).sort()) {
    const relative = at ? `${at}/${name}` : name;
    const full = path.join(root, relative);
    const stat = fs.lstatSync(full);
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isDirectory()) Object.assign(result, { [relative]: `folder ${mode}` }, tree(root, relative));
    else result[relative] = stat.isSymbolicLink() ? `link ${fs.readlinkSync(full)}` : `${mode} ${fs.readFileSync(full, 'latin1')}`;
  }
  return result;
}

const hdiutil = (...args) => execFileSync('hdiutil', [...args, '-quiet'], { timeout: 60000 }); // can take many seconds
const attached = new Map();
process.on('exit', () => {
  // Only after a failure: nothing may stay attached when a test was cut off.
  for (const [mount, folder] of attached) {
    try { hdiutil('detach', mount, '-force'); } catch { /* it was not attached */ }
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

/** Attaches a small disk image. Call `detach` before the test ends. */
function attachDisk(t, size, format) {
  const folder = tempFolder(t);
  const image = path.join(folder, 'disk.dmg');
  const mount = path.join(folder, 'mount');
  fs.mkdirSync(mount);
  hdiutil('create', '-size', size, '-fs', format, '-volname', 'SBXTEST', image);
  attached.set(mount, folder);
  const attach = () => hdiutil('attach', image, '-nobrowse', '-mountpoint', mount);
  attach();
  const detach = () => { hdiutil('detach', mount, '-force'); attached.delete(mount); };
  return { folder, mount, detach, reattach: () => { detach(); attach(); attached.set(mount, folder); } };
}

/**
 * Replaces one file system call for a test, to make something happen at an exact moment.
 * Only used in groups that run one test after another.
 */
function patch(t, name, make) {
  const real = fs.promises[name];
  fs.promises[name] = make(real);
  syncBuiltinESMExports();
  t.after(() => { fs.promises[name] = real; syncBuiltinESMExports(); });
}

/** A sealed run. `changes` are made in the sandbox copy; null deletes. */
async function setUp(t, { files = {}, changes = {}, github = false, prepare = () => {}, base = tempFolder(t), work = () => {}, minFreeMb }) {
  const project = path.join(base, 'project');
  fs.mkdirSync(project);
  const { root } = await openStateRoot({ base });
  const { paths, identities } = await createRunFolders(root, randomBytes(8).toString('hex'));
  write(github ? paths.work : project, files);
  prepare(github ? paths.work : project);
  const { baseline } = github ? await readBaseline({ paths, minFreeMb }) : await copyIn({ source: { kind: 'folder', path: project }, paths, minFreeMb });
  write(paths.work, changes);
  work(paths.work);
  const result = await seal({ paths, identities, baseline, sourceKind: github ? 'github' : 'folder', minFreeMb });
  const number = (name) => result.changes.find((change) => change.path === name).n;
  const request = { paths, seal: result, sealId: result.sealId, numbers: result.changes.filter((change) => change.keepable).map((change) => change.n), destination: github ? path.join(base, 'kept') : project };
  return { base, project, paths, seal: result, number, request, keep: (more) => keep({ ...request, ...more }) };
}

/** Expects a Keep that changes nothing at all. */
async function expectNothingWritten(run, more, expected) {
  const { destination } = { ...run.request, ...more };
  const before = fs.existsSync(destination) ? tree(destination) : null;
  let result;
  if (expected.code) await assert.rejects(run.keep(more), expected);
  else {
    result = await run.keep(more);
    assert.deepEqual(result.written, []);
    assert.deepEqual(result.conflicts.map((conflict) => conflict.path), expected);
  }
  assert.deepEqual(fs.existsSync(destination) ? tree(destination) : null, before);
  assert.equal(fs.existsSync(run.paths.journal), false);
  assert.deepEqual(fs.readdirSync(run.paths.backup), []);
  return result;
}

const EDITS = { files: { 'a.txt': 'a', 'b.txt': 'b', 'dir/c.txt': 'c', untouched: 'u' }, changes: { 'a.txt': 'A', 'b.txt': null, 'dir/c.txt': 'C', 'new/deep/d.txt': 'D' } };

describe('keep', { concurrency: true }, () => {
  test('copy, seal and keep work together on every system', { timeout: 60000 }, async (t) => {
    const run = await setUp(t, EDITS);
    assert.deepEqual(await run.keep(), { written: ['a.txt', 'b.txt', 'dir/c.txt', 'new/deep/d.txt'], conflicts: [] });
    for (const [name, content] of [['a.txt', 'A'], ['dir/c.txt', 'C'], ['new/deep/d.txt', 'D'], ['untouched', 'u']]) assert.equal(fs.readFileSync(path.join(run.project, name), 'utf8'), content);
    assert.equal(fs.existsSync(path.join(run.project, 'b.txt')), false);
    await removeRun(run.paths);
    assert.equal(fs.existsSync(run.paths.run), false);
  });

  test('writes the chosen changes and only those, and backs up the originals', posix, async (t) => {
    const run = await setUp(t, { ...EDITS, prepare: (project) => { fs.chmodSync(path.join(project, 'a.txt'), 0o4664); fs.chmodSync(path.join(project, 'untouched'), 0o444); } });
    const before = tree(run.project);
    const numbers = ['a.txt', 'b.txt', 'new/deep/d.txt'].map(run.number);
    assert.deepEqual(await run.keep({ numbers }), { written: ['a.txt', 'b.txt', 'new/deep/d.txt'], conflicts: [] });
    const { 'b.txt': _, ...rest } = before;
    assert.deepEqual(tree(run.project), { ...rest, 'a.txt': '664 A', new: NEW_FOLDER, 'new/deep': NEW_FOLDER, 'new/deep/d.txt': `${FILE} D` });
    assert.equal(fs.readFileSync(path.join(run.paths.backup, String(run.number('a.txt')), 'a.txt'), 'utf8'), 'a');
    assert.equal(fs.readFileSync(path.join(run.paths.backup, String(run.number('b.txt')), 'b.txt'), 'utf8'), 'b');
  });

  test('keeps the program bit, and a change of only that bit', posix, async (t) => {
    const run = await setUp(t, {
      files: { 'on.sh': 'x', 'off.sh': 'y' }, changes: { 'new.sh': 'z' },
      prepare: (project) => { fs.chmodSync(path.join(project, 'on.sh'), 0o640); fs.chmodSync(path.join(project, 'off.sh'), 0o755); },
      work: (work) => { fs.chmodSync(path.join(work, 'on.sh'), 0o6755); fs.chmodSync(path.join(work, 'off.sh'), 0o600); fs.chmodSync(path.join(work, 'new.sh'), 0o4777); },
    });
    assert.deepEqual((await run.keep()).conflicts, []);
    assert.deepEqual(tree(run.project), { 'new.sh': `${PROGRAM} z`, 'off.sh': '644 y', 'on.sh': '750 x' });
  });

  test('a wrong seal or a bad choice writes nothing', posix, async (t) => {
    const run = await setUp(t, { ...EDITS, work: (work) => fs.symlinkSync('/etc/passwd', path.join(work, 'link')) });
    const other = await setUp(t, { files: { 'a.txt': 'a' }, changes: { 'a.txt': 'other' } });
    for (const sealId of [other.seal.sealId, '', undefined, null]) await expectNothingWritten(run, { sealId }, { code: 'wrong-seal' });
    for (const numbers of [[], [99], [0], [-1], [1, 1], ['1'], [1.5], '1', null, [run.number('link')], [1, 99]]) await expectNothingWritten(run, { numbers }, { code: 'bad-request', field: 'changes' });
    const altered = structuredClone(run.seal);
    altered.changes[0].path = 'elsewhere';
    await expectNothingWritten(run, { seal: altered }, { code: 'failed' });
    for (const evil of ['../outside', '/etc/x', 'a/../../x', 'a//b', '.', '']) {
      const forged = structuredClone(run.seal);
      forged.changes = [{ ...forged.changes[0], kind: 'added', before: null, path: evil }];
      forged.sealId = sealIdOf(forged);
      await assert.rejects(run.keep({ seal: forged, sealId: forged.sealId, numbers: [forged.changes[0].n] }), { code: 'failed' }, evil);
      assert.deepEqual(fs.readdirSync(run.base).sort(), ['.sandboxing', 'project']);
      assert.equal(fs.existsSync(run.paths.journal), false);
    }
  });

  test('one conflict stops everything', posix, async (t) => {
    const outside = tempFolder(t);
    const meddle = {
      'the original changed': [(p) => write(p, { 'a.txt': 'mine' }), ['a.txt']],
      'the original to delete changed': [(p) => write(p, { 'b.txt': 'mine' }), ['b.txt']],
      'the original is gone': [(p) => write(p, { 'a.txt': null }), ['a.txt']],
      'the original became a link': [(p) => { write(p, { 'a.txt': null }); write(outside, { a: 'a' }); fs.symlinkSync(path.join(outside, 'a'), path.join(p, 'a.txt')); }, ['a.txt']],
      'the original became a folder': [(p) => write(p, { 'a.txt': null, 'a.txt/x': '' }), ['a.txt']],
      'a new file already exists': [(p) => write(p, { 'new/deep/d.txt': 'mine' }), ['new/deep/d.txt']],
      'a new file exists as a dead link': [(p) => { fs.mkdirSync(path.join(p, 'new/deep'), { recursive: true }); fs.symlinkSync(path.join(outside, 'none'), path.join(p, 'new/deep/d.txt')); }, ['new/deep/d.txt']],
      'a parent is a link': [(p) => { fs.renameSync(path.join(p, 'dir'), path.join(outside, 'dir')); fs.symlinkSync(path.join(outside, 'dir'), path.join(p, 'dir')); }, ['dir/c.txt']],
      'a parent of a new file is a link': [(p) => { fs.mkdirSync(path.join(outside, 'deep')); fs.symlinkSync(outside, path.join(p, 'new')); }, ['new/deep/d.txt']],
      'a parent is a file': [(p) => write(p, { new: 'mine' }), ['new/deep/d.txt']],
      'two at once': [(p) => write(p, { 'a.txt': 'mine', 'b.txt': 'mine' }), ['a.txt', 'b.txt']],
    };
    for (const [name, [change, expected]] of Object.entries(meddle)) {
      await t.test(name, async (t2) => {
        const run = await setUp(t2, EDITS);
        change(run.project);
        const elsewhere = tree(outside);
        await expectNothingWritten(run, {}, expected);
        assert.deepEqual(tree(outside), elsewhere);
      });
    }
  });

  test('a folder project cannot be written over the state root', posix, async (t) => {
    const run = await setUp(t, EDITS);
    for (const destination of [run.paths.root, run.paths.backup, run.base]) await assert.rejects(run.keep({ destination }), { code: 'bad-request', field: 'destination' });
    await assert.rejects(run.keep({ destination: path.join(run.base, 'none') }), { code: 'bad-request', field: 'destination' });
  });

  test('a file that was held back or skipped is never overwritten', posix, async (t) => {
    const run = await setUp(t, { files: { '.env': 'MINE', a: '1' }, changes: { '.env': 'planted' }, prepare: (p) => fs.symlinkSync('/etc/passwd', path.join(p, 'out')), work: (work) => write(work, { out: 'planted' }) });
    await expectNothingWritten(run, {}, ['.env', 'out']);
  });

  test('a conflict that is solved can be tried again', posix, async (t) => {
    const run = await setUp(t, EDITS);
    write(run.project, { 'a.txt': 'mine' });
    await expectNothingWritten(run, {}, ['a.txt']);
    write(run.project, { 'a.txt': 'a' });
    assert.equal((await run.keep()).written.length, 4);
  });

  test('a file can become a folder; the other way round is a conflict', posix, async (t) => {
    const forward = await setUp(t, { files: { x: 'file' }, changes: { x: null, 'x/y': 'inside' } });
    assert.deepEqual(await forward.keep({ numbers: [forward.number('x/y')] }), { written: [], conflicts: [{ path: 'x/y', reason: '"x" is not a real folder in your project.' }] });
    assert.deepEqual((await forward.keep()).conflicts, []);
    assert.deepEqual(tree(forward.project), { x: NEW_FOLDER, 'x/y': `${FILE} inside` });
    const back = await setUp(t, { files: { 'x/y': 'inside' }, changes: { x: null }, work: (work) => write(work, { x: 'file' }) });
    await expectNothingWritten(back, {}, ['x']);
  });

  test('a folder that cannot be changed is a conflict', notRoot, async (t) => {
    const run = await setUp(t, EDITS);
    fs.chmodSync(path.join(run.project, 'dir'), 0o500);
    await expectNothingWritten(run, {}, ['dir/c.txt']);
    fs.chmodSync(path.join(run.project, 'dir'), 0o700);
  });

  test('a missing or damaged stored copy is noticed', posix, async (t) => {
    const run = await setUp(t, EDITS);
    const { hash } = run.seal.changes.find((change) => change.path === 'a.txt');
    fs.truncateSync(path.join(run.paths.blobs, hash));
    await expectNothingWritten(run, {}, ['a.txt']);
    fs.writeFileSync(path.join(run.paths.blobs, hash), 'E'); // same size, so only the hash tells
    const result = await run.keep({ numbers: [run.number('a.txt')] });
    assert.deepEqual([result.written, result.conflicts.length], [[], 1]);
    assert.equal(tree(run.project)['a.txt'], `${FILE} a`);
    assert.deepEqual(fs.readdirSync(run.project).sort(), ['a.txt', 'b.txt', 'dir', 'untouched']);
  });

  for (const hardLinks of [true, false]) test(`a crash after each step can be finished${hardLinks ? '' : ', without hard links'}`, { ...posix, timeout: 120000 }, async (t) => {
    const url = JSON.stringify(new URL('../../src/workspace/keep.mjs', import.meta.url).href);
    const reference = await setUp(t, EDITS);
    const steps = [];
    const expected = await reference.keep({ onStep: (name) => steps.push(name) });
    if (!hardLinks) steps.splice(steps.indexOf('linked'), 1, 'claimed');
    const wanted = tree(reference.project);
    assert.deepEqual([...new Set(steps)].sort(), ['announced', 'applied', 'backed-up', hardLinks ? 'linked' : 'claimed', 'deleted', 'folder', 'journal', 'placed', 'temp-created', 'temp-written'].sort());
    t.diagnostic(`${steps.length} steps: ${steps.join(', ')}`);

    await Promise.all(steps.map(async (name, i) => {
      const run = await setUp(t, EDITS);
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { keep } from ${url};
        if (${!hardLinks}) fs.promises.link = async () => { throw Object.assign(new Error('no links'), { code: 'ENOTSUP', syscall: 'link' }); };
        syncBuiltinESMExports();
        let n = 0;
        await keep({ ...JSON.parse(fs.readFileSync(0)), onStep(name) { if (n++ === ${i} && name === '${name}') process.kill(process.pid, 'SIGKILL'); } });`], { stdio: ['pipe', 'inherit', 'inherit'] });
      child.stdin.end(JSON.stringify(run.request));
      const signal = await new Promise((resolve) => child.once('exit', (_, by) => resolve(by)));
      assert.equal(signal, 'SIGKILL', `${name} must really be cut off`);
      if (i < steps.length - 2) assert.notDeepEqual(tree(run.project), wanted, `after ${i} ${name} something must be left to do`);
      // Half through the two ways to go on: Finish, and asking for the same Keep again.
      const result = i % 2 ? await finishKeep({ paths: run.paths }) : await run.keep();
      assert.deepEqual(result, expected, `${i} ${name}`);
      assert.deepEqual(tree(run.project), wanted, `${i} ${name}`);
      for (const [file, content] of [['a.txt', 'a'], ['b.txt', 'b'], ['dir/c.txt', 'c']]) {
        assert.equal(fs.readFileSync(path.join(run.paths.backup, String(run.number(file)), path.basename(file)), 'utf8'), content, `backup after ${i} ${name}`);
      }
    }));
  });

  test('finishing leaves alone what the user changed since the crash', posix, async (t) => {
    const run = await setUp(t, EDITS);
    const stop = new Error('stop');
    await assert.rejects(run.keep({ onStep: (name) => { if (name === 'journal') throw stop; } }), stop);
    write(run.project, { 'a.txt': 'mine', 'new/deep/d.txt': 'mine too' });
    const result = await finishKeep({ paths: run.paths });
    assert.deepEqual(result.written, ['b.txt', 'dir/c.txt']);
    assert.deepEqual(result.conflicts.map((conflict) => conflict.path), ['a.txt', 'new/deep/d.txt']);
    assert.equal(tree(run.project)['a.txt'], `${FILE} mine`);
    assert.equal(tree(run.project)['new/deep/d.txt'], `${FILE} mine too`);
  });

  test('a file that changes while Keep is writing is left alone', posix, async (t) => {
    for (const [moment, name, change] of [
      ['backed-up', 'a.txt', (p) => fs.appendFileSync(path.join(p, 'a.txt'), 'x')],
      ['backed-up', 'b.txt', (p) => fs.writeFileSync(path.join(p, 'b.txt'), 'z')], // was to be deleted
      ['temp-written', 'a.txt', (p) => fs.writeFileSync(path.join(p, 'a.txt'), 'z')], // the same size
      ['temp-written', 'new/deep/d.txt', (p) => fs.writeFileSync(path.join(p, 'new/deep/d.txt'), 'mine')],
      ['temp-written', 'dir/c.txt', (p) => { fs.renameSync(path.join(p, 'dir'), path.join(p, 'dir2')); fs.symlinkSync('dir2', path.join(p, 'dir')); }],
    ]) {
      const run = await setUp(t, EDITS);
      let mine;
      const result = await run.keep({ numbers: [run.number(name)], onStep(step) { if (step === moment && !mine) { change(run.project); mine = fs.readFileSync(path.join(run.project, name)); } } });
      assert.deepEqual([result.written, result.conflicts.map((conflict) => conflict.path)], [[], [name]], `${moment} ${name}`);
      assert.deepEqual(fs.readFileSync(path.join(run.project, name)), mine);
    }
  });

  /** Keeps `names`, and stops after the step `when` as a crash would. */
  async function interrupt(run, when, names, more) {
    const stop = new Error('stop');
    await assert.rejects(run.keep({ ...(names && { numbers: names.map(run.number) }), ...more, onStep: (name) => { if (name === when) throw stop; } }), stop);
  }

  test('a Finish that changes nothing forgets the Keep, and another choice can be kept', posix, async (t) => {
    for (const when of ['journal', 'backed-up', 'temp-written']) {
      const run = await setUp(t, EDITS);
      await interrupt(run, when, ['a.txt']);
      write(run.project, { 'a.txt': 'mine' });
      const result = await finishKeep({ paths: run.paths });
      assert.deepEqual([result.written, result.conflicts.map((conflict) => conflict.path)], [[], ['a.txt']], when);
      assert.deepEqual(fs.readdirSync(run.project).sort(), ['a.txt', 'b.txt', 'dir', 'untouched'], 'no temporary file is left');
      assert.equal(fs.existsSync(run.paths.journal), false, when);
      assert.deepEqual(await run.keep({ numbers: [run.number('b.txt')] }), { written: ['b.txt'], conflicts: [] });
      assert.equal(tree(run.project)['a.txt'], `${FILE} mine`);
    }
  });

  test('a Finish that changes nothing deletes the originals it saved, also when it is cut off there', posix, async (t) => {
    const run = await setUp(t, EDITS);
    await interrupt(run, 'backed-up', ['a.txt']);
    assert.equal(fs.readFileSync(path.join(run.paths.backup, String(run.number('a.txt')), 'a.txt'), 'utf8'), 'a');
    write(run.project, { 'a.txt': 'mine' });
    const stop = new Error('stop');
    await assert.rejects(finishKeep({ paths: run.paths, onStep: (name) => { if (name === 'emptied') throw stop; } }), stop);
    assert.deepEqual([fs.existsSync(run.paths.journal), fs.readdirSync(run.paths.backup)], [true, []], 'the journal goes last');
    assert.deepEqual((await finishKeep({ paths: run.paths })).conflicts.map((conflict) => conflict.path), ['a.txt']);
    assert.deepEqual([fs.existsSync(run.paths.journal), fs.readdirSync(run.paths.backup)], [false, []]);
    assert.equal(tree(run.project)['a.txt'], `${FILE} mine`);
    // Without the folder there is nothing to delete, and Finish still ends.
    await interrupt(run, 'journal', ['b.txt']);
    write(run.project, { 'b.txt': 'mine' });
    fs.rmdirSync(run.paths.backup);
    await finishKeep({ paths: run.paths });
    assert.equal(fs.existsSync(run.paths.journal), false);
  });

  test('a Finish that finds its own change edited does not count as one that changed nothing', posix, async (t) => {
    // `written` is empty here too, but the only copy of the original is in `backup`.
    for (const [when, name] of [['placed', 'a.txt'], ['deleted', 'b.txt'], ['announced', 'a.txt']]) {
      const run = await setUp(t, EDITS);
      await interrupt(run, when, [name]);
      write(run.project, { [name]: 'mine' });
      const result = await finishKeep({ paths: run.paths });
      assert.deepEqual([result.written, result.conflicts.map((conflict) => conflict.path)], [[], [name]], when);
      assert.equal(JSON.parse(fs.readFileSync(run.paths.journal, 'utf8')).state, 'done', when);
      assert.equal(fs.readFileSync(path.join(run.paths.backup, String(run.number(name)), name), 'utf8'), name[0], 'the original is kept');
    }
    // A journal of an older version does not say whether anything was changed.
    const old = await setUp(t, EDITS);
    await interrupt(old, 'journal', ['a.txt']);
    const { untouched, ...journal } = JSON.parse(fs.readFileSync(old.paths.journal, 'utf8'));
    assert.equal(untouched, true);
    fs.writeFileSync(old.paths.journal, JSON.stringify(journal));
    write(old.project, { 'a.txt': 'mine' });
    await finishKeep({ paths: old.paths });
    assert.equal(fs.existsSync(old.paths.journal), true);
  });

  test('a Keep whose folder is gone can be ended: what was not finished is listed, and the originals stay', posix, async (t) => {
    const run = await setUp(t, EDITS);
    let placed = 0;
    const stop = new Error('stop');
    // The order is: delete b.txt, replace a.txt, then dir/c.txt, which is cut off after its backup.
    await assert.rejects(run.keep({ onStep: (name) => { if (name === 'placed') placed += 1; if (name === 'backed-up' && placed === 1) throw stop; } }), stop);
    await assert.rejects(endKeep({ paths: run.paths }), { code: 'busy' }, 'never while the folder is there');
    assert.equal(JSON.parse(fs.readFileSync(run.paths.journal, 'utf8')).state, 'working');
    fs.renameSync(run.project, `${run.project}-away`);
    const away = tree(`${run.project}-away`);
    await assert.rejects(finishKeep({ paths: run.paths }), { code: 'failed', message: /no longer there\. Put it back/ });
    const result = await endKeep({ paths: run.paths });
    assert.deepEqual(result.written, ['a.txt', 'b.txt']);
    assert.deepEqual(result.conflicts.map(({ path: name, reason }) => [name, /backup folder/.test(reason) ? 'maybe' : reason]), [['dir/c.txt', 'maybe'], ['new/deep/d.txt', 'It was not written, as far as the app knows.']]);
    assert.deepEqual(await endKeep({ paths: run.paths }), result, 'safe to repeat');
    assert.deepEqual(await finishKeep({ paths: run.paths }), result);
    assert.equal(fs.existsSync(run.project), false, 'nothing is created');
    assert.deepEqual(tree(`${run.project}-away`), away);
    for (const [name, text] of [['a.txt', 'a'], ['b.txt', 'b']]) assert.equal(fs.readFileSync(path.join(run.paths.backup, String(run.number(name)), name), 'utf8'), text);
    await removeRun(run.paths); // possible now
    const none = await setUp(t, EDITS);
    await assert.rejects(endKeep({ paths: none.paths }), { code: 'not-found' });
  });

  test('only a folder that does not exist, and that Finish cannot create, counts as gone', notRoot, async (t) => {
    const base = tempFolder(t);
    const at = (name) => path.join(base, name);
    write(base, { file: '', 'folder/x': '', 'closed/inner/x': '' });
    fs.symlinkSync(at('nowhere'), at('dead'));
    fs.symlinkSync(at('folder'), at('link'));
    const gone = (name, isNew = false) => isDestinationGone({ destination: at(name), isNew });
    assert.deepEqual(['folder', 'file', 'dead', 'link', 'none', 'none/deeper', 'file/deeper'].map((name) => gone(name)), [false, false, false, false, true, true, true]);
    assert.deepEqual([gone('none', true), gone('none/deeper', true), gone('link/new', true)], [false, true, true], 'a new folder for a GitHub project');
    fs.chmodSync(at('closed'), 0);
    const hidden = gone('closed/inner');
    fs.chmodSync(at('closed'), 0o700);
    assert.equal(hidden, false, 'a question that failed is not an answer');
  });

  test('a new folder whose place is gone cannot be finished, and is not created elsewhere', posix, async (t) => {
    const run = await setUp(t, { github: true, files: { x: '1' } });
    const parent = path.join(run.base, 'parent');
    fs.mkdirSync(parent);
    const destination = path.join(parent, 'kept');
    await interrupt(run, 'journal', undefined, { destination });
    fs.rmdirSync(parent);
    await assert.rejects(finishKeep({ paths: run.paths }), { code: 'failed', message: /no longer there/ });
    fs.symlinkSync(run.project, parent);
    await assert.rejects(finishKeep({ paths: run.paths }), { code: 'failed', message: /no longer there/ });
    assert.deepEqual(fs.readdirSync(run.project), [], 'nothing is made through a link');
    fs.unlinkSync(parent);
    assert.deepEqual((await endKeep({ paths: run.paths })).conflicts, [{ path: 'x', reason: 'It was not written.' }]);
  });

  test('a destination that became a link is not written to, and works again when it is back', posix, async (t) => {
    for (const level of ['destination', 'parent']) {
      const run = await setUp(t, { github: true, files: { x: '1' } });
      const parent = path.join(run.base, 'parent');
      const destination = path.join(parent, 'kept');
      fs.mkdirSync(destination, { recursive: true });
      const stop = new Error('stop');
      await assert.rejects(run.keep({ destination, onStep: (name) => { if (name === 'journal') throw stop; } }), stop);
      const place = level === 'parent' ? parent : destination;
      fs.renameSync(place, path.join(run.base, 'moved'));
      fs.symlinkSync(path.join(run.base, 'moved'), place);
      await assert.rejects(finishKeep({ paths: run.paths }), { code: 'failed', message: /no longer there/ }, level);
      assert.deepEqual(fs.readdirSync(destination), []);
      fs.unlinkSync(place);
      fs.renameSync(path.join(run.base, 'moved'), place);
      assert.deepEqual(await finishKeep({ paths: run.paths }), { written: ['x'], conflicts: [] });
    }
  });

  test('a run with an unfinished Keep cannot be deleted', posix, async (t) => {
    const run = await setUp(t, { files: { 'old.txt': 'my only copy' }, changes: { 'old.txt': null } });
    const stop = new Error('stop');
    await assert.rejects(run.keep({ onStep: (name) => { if (name === 'deleted') throw stop; } }), stop);
    assert.deepEqual(fs.readdirSync(run.project), []);
    await assert.rejects(removeRun(run.paths), { code: 'busy' });
    assert.equal(fs.readFileSync(path.join(run.paths.backup, '1/old.txt'), 'utf8'), 'my only copy');
    assert.ok(fs.existsSync(run.paths.sealed));
    await finishKeep({ paths: run.paths });
    await removeRun(run.paths);
    assert.equal(fs.existsSync(run.paths.run), false);
  });

  test('replaying a finished Keep changes nothing', posix, async (t) => {
    const run = await setUp(t, EDITS);
    const first = await run.keep();
    write(run.project, { 'a.txt': 'edited afterwards' });
    const now = tree(run.project);
    assert.deepEqual(await run.keep(), first);
    assert.deepEqual(await finishKeep({ paths: run.paths }), first);
    assert.deepEqual(tree(run.project), now);
    await assert.rejects(run.keep({ numbers: [1] }), { code: 'busy' });
    await assert.rejects(run.keep({ destination: run.base }), { code: 'busy' });
    const never = await setUp(t, EDITS);
    await assert.rejects(finishKeep({ paths: never.paths }), { code: 'not-found' });
  });

  test('a GitHub project goes into a new or an empty folder only', posix, async (t) => {
    const make = () => setUp(t, { github: true, files: { a: '1', 'b/c': '2', '.env': 'x' }, changes: { a: '3' } });
    const fresh = await make();
    assert.deepEqual(await fresh.keep(), { written: ['.env', 'a', 'b/c'], conflicts: [] });
    assert.deepEqual(tree(path.join(fresh.base, 'kept')), { '.env': `${FILE} x`, a: `${FILE} 3`, b: NEW_FOLDER, 'b/c': `${FILE} 2` });
    const empty = await make();
    fs.mkdirSync(path.join(empty.base, 'kept'));
    assert.equal((await empty.keep()).written.length, 3);
    const refused = await make();
    write(refused.base, { 'full/x': '', file: '' });
    fs.symlinkSync('nowhere', path.join(refused.base, 'dead'));
    for (const name of ['full', 'file', 'dead', 'missing/deeper', '.sandboxing', '.sandboxing/new', '.']) {
      await assert.rejects(refused.keep({ destination: path.join(refused.base, name) }), { code: 'bad-request', field: 'destination' }, name);
    }
    for (const destination of [undefined, '', 'relative']) await assert.rejects(refused.keep({ destination }), { code: 'bad-request', field: 'destination' });
    assert.deepEqual(fs.readdirSync(refused.base).sort(), ['.sandboxing', 'dead', 'file', 'full', 'project']);
  });
});

// One after another, because macOS gets very slow when several disk images are used at once.
/** Makes hard links fail for one run, as on exFAT. `before` runs at the last moment before that. */
function patchLink(t, run, before = () => {}) {
  patch(t, 'link', (real) => async (from, to) => {
    if (!to.startsWith(run.project)) return real(from, to);
    before(to);
    throw Object.assign(new Error('no links'), { code: 'ENOTSUP', syscall: 'link' });
  });
}

describe('keep, on other disks', () => {
  test('a new folder with an accented name works on a disk that stores it differently', mac, async (t) => {
    const { mount, detach } = attachDisk(t, '20m', 'HFS+');
    try {
      const destination = path.join(mount, 'caf\u00E9'); // the disk returns e and an accent
      const run = await setUp(t, { github: true, files: { a: '1', 'b/c': '2' } });
      const expected = { written: ['a', 'b/c'], conflicts: [] };
      assert.deepEqual(await run.keep({ destination }), expected);
      assert.deepEqual(await run.keep({ destination }), expected);
      const cut = await setUp(t, { github: true, files: { a: '1' } });
      const stop = new Error('stop');
      const other = path.join(mount, 'na\u00EFve');
      await assert.rejects(cut.keep({ destination: other, onStep: (name) => { if (name === 'temp-created') throw stop; } }), stop);
      assert.deepEqual(await finishKeep({ paths: cut.paths }), { written: ['a'], conflicts: [] });
      assert.notEqual(fs.readdirSync(mount).find((name) => name.startsWith('caf')), 'caf\u00E9', 'the disk must store another form for this test to mean anything');
    } finally {
      detach();
    }
  });

  test('names that differ only by case collide only on a disk that ignores case', mac, async (t) => {
    const { folder, mount, detach } = attachDisk(t, '40m', 'Case-sensitive APFS');
    try {
      const run = await setUp(t, { github: true, base: mount, minFreeMb: 0, files: { 'Read.me': '1', 'READ.ME': '2', 'lib/a': '3', 'LIB/b': '4' } });
      const elsewhere = path.join(folder, 'kept');
      const result = await run.keep({ destination: elsewhere });
      assert.deepEqual(result.written, []);
      assert.deepEqual(result.conflicts.map((conflict) => conflict.path), ['Read.me', 'lib/a']);
      assert.equal(fs.existsSync(elsewhere), false);
      assert.equal((await run.keep()).written.length, 4);
      assert.equal(fs.readFileSync(path.join(mount, 'kept/READ.ME'), 'utf8'), '2');
    } finally {
      detach();
    }
  });

  test('a full disk stops Keep cleanly, and it can be finished later', mac, async (t) => {
    const { mount, detach } = attachDisk(t, '20m', 'HFS+');
    try {
      const run = await setUp(t, { github: true, files: { a: 'small', b: randomBytes(6e6) } });
      const filler = path.join(mount, 'filler');
      try { for (;;) fs.appendFileSync(filler, Buffer.alloc(1 << 18)); } catch (error) { assert.equal(error.code, 'ENOSPC'); }
      fs.truncateSync(filler, fs.statSync(filler).size - 2e6);
      const destination = path.join(mount, 'kept');
      await assert.rejects(run.keep({ destination }), { code: 'failed', message: /disk is full/ });
      assert.deepEqual(fs.readdirSync(destination), ['a'], 'no half file is left');
      fs.rmSync(filler);
      assert.deepEqual(await finishKeep({ paths: run.paths }), { written: ['a', 'b'], conflicts: [] });
      assert.equal(fs.statSync(path.join(destination, 'b')).size, 6e6);
    } finally {
      detach();
    }
  });

  test('a new file that was cut off is recognised after its disk was disconnected', mac, async (t) => {
    for (const format of ['ExFAT', 'MS-DOS']) {
      const { mount, detach, reattach } = attachDisk(t, '40m', format);
      try {
        const run = await setUp(t, { github: true, files: { a: '1', b: '2' } });
        const destination = path.join(mount, 'kept');
        const stop = new Error('stop');
        await assert.rejects(run.keep({ destination, onStep: (name) => { if (name === 'claimed') throw stop; } }), stop);
        const number = () => fs.statSync(path.join(destination, 'a'), { bigint: true }).ino;
        const before = number();
        reattach();
        t.diagnostic(`${format}: file number ${before} became ${number()}`);
        assert.deepEqual(await finishKeep({ paths: run.paths }), { written: ['a', 'b'], conflicts: [] }, format);
        assert.equal(fs.readFileSync(path.join(destination, 'a'), 'utf8'), '1');
      } finally {
        detach();
      }
    }
  });

  test('works on a disk without hard links', mac, async (t) => {
    const { mount, detach } = attachDisk(t, '20m', 'ExFAT');
    try {
      const run = await setUp(t, { github: true, files: { a: '1', 'b/c': '2', empty: '' } });
      const destination = path.join(mount, 'kept');
      const steps = [];
      assert.deepEqual(await run.keep({ destination, onStep: (name) => steps.push(name) }), { written: ['a', 'b/c', 'empty'], conflicts: [] });
      assert.ok(steps.includes('claimed'), 'the disk must have no hard links for this test to mean anything');
      assert.equal(fs.readFileSync(path.join(destination, 'b/c'), 'utf8'), '2');
      // Cut off after the claim: our own empty file is recognised, one made by the user is not.
      for (const own of [true, false]) {
        const cut = await setUp(t, { github: true, files: { a: '1' } });
        const place = path.join(mount, `cut-${own}`);
        const stop = new Error('stop');
        await assert.rejects(cut.keep({ destination: place, onStep: (name) => { if (name === 'claimed') throw stop; } }), stop);
        if (!own) { fs.rmSync(path.join(place, 'a')); execFileSync('/bin/sleep', ['0.05']); fs.writeFileSync(path.join(place, 'a'), ''); }
        assert.deepEqual((await finishKeep({ paths: cut.paths })).written, own ? ['a'] : []);
        assert.equal(fs.readFileSync(path.join(place, 'a'), 'utf8'), own ? '1' : '');
      }
    } finally {
      detach();
    }
  });
});

describe('keep, when something changes in between', () => {
  test('an empty file of the user is never taken for our own', posix, async (t) => {
    const run = await setUp(t, { changes: { 'new.txt': 'reviewed' } });
    const target = path.join(run.project, 'new.txt');
    patchLink(t, run);
    const stop = new Error('stop');
    await assert.rejects(run.keep({ onStep: (name) => { if (name === 'claimed') throw stop; } }), stop);
    assert.equal(fs.statSync(target).size, 0);
    fs.rmSync(target);
    execFileSync('/bin/sleep', ['0.05']); // longer than the clock step of any file system here
    fs.writeFileSync(target, ''); // the user's own, at the same path and just as empty
    const mine = fs.statSync(target).ino;
    const result = await finishKeep({ paths: run.paths });
    assert.deepEqual([result.written, result.conflicts.map((conflict) => conflict.path)], [[], ['new.txt']]);
    assert.deepEqual([fs.statSync(target).size, fs.statSync(target).ino], [0, mine]);
  });

  test('an empty file whose record is damaged is left alone, and Finish still ends', posix, async (t) => {
    const run = await setUp(t, { changes: { 'new.txt': 'reviewed' } });
    patchLink(t, run);
    const stop = new Error('stop');
    await assert.rejects(run.keep({ onStep: (name) => { if (name === 'claimed') throw stop; } }), stop);
    fs.writeFileSync(path.join(run.paths.run, 'claim.json'), '{"claim":');
    const result = await finishKeep({ paths: run.paths });
    assert.deepEqual([result.written, result.conflicts.map((conflict) => conflict.path)], [[], ['new.txt']]);
    assert.equal(fs.statSync(path.join(run.project, 'new.txt')).size, 0);
  });

  test('a file that appears at the last moment is never overwritten, without hard links', posix, async (t) => {
    const run = await setUp(t, { changes: { 'new.txt': 'reviewed' } });
    patchLink(t, run, (to) => fs.writeFileSync(to, 'mine'));
    const result = await run.keep();
    assert.deepEqual([result.written, result.conflicts.map((conflict) => conflict.path)], [[], ['new.txt']]);
    assert.equal(fs.readFileSync(path.join(run.project, 'new.txt'), 'utf8'), 'mine');
  });

  test('a claimed file that the user fills is left alone', posix, async (t) => {
    const run = await setUp(t, { changes: { 'new.txt': 'reviewed' } });
    patchLink(t, run);
    const result = await run.keep({ onStep: (name) => { if (name === 'claimed') fs.writeFileSync(path.join(run.project, 'new.txt'), 'mine'); } });
    assert.deepEqual(result.written, []);
    assert.equal(fs.readFileSync(path.join(run.project, 'new.txt'), 'utf8'), 'mine');
  });
});
