// Shows one change from the blobs. It never reads the project or the run's folders.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { AppError } from '../contracts.mjs';
import { blobPath } from './files.mjs';

const MAX_INPUT = 1048576; // of each side; larger files are not compared at all
const MAX_BYTES = 200 * 1024; // of the lines that are shown
export const MAX_LINES = 5000;
const MAX_EDITS = 1000; // beyond this the changed part is shown as removed, then added
const CONTEXT = 3;

/** The text, or why it cannot be shown as text. An absent side is an empty text. */
async function readSide(paths, hash) {
  if (hash === null) return { text: '' };
  const handle = await fs.open(blobPath(paths, hash), 'r');
  let bytes;
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, MAX_INPUT) + 1);
    let length = 0;
    for (let read = 1; read > 0 && length < buffer.length; length += read) {
      read = (await handle.read(buffer, length, buffer.length - length, length)).bytesRead;
    }
    bytes = buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
  if (bytes.includes(0)) return { problem: 'binary' };
  if (bytes.length > MAX_INPUT) return { problem: 'too-large' };
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new AppError('failed', 'The stored copy of this file is damaged.');
  try {
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { problem: 'binary' };
  }
}

/** A line break at the end shows as an empty last line, so that adding or removing it is visible. */
const linesOf = (text) => (text === '' ? [] : text.split('\n'));

/** The shortest edit between two lists (Myers), or null when it takes more than `limit` edits. */
function shortestEdit(a, b, limit) {
  const offset = limit + 1;
  const reach = new Int32Array(2 * limit + 3);
  const history = [];
  for (let edits = 0; edits <= limit; edits += 1) {
    history.push(reach.slice(offset - edits - 1, offset + edits + 2));
    for (let k = -edits; k <= edits; k += 2) {
      const down = k === -edits || (k !== edits && reach[offset + k - 1] < reach[offset + k + 1]);
      let x = down ? reach[offset + k + 1] : reach[offset + k - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      reach[offset + k] = x;
      if (x >= a.length && x - k >= b.length) return walkBack(a, b, history);
    }
  }
  return null;
}

function walkBack(a, b, history) {
  const lines = [];
  let x = a.length;
  let y = b.length;
  for (let edits = history.length - 1; edits > 0; edits -= 1) {
    const at = (k) => history[edits][k + edits + 1];
    const k = x - y;
    const down = k === -edits || (k !== edits && at(k - 1) < at(k + 1));
    const afterEdit = down ? at(k + 1) : at(k - 1) + 1;
    while (x > afterEdit) {
      x -= 1;
      y -= 1;
      lines.push({ type: 'same', text: a[x] });
    }
    if (down) lines.push({ type: 'added', text: b[--y] });
    else lines.push({ type: 'removed', text: a[--x] });
  }
  while (x > 0) lines.push({ type: 'same', text: a[--x] });
  return lines.reverse();
}

function compareLines(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const oldPart = a.slice(start, a.length - end);
  const newPart = b.slice(start, b.length - end);
  const same = (text) => ({ type: 'same', text });
  const middle = (oldPart.length > 0 && newPart.length > 0 && shortestEdit(oldPart, newPart, MAX_EDITS))
    || [...oldPart.map((text) => ({ type: 'removed', text })), ...newPart.map((text) => ({ type: 'added', text }))];
  return [...a.slice(0, start).map(same), ...middle, ...a.slice(a.length - end).map(same)];
}

/** Leaves out long unchanged stretches, and says how many lines they had. */
function shorten(lines) {
  const near = new Uint8Array(lines.length);
  for (const [i, line] of lines.entries()) {
    if (line.type !== 'same') near.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1);
  }
  const result = [];
  for (let i = 0; i < lines.length; ) {
    let end = i;
    while (end < lines.length && !near[end]) end += 1;
    if (end - i > 1) result.push({ type: 'same', text: `[${end - i} unchanged lines are not shown here]` });
    else if (end > i) result.push(lines[i]);
    i = end;
    if (i < lines.length) result.push(lines[i++]);
  }
  return result;
}

const fits = (lines) => lines.length <= MAX_LINES && lines.reduce((sum, line) => sum + Buffer.byteLength(line.text) + 1, 0) <= MAX_BYTES;

/** Keeps the start. A line that does not fit is cut, so one huge line still shows something. */
function cut(lines) {
  const result = [];
  let room = MAX_BYTES;
  for (const line of lines.slice(0, MAX_LINES)) {
    const size = Buffer.byteLength(line.text) + 1;
    if (size > room) {
      result.push({ type: line.type, text: Buffer.from(line.text).subarray(0, room).toString('utf8').replace(/\uFFFD$/, '') });
      break;
    }
    result.push(line);
    room -= size;
  }
  return result;
}

/**
 * @param {{ paths: import('../contracts.mjs').RunPaths, change: import('../contracts.mjs').Change }} request
 * @returns {Promise<import('../contracts.mjs').Diff>}
 */
export async function diffOf({ paths, change }) {
  // Only a link has no content of its own although it exists, or existed without any.
  if (change.hash === null && (change.kind !== 'deleted' || change.before === null)) return { kind: 'link', lines: [], complete: true };
  const [before, after] = await Promise.all([readSide(paths, change.before), readSide(paths, change.hash)]);
  const problem = [before.problem, after.problem];
  for (const kind of ['binary', 'too-large']) if (problem.includes(kind)) return { kind, lines: [], complete: false };

  let lines = compareLines(linesOf(before.text), linesOf(after.text));
  if (!fits(lines)) lines = shorten(lines);
  if (fits(lines)) return { kind: 'text', lines, complete: true };
  return { kind: 'text', lines: cut(lines), complete: false };
}
