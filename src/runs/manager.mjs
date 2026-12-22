// Runs one project at a time, from the copy to the review, and picks up what a crash left.
//
//   preparing -> [installing] -> running -> stopping -> sealing -> review -> keeping -> done
//
// Three rules hold everywhere:
// - The marker of a sandbox is on disk before the sandbox starts. After a crash it is the only
//   way to find the processes again.
// - The run's folders are read only after `killRun` confirmed that every process ended. Without
//   that the run is `stuck`, and no other run starts.
// - A state is claimed before the first `await`, so that two requests cannot both get it.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicableLimits, checkCapabilities, recoverSelfTest } from '../capabilities.mjs';
import {
  ACTIVE_STATES, AppError, checkLimits, CONTROLS, DEFAULT_LIMITS, EngineError, FILE_CAPS, limitRanges, runPaths,
} from '../contracts.mjs';
import { computerFacts, findSocket, grantsFor } from '../engine/policy.mjs';
import { killRun, newRef, startRunner } from '../limits/index.mjs';
import { downloadSnapshot, parseGitHubUrl } from '../source/github.mjs';
import { visible } from '../text.mjs';
import { copyIn, readBaseline } from '../workspace/copy-in.mjs';
import { diffOf } from '../workspace/diff.mjs';
import { startDiskWatch } from '../workspace/disk.mjs';
import { explain, hasOriginals, lstatOrNull, readJournal, readJson } from '../workspace/files.mjs';
import { endKeep, finishKeep, isDestinationGone, keep } from '../workspace/keep.mjs';
import { seal } from '../workspace/seal.mjs';
import { checkIdentities, createRunFolders, installTools, lockBox, openStateRoot, removeCopies, removeRun } from '../workspace/state-root.mjs';
import { createEventLog, createOutput, createRecord, listRuns, readRecord, takeLock } from './store.mjs';

const MB = 1048576;
const OVERSHOOT_MB = 1024;
/** Sealing must work after a run was stopped with less than 1 GB free, so it may go further down. */
const SEAL_FREE_MB = 256;
const EXTRACT = fileURLToPath(new URL('../inside/extract.mjs', import.meta.url));
const APP_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

/** For unpacking a GitHub project. The script has its own caps; these hold if it is tricked. */
const EXTRACT_LIMITS = Object.freeze({ memoryMb: 1024, cpuPercent: 200, maxProcesses: process.platform === 'linux' ? 256 : 32, timeSeconds: 600 });
const MAX_REPORT = MB; // characters; the script prints far less

const KEEP_BACKUPS_MS = 7 * 24 * 60 * 60 * 1000;
const CLEAN_UP_EVERY_MS = 60 * 60 * 1000;
const USAGE_EVERY_MS = 2000;
const CHANGES_PER_PAGE = 500;
const MAX_LISTED = 1000;

const UNCONFIRMED = 'The app could not confirm that every program of this run has ended.';
const LEFT_RUNNING = 'Some programs may have gone on after the command had ended, until the app ended them. Their files may be cut off.';
const MAIN_MISSING = 'The main command did not run.';
const DISK_PROBLEMS = {
  limit: 'The run wrote more than its disk limit.',
  entries: `The run made more than ${FILE_CAPS.entries} files and folders.`,
  'free-space': 'This computer has less than 1 GB of free disk space.',
  hidden: 'The run made folders that the app could not measure.',
  failed: 'The app could not measure how much the run wrote.',
};

const END = 'end'; // stands for endKeep() where Keep is remembered by what was chosen

const busy = (message) => new AppError('busy', message);
const badRequest = (field, message) => new AppError('bad-request', message, { field });

/** What to tell the user about an error. Only our own errors have a message made for them. */
function problemOf(error) {
  const known = explain(error);
  if (known instanceof AppError || known instanceof EngineError) return visible(known.message);
  return `Something went wrong inside the app: ${visible(error?.message ?? error)}`;
}

/** A list for the page. A long one is cut, and then says so. */
function shortList(items, rest = 'more entries are not listed here.') {
  if (items.length <= MAX_LISTED) return items;
  return [...items.slice(0, MAX_LISTED), { path: '…', reason: `${items.length - MAX_LISTED} ${rest}` }];
}

const quoted = (file) => (process.platform === 'win32' ? `"${file}"` : `'${file.replaceAll("'", `'\\''`)}'`);

/** Capabilities that refuse everything, for a self-test that did not even finish. */
const nothingWorks = (error) => ({
  canRun: false,
  refusals: [{ code: 'self-test', message: `The test of this computer could not be done. ${problemOf(error)}` }],
  controls: Object.fromEntries(CONTROLS.map((id) => [id, { label: 'unavailable' }])),
  notes: [],
  setup: [],
  tools: [],
  npmAvailable: false,
  computer: { platform: process.platform, engine: 'MXC', engineVersion: '' },
});

/**
 * Reads what extract.mjs reported. The archive was hostile and may have taken over the script,
 * so every part is checked, and only a complete success counts.
 * @returns {{ skipped: import('../contracts.mjs').Skipped[], bytes: number }}
 */
function readExtraction(text, { ending, exitCode, error }) {
  const failed = (why) => new AppError('failed', `The project could not be unpacked. ${why}`);
  if (error) throw failed(error.message);
  if (ending !== 'exited') throw failed(`It was stopped (${ending}).`);
  let report;
  try {
    report = JSON.parse(text);
  } catch { /* handled below */ }
  if (report?.ok !== true || exitCode !== 0) {
    const part = (value) => (typeof value === 'string' ? ` ${value.slice(0, 300)}` : '');
    throw failed(`The app refused it.${part(report?.message)}${part(report?.path)}`);
  }
  const isEntry = (entry) => typeof entry?.path === 'string' && typeof entry.reason === 'string';
  const skipped = (Array.isArray(report.skipped) ? report.skipped : []).filter(isEntry)
    .map((entry) => ({ path: entry.path, reason: visible(entry.reason.slice(0, 300)) }));
  const unlisted = Number(report.skippedCount) - skipped.length;
  if (unlisted > 0) skipped.push({ path: '…', reason: `${unlisted} more entries of the archive were left out.` });
  return { skipped, bytes: Number.isSafeInteger(report.bytes) && report.bytes > 0 ? report.bytes : 0 };
}

/**
 * Opens the state root, makes sure that this is the only app, ends and collects what an earlier
 * app left, and tests this computer. Only then does it return, so nothing can be asked before.
 *
 * @param {object} [options] everything after `version` is replaced only by tests
 * @param {string} [options.root] a state root from `openStateRoot`; by default the user's own
 * @param {string} [options.version]
 * @param {{ newRef: typeof newRef, startRunner: typeof startRunner, killRun: typeof killRun }} [options.engine]
 * @param {typeof checkCapabilities} [options.selfTest]
 * @param {() => number} [options.now]
 * @param {typeof globalThis.fetch} [options.fetch]
 * @param {typeof startDiskWatch} [options.watchDisk]
 * @param {typeof FILE_CAPS} [options.caps]
 * @param {{ freeDiskMb?: number, memoryMb?: number, cores?: number }} [options.computer] instead of this computer's real size
 * @returns {Promise<import('../contracts.mjs').RunManager & { close(): Promise<void> }>}
 */
export async function openManager({
  root: givenRoot, version = APP_VERSION, engine = { newRef, startRunner, killRun }, selfTest = checkCapabilities,
  now = Date.now, fetch = globalThis.fetch, watchDisk = startDiskWatch, caps = FILE_CAPS, computer = {},
} = {}) {
  const root = givenRoot ?? (await openStateRoot()).root;
  const lock = takeLock(root);

  let capabilities;
  let current = null; // the run that the page shows
  const waiting = []; // more unfinished runs, which only a damaged disk or an older app can leave
  const backups = new Map(); // by run: what state() lists
  let selfTestEnded = false; // the last self-test of an earlier app
  let starting = false;
  let checking;
  let closing;
  const shutdown = new AbortController(); // ends sealing, which goes on at the next start
  const tasks = new Set();

  /** Remembers work in progress, so that close() can wait for it. */
  function track(work) {
    tasks.add(work);
    const done = () => tasks.delete(work);
    work.then(done, done);
    return work;
  }

  // -------------------------------------------------------------------------
  // A run and its state

  function makeRun(paths, data) {
    return {
      paths,
      record: createRecord(paths, data),
      data,
      log: createEventLog({ now }),
      cancel: new AbortController(), // ends copying and downloading
      runner: undefined, // the sandbox that is running now
      watch: undefined,
      seal: undefined,
      keeping: undefined,
      unfinished: undefined, // what is known of an interrupted Keep: { destination, isNew, hasBackup, problem }
      discarding: undefined,
      unknown: undefined, // 'damaged' or 'unreadable' when the record tells nothing
    };
  }

  /** Changes the state in memory at once, and tells the page. */
  function show(run, state, changes = {}) {
    Object.assign(run.data, changes, { state });
    run.log.add({ type: 'state', state, ending: run.data.ending });
  }

  /**
   * show(), and saves it. A failure to save is not fatal: recovery then sees an earlier state,
   * and every state leads to the same result again. The marker is saved separately and strictly.
   */
  async function enter(run, state, changes) {
    show(run, state, changes);
    await run.record.save().catch(() => {});
  }

  const isActive = (run) => ACTIVE_STATES.includes(run?.data.state);

  /** True once a program may have changed the run's files. Before that there is nothing to review. */
  const hasRun = ({ data }) => data.phase === 'install' || data.phase === 'run';

  /** What went wrong, in one text. The phase tells whether the main command was ever started. */
  function problemIn({ state, stuck, sealProblem, problem, request, phase, ending }) {
    if (state === 'stuck') return stuck ?? UNCONFIRMED;
    if (state === 'failed') return problem;
    const missing = ['review', 'keeping', 'done'].includes(state) && request.install !== undefined && phase === 'install'
      && ending !== 'install-failed'; // those words say it already
    return [sealProblem ?? problem, missing && MAIN_MISSING].filter(Boolean).join(' ') || undefined;
  }

  function viewOf({ data, paths, keeping, unfinished, unknown }) {
    const { id, state, ending, exitCode, request, startedAt, skipped, unread = [], notReviewed, heldBack, sealId, counts } = data;
    // Asked anew each time: the folder can come back, and then the Keep can be finished.
    const interrupted = state === 'keeping' && !keeping ? unfinished : undefined;
    const gone = interrupted?.destination !== undefined && isDestinationGone(interrupted);
    const hasBackup = state === 'done' ? data.hasBackup : (gone || interrupted?.problem !== undefined) && interrupted.hasBackup;
    return {
      id, state, ending, exitCode, request, startedAt, skipped: [...skipped, ...unread], ...(notReviewed > 0 && { notReviewed }), heldBack, sealId, counts, problem: interrupted?.problem ?? problemIn(data),
      ...(hasBackup && { backupFolder: paths.backup }),
      ...((interrupted || state === 'done') && data.journal && { journal: data.journal }),
      ...(state === 'done' && data.hasCopy && { copyFolder: path.join(paths.sealed, 'work') }),
      ...(state === 'failed' && { failure: data.failure }),
      ...((gone || data.destinationGone) && { destinationGone: data.destinationGone ?? unfinished.destination }),
      ...(state === 'stuck' && { canRetry: unknown !== 'damaged' }),
      ...(state === 'review' && !sealId && { canRetry: data.canCollect === true }),
    };
  }

  /** Lists the originals of a finished Keep, until they are deleted. */
  function listBackup({ data, paths }) {
    backups.set(data.id, { folder: paths.backup, project: data.folder ?? data.request.source.url, deletedAt: data.finishedAt + KEEP_BACKUPS_MS });
  }

  function find(id) {
    if (current?.data.id !== id) throw new AppError('not-found', 'There is no such run.');
    return current;
  }

  // -------------------------------------------------------------------------
  // Ending early

  function requireGoingOn(run) {
    if (run.data.asked) throw new AppError('failed', 'The run was ended before this step.');
  }

  /** Ends whatever the run is doing. The first reason counts. */
  function ask(run, why, problem) {
    if (run.data.asked) return;
    run.data.asked = why;
    if (problem) run.data.problem = problem;
    enter(run, 'stopping');
    run.cancel.abort(new AppError('failed', 'The run was ended.'));
    run.runner?.stop(why);
  }

  // -------------------------------------------------------------------------
  // Sandboxes

  /**
   * Runs one command in a sandbox. Throws when it could not be started. Only `confirmed` in the
   * result means that all of its processes ended.
   */
  async function runPhase(run, phase, { command, limits, network = false, readable = [], tools, onOutput }) {
    const { paths, data } = run;
    requireGoingOn(run);
    const phaseBefore = data.phase;
    const ref = engine.newRef();
    const forget = () => { data.refs = data.refs.filter((other) => other !== ref); };
    data.refs.push(ref);
    data.phase = phase;
    let runner;
    try {
      await run.record.save(); // must work: without the marker on disk, a crash would lose the run
      for (const folder of readable) requireNoSocket(folder);
      const grants = grantsFor({ phase, stateRoot: root, paths, tools, network, readable }, computerFacts());
      // Nothing may change between these checks and the start.
      await lockBox(paths);
      await checkIdentities(paths, data.identities);
      requireGoingOn(run);
      runner = engine.startRunner({
        ref,
        spec: { ...grants, command, timeoutMs: limits.timeSeconds * 1000 },
        limits: applicableLimits(limits, capabilities),
        onOutput,
        onUsage: (now) => { run.using = now; },
      });
    } catch (error) {
      forget(); // nothing was started
      data.phase = phaseBefore;
      throw error;
    }
    run.runner = runner;
    const result = await runner.done;
    run.runner = undefined;
    run.using = undefined;
    if (['refused', 'unavailable'].includes(result.error?.kind)) data.phase = phaseBefore; // the engine did not let it start
    else if (phase !== 'extract') Object.assign(data, { ending: result.ending, exitCode: result.exitCode ?? undefined });
    if (result.confirmed) forget(); // otherwise finish() tries again
    return result;
  }

  /** Runs one of the user's commands and shows its output. */
  async function runCommand(run, phase, options) {
    const output = createOutput(run.log, phase);
    const { data } = run;
    try {
      const result = await runPhase(run, phase, { ...options, limits: data.request.limits, onOutput: output.write });
      for (const warning of result.warnings) output.write('stderr', Buffer.from(`The sandbox warns: ${warning}\n`));
      output.end();
      const { peakMemoryMb: memoryMb, peakProcesses: processes } = result.usage;
      run.log.add({ type: 'usage', memoryMb, processes, diskMb: Math.round(run.watch.usedMb()) });
      if (result.error) throw new AppError('failed', result.error.message);
      if (result.ending === 'processes' && process.platform !== 'darwin') {
        // These systems refuse the next process and let the program go on.
        data.problem ??= 'The program could not start more processes because of the limit, so its work may be incomplete.';
      }
      return result;
    } finally {
      output.end();
    }
  }

  // -------------------------------------------------------------------------
  // The way of a run

  async function prepareFolder({ data, paths, cancel }) {
    const { skipped, heldBack } = await copyIn({ source: { kind: 'folder', path: data.folder }, paths, signal: cancel.signal, caps });
    data.skipped = shortList([
      ...skipped,
      ...(heldBack.length > MAX_LISTED ? [{ path: '…', reason: `${heldBack.length - MAX_LISTED} more files that can hold secrets were left out.` }] : []),
    ]);
    data.heldBack = heldBack.slice(0, MAX_LISTED);
  }

  async function prepareGitHub(run) {
    const { data, paths, cancel: { signal } } = run;
    const archive = path.join(paths.input, 'project.tar.gz');
    await downloadSnapshot(parseGitHubUrl(data.request.source.url), archive, { signal, fetch });
    // Only the script that is needed, in a folder of its own.
    const tools = await installTools(root, `${version}-extract`, { 'extract.mjs': EXTRACT });
    // The project itself does not count as growth, so unpacking has a watch of its own.
    await startWatch(run, caps.bytes / MB);
    let text = '';
    const command = [computerFacts().node, path.join(tools, 'extract.mjs'), archive, paths.work].map(quoted).join(' ');
    const result = await runPhase(run, 'extract', {
      command,
      limits: EXTRACT_LIMITS,
      tools,
      onOutput: (stream, bytes) => { if (stream === 'stdout' && text.length < MAX_REPORT) text += bytes.toString('latin1'); },
    });
    stopWatch(run);
    requireGoingOn(run);
    if (!result.confirmed) { // its files are not read then
      throw new AppError('failed', ['The project could not be unpacked.', result.error?.message].filter(Boolean).join(' '));
    }
    const unpacked = readExtraction(Buffer.from(text, 'latin1').toString('utf8'), result);
    await checkIdentities(paths, data.identities);
    const { skipped } = await readBaseline({ paths, signal, caps, maxBytes: mostBytes(run, unpacked.bytes) });
    data.skipped = shortList([...unpacked.skipped, ...skipped]);
    await fs.promises.rm(archive, { force: true });
  }

  /**
   * How much storing a run may write. A sparse file takes no space until it is read, so this has
   * to be bounded. The margin lets the user review a run that went over its limit between two
   * counts.
   */
  const mostBytes = ({ data }, original) => Math.min(caps.bytes, original + (data.request.limits.diskMb + OVERSHOOT_MB) * MB);

  async function startWatch(run, limitMb) {
    const onExceeded = ({ reason }) => {
      if (!run.data.asked) run.data.diskReason = reason;
      ask(run, 'disk', DISK_PROBLEMS[reason]);
    };
    run.watch = watchDisk({ paths: run.paths, limitMb, onExceeded });
    run.usageTimer = setInterval(() => run.log.add({ type: 'usage', ...run.using, diskMb: Math.round(run.watch.usedMb()) }), USAGE_EVERY_MS);
    await run.watch.ready;
  }

  function stopWatch(run) {
    run.watch?.stop();
    clearInterval(run.usageTimer);
  }

  async function play(run) {
    const { install, command, network, limits } = run.data.request;
    await startWatch(run, limits.diskMb); // one watch for both commands, because the limit is on their sum
    if (install !== undefined) {
      requireGoingOn(run);
      enter(run, 'installing');
      const { ending, exitCode, confirmed } = await runCommand(run, 'install', { command: install, network: true });
      if (ending !== 'exited') return;
      if (exitCode !== 0) {
        run.data.ending = 'install-failed';
        return;
      }
      Object.assign(run.data, { ending: undefined, exitCode: undefined }); // those were about the install
      if (!confirmed) throw new AppError('failed', 'Programs of the install command did not end in time.');
    }
    requireGoingOn(run);
    enter(run, 'running');
    const { ending, confirmed } = await runCommand(run, 'run', { command, network, readable: run.data.readable });
    if (ending !== 'exited' || confirmed) return;
    // Something of it may still write, and is ended later. The page ticks files only after `exited`.
    run.data.ending = undefined;
    run.data.problem ??= LEFT_RUNNING;
  }

  /** The whole way of a run. Never rejects. */
  async function drive(run) {
    try {
      await (run.data.request.source.kind === 'github' ? prepareGitHub(run) : prepareFolder(run));
      await play(run);
    } catch (error) {
      // `ending` stays empty when the main command could not start: no program ended for a reason.
      if (!run.data.asked) run.data.problem ??= problemOf(error);
    }
    await finish(run);
  }

  /** Makes sure that nothing of the run is left. Otherwise the run is stuck. */
  async function confirmEnd(run) {
    const { data } = run;
    const ends = await Promise.all(data.refs.map((ref) => engine.killRun(ref).catch(() => ({ confirmed: false }))));
    data.refs = data.refs.filter((_, i) => ends[i].confirmed !== true);
    if (data.refs.length === 0) return true;
    await enter(run, 'stuck');
    return false;
  }

  /** The end of every run, also after a crash and after another try to stop it. Never rejects. */
  async function finish(run) {
    try {
      stopWatch(run);
      if (!(await confirmEnd(run))) return;
      if (!hasRun(run)) await giveUp(run);
      else await collect(run);
    } catch (error) {
      // Nobody knows how far it came, so nothing else may start before another try worked.
      await enter(run, 'stuck', { stuck: problemOf(error) });
    }
  }

  /** No program has run, so there is nothing to review. */
  async function giveUp(run) {
    const why = {
      stopped: 'You stopped the run before the program started.',
      interrupted: 'The app ended before the program started.',
    }[run.data.asked];
    // A saved problem came first: it is the reason why the run was ending when that happened.
    const problem = run.data.problem ?? why ?? 'The program did not start.';
    try {
      await run.record.remove();
      show(run, 'failed', { failure: 'start', problem });
    } catch (error) {
      await enter(run, 'failed', { failure: 'start', problem: `${problem} ${problemOf(error)}` });
    }
  }

  /** Why there is too much to review. Raising a limit helps only when that limit was the reason. */
  function tooLargeProblem({ ending, diskReason, problem }) {
    const stopped = ending === 'disk' ? `${problem} ` : '';
    if (stopped && diskReason === 'limit') return `${stopped}That is too much to review. To keep the result of such a run, raise the limit and run it again.`;
    if (stopped && diskReason === 'entries') return `${stopped}That is too much to review.`;
    return `${stopped}The run left too much to review: more than ${caps.entries} files and folders, ${caps.depth} levels of folders, ${Math.round(caps.bytes / 1024 ** 3)} GB, or its disk limit.`;
  }

  /** Turns the run's files into the list of changes. Repeats safely after a crash or an error. */
  async function collect(run) {
    const { data, paths } = run;
    data.ending ??= data.asked;
    if (closing) {
      await run.record.save().catch(() => {});
      return; // the next start of the app collects them
    }
    await enter(run, 'sealing', { sealProblem: undefined, canCollect: undefined });
    if ((await lstatOrNull(paths.sealed)) === null) {
      try {
        await checkIdentities(paths, data.identities);
      } catch (error) {
        // Whatever took the folder's place did not come from this run. It is not deleted here,
        // because on Windows an ordinary program can replace its own folder.
        await enter(run, 'failed', { failure: 'review', problem: `${problemOf(error)} What is left is in ${visible(paths.run)} until you start another run.` });
        return;
      }
    }
    try {
      const baseline = await readJson(paths.baseline);
      if (baseline === null) throw new AppError('failed', 'The list of the original files is missing.');
      const original = baseline.files.reduce((sum, file) => sum + file.size, 0);
      run.seal = await seal({
        paths, identities: data.identities, baseline, sourceKind: data.request.source.kind, signal: shutdown.signal, caps,
        maxBytes: mostBytes(run, original), minFreeMb: SEAL_FREE_MB,
      });
    } catch (error) {
      if (closing) return;
      await enter(run, 'review', {
        sealId: undefined, canCollect: true, sealProblem: `The changes could not be collected yet. ${problemOf(error)} Until then the files stay in ${visible(paths.run)}.`,
      });
      return;
    }
    const { sealId, changes, skipped, tooLarge } = run.seal;
    if (tooLarge) {
      await enter(run, 'review', { sealProblem: tooLargeProblem(data) });
      return;
    }
    const counts = {};
    for (const { kind } of changes) counts[kind] = (counts[kind] ?? 0) + 1;
    await enter(run, 'review', {
      sealId,
      counts,
      notReviewed: skipped.length,
      unread: shortList(skipped.map((entry) => ({ path: entry.path, reason: `After the run it could not be reviewed. ${visible(entry.reason)}` }))),
    });
  }

  // -------------------------------------------------------------------------
  // Starting

  function rangesNow() {
    const disk = fs.statfsSync(root);
    return limitRanges({ freeDiskMb: (disk.bavail * disk.bsize) / MB, ...computer });
  }

  /** A socket in a shared folder could reach a service outside the sandbox. */
  function requireNoSocket(folder) {
    let socket;
    try {
      socket = findSocket(folder);
    } catch (error) {
      throw badRequest('readable', error instanceof EngineError ? error.message : 'A part of this folder cannot be checked, so it cannot be shared.');
    }
    if (socket) throw badRequest('readable', `This folder has a connection to another program in it (${visible(path.relative(folder, socket))}), so it cannot be shared.`);
  }

  async function realFolder(folder, field) {
    try {
      const real = await fs.promises.realpath(folder);
      if ((await fs.promises.stat(real)).isDirectory()) return real;
    } catch { /* handled below */ }
    throw badRequest(field, 'This folder does not exist or cannot be opened.');
  }

  /** Checks everything that can be checked without copying. Returns what the record needs. */
  async function checkRequest(id, { source, command, install, network, readable = [], limits, acknowledged = [] }) {
    const { canRun, refusals, controls } = capabilities;
    if (!canRun) throw new AppError('unavailable', `This computer cannot run the sandbox. ${visible(refusals[0]?.message ?? '')}`);
    for (const [field, text] of [['command', command], ...(install === undefined ? [] : [['install', install]])]) {
      if (typeof text !== 'string' || text.trim() === '' || text.includes('\0')) throw badRequest(field, 'Type a command.');
    }
    if (controls.networkOn.label === 'unavailable' && (network || install !== undefined)) {
      throw badRequest(network ? 'network' : 'install', `The network is not available here, and installing needs it too. ${visible(controls.networkOn.note ?? '')}`);
    }
    const checked = checkLimits(limits, rangesNow());
    const gaps = ['memory', 'cpu', 'processes', 'time', 'disk'].filter((name) => controls[name].label === 'unavailable' && !acknowledged.includes(name));
    if (gaps.length > 0) throw new AppError('needs-acknowledgement', 'Some limits are not available here. Accept that first.', { gaps });

    let folder;
    if (source?.kind === 'github') parseGitHubUrl(source.url);
    else if (source?.kind === 'folder') folder = await realFolder(source.path, 'source.path');
    else throw badRequest('source', 'Choose a folder or a GitHub project.');

    const shared = [];
    for (const item of readable) shared.push(await realFolder(item, 'readable'));
    try {
      // The same decision as before the start, so that a bad folder is refused now.
      grantsFor({ phase: 'run', stateRoot: root, paths: runPaths(root, id), network, readable: shared }, computerFacts());
    } catch (error) {
      if (error instanceof EngineError) throw badRequest('readable', error.message);
      throw error;
    }
    shared.forEach(requireNoSocket);
    const request = { source, command, ...(install !== undefined && { install }), network: network === true, readable, limits: checked, acknowledged };
    return { request, folder, readable: shared };
  }

  async function begin(request) {
    const id = randomBytes(8).toString('hex');
    const checked = await checkRequest(id, request);
    const paths = runPaths(root, id);
    let run;
    try {
      const { identities } = await createRunFolders(root, id);
      run = makeRun(paths, { ...checked, state: 'preparing', phase: null, refs: [], identities, startedAt: now(), skipped: [], heldBack: [] });
      await run.record.save();
    } catch (error) {
      await removeRun(paths).catch(() => {}); // recovery removes what is left
      throw explain(error);
    }
    if (current?.data.state === 'failed') track(current.record.remove()).catch(() => {}); // what an earlier run left behind
    current = run;
    show(run, 'preparing');
    track(drive(run));
    if (closing) ask(run, 'interrupted');
    return { id };
  }

  // -------------------------------------------------------------------------
  // After the review

  /** Deletes a run. The state is on disk first, so an interrupted deletion goes on at the next start. */
  async function deleteRun(run) {
    const before = run.data.state;
    show(run, 'discarding');
    if ((await stateAfterKeep(run)) !== 'review') {
      // `backup` can hold the only copy of the user's files.
      await enter(run, 'keeping');
      throw busy('Keeping files from this run was interrupted, so it cannot be discarded.');
    }
    if (before !== 'discarding') { // otherwise it is on disk already
      try {
        await run.record.save();
      } catch (error) {
        // After a crash, half of the files would look like the result of the run.
        await enter(run, before);
        throw explain(error);
      }
    }
    try {
      await run.record.remove();
    } catch (error) {
      show(run, 'failed', { failure: 'discard', problem: problemOf(error) }); // not saved: the next start tries again
      throw explain(error);
    }
    show(run, 'done', { sealId: undefined });
  }

  /** What the user must know when the journal of an interrupted Keep tells nothing. */
  function lostJournal({ paths }, error, hasBackup) {
    const [journal, backup] = [paths.journal, paths.backup].map((name) => visible(name));
    const originals = hasBackup
      ? `This folder can hold the only copy of files that it replaced or deleted: ${backup}. The app deletes it 7 days after this run is closed.`
      : `There are no saved originals in ${backup}.`;
    return error
      ? `The app cannot read its notes about this, so it does not know which of the chosen files are in your folder. ${problemOf(error)} Make sure that you can read this file, then try again: ${journal}. If that is not possible, replace it with an empty file of the same name, then try again. ${originals}`
      : `The app's notes about this are damaged or missing, so it cannot finish, and it does not know which of the chosen files are in your folder. ${originals}`;
  }

  /** Where the journal of Keep says that the run is. */
  async function stateAfterKeep(run) {
    const { paths, data } = run;
    const hasBackup = await hasOriginals(paths);
    let journal;
    let unreadable;
    try {
      journal = await readJournal(paths);
    } catch (error) {
      if (!(error instanceof AppError)) unreadable = error;
    }
    // Keep never leaves originals without a journal, so that one was lost.
    if (journal === null && hasBackup) journal = undefined;
    run.unfinished = undefined;
    data.journal = journal === undefined ? (unreadable ? 'unreadable' : 'damaged') : journal?.unknown && 'damaged';
    if (journal === null) return 'review'; // nothing was written
    if (journal?.state === 'done') return 'done';
    run.unfinished = journal
      ? { destination: journal.destination, isNew: journal.isNew, hasBackup }
      : { hasBackup, problem: lostJournal(run, unreadable, hasBackup) };
    return 'keeping';
  }

  /** The Keep is over. `conflicts` holds what could not be written, and is undefined when that is not known. */
  async function concludeKeep(run, conflicts) {
    const { paths, data } = run;
    // Nothing can be kept from this run any more. What could not be written stays with the
    // backups, and so does a copy that resists: the changes themselves are kept.
    const hasCopy = conflicts?.length > 0 && (await lstatOrNull(path.join(paths.sealed, 'work')).catch(() => null)) !== null;
    await enter(run, 'done', { finishedAt: now(), hasBackup: await hasOriginals(paths), hasCopy });
    if (data.hasBackup) listBackup(run);
    if (conflicts?.length === 0) track(removeCopies(paths)).catch(() => {});
  }

  /** Does something with a Keep, and then takes the state of the run from the journal. */
  async function writeChanges(run, work) {
    const before = run.data.state;
    if (before === 'review') await enter(run, 'keeping');
    let result;
    try {
      result = await work();
      return result;
    } finally {
      if (before !== 'done') {
        const state = await stateAfterKeep(run);
        if (state === 'done') {
          await concludeKeep(run, result?.conflicts);
        } else if (state === 'review' && before === 'keeping') {
          await finish(run); // after a restart only the seal on disk has the list of changes
        } else {
          await enter(run, state);
        }
      }
    }
  }

  /** One at a time. A second click, or Finish while it still works, gets the same answer. */
  async function keepOnce(run, key, work) {
    const result = track(writeChanges(run, work));
    run.keeping = { key, result };
    try {
      return await result;
    } finally {
      run.keeping = undefined;
    }
  }

  /** Deletes finished runs, with their backups, after seven days. */
  async function removeOldBackups() {
    for (const id of listRuns(root)) {
      const paths = runPaths(root, id);
      const data = await readRecord(paths).catch(() => null);
      if (data?.state !== 'done' || !(now() - data.finishedAt >= KEEP_BACKUPS_MS)) continue;
      if (current?.data.id === id) current = null;
      backups.delete(id); // even if a part of it stays for now
      await removeRun(paths).catch(() => {}); // tried again later
    }
  }

  // -------------------------------------------------------------------------
  // Recovery

  /**
   * A run whose record tells nothing. Without the markers nobody can tell whether its programs
   * still run, so it blocks other runs, and nothing of it is changed. The folder can hold the only
   * copy of a file, so the user hears that before anything about deleting.
   */
  async function showUnknown(run, error) {
    const { paths } = run;
    const [folder, backup, record] = [paths.run, paths.backup, paths.record].map((name) => visible(name));
    const kept = (await lstatOrNull(paths.journal).catch(() => true)) !== null || (await hasOriginals(paths));
    run.unknown = error instanceof AppError ? 'damaged' : 'unreadable';
    const originals = 'It can hold the only copy of files that were replaced or deleted in your project.';
    show(run, 'stuck', {
      stuck: run.unknown === 'unreadable'
        ? `The app could not read the record of an earlier run, so it cannot find its programs. ${problemOf(error)} The run itself may be fine, so do not delete it. Make sure that you can read ${record}, then try again.${kept ? ` The folder ${backup} is part of it. ${originals}` : ''}`
        : `The record of an earlier run is damaged, so the app cannot find its programs. ${kept
          ? `First save a copy of this folder in another place: ${backup}. ${originals} Then`
          : 'What the run made is only in its folder, so first save what you still need. Then'} restart the computer, and after that delete this folder: ${folder}`,
    });
    return run;
  }

  /**
   * Brings one saved run into a state that the page can show, or returns null when it is over.
   * @param {string} id
   * @param {object} [run] an unknown run whose record is read once more
   */
  async function recover(id, run) {
    const paths = runPaths(root, id);
    if (!run) {
      const request = { source: { kind: 'folder', path: paths.run }, command: '(unknown)', network: false, readable: [], limits: DEFAULT_LIMITS, acknowledged: [] };
      run = makeRun(paths, { request, state: 'stuck', refs: [], startedAt: now(), skipped: [], heldBack: [] });
      run.record.save = async () => {}; // it must never replace the record on disk
    }
    let data;
    try {
      data = await readRecord(paths);
      // Nobody but the user can have removed it, because the app deletes it last.
      if (data === null && (await hasOriginals(paths))) throw new AppError('failed', 'The record of this run is missing.');
    } catch (error) {
      return showUnknown(run, error);
    }
    if (data === null) {
      // The record is written before anything starts and deleted last. Only the self-test has none.
      if (selfTestEnded) await removeRun(paths).catch(() => {});
      return null;
    }
    Object.assign(run, { data, record: createRecord(paths, data), unknown: undefined });
    if (data.state === 'done') {
      if (await hasOriginals(paths)) listBackup(run);
      const journal = await readJournal(paths).catch(() => null);
      // The deletion of the copies was cut off or failed. After a conflict they stay on purpose.
      if (journal?.state === 'done' && journal.result.conflicts.length === 0) track(removeCopies(paths)).catch(() => {});
      return null;
    }
    if (data.state === 'failed') {
      show(run, 'failed');
      return run;
    }
    if (['review', 'keeping', 'discarding'].includes(data.state)) {
      const state = await stateAfterKeep(run);
      if (state === 'done' && data.journal) { // it was closed with a damaged journal, and only the record was not saved
        await concludeKeep(run);
        return null;
      }
      if (data.state === 'discarding') return deleteRun(run).then(() => null, () => run);
      if (state !== 'review') {
        // The journal has everything that Finish needs, and Finish shows what was written.
        run.seal = await readJson(paths.seal).catch(() => undefined);
        await enter(run, 'keeping');
      } else if ((await lstatOrNull(paths.seal).catch(() => null)) !== null) {
        await finish(run); // finds the seal that is there
      } else {
        show(run, 'sealing');
        track(finish(run)); // can take long, and closing the app can end it
      }
      return run;
    }
    // While it was sealing, the programs had ended already, for a reason that is saved.
    if (data.state !== 'sealing') data.asked ??= 'interrupted';
    show(run, 'stopping', { stuck: undefined });
    if (!(await confirmEnd(run))) return run;
    if (hasRun(run)) track(finish(run)); // the processes are gone; collecting can take long
    else await finish(run);
    return run;
  }

  async function recoverAll() {
    selfTestEnded = await recoverSelfTest(root);
    await removeOldBackups();
    const runs = [];
    for (const id of listRuns(root)) runs.push(await recover(id));
    // A run that may still have processes comes first. `start` lets nothing pass before the rest.
    const rank = ({ data: { state } }) => ['stuck', 'stopping', 'sealing', 'keeping', 'review', 'failed'].indexOf(state);
    const found = runs.filter(Boolean).sort((a, b) => rank(a) - rank(b) || b.data.startedAt - a.data.startedAt);
    current = found.shift() ?? null;
    for (const run of found) {
      if (run.data.state === 'failed') track(run.record.remove()).catch(() => {}); // was shown before
      else waiting.push(run);
    }
  }

  async function runSelfTest() {
    try {
      capabilities = await selfTest({ root, version });
    } catch (error) {
      capabilities = nothingWorks(error);
    }
  }

  // -------------------------------------------------------------------------

  let cleanUp;
  try {
    await recoverAll();
    await runSelfTest();
    cleanUp = setInterval(() => track(removeOldBackups()).catch(() => {}), CLEAN_UP_EVERY_MS);
    cleanUp.unref();
  } catch (error) {
    await Promise.allSettled(tasks);
    lock.release();
    throw explain(error);
  }

  function requireOpen() {
    if (closing) throw new AppError('unavailable', 'The app is closing.');
  }

  return {
    state() {
      const ranges = rangesNow();
      const defaults = Object.fromEntries(Object.entries(DEFAULT_LIMITS)
        .map(([name, value]) => [name, Math.min(ranges[name].max, Math.max(ranges[name].min, value))]));
      return { capabilities, ranges, defaults, run: current && viewOf(current), backups: [...backups.values()].sort((a, b) => b.deletedAt - a.deletedAt) };
    },

    async checkAgain() {
      requireOpen();
      if (starting || isActive(current) || waiting.some(isActive)) throw busy('Wait until the run has ended.');
      checking ??= track(runSelfTest().finally(() => { checking = undefined; }));
      await checking;
    },

    async start(request) {
      requireOpen();
      if (checking) throw busy('Wait until the test of this computer has finished.');
      if (starting || isActive(current)) throw busy('Another run is not finished yet.');
      if (current && !['done', 'failed'].includes(current.data.state)) throw busy('Keep or discard the changes of the last run first.');
      if (waiting.length > 0) {
        current = waiting.shift();
        throw busy('There is another run from earlier. Load this page again to finish it first.');
      }
      starting = true;
      try {
        return await track(begin(request));
      } finally {
        starting = false;
      }
    },

    async stop(id) {
      const run = find(id);
      const { state } = run.data;
      if (['preparing', 'installing', 'running'].includes(state)) ask(run, 'stopped');
      if (state !== 'stuck') return; // it is ending already, or over
      requireOpen();
      if (run.unknown) {
        show(run, 'stopping'); // so that only one of two clicks reads it again
        if ((await track(recover(id, run))) === null) show(run, 'done');
        return;
      }
      // `asked` stays as it is: the command itself had ended before, and this ends only what it left.
      enter(run, 'stopping', { stuck: undefined });
      track(finish(run));
    },

    async collect(id) {
      const run = find(id);
      if (run.data.state === 'sealing') return;
      if (run.data.state !== 'review' || !run.data.canCollect) throw busy('The changes of this run are not waiting to be collected.');
      requireOpen();
      show(run, 'sealing');
      track(finish(run));
    },

    async discard(id) {
      const run = find(id);
      const { state } = run.data;
      if (state === 'done') return;
      if (isActive(run)) throw busy('Stop the run first.');
      if (state === 'keeping') throw busy('Files from this run are being kept. Let that finish first.');
      requireOpen();
      run.discarding ??= track(deleteRun(run).finally(() => { run.discarding = undefined; }));
      await run.discarding;
    },

    events(id, after, signal) {
      const run = find(id);
      const { log } = run;
      return (async function* read() {
        const reader = log.readFrom(after);
        signal.addEventListener('abort', log.wake, { once: true });
        try {
          while (!signal.aborted) {
            const changed = log.changed(); // asked first, so that nothing falls between
            const event = reader.next();
            if (event) yield event;
            else if (!isActive(run) || closing) return;
            else await changed;
          }
        } finally {
          signal.removeEventListener('abort', log.wake);
        }
      }());
    },

    changes(id, cursor) {
      const { data, seal: sealed } = find(id);
      if (!data.sealId || !sealed || !['review', 'keeping', 'done'].includes(data.state)) throw busy('This run has no changes to review.');
      const end = cursor + CHANGES_PER_PAGE;
      // Names stay as they are: the server cleans them, after it looked for hidden characters.
      return { sealId: sealed.sealId, changes: sealed.changes.slice(cursor, end), next: end < sealed.changes.length ? end : null };
    },

    async change(id, n) {
      const { data, seal: sealed, paths } = find(id);
      if (!data.sealId || !sealed || !['review', 'keeping'].includes(data.state)) throw busy('This run has no changes to review.');
      const change = sealed.changes.find((other) => other.n === n);
      if (!change) throw new AppError('not-found', 'There is no such change.');
      return { change, diff: await diffOf({ paths, change }) };
    },

    async keep(id, { sealId, changes, destination }) {
      const run = find(id);
      const { data } = run;
      if (!data.sealId || !['review', 'keeping', 'done'].includes(data.state)) throw busy('This run has nothing to keep.');
      if (sealId !== data.sealId) throw new AppError('wrong-seal', 'The changes on the page are out of date. Load them again.');
      if (!Array.isArray(changes)) throw badRequest('changes', 'Choose at least one change.');
      let target = destination;
      if (data.request.source.kind === 'folder') {
        if (destination !== undefined && destination !== data.folder && destination !== data.request.source.path) {
          throw badRequest('destination', 'Changes can only go back to the folder they came from.');
        }
        target = data.folder;
      }
      const key = JSON.stringify([changes.toSorted((a, b) => a - b), target]);
      if (run.keeping) {
        if (run.keeping.key === END || (changes.length > 0 && run.keeping.key !== key)) throw busy('Other files from this run are being kept right now.');
        return run.keeping.result;
      }
      if (changes.length > 0 && !run.seal) throw busy('Finish what was chosen before the app ended first.');
      requireOpen();
      // After an interrupted Keep, an empty list means: finish what was chosen then.
      const finishes = changes.length === 0 && data.state !== 'review';
      return keepOnce(run, key, () => (finishes
        ? finishKeep({ paths: run.paths })
        : keep({ paths: run.paths, seal: run.seal, sealId, numbers: changes, destination: target })));
    },

    async endKeep(id) {
      const run = find(id);
      if (run.keeping?.key === END) return run.keeping.result;
      if (run.data.state !== 'keeping' || run.keeping) throw busy('This run has no interrupted Keep that could be ended.');
      requireOpen();
      return keepOnce(run, END, async () => {
        const result = await endKeep({ paths: run.paths }); // looks for the folder once more
        run.data.destinationGone = run.unfinished?.destination;
        return result;
      });
    },

    /** Ends the run, waits until everything is safe on disk, and lets another app start. */
    close() {
      closing ??= (async () => {
        clearInterval(cleanUp);
        for (const run of [current, ...waiting]) {
          if (!run) continue;
          if (['preparing', 'installing', 'running'].includes(run.data.state)) ask(run, 'interrupted');
          run.log.wake();
        }
        shutdown.abort(new AppError('failed', 'The app is closing.'));
        while (tasks.size > 0) await Promise.allSettled(tasks);
        lock.release();
      })();
      return closing;
    },
  };
}
