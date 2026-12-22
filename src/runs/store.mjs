// What the app remembers: which app may use the state root, the record of every run on disk,
// and the output of a run in memory. manager.mjs decides what happens with it.

import fs from 'node:fs';
import path from 'node:path';
import koffi from 'koffi';
import { AppError, MARKER, RUN_ID, RUN_STATES } from '../contracts.mjs';
import { createVisibleStream } from '../text.mjs';
import { explain, lstatOrNull, readJson, writeJson } from '../workspace/files.mjs';
import { removeRun } from '../workspace/state-root.mjs';

const windows = process.platform === 'win32';

// ---------------------------------------------------------------------------
// One app at a time

const LOCK_EXCLUSIVE = 2;
const LOCK_NO_WAIT = 4;
/** Windows: nobody else can open the file. Node passes it on, but does not name it (UV_FS_O_EXLOCK). */
const OPEN_EXCLUSIVE = 0x10000000;

/**
 * Makes this the only app that uses the state root. Take it before recovery, which would end
 * the run of another app. The system releases it when the app dies, however it dies, so there
 * is no stale lock and no process ID to compare. Child processes do not inherit it.
 * @param {string} root
 * @returns {{ release(): void }}
 */
export function takeLock(root) {
  const running = () => new AppError('busy', 'This app is already running. Use its page, or stop it in its terminal first.');
  const { O_RDWR, O_CREAT, O_NOFOLLOW } = fs.constants;
  let file;
  try {
    file = fs.openSync(path.join(root, 'app.lock'), O_RDWR | O_CREAT | (windows ? OPEN_EXCLUSIVE : O_NOFOLLOW), 0o600);
  } catch (error) {
    // Not run on Windows yet.
    throw windows && error.code === 'EBUSY' ? running() : explain(error);
  }
  if (!windows && koffi.load(null).func('int flock(int file, int operation)')(file, LOCK_EXCLUSIVE | LOCK_NO_WAIT) !== 0) {
    const reason = koffi.errno();
    fs.closeSync(file);
    if (reason === koffi.os.errno.EWOULDBLOCK) throw running();
    throw new AppError('unavailable', `The app could not make sure that it runs only once (error ${reason}).`);
  }
  return {
    release() {
      if (file !== undefined) fs.closeSync(file);
      file = undefined;
    },
  };
}

// ---------------------------------------------------------------------------
// Records

const VERSION = 1;

/** The ids of all runs that have a folder. */
export const listRuns = (root) => fs.readdirSync(path.join(root, 'runs')).filter((name) => RUN_ID.test(name));

/**
 * The saved record of a run, or null when it has none. Throws when nobody knows which processes
 * belong to the run: an AppError when the record is damaged, and the error of the file system when
 * it only could not be read, because then it may be fine.
 */
export async function readRecord(paths) {
  const data = await readJson(paths.record);
  if (data === null && (await lstatOrNull(paths.record)) === null) return null;
  const { source, command, readable } = data?.request ?? {};
  const good = data?.version === VERSION && data.id === path.basename(paths.run) && RUN_STATES.includes(data.state)
    && Array.isArray(data.refs) && data.refs.every((ref) => MARKER.test(ref?.marker))
    && (source?.kind === 'folder' || source?.kind === 'github') && typeof command === 'string' && Array.isArray(readable);
  if (!good) throw new AppError('failed', 'The record of this run is damaged.');
  return data;
}

/**
 * The record of one run. Change `data`, then save. Writes and the deletion of the run happen
 * one after the other, so they cannot damage each other.
 */
export function createRecord(paths, data) {
  let last = Promise.resolve();
  let removed = false;
  const inTurn = (work) => {
    const result = last.then(work);
    last = result.catch(() => {});
    return result;
  };
  Object.assign(data, { version: VERSION, id: path.basename(paths.run) });
  return {
    data,
    save: () => inTurn(() => (removed ? undefined : writeJson(paths.record, data))),
    /** Deletes the whole run. Saving does nothing afterwards. */
    remove: () => inTurn(async () => {
      await removeRun(paths);
      removed = true;
    }),
  };
}

// ---------------------------------------------------------------------------
// Events and output

const FIRST_BYTES = 1024 ** 2;
const LAST_BYTES = 4 * 1024 ** 2;
const EVENT_BYTES = 100; // what an event costs besides its text, so that many tiny ones stay bounded
const BATCH_MS = 50;
const BATCH_LENGTH = 65536;

/** The first entry after number `n`, in a list sorted by number. Entries before `start` are ignored. */
function firstAfter(list, n, start = 0) {
  let [low, high] = [start, list.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (list[middle].event.n > n) high = middle;
    else low = middle + 1;
  }
  return list[low];
}

/**
 * All events of a run, numbered from 1. Of the output it keeps the first 1 MB and the last
 * 4 MB; a reader that meets the gap gets one `dropped` event with the size of what it missed.
 * Of the usage it keeps only the latest.
 * @param {{ now: () => number, firstBytes?: number, lastBytes?: number }} options
 */
export function createEventLog({ now, firstBytes = FIRST_BYTES, lastBytes = LAST_BYTES }) {
  let count = 0;
  let total = 0; // bytes of output so far
  const first = [];
  let firstSize = 0;
  let latest = [];
  let latestStart = 0; // what comes before it was dropped; removing one by one would be slow
  let latestSize = 0;
  let gap; // stands for all output that was dropped; has the number of its last piece
  let usage;
  let news = Promise.withResolvers();

  return {
    add(event) {
      count += 1;
      const bytes = event.type === 'output' ? Buffer.byteLength(event.text) : 0;
      total += bytes;
      // `total` tells a reader how much it missed.
      const entry = { event: { n: count, at: now(), ...event }, total, size: bytes + EVENT_BYTES };
      if (event.type === 'usage') {
        usage = entry;
      } else if (firstSize < firstBytes) {
        first.push(entry);
        firstSize += entry.size;
      } else {
        latest.push(entry);
        latestSize += entry.size;
        while (latestSize - latest[latestStart].size >= lastBytes) {
          const old = latest[latestStart];
          latest[latestStart] = undefined;
          latestStart += 1;
          latestSize -= old.size;
          if (old.event.type === 'output') gap = { event: { n: old.event.n, at: old.event.at, type: 'dropped' }, total: old.total };
          else first.push(old); // a change of state is never dropped
        }
        if (latestStart > latest.length / 2) {
          latest = latest.slice(latestStart);
          latestStart = 0;
        }
      }
      news.resolve();
      news = Promise.withResolvers();
    },

    /** Resolves at the next event, or when `wake` is called. */
    changed: () => news.promise,
    wake() {
      news.resolve();
      news = Promise.withResolvers();
    },

    /** One reader's position. `next()` returns undefined when there is nothing new. */
    readFrom(after) {
      let at = after;
      const isOutput = ({ event }) => event.type === 'output' || event.type === 'dropped';
      let seen = [...first, ...latest.slice(latestStart)].findLast((entry) => isOutput(entry) && entry.event.n <= after)?.total ?? 0;
      return {
        next() {
          const found = [firstAfter(first, at), firstAfter(latest, at, latestStart), gap, usage]
            .filter((entry) => entry?.event.n > at)
            .reduce((best, entry) => (best && best.event.n < entry.event.n ? best : entry), undefined);
          if (!found) return undefined;
          at = found.event.n;
          const missed = found.total - seen;
          if (isOutput(found)) seen = found.total;
          return found === gap ? { ...found.event, bytes: missed } : found.event;
        },
      };
    },
  };
}

/** Turns the raw output of one phase into events with harmless text, a few times per second. */
export function createOutput(log, phase) {
  const make = () => ({ clean: createVisibleStream(), text: '' });
  const streams = { stdout: make(), stderr: make() };
  let timer;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    for (const [stream, part] of Object.entries(streams)) {
      // With the flag `u`, no character is cut in half.
      for (const text of part.text.match(/[^]{1,65536}/gu) ?? []) log.add({ type: 'output', phase, stream, text });
      part.text = '';
    }
  };
  return {
    write(stream, data) {
      const part = streams[stream];
      part.text += part.clean.write(data);
      if (part.text.length >= BATCH_LENGTH) flush();
      else timer ??= setTimeout(flush, BATCH_MS);
    },
    end() {
      for (const part of Object.values(streams)) part.text += part.clean.end();
      flush();
    },
  };
}
