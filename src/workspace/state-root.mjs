// The app's private folder, and the folder of each run inside it.
// This is the only workspace module that starts other programs, and only fixed system ones.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { AppError, runPaths } from '../contracts.mjs';
import { big, hashFile, lstatOrNull, readJournal, readJson, walk, writeJson } from './files.mjs';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const WINDOWS_NAME = /^sandboxing-[0-9a-f]{16}$/;
const ROOT_NAME = windows ? WINDOWS_NAME : /^\.sandboxing$/;

const refuse = (message) => new AppError('unavailable', message);

/** Checks that a folder of ours is a real folder that only this user can open. */
async function requirePrivate(folder) {
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory()) throw refuse(`${folder} is not a real folder. Move it away, then start again.`);
  if (windows) return; // the access list of the state root covers everything inside it
  if (stat.uid !== process.getuid()) throw refuse(`${folder} belongs to another user.`);
  if ((stat.mode & 0o077) !== 0) throw refuse(`Other users can open ${folder}. Run: chmod 700 ${folder}`);
}

async function makePrivate(folder) {
  try {
    await fs.mkdir(folder, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await requirePrivate(folder);
}

/**
 * Opens the state root, or creates it.
 * @param {{ base?: string }} [options] `base` stands in for the home folder (Windows: for the
 *   drive and for %LOCALAPPDATA%), so that tests never touch the real one
 * @returns {Promise<{ root: string }>}
 */
export async function openStateRoot({ base } = {}) {
  const root = windows ? await openWindowsRoot(base) : path.join(await fs.realpath(base ?? os.homedir()), '.sandboxing');
  if (/\s/.test(root)) throw refuse('The path of your home folder contains a space, which the sandbox cannot use.');
  await makePrivate(root);
  await makePrivate(path.join(root, 'runs'));
  await makePrivate(path.join(root, 'tools'));
  // Windows can also reach a folder by a short name such as RUNNER~1. removeRun needs the real one.
  return { root: await fs.realpath(root) };
}

// ---------------------------------------------------------------------------
// Windows

async function openWindowsRoot(base) {
  const record = path.join(base ?? process.env.LOCALAPPDATA, 'sandboxing', 'root.json');
  const drive = base ?? path.parse(os.homedir()).root;
  const { stdout } = await run(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const user = /S-1-[\d-]+/.exec(stdout)?.[0];
  if (!user) throw refuse('Windows did not say which user is running this app.');
  const access = await windowsAccess(`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;${user})`);

  const saved = (await readJson(record))?.root;
  if (typeof saved === 'string' && path.dirname(saved) === path.resolve(drive) && WINDOWS_NAME.test(path.basename(saved)) && (await lstatOrNull(saved))) {
    if (!access.isExact(saved)) throw refuse(`Other users may be able to open ${saved}. Remove it, then start again.`);
    return saved;
  }
  const root = path.join(path.resolve(drive), `sandboxing-${randomBytes(8).toString('hex')}`);
  access.create(root);
  if (!access.isExact(root) || (await fs.readdir(root)).length > 0) throw refuse(`${root} could not be made private.`);
  await fs.mkdir(path.dirname(record), { recursive: true });
  await writeJson(record, { root });
  return root;
}

/** Creates a folder with its final access list in one step, so it is never open to others. */
async function windowsAccess(wanted) {
  const { default: koffi } = await import('koffi');
  const advapi = koffi.load('advapi32.dll');
  const kernel = koffi.load('kernel32.dll');
  const fromText = advapi.func('int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 text, uint32_t revision, _Out_ void **descriptor, void *size)');
  const toText = advapi.func('int ConvertSecurityDescriptorToStringSecurityDescriptorW(void *descriptor, uint32_t revision, uint32_t parts, _Out_ str16 *text, void *size)');
  const read = advapi.func('uint32_t GetNamedSecurityInfoW(str16 name, int kind, uint32_t parts, void *owner, void *group, void *dacl, void *sacl, _Out_ void **descriptor)');
  const create = kernel.func('int CreateDirectoryW(str16 name, void *attributes)');
  const attributes = koffi.struct({ length: 'uint32_t', descriptor: 'void *', inherit: 'int' });
  const DACL = 4;
  const check = (ok) => { if (!ok) throw refuse('Windows refused to make the app folder private.'); };

  const parsed = [null];
  check(fromText(wanted, 1, parsed, null));
  const describe = (descriptor) => {
    const text = [null];
    check(toText(descriptor, 1, DACL, text, null));
    return { closed: /^D:[A-Z]*P/.test(text[0]), rules: (text[0].match(/\([^)]*\)/g) ?? []).sort().join('') };
  };
  const expected = describe(parsed[0]);
  return {
    create(folder) {
      const value = koffi.alloc(attributes, 1);
      koffi.encode(value, attributes, { length: koffi.sizeof(attributes), descriptor: parsed[0], inherit: 0 });
      check(create(folder, value));
    },
    isExact(folder) {
      const found = [null];
      check(read(folder, 1, DACL, null, null, null, null, found) === 0);
      const { closed, rules } = describe(found[0]);
      return closed && rules === expected.rules;
    },
  };
}

// ---------------------------------------------------------------------------
// Run folders

const WATCHED = ['work', 'home', 'tmp'];

/**
 * Creates the folders of a new run. `identities` can be saved as JSON.
 * `sealed` is not created: sealing makes it by renaming `box`.
 */
export async function createRunFolders(root, runId) {
  const paths = runPaths(root, runId);
  for (const folder of [paths.run, paths.input, paths.blobs, paths.backup, paths.box, paths.work, paths.home, paths.tmp]) {
    await fs.mkdir(folder, { mode: 0o700 });
  }
  const identities = {};
  for (const name of ['box', ...WATCHED]) {
    const stat = await fs.lstat(paths[name], big);
    identities[name] = { dev: String(stat.dev), ino: String(stat.ino) };
  }
  return { paths, identities };
}

/**
 * Throws unless the writable folders are the ones created for this run. A disk can get another
 * device number after a restart, so the device is compared with the run folder's, which the
 * sandbox can never change, instead of with the recorded one.
 * @param {string} [box] where the folders are now; sealing moves them
 */
export async function checkIdentities(paths, identities, box = paths.box) {
  const { dev } = await fs.lstat(paths.run, big);
  for (const name of ['box', ...WATCHED]) {
    const stat = await lstatOrNull(name === 'box' ? box : path.join(box, name));
    const expected = identities?.[name];
    if (!expected || !stat?.isDirectory() || stat.dev !== dev || String(stat.ino) !== expected.ino) {
      throw new AppError('failed', `The run's "${name}" folder was replaced, so the app will not use it.`);
    }
  }
}

async function setBoxMode(paths, mode) {
  if (windows) return; // no such protection there; checkIdentities notices a replaced folder
  const stat = await fs.lstat(paths.box);
  if (!stat.isDirectory()) throw new AppError('failed', 'The run\'s "box" folder was replaced, so the app will not use it.');
  await fs.chmod(paths.box, mode);
}

/** While locked, nothing in `box` itself can be added, removed or replaced. */
export const lockBox = (paths) => setBoxMode(paths, 0o500);
export const unlockBox = (paths) => setBoxMode(paths, 0o700);

// ---------------------------------------------------------------------------
// Tools the sandbox reads

const hashText = (text) => createHash('sha256').update(text).digest('hex');

/** Every file in a file or folder, by its path under `name`, with its hash. */
async function describeTool(name, top) {
  const stat = await fs.lstat(top, big);
  if (stat.isFile()) return [{ path: name, from: top, hash: await hashFile(top, stat) }];
  if (!stat.isDirectory()) throw new AppError('failed', 'A tool of this app is a link.');
  const found = [];
  const skipped = await walk(top, {
    async visit({ path: inner, full, kind, stat: entry }) {
      if (kind === 'link') throw new AppError('failed', 'A tool folder of this app contains a link.');
      if (kind === 'file') found.push({ path: `${name}/${inner}`, from: full, hash: await hashFile(full, entry) });
    },
  });
  if (skipped.length > 0) throw new AppError('failed', 'A tool file of this app could not be read.');
  return found;
}

/** Copies in progress. Only one app uses a state root at a time, so any other is a leftover. */
const copying = new Set();

const summary = (files) => hashText(files.map((file) => `${file.hash} ${JSON.stringify(file.path)}`).sort().join('\n'));

/**
 * Copies the files that the sandbox needs, and checks an existing copy by hash. Call it before
 * each use: a copy that differs in any way is replaced.
 * @param {string} root
 * @param {string} version
 * @param {Record<string, string>} files name in the folder -> full path of a file or folder
 * @returns {Promise<string>} the folder
 */
export async function installTools(root, version, files) {
  for (const name of [version, ...Object.keys(files)]) {
    if (!/^[A-Za-z0-9@_-][A-Za-z0-9@._+-]*$/.test(name)) throw new AppError('failed', 'A tool name is not valid.');
  }
  const tools = path.join(root, 'tools');
  await requirePrivate(tools);
  const folder = path.join(tools, version);
  const wanted = (await Promise.all(Object.entries(files).map(async ([name, from]) => describeTool(name, await fs.realpath(from))))).flat();
  const matches = async (place) => {
    const names = await fs.readdir(place);
    const found = await Promise.all(names.map((name) => describeTool(name, path.join(place, name))));
    return summary(found.flat()) === summary(wanted);
  };

  const existing = await lstatOrNull(folder);
  if (existing?.isDirectory() && (await matches(folder).catch(() => false))) return folder;

  const name = `new-${randomBytes(8).toString('hex')}`;
  const fresh = path.join(tools, name);
  copying.add(name);
  try {
    const leftovers = (await fs.readdir(tools)).filter((other) => /^new-[0-9a-f]{16}$/.test(other) && !copying.has(other));
    await removeEntries(tools, leftovers); // of a copy that was cut off
    await fs.mkdir(fresh, { mode: 0o700 });
    for (const file of wanted) {
      const target = path.join(fresh, ...file.path.split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.copyFile(file.from, target, constants.COPYFILE_EXCL);
      await fs.chmod(target, 0o600);
    }
    if (!(await matches(fresh))) throw new AppError('failed', 'The tools of this app changed while they were being copied.');
    if (existing) await removeEntries(tools, [version]);
    await fs.rename(fresh, folder);
    return folder;
  } catch (error) {
    await removeEntries(tools, [name]).catch(() => {});
    throw error;
  } finally {
    copying.delete(name);
  }
}

// ---------------------------------------------------------------------------
// Removing

/**
 * Deletes a run. Safe to repeat. `run.json` goes last, so an interrupted Discard is noticed.
 * Refuses anything that is not a run folder inside a state root, and refuses with `busy` while
 * a Keep is unfinished, or when its journal does not tell, because `backup` can then hold the only
 * copy of a file.
 */
export async function removeRun(paths) {
  const expected = await requireRun(paths);
  if (expected === null) return;
  const journal = await readJournal(expected).catch((error) => {
    if (error instanceof AppError) return { state: 'damaged' };
    throw error;
  });
  if (journal !== null && journal.state !== 'done') throw new AppError('busy', 'Keeping changes was interrupted. Finish it first, because this run can hold the only copy of a file.');

  await hideBox(expected);
  const record = path.basename(expected.record);
  await removeEntries(expected.run, (await fs.readdir(expected.run)).filter((name) => name !== record));
  await fs.rm(expected.record, { force: true });
  await fs.rmdir(expected.run);
}

/** Deletes the copies of a run after its changes were kept. The records and backups stay. */
export async function removeCopies(paths) {
  const expected = await requireRun(paths);
  if (expected === null) return;
  await hideBox(expected);
  const copies = ['box', 'sealed', 'blobs', 'input', 'baseline'].map((name) => path.basename(expected[name]));
  await removeEntries(expected.run, (await fs.readdir(expected.run)).filter((name) => copies.includes(name) || name.startsWith(HIDDEN)));
}

/** Deletes the saved originals of a Keep that has changed nothing. For any other, they can be the only copies. */
export async function removeOriginals(paths) {
  const expected = await requireRun(paths);
  if (expected === null || !(await lstatOrNull(expected.backup))?.isDirectory()) return;
  await removeEntries(expected.backup, await fs.readdir(expected.backup));
}

/** The paths of an existing run folder inside a state root, or null when it is gone. */
async function requireRun(paths) {
  const refused = () => new AppError('failed', 'The app refused to delete a folder that is not a run.');
  if (typeof paths?.root !== 'string' || typeof paths.run !== 'string') throw refused();
  const { root } = paths;
  if (!path.isAbsolute(root) || path.resolve(root) !== root || !ROOT_NAME.test(path.basename(root))) throw refused();
  let expected;
  try {
    expected = runPaths(root, path.basename(paths.run));
  } catch {
    throw refused();
  }
  if (expected.run !== paths.run) throw refused();
  // A link in place of any of these would lead the deletion somewhere else.
  if ((await fs.realpath(root)) !== root) throw refused();
  await requirePrivate(root);
  await requirePrivate(path.join(root, 'runs'));
  const stat = await lstatOrNull(expected.run);
  if (stat === null) return null;
  if (!stat.isDirectory()) throw refused();
  return expected;
}

const HIDDEN = 'removing-';

/**
 * Gives `box` a name that was never granted, so that a process that survived in the sandbox
 * loses access where the sandbox checks paths, as on macOS. A process that is already inside
 * these folders may still change them, so the real protection is in deleteBelow().
 */
async function hideBox(paths) {
  const stat = await lstatOrNull(paths.box);
  if (stat === null) return;
  if (stat.isDirectory()) await unlockBox(paths);
  for (let tries = windows ? 20 : 1; ; tries -= 1) {
    try {
      await fs.rename(paths.box, path.join(paths.run, `${HIDDEN}${randomBytes(8).toString('hex')}`));
      return;
    } catch (error) {
      // Windows can hold a folder open for a moment after the last program ended.
      if (tries <= 1) throw new AppError('failed', `The files could not be deleted yet. You can remove this folder yourself: ${paths.run}`, { cause: error });
      await sleep(100);
    }
  }
}

const REMOVE_LIMIT_MS = 600000;
const MAX_IDLE = 20; // attempts in a row that did nothing, for example because something interferes

/**
 * Deletes entries of a folder that only this app can change. Goes on as long as it makes
 * progress, for at most ten minutes. What is left can be deleted by calling it again.
 */
async function removeEntries(folder, names) {
  const deadline = Date.now() + REMOVE_LIMIT_MS;
  const left = async () => {
    const there = await Promise.all(names.map((name) => lstatOrNull(path.join(folder, name))));
    return names.filter((_, i) => there[i] !== null);
  };
  let rest = await left();
  for (let idle = 0; rest.length > 0 && idle < MAX_IDLE && Date.now() < deadline; rest = await left()) {
    if (windows) {
      for (const name of rest) await fs.rm(path.join(folder, name), { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      idle += 1;
      continue;
    }
    const args = ['--input-type=commonjs', '-e', `(${deleteBelow})()`, '--', ...rest];
    const options = { cwd: folder, env: {}, timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL' };
    const { stdout } = await run(process.execPath, args, options).catch((error) => error);
    if (Number(stdout) > 0) idle = 0;
    else {
      idle += 1;
      await sleep(50);
    }
  }
  if (rest.length > 0) throw new AppError('failed', `Some files could not be deleted. You can remove this folder yourself: ${path.join(folder, rest[0])}`);
}

/**
 * Runs in a process of its own, because it changes the current folder. It gets its own text
 * only, so it must not use anything from this file. Prints how many things it did. Exported
 * only for its test.
 *
 * `rm`, `find -delete` and Node's `fs.rm` name an entry by a path. If a running process swaps a
 * folder in that path for a link, they can delete outside files. This function steps into one
 * folder at a time, checks that it arrived in the folder it looked at, and names only entries of
 * the current folder. A swap then stops it. It also reaches paths that are too long to be named.
 *
 * It stops at a folder on another disk, which someone mounted there and which is not from the run.
 * What another process deleted in the meantime counts as done.
 *
 * It removes permissions, macOS flags and access rules that stand in the way. Two of these calls
 * would follow a link put in place in that very instant: clearing the access rules of a folder
 * macOS cannot open, and changing permissions on Linux. That could change who may open an outside
 * folder, but it cannot delete anything.
 */
export function deleteBelow() {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const big = { bigint: true };
  const mac = process.platform === 'darwin';
  let done = 0;
  process.on('exit', () => fs.writeSync(1, String(done)));

  const lstat = (name) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  const tool = (file, ...args) => spawnSync(file, args, { stdio: 'ignore' }).status === 0;
  const requireSame = (stat) => {
    const here = fs.statSync('.', big);
    if (here.dev !== stat.dev || here.ino !== stat.ino) throw new Error('A folder was replaced.');
  };

  /** An access rule can even forbid looking at an entry. Then nothing is known about it. */
  const look = (name) => {
    try { return lstat(name); } catch { return undefined; }
  };
  const allow = (name) => {
    try { fs.chmodSync('.', 0o700); } catch { /* a flag can forbid it; see clear() */ }
    if (name === '.' || !look(name)?.isDirectory()) return;
    if (mac) tool('/bin/chmod', '-h', 'u+rwx', `./${name}`);
    else fs.chmodSync(name, 0o700);
  };
  const clear = (name) => {
    if (!mac) return;
    for (const entry of new Set(['.', `./${name}`])) {
      tool('/usr/bin/chflags', '-h', 'nouchg,nouappnd', entry);
      if (!tool('/bin/chmod', '-h', '-N', entry) && look(entry)?.isSymbolicLink() === false) tool('/bin/chmod', '-N', entry);
    }
    allow(name);
  };
  const force = (name, step) => {
    for (const help of [allow, clear, null]) {
      try {
        return step();
      } catch (error) {
        if (help === null || (error.code !== 'EACCES' && error.code !== 'EPERM')) throw error;
        help(name);
      }
    }
    return undefined;
  };
  /** Like force(), but false when the entry is gone. */
  const unlessGone = (name, step) => {
    try {
      force(name, step);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  };

  let here = fs.statSync('.', big);
  const disk = here.dev;
  let names = process.argv.slice(1);
  const above = [];
  for (;;) {
    if (names.length === 0) {
      if (above.length === 0) return;
      const { name, parent, rest } = above.pop();
      process.chdir('..');
      requireSame(parent);
      unlessGone(name, () => fs.rmdirSync(name));
      done += 1;
      here = parent;
      names = rest;
      continue;
    }
    const entry = names.pop();
    const stat = force(String(entry), () => lstat(entry));
    if (!stat) continue;
    if (!stat.isDirectory()) {
      unlessGone(String(entry), () => fs.unlinkSync(entry));
      done += 1;
      continue;
    }
    if (stat.dev !== disk) throw new Error('Another disk is mounted here.');
    let name = String(entry);
    if (!Buffer.from(name).equals(Buffer.from(entry))) {
      name = `renamed-${process.hrtime.bigint()}`; // only text can name a folder to step into
      if (!unlessGone('.', () => fs.renameSync(entry, name))) continue;
    }
    if (!unlessGone(name, () => process.chdir(name))) continue;
    requireSame(stat);
    above.push({ name, parent: here, rest: names });
    here = stat;
    names = force('.', () => fs.readdirSync('.', { encoding: 'buffer' }));
  }
}
