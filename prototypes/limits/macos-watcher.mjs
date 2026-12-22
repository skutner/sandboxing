// macOS has no hard limit for a group of processes, so this worker thread watches
// the run and stops it when it goes over. It is best effort: use can overshoot
// between two looks.
//
// Finding the processes: the run's Seatbelt profile allows looking up one random
// service name that nothing else is allowed or told about. Every process in the
// run inherits that profile and cannot drop it, so "allowed our name, denied a
// different one" identifies the run, including orphans that ps cannot trace back.

import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import koffi from 'koffi';

const FILTER_GLOBAL_NAME = 2;
const NO_REPORT = 0x40000000;
const RUSAGE_V4 = 4;
const RECHECK_MS = 1000;

export function openProcessTable(marker) {
  const system = koffi.load('/usr/lib/libSystem.B.dylib');
  const listPids = system.func('int proc_listallpids(_Out_ void *buffer, int size)');
  const rusage = system.func('int proc_pid_rusage(int pid, int flavor, _Out_ void *buffer)');
  const sandboxCheck = system.func('int sandbox_check(int pid, const char *operation, int type, ...)');
  const timebase = system.func('int mach_timebase_info(_Out_ void *info)');

  const base = Buffer.alloc(8);
  timebase(base);
  const ticksToMs = base.readUInt32LE(0) / base.readUInt32LE(4) / 1e6;

  const pidBuffer = Buffer.alloc(4 * 16384);
  const usageBuffer = Buffer.alloc(1024);
  const outsiders = new Map(); // pid -> time first seen outside the run
  const type = FILTER_GLOBAL_NAME | NO_REPORT;

  const belongs = (pid) => sandboxCheck(pid, 'mach-lookup', type, 'str', marker) === 0
    && sandboxCheck(pid, 'mach-lookup', type, 'str', `${marker}.other`) === 1;

  return {
    members() {
      const count = listPids(pidBuffer, pidBuffer.length);
      const now = Date.now();
      const present = new Set();
      const found = [];
      for (let i = 0; i < count; i += 1) {
        const pid = pidBuffer.readInt32LE(i * 4);
        if (pid <= 1 || pid === process.pid) continue;
        present.add(pid);
        // A new process may not have entered its sandbox yet, so look again for a while.
        const since = outsiders.get(pid);
        if (since !== undefined && now - since > RECHECK_MS) continue;
        if (belongs(pid)) {
          outsiders.delete(pid);
          found.push(pid);
        } else if (since === undefined) {
          outsiders.set(pid, now);
        }
      }
      for (const pid of outsiders.keys()) if (!present.has(pid)) outsiders.delete(pid);
      return found;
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

// Ends everything that carries the marker, including after the watcher itself died.
export function stopRun(marker) {
  const table = openProcessTable(marker);
  const deadline = Date.now() + 5000;
  let quiet = 0;
  while (quiet < 2 && Date.now() < deadline) {
    const pids = table.members();
    signal(pids, 'SIGSTOP');
    signal(pids, 'SIGKILL');
    quiet = pids.length === 0 ? quiet + 1 : 0;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return quiet >= 2;
}

export function startWatcher(marker, limits) {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { marker, limits } });
  const ready = new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  return {
    ready,
    async finish() {
      const summary = new Promise((resolve) => worker.on('message', resolve));
      Atomics.store(new Int32Array(await ready), 0, 1);
      return summary;
    },
  };
}

if (!isMainThread && workerData?.marker) {
  const { marker, limits } = workerData;
  const table = openProcessTable(marker);
  const stopFlag = new SharedArrayBuffer(4);
  const flag = new Int32Array(stopFlag);
  const intervalMs = limits.intervalMs ?? 4;
  const windowMs = 100;

  const summary = { stoppedFor: null, peakMemoryMb: 0, peakProcesses: 0, looks: 0, slowestLookMs: 0 };
  const lastCpu = new Map();
  let windowStart = performance.now();
  let windowCpuMs = 0;
  let paused = false;

  parentPort.postMessage(stopFlag);

  while (Atomics.load(flag, 0) === 0) {
    const began = performance.now();
    const pids = table.members();
    let bytes = 0;
    for (const pid of pids) {
      const use = table.usage(pid);
      if (!use) continue;
      bytes += use.memoryBytes;
      windowCpuMs += Math.max(0, use.cpuMs - (lastCpu.get(pid) ?? 0));
      lastCpu.set(pid, use.cpuMs);
    }
    summary.peakMemoryMb = Math.max(summary.peakMemoryMb, Math.round(bytes / 1048576));
    summary.peakProcesses = Math.max(summary.peakProcesses, pids.length);
    summary.looks += 1;

    if (limits.memoryMb && bytes > limits.memoryMb * 1048576) summary.stoppedFor ??= 'memory';
    if (limits.maxProcesses && pids.length > limits.maxProcesses) summary.stoppedFor ??= 'processes';
    if (summary.stoppedFor) {
      signal(pids, 'SIGSTOP');
      signal(pids, 'SIGKILL');
    } else if (limits.cpuPercent) {
      // Once the run has used its share of this window, freeze it until the next one.
      if (began - windowStart >= windowMs) {
        const allowed = ((began - windowStart) * limits.cpuPercent) / 100;
        windowCpuMs = Math.max(0, windowCpuMs - allowed);
        windowStart = began;
      }
      const overBudget = windowCpuMs > (windowMs * limits.cpuPercent) / 100;
      if (overBudget) signal(pids, 'SIGSTOP');
      else if (paused) signal(pids, 'SIGCONT');
      paused = overBudget;
    }

    summary.slowestLookMs = Math.max(summary.slowestLookMs, Math.round(performance.now() - began));
    Atomics.wait(flag, 0, 0, intervalMs);
  }
  if (paused) signal(table.members(), 'SIGCONT');
  parentPort.postMessage(summary);
}
