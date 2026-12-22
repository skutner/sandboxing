// The only code that reads files the sandbox, a download or the user's project controls:
// one walker, one reader, and the blob store. Nothing here follows a link.

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError, FILE_CAPS } from '../contracts.mjs';
import { programKind } from './risky.mjs';

const windows = process.platform === 'win32';

// macOS can refuse a link anywhere in the path (O_NOFOLLOW_ANY, which Node does not name and
// which cannot be combined with O_NOFOLLOW). Elsewhere only the last part is covered, so
// openSame() checks the rest. Paths must therefore be resolved before they come here.
export const NO_LINKS = process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0);

/** A file that could not be read safely. The caller lists it; it is never treated as missing. */
export class Unreadable extends Error {}

export const big = Object.freeze({ bigint: true });
export const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
export const byPath = (a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/** What Windows says when something else has the file or folder open. */
const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Renames a file or folder of the app. Windows refuses that while a program has it open, or the
 * file that it replaces: a virus scanner, a backup, or the last program of a run that just ended.
 * Waits up to ten seconds for that.
 */
export async function renamePatiently(from, to, { rename = fs.rename, patient = process.platform === 'win32' } = {}) {
  for (let tries = patient ? 100 : 1; ; tries -= 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (tries <= 1 || !HELD.has(error.code)) throw error;
      await sleep(100);
    }
  }
}

/** `lstat`, or null when nothing is there. */
export async function lstatOrNull(full) {
  try {
    return await fs.lstat(full, big);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Turns a relative path from a manifest into a full path, or refuses it. */
export function inside(root, relative) {
  const parts = typeof relative === 'string' ? relative.split('/') : [''];
  const bad = (part) => part === '' || part === '.' || part === '..' || part.includes('\0') || (windows && /[\\:]/.test(part));
  if (parts.some(bad)) throw new AppError('failed', 'A saved file path is not valid.');
  return path.join(root, ...parts);
}

/** True when `folder` is `other` or lies above it. Compares identity, so spelling does not matter. */
export async function contains(folder, other) {
  const wanted = await fs.stat(folder, big);
  for (let current = await fs.realpath(other); ; current = path.dirname(current)) {
    if (sameFile(await fs.stat(current, big), wanted)) return true;
    if (path.dirname(current) === current) return false;
  }
}

/** Turns a file system error into one that may be shown: without paths, and with the usual cause named. */
export function explain(error) {
  if (error.syscall === undefined) return error;
  const full = error.code === 'ENOSPC' || error.code === 'EDQUOT';
  const message = full ? 'The disk is full. Free some space, then try again.' : `Your computer reported a file error (${error.code}, ${error.syscall}).`;
  return new AppError('failed', message, { cause: error });
}

// ---------------------------------------------------------------------------
// Our own state files

/** Writes a file completely or not at all. */
export async function writeJson(file, value) {
  const temp = `${file}.tmp`;
  const handle = await fs.open(temp, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renamePatiently(temp, file);
  await syncFolder(path.dirname(file));
}

/** @returns {Promise<any>} null only when the file does not exist */
export async function readJson(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let cause;
  try {
    const value = JSON.parse(text);
    if (value !== null) return value; // the text "null" would look like a file that is not there
  } catch (error) {
    cause = error;
  }
  throw new AppError('failed', `A saved state file is damaged: ${path.basename(file)}.`, { cause });
}

const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isList = (value, isItem) => Array.isArray(value) && value.every(isItem);

/** True when Finish can work with a step. A bad one would stop every Finish at the same place. */
function isStep(step) {
  try {
    inside('', step.path);
  } catch {
    return false;
  }
  const { n, action, hash, before, temp } = step;
  return Number.isSafeInteger(n) && /^\.sandboxing-[0-9a-f]{16}-\d+$/.test(temp) && (before === null || isHash(before))
    && (action === 'write' ? isHash(hash) : action === 'delete' && before !== null);
}

/**
 * What Keep noted about its work in `keep.json`, or null when there is no such file. Throws when
 * nobody can tell what Keep did: an AppError when the journal is damaged, and the error of the file
 * system when it only could not be read, because then it may be fine.
 */
export async function readJournal(paths) {
  const journal = await readJson(paths.journal);
  if (journal === null) return null;
  const { state, destination, steps, result } = journal;
  const good = state === 'done'
    ? isList(result?.written, (name) => typeof name === 'string') && isList(result.conflicts, (entry) => typeof entry?.path === 'string')
    : state === 'working' && typeof destination === 'string' && path.isAbsolute(destination) && isList(steps, isStep) && steps.length > 0;
  if (!good) throw new AppError('failed', 'The app\'s notes about keeping these files are damaged.');
  return journal;
}

/** True when `backup` holds something. When it cannot be opened, it may hold the only copy of a file. */
export const hasOriginals = ({ backup }) => fs.readdir(backup).then((names) => names.length > 0, (error) => error.code !== 'ENOENT');

/** Makes finished renames survive a power cut. Windows has no such call. */
export async function syncFolder(folder) {
  if (windows) return;
  const handle = await fs.open(folder, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Reading one file

const OUR_FAULT = new Set(['EMFILE', 'ENFILE', 'ENOMEM']);

/** Runs one step on a file we do not control. Its failure is about that file, not about us. */
async function attempt(step) {
  try {
    return await step();
  } catch (error) {
    if (error.syscall === undefined || OUR_FAULT.has(error.code)) throw error;
    throw new Unreadable(`It could not be read (${error.code}).`, { cause: error });
  }
}

/** Opens the regular file that `stat` describes, and nothing else. Never waits on a pipe. */
export function openSame(full, stat) {
  return attempt(async () => {
    const handle = await fs.open(full, constants.O_RDONLY | NO_LINKS | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat(big);
      let same = opened.isFile() && sameFile(opened, stat);
      // These two branches have not been run on their systems yet.
      if (same && process.platform === 'linux') same = (await fs.readlink(`/proc/self/fd/${handle.fd}`)) === full;
      if (same && windows) {
        const again = await fs.lstat(full, big);
        same = again.isFile() && sameFile(again, opened);
      }
      if (!same) throw new Unreadable('It changed while it was being read.');
      return { handle, opened };
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
}

/** Yields the bytes of an open file from the start. A yielded buffer is reused by the next one. */
export async function* bytesOf(handle, size) {
  const buffer = Buffer.allocUnsafe(Math.min(Math.max(Number(size) + 1, 4096), 262144));
  for (let position = 0; ; ) {
    const { bytesRead } = await attempt(() => handle.read(buffer, 0, buffer.length, position));
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

export async function writeAll(handle, bytes) {
  for (let done = 0; done < bytes.length; ) {
    done += (await handle.write(bytes, done, bytes.length - done)).bytesWritten;
  }
}

/** Hashes a file, and writes exactly the hashed bytes to `target` when one is given. */
export async function hashFile(full, stat, target) {
  const { handle, opened } = await openSame(full, stat);
  try {
    const hash = createHash('sha256');
    for await (const bytes of bytesOf(handle, opened.size)) {
      hash.update(bytes);
      if (target) await writeAll(target, bytes);
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Blobs: file contents named by their SHA-256

export function blobPath(paths, hash) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new AppError('failed', 'A saved content name is not valid.');
  return path.join(paths.blobs, hash);
}

/** Removes half-written blobs of an earlier attempt. */
export async function clearPartialBlobs(paths) {
  for (const name of await fs.readdir(paths.blobs)) {
    if (name.startsWith('partial-')) await fs.unlink(path.join(paths.blobs, name));
  }
}

const ROOM_CHECK_BYTES = 16 * 1048576;

/**
 * Stops before the disk is full. Asks the disk again after every few megabytes of blobs. This is
 * not `too-large`: nothing is wrong with the project, and it works once there is more space.
 */
async function requireRoom(paths, budget, bytes) {
  budget.unchecked = (budget.unchecked ?? ROOM_CHECK_BYTES) + bytes;
  if (budget.unchecked < ROOM_CHECK_BYTES) return;
  budget.unchecked = 0;
  const disk = await fs.statfs(paths.blobs);
  const free = disk.bavail * disk.bsize;
  const least = budget.minFree ?? 0;
  if (free < least) {
    const mb = (size) => Math.floor(size / 1048576);
    throw new AppError('low-space', `There is too little free disk space: ${mb(free)} MB. The app needs at least ${mb(least)} MB. Free some space, then try again.`);
  }
}

function tooLarge(what) {
  return new AppError('too-large', `The project is too large: ${what}.`);
}

/**
 * Gives stored content its final name. Files with the same content can arrive at the same moment.
 * Windows then refuses all but the first, and the content that is there already serves them all.
 */
export async function placeBlob(partial, blob, size, { rename = fs.rename, patient = process.platform === 'win32' } = {}) {
  for (let tries = patient ? 100 : 1; ; tries -= 1) {
    try {
      // A blob cut short by a power failure has the wrong size and is replaced.
      const stored = await lstatOrNull(blob);
      if (stored?.isFile() && stored.size === BigInt(size)) await fs.unlink(partial);
      else await rename(partial, blob);
      return;
    } catch (error) {
      if (tries <= 1 || !HELD.has(error.code)) throw error;
      await sleep(100);
    }
  }
}

/**
 * Reads a file once. The bytes that are hashed are the bytes that are stored, so the blob is
 * right even when something keeps writing to the file.
 * @param {{ full: string, stat: import('node:fs').BigIntStats, paths: object, budget: object,
 *   signal?: AbortSignal, holdBack?: (start: Buffer) => boolean }} request
 * @returns {Promise<{ hash: string, size: number, executable: boolean, program: string | null, text: boolean } | null>}
 *   `text`: all of it is valid UTF-8 without a zero byte.
 *   null when `holdBack` refused the content; nothing was stored then
 */
export async function storeFile({ full, stat, paths, budget, signal, holdBack }) {
  const { handle, opened } = await openSame(full, stat);
  const partial = path.join(paths.blobs, `partial-${randomUUID()}`);
  let target;
  try {
    // A quick answer for huge files. The count below is what the cap really rests on.
    if (budget.bytes + Number(opened.size) > budget.caps.bytes) throw tooLarge('it holds too many bytes');
    await requireRoom(paths, budget, 4096); // even an empty file takes some space
    const hash = createHash('sha256');
    let size = 0;
    let program = null;
    let text = true;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const isText = (step) => { try { step(); return true; } catch { return false; } };
    for await (const bytes of bytesOf(handle, opened.size)) {
      signal?.throwIfAborted();
      if (size === 0) {
        if (holdBack?.(bytes)) return null;
        program = programKind(bytes);
      }
      size += bytes.length;
      budget.bytes += bytes.length;
      if (budget.bytes > budget.caps.bytes) throw tooLarge('it holds too many bytes');
      await requireRoom(paths, budget, bytes.length);
      hash.update(bytes);
      text &&= !bytes.includes(0) && isText(() => decoder.decode(bytes, { stream: true }));
      target ??= await fs.open(partial, 'wx', 0o600);
      await writeAll(target, bytes);
    }
    target ??= await fs.open(partial, 'wx', 0o600);
    await target.close();
    const name = hash.digest('hex');
    await placeBlob(partial, blobPath(paths, name), size);
    target = undefined;
    return { hash: name, size, executable: !windows && (opened.mode & 0o111n) !== 0n, program, text: text && isText(() => decoder.decode()) };
  } finally {
    await handle.close();
    if (target) {
      await target.close().catch(() => {});
      await fs.rm(partial, { force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Walking a folder

/** Runs `work` on every item, including those it adds. Settles only when nothing is running. */
export function runAll(items, work, width = 16) {
  const queue = [...items];
  return new Promise((resolve, reject) => {
    let active = 0;
    let failure = null;
    const add = (item) => queue.push(item);
    const next = () => {
      while (!failure && active < width && queue.length > 0) {
        active += 1;
        work(queue.pop(), add)
          .catch((error) => { failure ??= { error }; })
          .then(() => { active -= 1; next(); });
      }
      if (active === 0) {
        if (failure) reject(failure.error);
        else resolve();
      }
    };
    next();
  });
}

/** Reads names as bytes, so that a name that is not Unicode is noticed instead of altered. */
async function namesIn(folder, stat, budget) {
  const names = [];
  const listing = await fs.opendir(folder, { encoding: 'buffer', bufferSize: 256 });
  for await (const entry of listing) {
    names.push(entry.name);
    budget.entries += 1;
    if (budget.entries > budget.caps.entries) throw tooLarge(`it holds more than ${budget.caps.entries} files and folders`);
  }
  const again = await fs.lstat(folder, big);
  if (!again.isDirectory() || !sameFile(again, stat)) throw new Unreadable('It changed while it was being read.');
  return names;
}

/** The name, or null when the bytes are not valid Unicode. */
export function decodeName(bytes) {
  const name = bytes.toString('utf8');
  return Buffer.from(name, 'utf8').equals(bytes) ? name : null;
}

/**
 * Visits everything under `top` without following a link or leaving its disk. A folder is
 * visited before what is in it. Entries are handled in no fixed order.
 * @param {string} top a real folder
 * @param {object} options
 * @param {typeof FILE_CAPS} [options.caps]
 * @param {number} [options.maxBytes] a lower limit than `caps.bytes` for this walk
 * @param {number} [options.minFreeMb] storing files stops with `low-space` when the disk has less than this left
 * @param {AbortSignal} [options.signal]
 * @param {(entry: { path: string, full: string, kind: 'folder' | 'file' | 'link', stat: object, budget: object })
 *   => Promise<boolean | void>} options.visit `false` for a folder means: do not look inside.
 *   An `Unreadable` error lists the entry as skipped.
 * @returns {Promise<{ path: string, reason: string }[]>} what was skipped; the path '' is `top` itself
 */
export async function walk(top, { caps = FILE_CAPS, maxBytes = Infinity, minFreeMb = 1024, signal, visit }) {
  const root = path.join(await fs.realpath(path.dirname(top)), path.basename(top));
  const rootStat = await fs.lstat(root, big);
  if (!rootStat.isDirectory()) throw new AppError('failed', 'The project folder is not a real folder.');
  const budget = { entries: 0, bytes: 0, caps: { ...caps, bytes: Math.min(caps.bytes, maxBytes) }, minFree: minFreeMb * 1048576 };
  const skipped = [];

  await runAll([{ path: '', full: root, depth: 0 }], async (item, add) => {
    signal?.throwIfAborted();
    try {
      const stat = await attempt(() => fs.lstat(item.full, big));
      if (stat.dev !== rootStat.dev) throw new Unreadable('It is on another disk.');
      const kind = stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'link' : null;
      if (kind === null) throw new Unreadable('It is a pipe, a socket or a device.');
      if (item.path !== '' && (await visit({ path: item.path, full: item.full, kind, stat, budget })) === false) return;
      if (kind !== 'folder') return;
      const names = await attempt(() => namesIn(item.full, stat, budget));
      if (names.length > 0 && item.depth + 1 > caps.depth) throw tooLarge(`its folders are more than ${caps.depth} levels deep`);
      for (const bytes of names) {
        const name = decodeName(bytes);
        const relative = `${item.path === '' ? '' : `${item.path}/`}${name ?? bytes.toString('utf8')}`;
        if (name === null) skipped.push({ path: relative, reason: 'Its name is not valid Unicode.' });
        else add({ path: relative, full: path.join(item.full, name), depth: item.depth + 1 });
      }
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      skipped.push({ path: item.path, reason: error.message });
    }
  });
  return skipped.sort(byPath);
}

/** The target of a link, or an `Unreadable` error. */
export async function linkTarget(full) {
  const target = decodeName(await attempt(() => fs.readlink(full, { encoding: 'buffer' })));
  if (target === null) throw new Unreadable('It is a link to a name that is not valid Unicode.');
  return target;
}

/**
 * Stores every file under `top` as a blob and describes the whole tree.
 * @returns {Promise<{ files: object[], links: object[], folders: string[], skipped: object[] }>}
 *   Files also carry `program` and `text`, as `storeFile` returns them.
 */
export async function snapshot(top, { paths, caps, maxBytes, minFreeMb, signal }) {
  const files = [];
  const links = [];
  const folders = [];
  const skipped = await walk(top, {
    caps,
    maxBytes,
    minFreeMb,
    signal,
    async visit({ path: name, full, kind, stat, budget }) {
      if (kind === 'folder') folders.push(name);
      // Windows junctions count as links. They are listed, not recorded.
      else if (kind === 'link' && windows) throw new Unreadable('It is a link.');
      else if (kind === 'link') links.push({ path: name, target: await linkTarget(full) });
      else files.push({ path: name, ...(await storeFile({ full, stat, paths, budget, signal })) });
    },
  });
  return { files: files.sort(byPath), links: links.sort(byPath), folders: folders.sort(), skipped };
}
