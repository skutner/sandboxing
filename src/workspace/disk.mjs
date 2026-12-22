// Watches how much a run writes. It notices, it does not prevent: use can go over the limit
// for up to one interval plus the time of one count.

import * as fs from 'node:fs/promises';
import path from 'node:path';
import { FILE_CAPS } from '../contracts.mjs';
import { big, runAll, sameFile } from './files.mjs';

const MB = 1048576;

/**
 * Adds up the sizes in a folder. The program is still running, so entries can disappear. An
 * entry that is there but cannot be measured makes `hidden` true: it could hold any amount.
 */
async function measure(top, maxEntries) {
  let bytes = 0;
  let entries = 0;
  let hidden = false;
  await runAll([Buffer.from(top)], async (full, add) => {
    if (entries > maxEntries) return;
    try {
      const stat = await fs.lstat(full, big); // links and junctions are counted, never entered
      bytes += Number(stat.size);
      if (!stat.isDirectory()) return;
      const names = [];
      for await (const entry of await fs.opendir(full, { encoding: 'buffer', bufferSize: 256 })) {
        entries += 1;
        if (entries > maxEntries) return;
        names.push(entry.name);
      }
      // If a link took the folder's place meanwhile, these names are not from the run.
      const again = await fs.lstat(full, big);
      if (!again.isDirectory() || !sameFile(again, stat)) return;
      // Kept as bytes, so that a name that is not Unicode cannot hide a file.
      for (const name of names) add(Buffer.concat([full, Buffer.from(path.sep), name]));
    } catch (error) {
      if (error.syscall === undefined) throw error;
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') hidden = true;
    }
  }, 8);
  return { bytes, entries, hidden };
}

/**
 * Counts `box` now, then every two seconds. Start it before the program starts, and use one
 * watch for the whole run, because the limit is on growth since the first count.
 * @param {object} options
 * @param {{ box: string, run: string }} options.paths
 * @param {number} options.limitMb
 * @param {(why: { reason: 'limit' | 'entries' | 'free-space' | 'hidden' | 'failed', usedMb: number }) => void} options.onExceeded
 *   called at most once. `hidden`: a part of `box` could not be measured in two counts in a
 *   row, by its permissions or a path that is too long. Once can be an ordinary test program.
 * @param {{ intervalMs?: number, maxEntries?: number, minFreeMb?: number, freeMb?: () => Promise<number> }} [options.settings]
 * @returns {{ usedMb: () => number, stop: () => void, ready: Promise<void> }}
 *   `ready` settles after the first count; wait for it before starting the program
 */
export function startDiskWatch({ paths, limitMb, onExceeded, settings = {} }) {
  const { intervalMs = 2000, maxEntries = FILE_CAPS.entries, minFreeMb = 1024 } = settings;
  const freeMb = settings.freeMb ?? (async () => {
    const disk = await fs.statfs(paths.run);
    return (disk.bavail * disk.bsize) / MB;
  });
  let start = null;
  let used = 0;
  let wasHidden = false;
  let stopped = false;
  let timer;

  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  const count = async () => {
    let reason = null;
    try {
      const { bytes, entries, hidden } = await measure(paths.box, maxEntries);
      start ??= bytes;
      used = Math.max(0, bytes - start) / MB;
      if (entries > maxEntries) reason = 'entries';
      else if (used > limitMb) reason = 'limit';
      else if (hidden && wasHidden) reason = 'hidden';
      else if ((await freeMb()) < minFreeMb) reason = 'free-space';
      wasHidden = hidden;
    } catch {
      reason = 'failed'; // a watch that cannot count must not let the run go on unwatched
    }
    if (stopped) return;
    if (reason === null) {
      timer = setTimeout(count, intervalMs);
      return;
    }
    stop();
    onExceeded({ reason, usedMb: used });
  };
  return { usedMb: () => used, stop, ready: count() };
}
