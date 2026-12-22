// Starts a runner under limits, and ends a run so that nothing of it is left.
//
// Every start needs a new `ref`. Save it to disk BEFORE startRunner: after a crash it is the
// only way to find the processes again. Process IDs are never used for that, because the
// system reuses them.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { EngineError, MARKER } from '../contracts.mjs';
import { decode, encode, endingOf } from '../runner/protocol.mjs';
import * as linux from './linux.mjs';

const RUNNER = fileURLToPath(new URL('../runner/runner.mjs', import.meta.url));
const STOP_MS = 5000;
/** Extra seconds before the app ends a run whose runner no longer keeps the time. */
const TIME_MARGIN = 10;

/** @returns {import('../contracts.mjs').RunRef} */
export function newRef() {
  return refFor(`dev.sandboxing.run.${randomUUID()}`);
}

/** All names of a run follow from its marker, so the runner needs only the marker. */
export function refFor(marker, platform = process.platform) {
  if (typeof marker !== 'string' || !MARKER.test(marker)) throw new EngineError('refused', 'The run marker is not valid.');
  const id = marker.slice(-36);
  return {
    marker,
    ...(platform === 'linux' && { scope: `sandboxing-${id}` }),
    ...(platform === 'win32' && { job: `Local\\sandboxing-${id}` }),
  };
}

/** A limit of 0, or one that is not a number, would silently mean "no limit". */
export function requireLimits(limits) {
  for (const name of ['memoryMb', 'cpuPercent', 'maxProcesses', 'timeSeconds']) {
    if (limits[name] !== undefined && !(Number.isSafeInteger(limits[name]) && limits[name] > 0)) {
      throw new EngineError('refused', `The limit "${name}" is not valid.`);
    }
  }
}

/** Every limit that was asked for must be in force before the command starts. Returns `actual`. */
export function confirmLimits(asked, actual) {
  for (const name of ['memoryMb', 'cpuPercent', 'maxProcesses']) {
    if (asked[name] !== undefined && !(Math.abs(actual[name] - asked[name]) < 0.5)) {
      throw new EngineError('refused', `This computer did not apply the limit "${name}", so the command was not started.`);
    }
  }
  return actual;
}

// Nothing else of the app's environment reaches the runner.
const PASSED_ON = {
  darwin: [],
  linux: ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'],
  win32: ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
    'ProgramData', 'ProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME'],
};

/**
 * @param {import('../contracts.mjs').RunRef} ref
 * @param {Partial<import('../contracts.mjs').Limits>} limits
 *   Leave out a limit only when the user accepted that it is not available here.
 * @param {{ network?: boolean }} [options]
 */
export function launchCommand(ref, limits, { network = false } = {}) {
  requireLimits(limits);
  const names = PASSED_ON[process.platform] ?? [];
  const env = Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  env.PATH = process.platform === 'win32' ? `${process.env.SystemRoot}\\System32` : '/usr/bin:/bin:/usr/sbin:/sbin';

  let command = [process.execPath, RUNNER];
  if (process.platform === 'linux') {
    if (network) {
      // Checked before every use, because the launcher can change after the self-test.
      const { state, launcher } = linux.networkSetup();
      if (state !== 'ready' && state !== 'not-needed') throw new EngineError('unavailable', 'The network is not available here until an administrator allows it.');
      if (launcher) command = [launcher, ...command];
    }
    command = linux.scopeCommand(ref.scope, limits, command);
  }
  return { file: command[0], args: command.slice(1), env };
}

/** @returns {{ state: 'ready' | 'missing' | 'unsafe' | 'not-needed', missing: string[], steps: object[], warning?: string }} */
export function networkSetup() {
  if (process.platform !== 'linux') return { state: 'not-needed', missing: [], steps: [] };
  const { state, missing, steps } = linux.networkSetup();
  return { state, missing, steps, warning: steps.find((step) => step.warning)?.warning };
}

/** Runs inside the runner, before the engine starts. */
export async function applyInRunner(marker, limits) {
  const ref = refFor(marker);
  if (process.platform === 'linux') return linux.applyInRunner(ref.scope);
  if (process.platform === 'win32') return (await import('./windows.mjs')).applyInRunner(ref.job, limits);
  const watcher = (await import('./macos.mjs')).startWatcher(marker, limits);
  await watcher.ready;
  const { memoryMb, cpuPercent, maxProcesses } = limits;
  return { readBack: () => ({ memoryMb, cpuPercent, maxProcesses }), includes: () => true, failed: watcher.failed, current: watcher.current, finish: watcher.finish };
}

/**
 * Ends every process of a run. Safe to repeat, and safe when nothing is left.
 * `confirmed` is true only when the system answered that nothing is left; a question that
 * failed is never taken as "gone".
 * @param {import('../contracts.mjs').RunRef} ref
 * @param {{ lost?: boolean }} [options] false only when the runner itself reported the end
 */
export async function killRun(ref, { lost = true } = {}) {
  const options = { lookForMs: lost ? 1000 : 0, limitMs: STOP_MS };
  try {
    if (process.platform === 'linux') return { confirmed: await linux.stopScope(ref.scope, options) };
    if (process.platform === 'win32') return { confirmed: await (await import('./windows.mjs')).stopJob(ref.job, options) };
    return { confirmed: await (await import('./macos.mjs')).stopRun(ref.marker, options) };
  } catch {
    return { confirmed: false };
  }
}

/**
 * Starts one sandboxed command in its own runner. `done` never rejects.
 * @param {{ ref: import('../contracts.mjs').RunRef, spec: Omit<import('../contracts.mjs').EngineSpec, 'marker'>,
 *   limits: Partial<import('../contracts.mjs').Limits>, onOutput?: (stream: 'stdout' | 'stderr', data: Buffer) => void,
 *   onUsage?: (now: { memoryMb?: number, processes?: number }) => void, addedEnv?: Record<string, string> }} options `addedEnv` lets the self-test plant a marker variable
 * @returns {{ pid: number | undefined, ready: Promise<object | null>, stop: (why?: 'stopped' | 'disk' | 'time' | 'interrupted') => void,
 *   done: Promise<{ ending: string, exitCode: number | null, usage: object, warnings: string[],
 *     error?: { kind: string, message: string }, confirmed: boolean, log: string }> }}
 *   `confirmed` false means that processes may be left: call killRun again before touching the files.
 */
export function startRunner({ ref, spec, limits, onOutput = () => {}, onUsage = () => {}, addedEnv = {} }) {
  const { file, args, env } = launchCommand(ref, limits, { network: spec.network === 'on' });
  const first = encode({ type: 'start', spec: { ...spec, marker: ref.marker }, limits });
  const child = spawn(file, args, {
    env: { ...env, ...addedEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
    // A session of its own: no terminal, and Ctrl+C reaches only the app, which then stops the run.
    detached: process.platform !== 'win32',
    windowsHide: true,
    cwd: process.platform === 'win32' ? process.env.SystemRoot : '/',
  });

  let asked;
  let forced;
  let log = '';
  let ended;
  let startFailed;
  const ready = Promise.withResolvers();
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', (error) => { startFailed = error; resolve(); });
  });
  child.stdin.on('error', () => {}); // the runner is gone; `exited` says so
  child.stderr.on('data', (data) => { log = (log + data).slice(-4000); });
  // A stop that came first is final: the runner then never hears of the command.
  child.once('spawn', () => { if (asked) child.stdin.end(); else child.stdin.write(first); });

  const stop = (why = 'stopped') => {
    asked ??= why;
    if (forced) return;
    if (child.stdin.writable) child.stdin.write(encode({ type: 'stop' }));
    forced = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
  };
  const overdue = limits.timeSeconds && setTimeout(() => stop('time'), (limits.timeSeconds + TIME_MARGIN) * 1000);

  const listen = async () => {
    for await (const message of decode(child.stdout)) {
      if (message.type === 'ready') ready.resolve(message.limits);
      else if (message.type === 'output') onOutput(message.stream === 'stderr' ? 'stderr' : 'stdout', Buffer.from(message.base64, 'base64'));
      else if (message.type === 'usage') onUsage({ memoryMb: message.memoryMb, processes: message.processes });
      else if (message.type === 'ended') ended = message;
    }
  };

  const finish = async () => {
    const heard = listen().catch(() => { child.kill('SIGKILL'); }); // damaged messages: the runner cannot be trusted
    await exited;
    await Promise.race([heard, sleep(2000)]);
    clearTimeout(forced);
    clearTimeout(overdue);
    child.stdout.destroy();
    child.stderr.destroy();
    ready.resolve(null);
    const { confirmed } = await killRun(ref, { lost: !ended || Boolean(ended.error) });
    return {
      ending: endingOf(ended, asked, { log }),
      exitCode: ended?.exitCode ?? null,
      usage: ended?.usage ?? {},
      warnings: ended?.warnings ?? [],
      ...(ended?.error && { error: ended.error }),
      ...(startFailed && { error: { kind: 'unavailable', message: 'The program that sets the limits could not be started.' } }),
      confirmed,
      log,
    };
  };
  return { pid: child.pid, ready: ready.promise, stop, done: finish() };
}
