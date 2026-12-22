// macOS has no hard limit for a group of processes, so a worker thread watches the run and
// stops it when it goes over. It is best effort: use can overshoot between two looks.
//
// Finding the processes: the run's sandbox profile allows looking up one random service
// name, the marker, that nothing else is allowed or told about. Every process in the run
// inherits that profile and cannot drop it, so "allowed our name, denied a different one"
// identifies the run, including orphans that ps cannot trace back.

import { setTimeout as sleep } from 'node:timers/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import koffi from 'koffi';
import { MARKER } from '../contracts.mjs';
import { startAwakeClock } from './awake.mjs';

const FILTER_GLOBAL_NAME = 2;
const NO_REPORT = 0x40000000;
const RUSAGE_V4 = 4;
const SHORT_INFO = 13; // PROC_PIDT_SHORTBSDINFO
const SHORT_INFO_BYTES = 64;
const RECHECK_MS = 1000;
const MAX_PIDS = 65536; // macOS allows far fewer; a full buffer would mean a cut-off list

let system;
function load() {
  if (system) return system;
  const lib = koffi.load('/usr/lib/libSystem.B.dylib');
  const timebase = Buffer.alloc(8);
  lib.func('int mach_timebase_info(_Out_ void *info)')(timebase);
  system = {
    listPids: lib.func('int proc_listallpids(_Out_ void *buffer, int size)'),
    pidInfo: lib.func('int proc_pidinfo(int pid, int flavor, uint64_t arg, _Out_ void *buffer, int size)'),
    rusage: lib.func('int proc_pid_rusage(int pid, int flavor, _Out_ void *buffer)'),
    sandboxCheck: lib.func('int sandbox_check(int pid, const char *operation, int type, ...)'),
    ticksToMs: timebase.readUInt32LE(0) / timebase.readUInt32LE(4) / 1e6,
  };
  return system;
}

/**
 * @param {string} marker
 * @param {object} [lib] the system calls; only tests replace them
 */
export function openProcessTable(marker, lib = load()) {
  if (!MARKER.test(marker)) throw new Error('The run marker is not valid.');
  const { listPids, pidInfo, rusage, sandboxCheck, ticksToMs } = lib;
  const pidBuffer = Buffer.alloc(4 * MAX_PIDS);
  const infoBuffer = Buffer.alloc(SHORT_INFO_BYTES);
  const usageBuffer = Buffer.alloc(1024);
  const outsiders = new Map(); // pid -> time first seen outside the run
  let lastFullLook = -Infinity;
  const allowed = (pid, name) => sandboxCheck(pid, 'mach-lookup', FILTER_GLOBAL_NAME | NO_REPORT, 'str', name);

  // Measured on macOS 27.3: a zombie and an unused process ID answer 1 to every name and
  // have no info. A question that fails answers -1.
  const isLiveAndOurs = (pid) => pidInfo(pid, SHORT_INFO, 0n, infoBuffer, SHORT_INFO_BYTES) === SHORT_INFO_BYTES
    && infoBuffer.readUInt32LE(36) === process.getuid();

  /** true: in the run. false: not. undefined: the question failed. */
  const belongs = (pid) => {
    const own = allowed(pid, marker);
    if (own === 1) return false;
    const other = own === 0 ? allowed(pid, `${marker}.other`) : -1;
    if (other === 0) return false;
    return other === 1 ? true : undefined;
  };

  return {
    /**
     * `complete` is false when a process of the run could have been missed. Only a complete
     * look may be taken as proof that nothing is left. Every look with `everything` asks
     * about every process again; without it, known outsiders are asked once a second.
     */
    look({ everything = false } = {}) {
      const count = listPids(pidBuffer, pidBuffer.length);
      const now = performance.now();
      const askAll = everything || now - lastFullLook > RECHECK_MS;
      if (askAll) lastFullLook = now;
      const present = new Set();
      const members = [];
      let complete = count > 0 && count < MAX_PIDS;
      for (let i = 0; i < count; i += 1) {
        const pid = pidBuffer.readInt32LE(i * 4);
        present.add(pid);
        if (pid <= 1 || pid === process.pid) continue;
        // A new process may not have entered its sandbox yet, so look again for a while.
        const since = outsiders.get(pid);
        if (!askAll && since !== undefined && now - since > RECHECK_MS) continue;
        const answer = belongs(pid);
        if (answer) {
          outsiders.delete(pid);
          members.push(pid);
        } else if (answer === undefined) {
          // A run cannot change user, so only our own live processes can matter.
          if (isLiveAndOurs(pid)) complete = false;
        } else if (since === undefined) {
          outsiders.set(pid, now);
        }
      }
      if (!present.has(process.pid)) complete = false;
      for (const pid of outsiders.keys()) if (!present.has(pid)) outsiders.delete(pid);
      return { members, complete };
    },
    usage(pid) {
      if (rusage(pid, RUSAGE_V4, usageBuffer) !== 0) return undefined;
      return {
        cpuMs: Number(usageBuffer.readBigUInt64LE(16) + usageBuffer.readBigUInt64LE(24)) * ticksToMs,
        memoryBytes: Number(usageBuffer.readBigUInt64LE(72)),
      };
    },
  };
}

function signal(pids, name) {
  for (const pid of pids) {
    try { process.kill(pid, name); } catch { /* it already exited */ }
  }
}

/**
 * Ends everything that carries the marker, including after the watcher itself died.
 * True only after at least two complete looks in a row found nothing.
 * @param {string} marker
 * @param {{ lookForMs?: number, limitMs?: number, table?: ReturnType<typeof openProcessTable>, send?: typeof signal }} [options]
 *   `lookForMs`: how long nothing may show up. After a lost runner a process can still appear.
 */
export async function stopRun(marker, { lookForMs = 1000, limitMs = 5000, table = openProcessTable(marker), send = signal } = {}) {
  const awake = startAwakeClock();
  let quietLooks = 0;
  let quietSince;
  for (;;) {
    const { members, complete } = table.look({ everything: true });
    // Freeze all of them first, so that none can start another while the rest are ended.
    send(members, 'SIGSTOP');
    send(members, 'SIGKILL');
    const now = awake();
    if (members.length > 0 || !complete) {
      quietLooks = 0;
    } else {
      quietLooks += 1;
      if (quietLooks === 1) quietSince = now;
      if (quietLooks >= 2 && now - quietSince >= lookForMs) return true;
    }
    if (now >= limitMs) return false;
    await sleep(quietLooks > 0 ? 50 : 10);
  }
}

/**
 * Watches the run from a separate thread. `failed` rejects when the watching itself stops,
 * and then the caller has to end the run, because nothing limits it any more.
 */
export function startWatcher(marker, limits) {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { marker, limits } });
  let finished = false;
  const failed = new Promise((_, reject) => {
    worker.once('error', reject);
    worker.once('exit', () => { if (!finished) reject(new Error('Watching the limits stopped.')); });
  });
  failed.catch(() => {}); // `ready` and `finish` report it too
  const message = () => new Promise((resolve) => worker.once('message', resolve));
  const ready = Promise.race([message(), failed]);
  let shared; // [stop, memory in MB, processes]
  ready.then((buffer) => { shared = new Int32Array(buffer); }, () => {});
  return {
    ready: ready.then(() => {}),
    failed,
    current: () => (shared ? { memoryMb: Atomics.load(shared, 1), processes: Atomics.load(shared, 2) } : {}),
    async finish() {
      const flag = new Int32Array(await ready);
      const summary = message();
      Atomics.store(flag, 0, 1);
      const result = await Promise.race([summary, failed]);
      finished = true;
      return result;
    },
  };
}

function watch({ marker, limits }) {
  const table = openProcessTable(marker);
  const stopFlag = new SharedArrayBuffer(12);
  const flag = new Int32Array(stopFlag);
  const intervalMs = 4;
  const windowMs = 100;

  const summary = { stoppedFor: null, peakMemoryMb: 0, peakProcesses: 0, looks: 0, slowestLookMs: 0 };
  const lastCpu = new Map();
  let lastComplete = performance.now();
  let windowStart = performance.now();
  let windowCpuMs = 0;
  let paused = false;

  parentPort.postMessage(stopFlag);

  while (Atomics.load(flag, 0) === 0) {
    const began = performance.now();
    const { members, complete } = table.look();
    if (complete) lastComplete = began;
    else if (began - lastComplete > RECHECK_MS) throw new Error('The list of running programs cannot be read.');
    let bytes = 0;
    for (const pid of members) {
      const use = table.usage(pid);
      if (!use) continue;
      bytes += use.memoryBytes;
      windowCpuMs += Math.max(0, use.cpuMs - (lastCpu.get(pid) ?? 0));
      lastCpu.set(pid, use.cpuMs);
    }
    summary.peakMemoryMb = Math.max(summary.peakMemoryMb, Math.round(bytes / 1048576));
    summary.peakProcesses = Math.max(summary.peakProcesses, members.length);
    summary.looks += 1;
    Atomics.store(flag, 1, Math.round(bytes / 1048576));
    Atomics.store(flag, 2, members.length);

    if (limits.memoryMb && bytes > limits.memoryMb * 1048576) summary.stoppedFor ??= 'memory';
    if (limits.maxProcesses && members.length > limits.maxProcesses) summary.stoppedFor ??= 'processes';
    if (summary.stoppedFor) {
      signal(members, 'SIGSTOP');
      signal(members, 'SIGKILL');
    } else if (limits.cpuPercent) {
      // Once the run has used its share of this window, freeze it until the next one.
      if (began - windowStart >= windowMs) {
        const allowance = ((began - windowStart) * limits.cpuPercent) / 100;
        windowCpuMs = Math.max(0, windowCpuMs - allowance);
        windowStart = began;
      }
      const overBudget = windowCpuMs > (windowMs * limits.cpuPercent) / 100;
      if (overBudget) signal(members, 'SIGSTOP');
      else if (paused) signal(members, 'SIGCONT');
      paused = overBudget;
    }

    summary.slowestLookMs = Math.max(summary.slowestLookMs, Math.round(performance.now() - began));
    Atomics.wait(flag, 0, 0, intervalMs);
  }
  if (paused) signal(table.look().members, 'SIGCONT');
  parentPort.postMessage(summary);
}

if (!isMainThread && workerData?.marker) watch(workerData);
