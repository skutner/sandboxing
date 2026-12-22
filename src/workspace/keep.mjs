// The only code that writes to the user's own folder. It takes contents from the blobs and
// decisions from the seal, checks everything before the first write, and can always be finished.

import { randomBytes } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../contracts.mjs';
import {
  NO_LINKS, Unreadable, big, blobPath, byPath, contains, explain, hasOriginals, hashFile, inside, lstatOrNull, readJournal, readJson,
  runAll, sameFile, syncFolder, writeJson,
} from './files.mjs';
import { sealIdOf } from './seal.mjs';
import { removeOriginals } from './state-root.mjs';

const windows = process.platform === 'win32';
const badRequest = (message, field) => new AppError('bad-request', message, { field });

/** Something about one file that stops it from being written. */
class Blocked extends Error {}

const TAKEN = 'Something with this name already exists in your folder.';
const EDITED = 'This file changed in your folder after the run started.';

// ---------------------------------------------------------------------------
// The request

/** The chosen changes, or a refusal. */
function choose(seal, numbers) {
  if (!Array.isArray(numbers) || numbers.length === 0) throw badRequest('Choose at least one change.', 'changes');
  if (new Set(numbers).size !== numbers.length) throw badRequest('A change was chosen twice.', 'changes');
  const known = new Map(seal.changes.map((change) => [change.n, change]));
  return numbers.map((n) => {
    const change = known.get(n);
    if (!change) throw badRequest('One of the chosen changes does not exist.', 'changes');
    if (!change.keepable) throw badRequest('One of the chosen changes cannot be kept.', 'changes');
    return change;
  });
}

/** The real path to write to. A GitHub project needs a folder that is new or empty. */
async function checkDestination(paths, destination, github) {
  if (typeof destination !== 'string' || !path.isAbsolute(destination)) throw badRequest('Choose a folder by its full path.', 'destination');
  const existing = await lstatOrNull(destination);
  if (existing === null) {
    if (!github) throw badRequest('Your project folder is no longer there.', 'destination');
    const parent = await fs.realpath(path.dirname(destination)).catch(() => null);
    if (parent === null || !(await fs.stat(parent)).isDirectory()) throw badRequest('The folder that should hold the new folder does not exist.', 'destination');
    if (await contains(paths.root, parent)) throw badRequest('This folder belongs to this app.', 'destination');
    return path.join(parent, path.basename(destination));
  }
  const folder = await fs.realpath(destination).catch(() => null);
  if (folder === null || !(await fs.stat(folder)).isDirectory()) throw badRequest('This is not a folder.', 'destination');
  if ((await contains(paths.root, folder)) || (await contains(folder, paths.root))) throw badRequest('This folder overlaps the folder this app works in.', 'destination');
  if (github && (await fs.readdir(folder)).length > 0) throw badRequest('Choose a new or an empty folder.', 'destination');
  return folder;
}

// ---------------------------------------------------------------------------
// Looking at the destination

/** What is at a path now. A missing parent means that nothing is there. */
async function look(full) {
  const stat = await lstatOrNull(full);
  if (stat === null) return { kind: 'absent' };
  if (!stat.isFile()) return { kind: 'other' };
  return { kind: 'file', stat, hash: await hashFile(full, stat), executable: !windows && (stat.mode & 0o111n) !== 0n };
}

/** Requires every existing folder above a path to be a real folder. Returns the deepest one. */
async function checkParents(destination, relative, removed) {
  const parts = relative.split('/').slice(0, -1);
  let deepest = destination;
  for (let i = 0; i < parts.length; i += 1) {
    const full = path.join(deepest, parts[i]);
    const stat = await lstatOrNull(full);
    if (stat === null) return deepest;
    // A file that this same Keep deletes first may make room for a folder.
    if (stat.isFile() && removed?.has(parts.slice(0, i + 1).join('/'))) return deepest;
    if (!stat.isDirectory()) throw new Blocked(`"${parts.slice(0, i + 1).join('/')}" is not a real folder in your project.`);
    deepest = full;
  }
  return deepest;
}

/** Whether a disk treats `a` and `A` as one name. Asks without writing; assumes yes when unsure. */
async function ignoresCase(folder) {
  const { dev } = await fs.lstat(folder, big);
  const inFolder = (await fs.readdir(folder)).slice(0, 100).map((name) => [folder, name]);
  const above = [];
  for (let at = folder; path.dirname(at) !== at; at = path.dirname(at)) above.push([path.dirname(at), path.basename(at)]);
  for (const [parent, name] of [...inFolder, ...above]) {
    const swapped = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
    if (swapped === name) continue;
    if ((await fs.lstat(parent, big)).dev !== dev) return true;
    const [stat, other] = [await lstatOrNull(path.join(parent, name)), await lstatOrNull(path.join(parent, swapped))];
    if (stat !== null) return other !== null && sameFile(stat, other);
  }
  return true;
}

/** Chosen paths that would land on the same name, in full or in one of their folders. */
function findCollisions(changes) {
  const key = (name) => name.normalize('NFD').toUpperCase().normalize('NFD');
  const spellings = new Map();
  const conflicts = [];
  for (const { path: relative } of changes) {
    for (let end = relative.indexOf('/'); ; end = relative.indexOf('/', end + 1)) {
      const part = end === -1 ? relative : relative.slice(0, end);
      const first = spellings.get(key(part)) ?? part;
      spellings.set(key(part), first);
      if (first !== part) {
        conflicts.push({ path: relative, reason: `"${part}" and "${first}" are the same name on this disk.` });
        break;
      }
      if (end === -1) break;
    }
  }
  return conflicts;
}

/** Everything that stops this Keep. Writes nothing. */
async function findConflicts(paths, steps, destination, exists) {
  const nearest = exists ? destination : path.dirname(destination);
  const conflicts = (await ignoresCase(nearest)) ? findCollisions(steps) : [];
  const removed = new Set(steps.filter((step) => step.action === 'delete').map((step) => step.path));
  await runAll(steps, async (step) => {
    try {
      if (step.action === 'write') {
        const blob = await lstatOrNull(blobPath(paths, step.hash));
        if (!blob?.isFile() || blob.size !== BigInt(step.size)) throw new Blocked('The stored copy of this file is damaged.');
      }
      const parent = exists ? await checkParents(destination, step.path, removed) : nearest;
      await fs.access(parent, constants.W_OK).catch(() => { throw new Blocked('You are not allowed to change this folder.'); });
      const now = await look(inside(destination, step.path));
      if (!isOriginal(now, step)) throw new Blocked(step.before === null ? TAKEN : EDITED);
    } catch (error) {
      conflicts.push({ path: step.path, reason: reasonOf(error) });
    }
  });
  return conflicts.sort(byPath);
}

const isOriginal = (now, step) => (step.before === null ? now.kind === 'absent' : now.kind === 'file' && now.hash === step.before);

function isFinished(now, step) {
  if (step.action === 'delete') return now.kind === 'absent';
  // The program bit matters only when it is the whole change: some disks cannot store it.
  return now.kind === 'file' && now.hash === step.hash && (step.before !== step.hash || now.executable === step.executable);
}

/** The reason to show for one file, or throws when the problem is not about that file. */
function reasonOf(error) {
  if (error instanceof Blocked || error instanceof Unreadable) return error.message;
  if (['EACCES', 'EPERM', 'EROFS', 'ENAMETOOLONG', 'EILSEQ', 'EINVAL'].includes(error.code)) return `Your computer refused to change this file (${error.code}).`;
  throw error;
}

// ---------------------------------------------------------------------------
// Writing

/** Just before a change: the folders are still real, and the file is still the one we looked at. */
async function recheck(destination, relative, now) {
  await checkParents(destination, relative);
  const stat = await lstatOrNull(inside(destination, relative));
  if (now.kind === 'absent') {
    if (stat !== null) throw new Blocked(TAKEN);
    return;
  }
  const same = stat !== null && stat.isFile() && sameFile(stat, now.stat) && stat.size === now.stat.size
    && stat.mtimeNs === now.stat.mtimeNs && stat.ctimeNs === now.stat.ctimeNs;
  if (!same) throw new Blocked(EDITED);
}

/** Copies the original into this run. It may be on another disk, so it is copied and checked. */
async function backUp(paths, step, full, now) {
  const folder = path.join(paths.backup, String(step.n));
  const file = path.join(folder, path.basename(full));
  const partial = path.join(folder, '.partial');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.rm(partial, { force: true });
  const handle = await fs.open(partial, 'wx', 0o600);
  let hash;
  try {
    hash = await hashFile(full, now.stat, handle);
    if (!windows) await handle.chmod(Number(now.stat.mode & 0o777n) | 0o600);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Checked before the rename, so that new content can never replace a saved original.
  if (hash !== step.before) {
    await fs.unlink(partial);
    throw new Blocked(EDITED);
  }
  await fs.rename(partial, file);
  await syncFolder(folder);
  await syncFolder(paths.backup);
}

/** Creates the missing folders above a path, one at a time. */
async function makeParents(destination, relative, onStep) {
  let folder = destination;
  for (const part of relative.split('/').slice(0, -1)) {
    folder = path.join(folder, part);
    if ((await lstatOrNull(folder)) === null) {
      await fs.mkdir(folder).catch((error) => { if (error.code !== 'EEXIST') throw error; }); // checked below
      await onStep('folder');
    }
  }
  await checkParents(destination, relative);
}

/** Writes the new content beside its target, and reads it back from there. */
async function writeTemp(paths, step, temp, now, onStep) {
  const blob = blobPath(paths, step.hash);
  const stored = await lstatOrNull(blob);
  if (stored === null) throw new Blocked('The stored copy of this file is missing.');
  // For a new file the user's own default permissions apply. A replaced file keeps its own.
  const mode = step.before !== null ? 0o600 : step.executable ? 0o777 : 0o666;
  const handle = await fs.open(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NO_LINKS, mode);
  try {
    await onStep('temp-created');
    await hashFile(blob, stored, handle);
    if (step.before !== null && !windows) {
      const old = Number(now.stat.mode & 0o777n); // never setuid, setgid or sticky
      await handle.chmod(step.executable ? old | ((old & 0o444) >> 2) : old & ~0o111);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  if ((await hashFile(temp, await fs.lstat(temp, big))) !== step.hash) throw new Blocked('The stored copy of this file is damaged.');
  await onStep('temp-written');
}

const claimFile = (paths) => path.join(paths.run, 'claim.json');
/**
 * Which empty file is ours. Its number would say nothing: exFAT gives every empty file the same
 * one, and disks without fixed numbers give new ones after they were disconnected.
 */
const claimOf = (step, stat) => JSON.stringify([step.n, ...[stat.birthtimeNs, stat.mtimeNs].map(String)]);

/** True for the empty file that this Keep itself put at a path, and for no other empty file. */
async function isOurClaim(paths, step, now) {
  if (step.before !== null || now.kind !== 'file' || now.stat.size !== 0n) return false;
  // When the record of it is damaged, the file could be the user's.
  const saved = await readJson(claimFile(paths)).catch((error) => { if (!(error instanceof AppError)) throw error; });
  return saved?.claim === claimOf(step, now.stat);
}

/** Gives a new file its name. Unlike a rename, this cannot replace a file that just appeared. */
async function placeNew(paths, step, temp, full, claimed, progress, onStep) {
  if (!claimed) {
    try {
      await fs.link(temp, full);
      progress.changed = true;
      await onStep('linked');
      await fs.unlink(temp);
      return;
    } catch (error) {
      if (error.code === 'EEXIST') throw new Blocked(TAKEN);
      if (error.syscall !== 'link' || !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EMLINK'].includes(error.code)) throw error;
    }
    // Some disks, such as exFAT, have no hard links. Claim the name with an empty file, record
    // which file that is, then fill it. A crash before the record leaves an empty file that
    // Finish reports as a conflict, because it could be the user's.
    const handle = await fs.open(full, 'wx').catch((cause) => { throw cause.code === 'EEXIST' ? new Blocked(TAKEN) : cause; });
    progress.changed = true;
    try {
      await writeJson(claimFile(paths), { claim: claimOf(step, await handle.stat(big)) });
    } finally {
      await handle.close();
    }
    await onStep('claimed');
  }
  if (!(await isOurClaim(paths, step, await look(full)))) throw new Blocked(TAKEN);
  await fs.rename(temp, full);
}

/**
 * Knows whether this Keep changed anything in the user's folder. The journal says so before the
 * first change: when a crash comes after it and the user then edits the file, only the journal
 * still tells that the original is in `backup` and nowhere else. A journal that does not say
 * "untouched" counts as changed.
 */
function trackChanges(paths, journal, onStep) {
  let saved = journal.untouched !== true;
  return {
    changed: saved,
    /** Call it before anything that can change a file of the user. */
    async announce() {
      if (saved) return;
      await writeJson(paths.journal, { ...journal, untouched: false });
      saved = true;
      await onStep('announced');
    },
  };
}

/** Does one step, or finds that it is already done. */
async function applyStep(paths, journal, step, progress, onStep) {
  const { destination } = journal;
  const full = inside(destination, step.path);
  const temp = path.join(path.dirname(full), step.temp);
  await checkParents(destination, step.path);
  // Left by an attempt that was cut off. The journal chose this random name.
  await fs.unlink(temp).catch((error) => { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; });

  const now = await look(full);
  if (isFinished(now, step)) return;
  const claimed = await isOurClaim(paths, step, now);
  if (!claimed && !isOriginal(now, step)) throw new Blocked(step.before === null ? TAKEN : EDITED);
  if (step.before !== null) {
    await backUp(paths, step, full, now);
    await onStep('backed-up');
  }
  if (step.action === 'delete') {
    await progress.announce();
    await recheck(destination, step.path, now);
    await fs.unlink(full);
    progress.changed = true;
    await onStep('deleted');
    return;
  }
  await makeParents(destination, step.path, onStep);
  try {
    await writeTemp(paths, step, temp, now, onStep);
    await progress.announce();
    await recheck(destination, step.path, now);
    if (step.before === null) {
      await placeNew(paths, step, temp, full, claimed, progress, onStep);
    } else {
      await fs.rename(temp, full);
      progress.changed = true;
    }
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  await onStep('placed');
}

/** Like `lstatOrNull`, but at once. */
function statNow(full) {
  try {
    return lstatSync(full, { throwIfNoEntry: false }) ?? null;
  } catch (error) {
    if (error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/**
 * True when a path leads to a folder without passing a link. The text of the real path is not
 * compared, because some disks return an accented name in another Unicode form.
 */
function isRealFolder(folder) {
  for (let at = folder; ; at = path.dirname(at)) {
    if (!statNow(at)?.isDirectory()) return false;
    if (path.dirname(at) === at) return true;
  }
}

/** Finish creates the folder of a GitHub project itself, as long as there is a place for it. */
const canCreate = ({ destination, isNew }) => isNew && statNow(destination) === null && isRealFolder(path.dirname(destination));

/**
 * True when the folder to write to does not exist, and Finish cannot create it. Anything else in
 * its place counts as existing, and so does a question that failed: a disk or a permission can
 * come back. Answers at once, so that an old answer is never used.
 * @param {{ destination: string, isNew: boolean }} journal
 */
export function isDestinationGone(journal) {
  try {
    return statNow(journal.destination) === null && !canCreate(journal);
  } catch {
    return false;
  }
}

/**
 * The numbers of the finished steps, for endKeep(), which can no longer look at the files. Each is
 * in brackets, so that a number that was cut off does not count.
 */
const finishedFile = (paths) => path.join(paths.run, 'keep-finished.txt');

async function apply(paths, journal, onStep) {
  const { destination } = journal;
  if (canCreate(journal)) await fs.mkdir(destination);
  if (!isRealFolder(destination)) {
    throw new AppError('failed', isDestinationGone(journal)
      ? 'The folder to write to is no longer there. Put it back, then finish.'
      : 'The folder to write to is no longer there: something else has its place. Put it back, then finish.');
  }
  const progress = trackChanges(paths, journal, onStep);
  const written = [];
  const conflicts = [];
  const touched = new Set([destination]);
  // One at a time, deletions first, in the order of the journal.
  for (const step of journal.steps) {
    try {
      await applyStep(paths, journal, step, progress, onStep);
      written.push(step.path);
      await fs.appendFile(finishedFile(paths), `[${step.n}]`, { mode: 0o600 }).catch(() => {}); // Keep works without it
      for (let at = path.dirname(inside(destination, step.path)); at.length > destination.length; at = path.dirname(at)) touched.add(at);
    } catch (error) {
      conflicts.push({ path: step.path, reason: reasonOf(error) });
    }
  }
  for (const folder of touched) await syncFolder(folder).catch(() => {}); // a deleted file's folder may be gone
  const result = { written: written.sort(), conflicts };
  await onStep('applied');
  if (written.length === 0 && !progress.changed) {
    // The user's folder is as it was, so this Keep never happened, and the review can go on.
    await fs.rm(finishedFile(paths), { force: true }); // first, or it could count for the next Keep
    // The user still has these files, and perhaps newer ones. The journal goes last: originals
    // without one mean that it was lost.
    await removeOriginals(paths);
    await onStep('emptied');
    await fs.rm(paths.journal);
    await syncFolder(paths.run);
    return result;
  }
  await close(paths, journal, result);
  return result;
}

/** Ends the journal. Without this the run can never be deleted. */
async function close(paths, journal, result) {
  await writeJson(paths.journal, { ...journal, state: 'done', finishedAt: Date.now(), result });
  await fs.rm(finishedFile(paths), { force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------

/**
 * Writes the chosen changes into the user's folder.
 *
 * Any conflict found by the check at the start: nothing is written and `written` is empty.
 * If someone changes a file while Keep is writing, that file is left alone and listed in
 * `conflicts`, next to the files in `written`. When nothing at all was changed, no journal is
 * left, and another choice can be kept. Otherwise asking for the same Keep again finishes it or
 * returns the same result. Originals are in `paths.backup`, under the number of the change.
 *
 * @param {object} request
 * @param {import('../contracts.mjs').RunPaths} request.paths
 * @param {import('../contracts.mjs').Seal & { sourceKind: string }} request.seal as `seal()` returned it
 * @param {string} request.sealId the seal the user reviewed
 * @param {number[]} request.numbers
 * @param {string} request.destination the project folder, or for GitHub a new or empty folder
 * @param {(name: string) => unknown} [request.onStep] told after each step that reached the disk
 * @returns {Promise<{ written: string[], conflicts: import('../contracts.mjs').Conflict[] }>}
 */
export async function keep({ paths, seal, sealId, numbers, destination, onStep = () => {} }) {
  if (typeof sealId !== 'string' || sealId !== seal.sealId) throw new AppError('wrong-seal', 'The changes on the page are out of date. Load them again.');
  if (sealIdOf(seal) !== seal.sealId) throw new AppError('failed', 'The saved review is damaged.');
  if (seal.tooLarge) throw badRequest('This run is too large to keep changes from.', 'changes');
  const chosen = choose(seal, numbers).sort(byPath);
  const request = JSON.stringify([sealId, chosen.map((change) => change.n), destination]);

  try {
    const earlier = await readJournal(paths);
    if (earlier !== null) {
      if (earlier.request !== request) throw new AppError('busy', 'Changes from this run were already kept.');
      return await finish(paths, earlier, onStep);
    }
    // An earlier Keep saved them, and its journal was lost. A new one could not tell what is whose.
    if (await hasOriginals(paths)) throw new AppError('failed', 'The app\'s notes about an earlier Keep of this run are missing.');
    const github = seal.sourceKind === 'github';
    const target = await checkDestination(paths, destination, github);
    const exists = (await lstatOrNull(target)) !== null;
    const token = randomBytes(8).toString('hex');
    const steps = chosen.map((change) => ({
      n: change.n,
      path: change.path,
      action: change.kind === 'deleted' ? 'delete' : 'write',
      hash: change.hash,
      size: change.size,
      before: github ? null : change.before,
      executable: change.executable,
      temp: `.sandboxing-${token}-${change.n}`,
    })).sort((a, b) => (a.action === b.action ? 0 : a.action === 'delete' ? -1 : 1));

    const conflicts = await findConflicts(paths, steps, target, exists);
    if (conflicts.length > 0) return { written: [], conflicts };

    // From here on the whole intent is on disk, so finishKeep() can complete it.
    const journal = { state: 'working', untouched: true, request, destination: target, isNew: !exists, steps };
    await writeJson(paths.journal, journal);
    await onStep('journal');
    return await apply(paths, journal, onStep);
  } catch (error) {
    throw explain(error);
  }
}

const finish = (paths, journal, onStep) => (journal.state === 'done' ? journal.result : apply(paths, journal, onStep));

const NONE = 'The app has no notes about an unfinished Keep.';

/** Completes a Keep that was cut off. Safe to repeat; returns what `keep` would have returned. */
export async function finishKeep({ paths, onStep = () => {} }) {
  try {
    const journal = await readJournal(paths);
    if (journal === null) throw new AppError('not-found', NONE);
    return await finish(paths, journal, onStep);
  } catch (error) {
    throw explain(error);
  }
}

/**
 * Ends a Keep that was cut off and can never be finished, because its folder no longer exists or its
 * journal is damaged. Changes nothing outside the run, and leaves `backup` alone. `conflicts` holds
 * what was not finished, or one entry for all of it when nobody can tell. Refuses while the folder is
 * there, and while the journal only cannot be read.
 */
export async function endKeep({ paths }) {
  try {
    const journal = await readJournal(paths).catch((error) => { if (!(error instanceof AppError)) throw error; });
    if (journal === undefined || (journal === null && (await hasOriginals(paths)))) return await closeUnknown(paths);
    if (journal === null) throw new AppError('not-found', NONE);
    if (journal.state === 'done') return journal.result;
    if (!isDestinationGone(journal)) throw new AppError('busy', 'The folder is there, so keeping the files can still be finished.');
    const text = await fs.readFile(finishedFile(paths), 'utf8').catch(() => '');
    const finished = new Set([...text.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1])));
    const result = { written: [], conflicts: [] };
    for (const step of journal.steps) {
      if (finished.has(step.n)) result.written.push(step.path);
      else result.conflicts.push({ path: step.path, reason: await whyUnfinished(paths, journal, step) });
    }
    result.written.sort();
    await close(paths, journal, result);
    return result;
  } catch (error) {
    throw explain(error);
  }
}

/**
 * Ends a Keep whose journal is damaged or lost. The damaged one is copied, not renamed: without a
 * journal the run would look as if nothing was written, and Discard would delete the originals.
 */
async function closeUnknown(paths) {
  await fs.copyFile(paths.journal, path.join(paths.run, 'keep-damaged.json')).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  const result = { written: [], conflicts: [{ path: '…', reason: 'The app does not know which of the chosen files it wrote.' }] };
  await writeJson(paths.journal, { state: 'done', unknown: true, finishedAt: Date.now(), result });
  return result;
}

/** The folder is gone, so only what is saved in the run can tell how far a step came. */
async function whyUnfinished(paths, { untouched }, step) {
  if (step.before === null) return untouched === true ? 'It was not written.' : 'It was not written, as far as the app knows.';
  // Every original is backed up before it is touched.
  const saved = await lstatOrNull(path.join(paths.backup, String(step.n), path.basename(step.path)));
  if (saved === null) return 'It was not changed.';
  return 'The app was interrupted at this file, so it may have been changed. The original is in the backup folder.';
}
