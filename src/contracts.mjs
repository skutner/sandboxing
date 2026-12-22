// Names, states, limits and shapes that several modules share. docs/SPEC.md gives the
// reasons. Change this file only together with every module that uses the changed part.

import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Errors

/** Codes an AppError can carry, with the HTTP status the server answers with. */
export const ERROR_STATUS = Object.freeze({
  'bad-request': 400, // a field is missing or out of range; `field` names it
  'not-allowed': 403,
  'not-found': 404,
  busy: 409, // another run is active, or the run is in the wrong state
  'needs-acknowledgement': 409, // `gaps` lists the control ids to acknowledge
  conflict: 409, // Keep found conflicts; nothing was written
  'wrong-seal': 409,
  'too-large': 413,
  'low-space': 507, // free some space, then try again
  unavailable: 503, // this computer cannot run the sandbox
  failed: 500,
});

/** An error whose message may be shown to the user. */
export class AppError extends Error {
  /**
   * @param {keyof typeof ERROR_STATUS} code
   * @param {string} message
   * @param {{ field?: string, gaps?: string[], conflicts?: Conflict[], cause?: unknown }} [extra]
   */
  constructor(code, message, { cause, ...extra } = {}) {
    super(message, { cause });
    this.name = 'AppError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** An error from the sandbox engine. Never carries the engine's own details, which can hold paths. */
export class EngineError extends Error {
  /** @param {'unavailable' | 'refused' | 'failed'} kind @param {string} message */
  constructor(kind, message) {
    super(message);
    this.name = 'EngineError';
    this.kind = kind;
  }
}

// ---------------------------------------------------------------------------
// Runs

export const RUN_STATES = Object.freeze([
  'preparing', 'installing', 'running', 'stopping', 'sealing', 'review',
  'keeping', 'discarding', 'done', 'failed', 'stuck',
]);

/** States in which sandboxed processes may exist. A new run is refused in these. */
export const ACTIVE_STATES = Object.freeze(['preparing', 'installing', 'running', 'stopping', 'sealing', 'stuck']);

/** Why the program ended. Anything but `exited` means that files may be cut off. */
export const ENDINGS = Object.freeze([
  'exited', 'install-failed', 'stopped', 'time', 'memory', 'processes', 'disk', 'runner-lost', 'interrupted',
]);

/** Which part of a run a sandboxed command belongs to. */
export const PHASES = Object.freeze(['probe', 'extract', 'install', 'run']);

export const RUN_ID = /^[0-9a-f]{16}$/;

/** A new marker is made for every engine start and saved before the runner starts. */
export const MARKER = /^dev\.sandboxing\.run\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Every path of one run. Only `work`, `home` and `tmp` are ever writable in the sandbox.
 * @param {string} root the state root
 * @param {string} runId
 */
export function runPaths(root, runId) {
  if (!RUN_ID.test(runId)) throw new AppError('not-found', 'There is no such run.');
  const run = path.join(root, 'runs', runId);
  const box = path.join(run, 'box');
  return Object.freeze({
    root,
    run,
    record: path.join(run, 'run.json'),
    baseline: path.join(run, 'baseline.json'),
    seal: path.join(run, 'seal.json'),
    journal: path.join(run, 'keep.json'),
    input: path.join(run, 'input'),
    blobs: path.join(run, 'blobs'),
    backup: path.join(run, 'backup'),
    sealed: path.join(run, 'sealed'),
    box,
    work: path.join(box, 'work'),
    home: path.join(box, 'home'),
    tmp: path.join(box, 'tmp'),
  });
}
/** @typedef {ReturnType<typeof runPaths>} RunPaths */

/**
 * @typedef {{ kind: 'folder', path: string } | { kind: 'github', url: string }} Source
 *
 * @typedef {object} RunRequest
 * @property {Source} source
 * @property {string} command
 * @property {string} [install] runs first, with the network on
 * @property {boolean} network whether `command` may use the network
 * @property {string[]} readable extra read-only folders
 * @property {Limits} limits
 * @property {string[]} acknowledged control ids the user accepted as "not available here"
 *
 * @typedef {object} RunRef what killRun needs to find a run again after a restart
 * @property {string} marker
 * @property {string} [scope] Linux: name of the systemd scope
 * @property {string} [job] Windows: name of the Job Object
 */

// ---------------------------------------------------------------------------
// Limits

/** @typedef {{ memoryMb: number, cpuPercent: number, maxProcesses: number, timeSeconds: number, diskMb: number }} Limits */

const linux = process.platform === 'linux';

/** 100 percent is one full core. Linux counts threads as processes. */
export const DEFAULT_LIMITS = Object.freeze({
  memoryMb: 2048,
  cpuPercent: 200,
  maxProcesses: linux ? 1024 : 128,
  timeSeconds: 600,
  diskMb: 2048,
});

/**
 * The allowed range of every limit on this computer.
 * @param {{ freeDiskMb: number, memoryMb?: number, cores?: number }} computer
 * @returns {Record<keyof Limits, { min: number, max: number }>}
 */
export function limitRanges({ freeDiskMb, memoryMb = Math.floor(os.totalmem() / 1048576), cores = os.availableParallelism() }) {
  return {
    memoryMb: { min: 256, max: memoryMb },
    cpuPercent: { min: 10, max: 100 * cores },
    maxProcesses: { min: linux ? 64 : 8, max: 4096 },
    timeSeconds: { min: 5, max: 86400 },
    diskMb: { min: 50, max: Math.max(50, Math.floor(freeDiskMb) - 1024) },
  };
}

/**
 * Returns the limits as whole numbers in range, or throws an AppError that names the field.
 * A value is never corrected silently, because the user must get the limit they asked for.
 * @param {unknown} given
 * @param {ReturnType<typeof limitRanges>} ranges
 * @returns {Limits}
 */
export function checkLimits(given, ranges) {
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    throw new AppError('bad-request', 'The limits are missing.', { field: 'limits' });
  }
  const limits = {};
  for (const [name, { min, max }] of Object.entries(ranges)) {
    const value = given[name];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new AppError('bad-request', `Choose a whole number from ${min} to ${max}.`, { field: `limits.${name}` });
    }
    limits[name] = value;
  }
  const unknown = Object.keys(given).find((name) => !(name in ranges));
  if (unknown !== undefined) throw new AppError('bad-request', 'There is no such limit.', { field: 'limits' });
  return limits;
}

// ---------------------------------------------------------------------------
// What this computer can enforce

/**
 * enforced: the operating system stops it. watched: the app notices and stops the run, so use
 * can go over first. unavailable: shown as "not available here".
 */
export const LABELS = Object.freeze(['enforced', 'watched', 'unavailable']);

export const CONTROLS = Object.freeze([
  'files', 'networkOff', 'networkOn', 'environment', 'memory', 'cpu', 'processes', 'time', 'disk',
]);

/**
 * @typedef {object} Capabilities
 * @property {boolean} canRun
 * @property {{ code: string, message: string, fix?: string }[]} refusals why nothing can run; empty when canRun
 * @property {Record<string, { label: 'enforced' | 'watched' | 'unavailable', note?: string }>} controls keyed by CONTROLS
 * @property {string[]} notes what the user must know on this OS, always shown
 * @property {{ title: string, commands: string[], undo: string[], warning?: string }[]} setup administrator steps the user may run
 * @property {{ path: string, reason: string }[]} tools folders granted read-only without asking
 * @property {boolean} npmAvailable
 * @property {{ platform: string, engine: string, engineVersion: string }} computer
 */

// ---------------------------------------------------------------------------
// Engine and runner

/**
 * @typedef {object} EngineSpec
 * @property {string} command
 * @property {string} cwd
 * @property {string[]} writable
 * @property {string[]} readable
 * @property {'off' | 'on'} network
 * @property {Record<string, string>} env the whole environment; nothing is inherited
 * @property {number} timeoutMs
 * @property {string} marker
 *
 * @typedef {object} EngineRun
 * @property {number} pid
 * @property {import('node:stream').Readable} stdout
 * @property {import('node:stream').Readable} stderr
 * @property {() => Promise<{ exitCode: number, timedOut: boolean, warnings: string[] }>} wait
 * @property {() => void} kill
 * @property {() => void} close
 */

/** One protocol message is one line of JSON, at most this long. */
export const MAX_MESSAGE_BYTES = 1048576;

/**
 * App to runner: `start` once, then maybe `stop`. End of input means that the app died.
 * Runner to app: `ready`, then `output`, then `ended`. An exit without `ended` is `runner-lost`.
 * @typedef {{ type: 'start', spec: EngineSpec, limits: Limits } | { type: 'stop' }} ToRunner
 * @typedef {{ type: 'ready', limits: Record<string, unknown> }
 *   | { type: 'output', stream: 'stdout' | 'stderr', base64: string }
 *   | { type: 'usage', memoryMb?: number, processes?: number } once a second while the command runs
 *   | { type: 'ended', exitCode: number | null, timedOut: boolean, stoppedFor: 'memory' | 'processes' | null,
 *       usage: Record<string, unknown>, warnings: string[], error?: { kind: string, message: string } }} FromRunner
 */

// ---------------------------------------------------------------------------
// Files

/** Copying in and sealing stop at these sizes. */
export const FILE_CAPS = Object.freeze({ entries: 250000, bytes: 10 * 1024 ** 3, depth: 200 });

/**
 * Paths in a manifest are relative, use `/`, and are exactly as read from the disk.
 * @typedef {{ path: string, hash: string, size: number, executable: boolean }} FileEntry `hash` names the blob
 * @typedef {{ path: string, target: string }} LinkEntry
 * @typedef {{ files: FileEntry[], links: LinkEntry[], folders: string[] }} Manifest
 * @typedef {{ path: string, reason: string }} Skipped
 *
 * @typedef {object} Change
 * @property {number} n its number in this seal
 * @property {string} path
 * @property {'added' | 'changed' | 'deleted' | 'unchanged'} kind `unchanged` only for GitHub projects
 * @property {number} size
 * @property {string | null} hash the new content, or null when deleted
 * @property {string | null} before the original content, or null when added
 * @property {boolean} executable
 * @property {string[]} risks why this file could run later on the user's computer
 * @property {boolean} keepable
 * @property {string} [reason] why it cannot be kept
 *
 * @typedef {{ sealId: string, sourceKind: 'folder' | 'github', changes: Change[], skipped: Skipped[], tooLarge: boolean }} Seal
 *   With `tooLarge`, the only choice is Discard. Keep needs the seal exactly as it was made.
 * @typedef {{ path: string, reason: string }} Conflict
 *
 * @typedef {object} Diff
 * @property {'text' | 'binary' | 'too-large' | 'link'} kind
 * @property {{ type: 'same' | 'added' | 'removed', text: string }[]} lines empty unless `text`
 * @property {boolean} complete false when part of the change is not shown
 */

// ---------------------------------------------------------------------------
// The run manager, as the server sees it

/**
 * @typedef {{ n: number, at: number } & (
 *     { type: 'state', state: string, ending?: string }
 *   | { type: 'output', phase: string, stream: 'stdout' | 'stderr', text: string }
 *   | { type: 'dropped', bytes: number }
 *   | { type: 'usage', memoryMb?: number, processes?: number, diskMb?: number })} RunEvent
 *   `text` has already been through visible().
 *
 * @typedef {object} RunView
 * @property {string} id
 * @property {string} state one of RUN_STATES
 * @property {string} [ending] one of ENDINGS; empty when the main command could not start, or when programs went on after it and were ended later
 * @property {number} [exitCode]
 * @property {RunRequest} request
 * @property {number} startedAt
 * @property {Skipped[]} skipped
 * @property {number} [notReviewed] how many files of the copy could not be read after the run, also in `skipped`
 * @property {string[]} heldBack
 * @property {string} [sealId]
 * @property {Record<string, number>} [counts] changes by kind
 * @property {string} [problem] what went wrong, for `failed`, `stuck`, and `keeping` with `journal`
 * @property {'start' | 'review' | 'discard'} [failure] what did not work, for `failed`: the program never started, its changes cannot be reviewed, or the copy could not be deleted
 * @property {string} [backupFolder] where the replaced and deleted originals are: for 7 days after a Keep, and while an interrupted one can be ended or its journal tells nothing
 * @property {string} [copyFolder] the run's copy of the project, which stays for 7 days after a Keep that could not write everything
 * @property {'damaged' | 'unreadable'} [journal] the app cannot tell what an interrupted Keep wrote. In `keeping`: `damaged`, only `endKeep` works; `unreadable`, `keep` can be tried again. In `done`, `damaged`: it was ended like that
 * @property {boolean} [canRetry] another try can help: `stop` in `stuck`, `collect` in `review` without a seal
 * @property {string} [destinationGone] the folder of an interrupted Keep that no longer exists; `endKeep` works then
 *
 * @typedef {{ folder: string, project: string, deletedAt: number }} Backup originals that a Keep replaced or
 *   deleted: where they are, the project they belong to, and when the app deletes them
 *
 * @typedef {object} RunManager every method throws AppError
 * @property {() => { capabilities: Capabilities, ranges: object, defaults: Limits, run: RunView | null, backups: Backup[] }} state
 *   `backups` holds every backup that still exists, also from runs that are no longer shown
 * @property {() => Promise<void>} checkAgain repeats the self-test
 * @property {(id: string) => Promise<void>} collect tries again to collect the changes of a run in `review` without a seal
 * @property {(id: string) => Promise<{ written: string[], conflicts: Conflict[] }>} endKeep ends an interrupted Keep whose folder no longer exists or whose journal is damaged
 * @property {(request: RunRequest) => Promise<{ id: string }>} start
 * @property {(id: string) => Promise<void>} stop
 * @property {(id: string) => Promise<void>} discard
 * @property {(id: string, after: number, signal: AbortSignal) => AsyncIterable<RunEvent>} events ends when the run leaves the active states
 * @property {(id: string, cursor: number) => { sealId: string, changes: Change[], next: number | null }} changes
 * @property {(id: string, n: number) => Promise<{ change: Change, diff: Diff }>} change
 * @property {(id: string, choice: { sealId: string, changes: number[], destination?: string }) => Promise<{ written: string[], conflicts: Conflict[] }>} keep
 */
