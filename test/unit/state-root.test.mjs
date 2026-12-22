// The app's private folder: who can open it, what a run gets, and what may be deleted.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { runPaths } from '../../src/contracts.mjs';
import { checkIdentities, createRunFolders, deleteBelow, installTools, lockBox, openStateRoot, removeCopies, removeRun, unlockBox } from '../../src/workspace/state-root.mjs';

const posix = { skip: process.platform === 'win32' && 'needs POSIX files', timeout: 60000 };
const mac = { skip: process.platform !== 'darwin' && 'needs macOS flags and access rules', timeout: 60000 };
const notRoot = { ...posix, skip: posix.skip || (process.getuid?.() === 0 && 'root ignores permissions') };
const ID = '0123456789abcdef';

function tempFolder(t) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

const mode = (file) => fs.statSync(file).mode & 0o777;

describe('state root', { concurrency: true }, () => {
  test('is created private, and opens again', posix, async (t) => {
    const base = tempFolder(t);
    const { root } = await openStateRoot({ base });
    assert.equal(root, path.join(base, '.sandboxing'));
    for (const folder of [root, path.join(root, 'runs'), path.join(root, 'tools')]) assert.equal(mode(folder), 0o700);
    assert.deepEqual(await openStateRoot({ base }), { root });
  });

  test('is refused when others can open it or it is not a real folder', posix, async (t) => {
    for (const prepare of [
      (root) => { fs.mkdirSync(root); fs.chmodSync(root, 0o755); },
      (root) => { fs.mkdirSync(root); fs.chmodSync(root, 0o710); },
      (root) => { fs.mkdirSync(`${root}-real`, { mode: 0o700 }); fs.symlinkSync(`${root}-real`, root); },
      (root) => { fs.writeFileSync(root, '', { mode: 0o600 }); },
      (root) => { fs.mkdirSync(root, { mode: 0o700 }); fs.mkdirSync(`${root}-real`, { mode: 0o700 }); fs.symlinkSync(`${root}-real`, path.join(root, 'runs')); },
    ]) {
      const base = tempFolder(t);
      prepare(path.join(base, '.sandboxing'));
      await assert.rejects(openStateRoot({ base }), { code: 'unavailable' });
    }
    const spaced = path.join(tempFolder(t), 'my home');
    fs.mkdirSync(spaced);
    await assert.rejects(openStateRoot({ base: spaced }), /contains a space/);
    assert.deepEqual(fs.readdirSync(spaced), []);
  });

  test('a run gets private, empty folders, and an id is never used twice', posix, async (t) => {
    const { root } = await openStateRoot({ base: tempFolder(t) });
    const { paths, identities } = await createRunFolders(root, ID);
    for (const name of ['run', 'input', 'blobs', 'backup', 'box', 'work', 'home', 'tmp']) assert.equal(mode(paths[name]), 0o700, name);
    assert.equal(fs.existsSync(paths.sealed), false);
    assert.deepEqual(JSON.parse(JSON.stringify(identities)), identities);
    await checkIdentities(paths, JSON.parse(JSON.stringify(identities)));
    await assert.rejects(createRunFolders(root, ID), { code: 'EEXIST' });
    for (const bad of ['../x', '', 'ABCDEF0123456789', `${ID}/`]) await assert.rejects(createRunFolders(root, bad), { code: 'not-found' });
  });

  test('a locked box cannot have its folders replaced', notRoot, async (t) => {
    const { root } = await openStateRoot({ base: tempFolder(t) });
    const { paths, identities } = await createRunFolders(root, ID);
    await lockBox(paths);
    assert.equal(mode(paths.box), 0o500);
    assert.throws(() => fs.renameSync(paths.work, `${paths.work}2`), { code: 'EACCES' });
    assert.throws(() => fs.rmdirSync(paths.work), { code: 'EACCES' });
    assert.throws(() => fs.symlinkSync('/', path.join(paths.box, 'new')), { code: 'EACCES' });
    fs.writeFileSync(path.join(paths.work, 'ok'), 'the folders themselves stay writable');
    await checkIdentities(paths, identities);
    await unlockBox(paths);
    fs.renameSync(paths.work, `${paths.work}2`);
  });

  test('a replaced folder is noticed', posix, async (t) => {
    const { root } = await openStateRoot({ base: tempFolder(t) });
    let id = 0;
    for (const name of ['work', 'home', 'tmp', 'box']) {
      for (const swap of [(at) => fs.mkdirSync(at), (at) => fs.symlinkSync(`${at}2`, at), (at) => fs.symlinkSync(os.tmpdir(), at), (at) => fs.writeFileSync(at, ''), () => {}]) {
        const { paths, identities } = await createRunFolders(root, String(++id).padStart(16, '0'));
        fs.renameSync(paths[name], `${paths[name]}2`);
        swap(paths[name]);
        await assert.rejects(checkIdentities(paths, identities), { code: 'failed' }, `${name} ${swap}`);
      }
    }
    const { paths } = await createRunFolders(root, ID);
    await assert.rejects(checkIdentities(paths, {}), { code: 'failed' });
    await assert.rejects(checkIdentities(paths, undefined), { code: 'failed' });
  });
});

describe('removing a run', { concurrency: true }, () => {
  test('deletes exactly that run, and can be repeated', posix, async (t) => {
    const base = tempFolder(t);
    const { root } = await openStateRoot({ base });
    const { paths } = await createRunFolders(root, ID);
    const other = await createRunFolders(root, 'f'.repeat(16));
    fs.writeFileSync(paths.record, '{}');
    fs.writeFileSync(path.join(base, 'outside'), 'x');
    fs.symlinkSync(base, path.join(paths.work, 'link'));
    fs.symlinkSync(path.join(base, 'outside'), path.join(paths.work, 'link2'));
    await lockBox(paths);
    await removeRun(paths);
    assert.equal(fs.existsSync(paths.run), false);
    await removeRun(paths);
    assert.ok(fs.existsSync(other.paths.work) && fs.existsSync(path.join(base, 'outside')));
  });

  test('refuses everything that is not a run inside a state root', posix, async (t) => {
    const base = tempFolder(t);
    const { root } = await openStateRoot({ base });
    const { paths } = await createRunFolders(root, ID);
    // A folder that has the right shape but is not in a state root.
    const fake = path.join(base, 'project');
    fs.mkdirSync(path.join(fake, 'runs', ID), { recursive: true, mode: 0o700 });
    fs.symlinkSync(base, path.join(base, 'around'));
    // A state root that others can open is not trusted either.
    const open = path.join(base, 'open', '.sandboxing');
    fs.mkdirSync(path.join(open, 'runs', ID), { recursive: true, mode: 0o700 });
    fs.chmodSync(open, 0o755);
    // A state root whose `runs` is a link.
    const hollow = path.join(base, 'hollow', '.sandboxing');
    fs.mkdirSync(hollow, { recursive: true, mode: 0o700 });
    fs.symlinkSync(path.join(fake, 'runs'), path.join(hollow, 'runs'));
    // A state root and a run reached through a link.
    fs.mkdirSync(path.join(base, 'linked'));
    fs.symlinkSync(root, path.join(base, 'linked', '.sandboxing'));
    const victim = path.join(base, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, 'file'), 'x');
    const linkId = 'a'.repeat(16);
    fs.symlinkSync(victim, path.join(root, 'runs', linkId));
    for (const bad of [
      undefined, null, {}, { root }, { root, run: '' }, { root, run: root }, { root, run: path.join(root, 'runs') }, { root, run: base },
      { root, run: path.join(root, 'tools') }, { root, run: `${paths.run}/` }, { root, run: `${paths.run}/box` }, { root, run: path.join(base, ID) },
      { root: '', run: paths.run }, { root: '/', run: `/runs/${ID}` }, { root: base, run: paths.run }, { root: `${root}/`, run: paths.run }, { root: '.sandboxing', run: `.sandboxing/runs/${ID}` },
      runPaths(fake, ID), runPaths(path.join(base, 'linked', '.sandboxing'), ID), runPaths(path.join(base, 'around', '.sandboxing'), ID), runPaths(root, linkId), runPaths(open, ID), runPaths(hollow, ID),
    ]) await assert.rejects(removeRun(bad), (error) => ['failed', 'unavailable'].includes(error.code), JSON.stringify(bad?.run));
    assert.ok(fs.existsSync(path.join(open, 'runs', ID)) && fs.existsSync(paths.work) && fs.existsSync(path.join(fake, 'runs', ID)) && fs.existsSync(path.join(victim, 'file')));
    await removeRun(paths);
  });

  test('deletes folders without permissions and paths too long for Node', notRoot, async (t) => {
    const base = tempFolder(t);
    const { paths } = await createRunFolders((await openStateRoot({ base })).root, ID);
    plant(base, paths.work);
    let nested = paths.home;
    const levels = [];
    for (let i = 0; i < 60; i += 1) { nested = path.join(nested, 'd'); fs.mkdirSync(nested); levels.push(nested); }
    for (const level of levels.reverse()) fs.chmodSync(level, 0);
    await removeRun(paths);
    assert.equal(fs.existsSync(paths.run), false);
    checkMine(base);
  });

  test('never deletes through a folder that is swapped at the worst moment', posix, async (t) => {
    // The same function that removeRun starts, with a swap put exactly between two of its steps.
    const attempt = (folder, before) => {
      const { status, stderr } = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `const fs = require('node:fs'); ${before}; (${deleteBelow})()`, '--', 'top'], { cwd: folder, encoding: 'utf8' });
      return { status, stderr };
    };
    const make = () => {
      const base = tempFolder(t);
      for (const name of ['top/dir/inner', 'mine/inner']) fs.mkdirSync(path.join(base, name), { recursive: true });
      for (const name of ['top/dir/x', 'top/dir/inner/x', 'mine/x', 'mine/inner/x', 'x']) fs.writeFileSync(path.join(base, name), '');
      return base;
    };
    // After it looked at `dir`, and before it steps in, a link to `mine` takes its place.
    const down = make();
    const swap = `const real = fs.lstatSync; fs.lstatSync = (name, ...rest) => { const stat = real(name, ...rest); if (String(name) === 'dir') { fs.lstatSync = real; fs.renameSync('dir', '../away'); fs.symlinkSync('../mine', 'dir'); } return stat; }`;
    const first = attempt(down, swap);
    assert.match(first.stderr, /A folder was replaced/);
    assert.deepEqual(fs.readdirSync(path.join(down, 'mine')).sort(), ['inner', 'x']);
    assert.equal(attempt(down, '').status, 0);
    assert.equal(fs.existsSync(path.join(down, 'top')), false);
    assert.deepEqual(fs.readdirSync(path.join(down, 'mine')).sort(), ['inner', 'x']);
    // While it is inside `inner`, that folder moves, so `..` leads into `mine`.
    const up = make();
    fs.writeFileSync(path.join(up, 'mine/dir'), '');
    const move = `const real = fs.readdirSync; fs.readdirSync = (...args) => { const names = real(...args); if (process.cwd().endsWith('/dir/inner')) { fs.readdirSync = real; fs.renameSync(process.cwd(), '${path.join(up, 'mine/moved')}'); } return names; }`;
    assert.match(attempt(up, move).stderr, /A folder was replaced/);
    assert.deepEqual(fs.readdirSync(path.join(up, 'mine')).sort(), ['dir', 'inner', 'moved', 'x']);
  });

  test('counts what another process deleted in the meantime as done', posix, (t) => {
    const base = tempFolder(t);
    fs.mkdirSync(path.join(base, 'top/dir'), { recursive: true });
    for (const name of ['top/a', 'top/b', 'top/dir/c']) fs.writeFileSync(path.join(base, name), '');
    // Everything is gone right after it was looked at, as when an earlier deletion still runs.
    const gone = `const real = fs.lstatSync; fs.lstatSync = (name, ...rest) => { const stat = real(name, ...rest); if (stat && String(name) !== 'top') require('node:child_process').spawnSync('/bin/rm', ['-r', name]); return stat; }`;
    const { status, stderr } = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `const fs = require('node:fs'); ${gone}; (${deleteBelow})()`, '--', 'top'], { cwd: base, encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    assert.equal(fs.existsSync(path.join(base, 'top')), false);
  });

  test('removes only the copies after a Keep, never the records, the backups or outside files', async (t) => {
    const base = tempFolder(t);
    const { paths } = await createRunFolders((await openStateRoot({ base })).root, ID);
    for (const folder of [paths.sealed, paths.blobs, paths.input, paths.backup]) fs.mkdirSync(folder, { recursive: true });
    for (const file of [paths.record, paths.journal, paths.seal, paths.baseline, path.join(paths.backup, 'original'), path.join(paths.sealed, 'f'), path.join(paths.work, 'f')]) fs.writeFileSync(file, '{}');
    fs.mkdirSync(path.join(base, 'mine'));
    fs.writeFileSync(path.join(base, 'mine/file'), 'x');
    fs.symlinkSync(path.join(base, 'mine'), path.join(paths.sealed, 'out'), process.platform === 'win32' ? 'junction' : 'dir');
    await removeCopies(paths);
    assert.deepEqual(fs.readdirSync(paths.run).sort(), ['backup', 'keep.json', 'run.json', 'seal.json']);
    assert.deepEqual([fs.readdirSync(paths.backup), fs.readdirSync(path.join(base, 'mine'))], [['original'], ['file']]);
    await removeCopies(paths); // safe to repeat
    await assert.rejects(removeCopies({ ...paths, run: path.join(base, 'mine') }), { code: 'failed' });
  });

  test('stops at a disk that is mounted inside a run', posix, (t) => {
    // Only the number of the disk is made up. A real image can stay mounted when tests run together.
    const base = tempFolder(t);
    for (const name of ['top/disk/inner', 'top/other']) fs.mkdirSync(path.join(base, name), { recursive: true });
    fs.writeFileSync(path.join(base, 'top/disk/mine'), 'x');
    const elsewhere = `const real = fs.lstatSync; fs.lstatSync = (name, ...rest) => { const stat = real(name, ...rest); if (String(name) === 'disk') stat.dev += 1n; return stat; }`;
    const { status, stderr } = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `const fs = require('node:fs'); ${elsewhere}; (${deleteBelow})()`, '--', 'top'], { cwd: base, encoding: 'utf8' });
    assert.notEqual(status, 0);
    assert.match(stderr, /Another disk is mounted here/);
    assert.deepEqual(fs.readdirSync(path.join(base, 'top/disk')).sort(), ['inner', 'mine']);
  });

  test('deletes files with macOS flags and access rules', mac, async (t) => {
    const base = tempFolder(t);
    const { paths } = await createRunFolders((await openStateRoot({ base })).root, ID);
    plant(base, paths.work);
    const deny = (folder, what) => execFileSync('/bin/chmod', ['+a', `everyone deny ${what}`, folder]);
    for (const name of ['flag', 'flags/inner', 'rules/a/b', 'both']) fs.mkdirSync(path.join(paths.work, name), { recursive: true });
    for (const name of ['flag/f', 'flags/inner/f', 'rules/a/b/f', 'both/f']) fs.writeFileSync(path.join(paths.work, name), 'x');
    deny(path.join(paths.work, 'both'), 'list,search,delete,delete_child');
    fs.chmodSync(path.join(paths.work, 'both'), 0);
    deny(path.join(paths.work, 'rules/a/b'), 'list,search,delete,delete_child');
    deny(path.join(paths.work, 'rules/a'), 'delete_child,delete,writesecurity');
    deny(path.join(paths.work, 'rules'), 'list,search');
    // Rules that forbid even looking at an entry.
    fs.mkdirSync(path.join(paths.work, 'unseen/folder'), { recursive: true });
    for (const name of ['unseen/a', 'unseen/b', 'unseen/folder/c']) fs.writeFileSync(path.join(paths.work, name), 'x');
    for (const [name, what] of [['a', 'readattr'], ['b', 'readsecurity'], ['folder', 'readattr,readsecurity']]) deny(path.join(paths.work, 'unseen', name), what);
    // A link to an outside file in a folder with a flag, so that the flag is cleared while the link is there.
    fs.mkdirSync(path.join(paths.work, 'flagged'));
    for (const [name, to] of [['out', 'mine'], ['out-file', 'mine/file']]) fs.symlinkSync(path.join(base, to), path.join(paths.work, 'flagged', name));
    execFileSync('/usr/bin/chflags', ['uchg', path.join(paths.work, 'flagged')]);
    // Alone in its folder: clearing the way for one entry already opens the folder for the others.
    fs.mkdirSync(path.join(paths.work, 'flagged-too'));
    fs.symlinkSync(path.join(base, 'mine'), path.join(paths.work, 'flagged-too/out'));
    execFileSync('/usr/bin/chflags', ['uchg', path.join(paths.work, 'flagged-too')]);
    execFileSync('/usr/bin/chflags', ['uchg', path.join(paths.work, 'flag/f'), path.join(paths.work, 'flag'), path.join(paths.work, 'flags/inner'), path.join(paths.work, 'both')]);
    await removeRun(paths);
    assert.equal(fs.existsSync(paths.run), false);
    checkMine(base);
  });

  /** Checks that nothing outside was touched, and makes it possible to delete it. */
  function checkMine(base) {
    const mine = path.join(base, 'mine');
    const file = path.join(mine, 'file');
    assert.deepEqual([mode(mine), mode(file), fs.readFileSync(file, 'utf8')], [0o500, 0o400, 'x']);
    if (process.platform === 'darwin') {
      const listing = execFileSync('/bin/ls', ['-leOd', mine, file], { encoding: 'utf8' });
      assert.equal(listing.match(/deny delete/g)?.length, 2, listing);
      assert.match(listing, /uchg/);
      execFileSync('/usr/bin/chflags', ['nouchg', file]);
      execFileSync('/bin/chmod', ['-N', mine, file]);
    }
    fs.chmodSync(mine, 0o700);
  }

  /** Things that resist deletion, and links to things that must survive it. */
  function plant(base, work) {
    fs.mkdirSync(path.join(base, 'mine'));
    fs.writeFileSync(path.join(base, 'mine/file'), 'x');
    fs.chmodSync(path.join(base, 'mine/file'), 0o400);
    if (process.platform === 'darwin') {
      for (const name of ['mine', 'mine/file']) execFileSync('/bin/chmod', ['+a', 'everyone deny delete', path.join(base, name)]);
      execFileSync('/usr/bin/chflags', ['uchg', path.join(base, 'mine/file')]);
    }
    fs.chmodSync(path.join(base, 'mine'), 0o500);
    fs.symlinkSync(path.join(base, 'mine'), path.join(work, 'out'));
    fs.symlinkSync(path.join(base, 'mine/file'), path.join(work, 'out-file'));
    fs.mkdirSync(path.join(work, 'closed/deeper'), { recursive: true });
    fs.writeFileSync(path.join(work, 'closed/deeper/f'), 'x');
    // Inside locked folders, so that they are still there when the locks are opened.
    fs.symlinkSync(path.join(base, 'mine'), path.join(work, 'closed/deeper/out'));
    fs.symlinkSync(path.join(base, 'mine/file'), path.join(work, 'closed/deeper/out-file'));
    fs.chmodSync(path.join(work, 'closed/deeper'), 0);
    fs.chmodSync(path.join(work, 'closed'), 0);
    execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs'); process.chdir(process.argv[1]);
      for (let i = 0; i < 25; i += 1) { const name = 'd'.repeat(200); fs.mkdirSync(name); process.chdir(name); }
      fs.writeFileSync('deep', 'x');`, work]);
  }
});

describe('tools', { concurrency: true }, () => {
  test('are copied once, and replaced when anything differs', posix, async (t) => {
    const base = tempFolder(t);
    const { root } = await openStateRoot({ base });
    fs.mkdirSync(path.join(base, 'app/koffi/build'), { recursive: true });
    fs.writeFileSync(path.join(base, 'app/probe.mjs'), 'probe');
    fs.writeFileSync(path.join(base, 'app/koffi/index.js'), 'index');
    fs.writeFileSync(path.join(base, 'app/koffi/build/koffi.node'), 'binary');
    const files = { 'probe.mjs': path.join(base, 'app/probe.mjs'), koffi: path.join(base, 'app/koffi') };
    const folder = await installTools(root, '1.0.0', files);
    assert.equal(folder, path.join(root, 'tools/1.0.0'));
    const { ino } = fs.statSync(folder);
    assert.equal(await installTools(root, '1.0.0', files), folder);
    assert.equal(fs.statSync(folder).ino, ino, 'an intact copy is used as it is');
    for (const damage of [
      () => fs.writeFileSync(path.join(folder, 'probe.mjs'), 'evil!'),
      () => fs.writeFileSync(path.join(folder, 'koffi/extra.js'), 'evil'),
      () => fs.rmSync(path.join(folder, 'koffi/index.js')),
      () => { fs.rmSync(path.join(folder, 'probe.mjs')); fs.symlinkSync(files['probe.mjs'], path.join(folder, 'probe.mjs')); },
      () => { fs.rmSync(folder, { recursive: true }); fs.symlinkSync(path.join(base, 'app'), folder); },
      () => fs.writeFileSync(files['probe.mjs'], 'a new version of the app'),
    ]) {
      damage();
      await installTools(root, '1.0.0', files);
      assert.deepEqual(fs.readdirSync(folder).sort(), ['koffi', 'probe.mjs']);
      assert.deepEqual(fs.readdirSync(path.join(folder, 'koffi')).sort(), ['build', 'index.js']);
      assert.ok(fs.lstatSync(path.join(folder, 'probe.mjs')).isFile());
      assert.equal(fs.readFileSync(path.join(folder, 'probe.mjs'), 'utf8'), fs.readFileSync(files['probe.mjs'], 'utf8'));
    }
    fs.mkdirSync(path.join(root, 'tools/new-0123456789abcdef/half'), { recursive: true }); // of a copy that was cut off
    fs.mkdirSync(path.join(root, 'tools/new-mine'));
    fs.writeFileSync(files['probe.mjs'], 'again a new version');
    await installTools(root, '1.0.0', files);
    // A copy that is still being made is not a leftover.
    fs.mkdirSync(path.join(base, 'many'));
    for (let i = 0; i < 400; i += 1) fs.writeFileSync(path.join(base, 'many', `${i}`), 'x');
    const slow = installTools(root, '2.0.0', { many: path.join(base, 'many') });
    while (!fs.readdirSync(path.join(root, 'tools')).some((name) => /^new-[0-9a-f]{16}$/.test(name))) await new Promise(setImmediate);
    await installTools(root, '1.0.0-extract', { 'probe.mjs': files['probe.mjs'] });
    assert.equal(fs.existsSync(path.join(root, 'tools/2.0.0')), false, 'both must overlap for this test to mean anything');
    await slow;
    fs.rmdirSync(path.join(root, 'tools/new-mine'));
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['1.0.0', '1.0.0-extract', '2.0.0']);
    assert.ok(fs.existsSync(path.join(base, 'app/koffi/index.js')), 'the app itself was not touched');
    for (const version of ['', '..', '.', 'a/b', '../x']) await assert.rejects(installTools(root, version, files), { code: 'failed' });
  });
});

describe('removing a run, step by step', () => {
  test('`box` gets a new name first, and run.json goes last', posix, async (t) => {
    const { root } = await openStateRoot({ base: tempFolder(t) });
    const { paths } = await createRunFolders(root, ID);
    fs.writeFileSync(paths.record, '{}');
    fs.writeFileSync(path.join(paths.work, 'x'), '');
    await lockBox(paths);
    const seen = {};
    const real = { readdir: fs.promises.readdir, rm: fs.promises.rm };
    t.after(() => { Object.assign(fs.promises, real); syncBuiltinESMExports(); });
    fs.promises.readdir = async (folder, ...rest) => {
      if (folder === paths.run) seen.listed ??= fs.readdirSync(paths.run).sort();
      return real.readdir(folder, ...rest);
    };
    fs.promises.rm = async (target, ...rest) => {
      if (target === paths.record) seen.beforeRecord = fs.readdirSync(paths.run);
      return real.rm(target, ...rest);
    };
    syncBuiltinESMExports();
    await removeRun(paths);
    assert.deepEqual(seen.listed.map((name) => name.replace(/[0-9a-f]{16}$/, '')), ['backup', 'blobs', 'input', 'removing-', 'run.json']);
    assert.deepEqual(seen.beforeRecord, ['run.json']);
    assert.equal(fs.existsSync(paths.run), false);
  });
});
