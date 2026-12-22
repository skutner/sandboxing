// The app's private folder: who can open it, what a run gets, and what may be deleted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { runPaths } from '../../src/contracts.mjs';
import { checkIdentities, createRunFolders, installTools, lockBox, openStateRoot, removeRun, unlockBox } from '../../src/workspace/state-root.mjs';

const posix = { skip: process.platform === 'win32' && 'needs POSIX files', timeout: 60000 };
const mac = { skip: process.platform !== 'darwin' && 'needs macOS flags and access rules', timeout: 60000 };
const notRoot = { ...posix, skip: posix.skip || (process.getuid?.() === 0 && 'root ignores permissions') };
const ID = '0123456789abcdef';

function tempFolder(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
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
    await removeRun(paths);
    assert.equal(fs.existsSync(paths.run), false);
    assert.deepEqual([mode(path.join(base, 'mine')), mode(path.join(base, 'mine/file'))], [0o500, 0o400], 'nothing outside was touched');
    fs.chmodSync(path.join(base, 'mine'), 0o700);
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
    execFileSync('/usr/bin/chflags', ['uchg', path.join(paths.work, 'flag/f'), path.join(paths.work, 'flag'), path.join(paths.work, 'flags/inner'), path.join(paths.work, 'both')]);
    await removeRun(paths);
    assert.equal(fs.existsSync(paths.run), false);
    fs.chmodSync(path.join(base, 'mine'), 0o700);
  });

  /** Things that resist deletion, and links to things that must survive it. */
  function plant(base, work) {
    fs.mkdirSync(path.join(base, 'mine'));
    fs.writeFileSync(path.join(base, 'mine/file'), 'x');
    fs.chmodSync(path.join(base, 'mine/file'), 0o400);
    fs.chmodSync(path.join(base, 'mine'), 0o500);
    fs.symlinkSync(path.join(base, 'mine'), path.join(work, 'out'));
    fs.symlinkSync(path.join(base, 'mine/file'), path.join(work, 'out-file'));
    fs.mkdirSync(path.join(work, 'closed/deeper'), { recursive: true });
    fs.writeFileSync(path.join(work, 'closed/deeper/f'), 'x');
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
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')), ['1.0.0']);
    assert.ok(fs.existsSync(path.join(base, 'app/koffi/index.js')), 'the app itself was not touched');
    for (const version of ['', '..', '.', 'a/b', '../x']) await assert.rejects(installTools(root, version, files), { code: 'failed' });
  });
});
