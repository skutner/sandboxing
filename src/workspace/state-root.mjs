// The app's private folder, and the folder of each run inside it.
// This is the only workspace module that starts other programs, and only fixed system ones.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AppError, runPaths } from '../contracts.mjs';
import { big, hashFile, lstatOrNull, readJson, walk, writeJson } from './files.mjs';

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
// Windows. Not run yet: no Windows computer was available when this was written.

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

  const fresh = path.join(tools, `new-${randomBytes(8).toString('hex')}`);
  await fs.mkdir(fresh, { mode: 0o700 });
  for (const file of wanted) {
    const target = path.join(fresh, ...file.path.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.copyFile(file.from, target, constants.COPYFILE_EXCL);
    await fs.chmod(target, 0o600);
  }
  if (!(await matches(fresh))) {
    await removeTree(fresh);
    throw new AppError('failed', 'The tools of this app changed while they were being copied.');
  }
  if (existing) await removeTree(folder);
  await fs.rename(fresh, folder);
  return folder;
}

// ---------------------------------------------------------------------------
// Removing

/**
 * Deletes a run. Safe to repeat. `run.json` goes last, so an interrupted Discard is noticed.
 * Refuses anything that is not a run folder inside a state root.
 */
export async function removeRun(paths) {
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
  if (stat === null) return;
  if (!stat.isDirectory()) throw refused();

  for (const name of await fs.readdir(expected.run)) {
    if (name !== path.basename(expected.record)) await removeTree(path.join(expected.run, name));
  }
  await removeTree(expected.run);
}

/** Deletes one path created by this app, without following links. */
async function removeTree(target) {
  const gone = async () => (await lstatOrNull(target)) === null;
  try {
    await fs.rm(target, { recursive: true, force: true, maxRetries: windows ? 5 : 0 });
  } catch {
    // Handled below: the sandboxed program can make files that resist deletion.
  }
  if (await gone()) return;
  if (!windows) {
    // It may have removed permissions, set macOS flags and access rules, or nested folders
    // beyond the longest path Node can use. None of these commands follows a link. Each round
    // opens at least one more level of locked folders.
    const quietly = (file, ...args) => run(file, args, { maxBuffer: 1 << 26 }).catch(() => {});
    for (let round = 0; round < 50 && !(await gone()); round += 1) {
      if (process.platform === 'darwin') {
        await quietly('/usr/bin/chflags', '-R', '-P', 'nouchg,nouappnd', target);
        await quietly('/usr/bin/find', '-P', target, '-type', 'd', '-exec', '/bin/chmod', '-N', '{}', '+');
        await quietly('/bin/chmod', '-R', '-P', 'u+rwx', target);
      } else {
        await quietly('/usr/bin/find', '-P', target, '-type', 'd', '-exec', '/bin/chmod', 'u+rwx', '{}', '+');
      }
      await quietly('/bin/rm', '-rf', '--', target);
    }
  }
  if (!(await gone())) {
    throw new AppError('failed', `Some files could not be deleted. You can remove this folder yourself: ${target}`);
  }
}
