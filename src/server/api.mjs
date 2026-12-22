// What each API call accepts and returns. http.mjs has already checked who is asking.
//
// Everything a run can influence goes through visible() here, on its way out, whether or not the
// manager already did that. Requests are rebuilt field by field, so an unknown field is an error
// and never something the manager silently ignores.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError, checkLimits, CONTROLS, RUN_ID } from '../contracts.mjs';
import { hasEscapeSequence, visible, visibleLines } from '../text.mjs';

const MAX_PATH = 4096;
const MAX_READABLE = 32;
const MAX_FOLDERS = 1000;
const MAX_FOLDER_ENTRIES = 50000;
const NAME_RISK = 'Its name contains hidden characters.';

const bad = (field, message) => new AppError('bad-request', message, { field });
const noSuchPage = () => new AppError('not-found', 'There is no such address.');

/** Applies visible() to every string inside a value. */
function inert(value, clean = visible) {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map((item) => inert(item, clean));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [visible(key), inert(item, clean)]));
}

function onlyFields(body, allowed, prefix = '') {
  const unknown = Object.keys(body).find((name) => !allowed.includes(name));
  if (unknown !== undefined) throw bad(visible(prefix + unknown), 'This field is not known.');
}

function text(value, field, message) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0') || !value.isWellFormed()) {
    throw bad(field, message);
  }
  return value;
}

function folderPath(value, field) {
  text(value, field, 'Choose a folder.');
  if (value.length > MAX_PATH) throw bad(field, 'This path is too long.');
  if (!path.isAbsolute(value)) throw bad(field, 'Give the full path of the folder, starting from the top of the disk.');
  return value;
}

function list(value, field, most) {
  if (!Array.isArray(value) || value.length > most || new Set(value).size !== value.length) {
    throw bad(field, `Give a list of at most ${most} different items.`);
  }
  return value;
}

const wrongChoice = () => bad('changes', 'Choose files from this review only, in order and each one once.');

function sourceOf(source) {
  if (source?.kind === 'folder') {
    onlyFields(source, ['kind', 'path'], 'source.');
    return { kind: 'folder', path: folderPath(source.path, 'source.path') };
  }
  if (source?.kind === 'github') {
    onlyFields(source, ['kind', 'url'], 'source.');
    // The GitHub source decides exactly which addresses are accepted.
    const url = text(source.url, 'source.url', 'Paste the address of a GitHub project.').trim();
    if (!url.startsWith('https://github.com/') || url.length > 300) {
      throw bad('source.url', 'The address must look like https://github.com/owner/project.');
    }
    return { kind: 'github', url };
  }
  throw bad('source', 'Choose a folder or a GitHub project.');
}

function runRequest(body, ranges) {
  onlyFields(body, ['source', 'command', 'install', 'network', 'readable', 'limits', 'acknowledged']);
  const request = {
    source: sourceOf(body.source),
    command: text(body.command, 'command', 'Type the command to run.'),
  };
  if (body.install !== undefined) request.install = text(body.install, 'install', 'Type an install command, or leave it out.');
  if (typeof body.network !== 'boolean') throw bad('network', 'Choose whether the program may use the network.');
  request.network = body.network;
  request.readable = list(body.readable, 'readable', MAX_READABLE).map((item) => folderPath(item, 'readable'));
  request.limits = checkLimits(body.limits, ranges);
  request.acknowledged = list(body.acknowledged, 'acknowledged', CONTROLS.length);
  if (!request.acknowledged.every((id) => CONTROLS.includes(id))) throw bad('acknowledged', 'There is no such control.');
  return request;
}

/**
 * Turns numbers and [from, to] pairs into plain numbers. They must rise without overlap and stay
 * within the seal, so a small request can never become a longer list than the seal itself.
 */
function changeNumbers(given, count) {
  const numbers = [];
  let last = 0; // the first change has number 1
  if (!Array.isArray(given)) throw wrongChoice();
  for (const item of given) {
    const [from, to] = Array.isArray(item) && item.length === 2 ? item : [item, item];
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from <= last || to < from || to > count) {
      throw wrongChoice();
    }
    for (let n = from; n <= to; n += 1) numbers.push(n);
    last = to;
  }
  return numbers;
}

function keepChoice(body, run) {
  onlyFields(body, ['sealId', 'changes', 'destination']);
  const choice = { sealId: text(body.sealId, 'sealId', 'Load the changes again before keeping them.') };
  // Numbers from an older seal must not be measured against this one.
  if (choice.sealId !== run.sealId) throw new AppError('wrong-seal', 'The files changed since you looked at them. Review them again.');
  const count = Object.values(run.counts ?? {}).reduce((sum, some) => sum + some, 0);
  choice.changes = changeNumbers(body.changes, count);
  // After an interrupted Keep, an empty list means: finish what was already chosen.
  if (choice.changes.length === 0 && run.state !== 'keeping') throw bad('changes', 'Choose at least one file to keep.');
  if (body.destination !== undefined) choice.destination = folderPath(body.destination, 'destination');
  return choice;
}

function wholeNumber(value, field) {
  if (!/^\d{1,15}$/.test(value)) throw bad(field, 'This must be a whole number.');
  return Number(value);
}

/** Subfolders for the picker. Only real folders: a link could lead somewhere unexpected. */
async function subfolders(given) {
  const folder = path.resolve(given === undefined ? os.homedir() : folderPath(given, 'path'));
  if (visible(folder) !== folder) {
    throw bad('path', 'This folder’s path contains a character the sandbox cannot handle safely. Rename it.');
  }
  const folders = [];
  let complete = true;
  try {
    let seen = 0;
    for await (const entry of await fs.opendir(folder)) {
      seen += 1;
      if (folders.length >= MAX_FOLDERS || seen > MAX_FOLDER_ENTRIES) {
        complete = false;
        break;
      }
      if (!entry.isDirectory()) continue;
      // Without a path the page shows the name but cannot open it: sending the changed name back
      // would name another folder.
      const name = visible(entry.name);
      folders.push(name === entry.name ? { name, path: path.join(folder, name) } : { name });
    }
  } catch (error) {
    const reason = { ENOENT: 'There is no such folder.', ENOTDIR: 'This is not a folder.' }[error.code];
    throw bad('path', reason ?? 'This folder cannot be opened.');
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(folder);
  return { path: folder, parent: parent === folder ? null : parent, folders, complete };
}

function shownChange(change) {
  // A hidden character can disguise what a file is, so such a name is always looked at first.
  const risks = visible(change.path) === change.path ? change.risks : [...change.risks, NAME_RISK];
  return inert({ ...change, risks });
}

/** @param {{ manager: import('../contracts.mjs').RunManager }} parts */
export function createApi({ manager }) {
  const accepted = { status: 202, body: {} };
  const kept = new Set(); // runs from which something reached the user's folder
  let keepsAtWork = 0;

  /**
   * The files that Keep deletes instead of writing. Undefined when that is not known, as after a
   * restart, when only the manager's journal is left.
   */
  function deletedPaths(id) {
    const paths = new Set();
    try {
      for (let cursor = 0; cursor !== null;) {
        const page = manager.changes(id, cursor);
        for (const { path: name, kind } of page.changes) if (kind === 'deleted') paths.add(name);
        cursor = page.next;
      }
    } catch (error) {
      if (error instanceof AppError) return undefined;
      throw error;
    }
    return paths;
  }

  /** Runs `work`, which keeps files or ends a Keep, and answers with what reached the folder. */
  async function keep(id, work) {
    const deleted = deletedPaths(id);
    keepsAtWork += 1;
    try {
      const { written, conflicts } = await work();
      if (written.length > 0) kept.add(id);
      else if (conflicts.length > 0 && manager.state().run?.state === 'review') {
        // Only then is the folder as it was. After a crash a file can have been changed before.
        throw new AppError('conflict', 'Nothing was written, because some files are in the way or have changed.', { conflicts });
      }
      return { written, deleted: deleted && written.filter((name) => deleted.has(name)), conflicts };
    } finally {
      keepsAtWork -= 1;
    }
  }

  const events = async function* (id, after, signal) {
    for await (const event of manager.events(id, after, signal)) yield inert(event, visibleLines);
  };

  /** Runs one call. `lines` in the result means that the answer is a stream. */
  async function call({ method, path: address, query, body, signal }) {
    const route = `${method} ${address}`;
    if (route === 'GET /api/state') {
      const { capabilities, ranges, defaults, run, backups } = manager.state();
      // Setup commands can span lines, and come from the app itself.
      // The state "keeping" alone does not tell a Keep at work from one that was interrupted.
      const keeps = { atWork: keepsAtWork > 0, done: kept.has(run?.id) };
      return { status: 200, body: { capabilities: inert(capabilities, visibleLines), ranges, defaults, run: inert(run), keeps, backups: inert(backups) } };
    }
    if (route === 'POST /api/capabilities/check') {
      onlyFields(body, []);
      await manager.checkAgain();
      return accepted;
    }
    if (route === 'POST /api/folders') {
      onlyFields(body, ['path']);
      return { status: 200, body: await subfolders(body.path) };
    }
    if (route === 'POST /api/runs') {
      const { id } = await manager.start(runRequest(body, manager.state().ranges));
      return { status: 201, body: { id } };
    }

    const [, id, action, number] = /^\/api\/runs\/([^/]+)\/([a-z]+)(?:\/([^/]+))?$/.exec(address) ?? [];
    if (id === undefined) throw noSuchPage();
    if (!RUN_ID.test(id)) throw new AppError('not-found', 'There is no such run.');
    const task = `${method} ${action}${number === undefined ? '' : '/n'}`;

    if (task === 'POST stop' || task === 'POST discard') {
      onlyFields(body, []);
      await manager[action](id);
      // Another tab may have kept files first. Then the user's folder is not as it was.
      return action === 'discard' ? { status: 202, body: { kept: kept.has(id) } } : accepted;
    }
    if (task === 'POST collect') {
      onlyFields(body, []);
      await manager.collect(id);
      return accepted;
    }
    if (task === 'POST end') {
      onlyFields(body, []);
      return { status: 200, body: inert(await keep(id, () => manager.endKeep(id))) };
    }
    if (task === 'GET events') {
      const after = wholeNumber(query.get('after') ?? '0', 'after');
      if (manager.state().run?.id !== id) throw new AppError('not-found', 'There is no such run.');
      return { lines: events(id, after, signal) };
    }
    if (task === 'GET changes') {
      const page = await manager.changes(id, wholeNumber(query.get('cursor') ?? '0', 'cursor'));
      return { status: 200, body: { sealId: page.sealId, changes: page.changes.map(shownChange), next: page.next } };
    }
    if (task === 'GET changes/n') {
      const { change, diff } = await manager.change(id, wholeNumber(number, 'n'));
      // A sequence that is left out can hide what is inside it, so the diff is then not complete.
      const complete = diff.complete && !diff.lines.some((line) => hasEscapeSequence(line.text));
      return { status: 200, body: { change: shownChange(change), diff: inert({ ...diff, complete }) } };
    }
    if (task === 'POST keep') {
      const { run } = manager.state();
      if (run?.id !== id) throw new AppError('not-found', 'There is no such run.');
      const choice = keepChoice(body, run);
      return { status: 200, body: inert(await keep(id, () => manager.keep(id, choice))) };
    }
    throw noSuchPage();
  }

  return async function api(request) {
    try {
      return await call(request);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      const { code, message, field, gaps, conflicts } = error;
      throw new AppError(code, visible(message), inert({ field, gaps, conflicts }));
    }
  };
}
