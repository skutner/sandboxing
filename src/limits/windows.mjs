// Windows: puts the CURRENT process into a Job Object with limits. Every process started
// afterwards joins the same job, so it also finds every process of the run again.

import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import koffi from 'koffi';
import { startAwakeClock } from './awake.mjs';

const BASIC_ACCOUNTING = 1;
const PROCESS_LIST = 3;
const EXTENDED_LIMITS = 9;
const CPU_RATE = 15;

const LIMIT_ACTIVE_PROCESS = 0x8;
const MEMORY_USAGE = 28;

const LIMIT_JOB_MEMORY = 0x200;
const LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const CPU_ENABLE = 0x1;
const CPU_HARD_CAP = 0x4;

const ACCESS_QUERY = 0x4;
const ACCESS_TERMINATE = 0x8;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ALREADY_EXISTS = 183;
const MAX_PROCESSES = 8192;

let functions;
function kernel32() {
  if (functions) return functions;
  const lib = koffi.load('kernel32.dll');
  functions = {
    createJob: lib.func('void *CreateJobObjectW(void *attributes, str16 name)'),
    openJob: lib.func('void *OpenJobObjectW(uint32_t access, int inherit, str16 name)'),
    terminateJob: lib.func('int TerminateJobObject(void *job, uint32_t exitCode)'),
    setInfo: lib.func('int SetInformationJobObject(void *job, int kind, void *info, uint32_t length)'),
    queryInfo: lib.func('int QueryInformationJobObject(void *job, int kind, _Out_ void *info, uint32_t length, void *returned)'),
    assign: lib.func('int AssignProcessToJobObject(void *job, void *process)'),
    currentProcess: lib.func('void *GetCurrentProcess()'),
    close: lib.func('int CloseHandle(void *handle)'),
    lastError: lib.func('uint32_t GetLastError()'),
  };
  return functions;
}

function query(job, kind, bytes) {
  const info = Buffer.alloc(bytes);
  if (!kernel32().queryInfo(job, kind, info, bytes, null)) throw new Error('The limits of this run cannot be read.');
  return info;
}

const accounting = (job) => {
  const info = query(job, BASIC_ACCOUNTING, 48);
  return { ever: info.readUInt32LE(36), now: info.readUInt32LE(40), refused: info.readUInt32LE(44) };
};

// 100 means one full core. Windows wants a share of all cores, where 10000 is everything.
const cpuShare = (cpuPercent) => Math.min(10000, Math.max(1, Math.round((cpuPercent / os.cpus().length) * 100)));

/** Creates the job, joins it and keeps it open: closing it, also by a crash, ends the run. */
export function applyInRunner(name, { memoryMb, cpuPercent, maxProcesses }) {
  const { createJob, setInfo, assign, currentProcess, lastError } = kernel32();
  const check = (ok, what) => {
    if (!ok) throw new Error(`${what} failed with Windows error ${lastError()}`);
  };

  const job = createJob(null, name);
  const created = lastError();
  if (!job) throw new Error(`Creating the job failed with Windows error ${created}`);
  if (created === ERROR_ALREADY_EXISTS) throw new Error('A job with the name of this run already exists.');

  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, 144 bytes on 64-bit Windows.
  const limits = Buffer.alloc(144);
  let flags = LIMIT_KILL_ON_JOB_CLOSE;
  if (maxProcesses) {
    flags |= LIMIT_ACTIVE_PROCESS;
    limits.writeUInt32LE(maxProcesses, 40);
  }
  if (memoryMb) {
    flags |= LIMIT_JOB_MEMORY;
    limits.writeBigUInt64LE(BigInt(memoryMb) * 1024n * 1024n, 120);
  }
  limits.writeUInt32LE(flags, 16);
  check(setInfo(job, EXTENDED_LIMITS, limits, limits.length), 'Setting the job limits');

  if (cpuPercent) {
    const rate = Buffer.alloc(8);
    rate.writeUInt32LE(CPU_ENABLE | CPU_HARD_CAP, 0);
    rate.writeUInt32LE(cpuShare(cpuPercent), 4);
    check(setInfo(job, CPU_RATE, rate, rate.length), 'Setting the CPU limit');
  }
  check(assign(job, currentProcess()), 'Joining the job');

  const pids = () => {
    const list = query(job, PROCESS_LIST, 8 + 8 * MAX_PROCESSES);
    return Array.from({ length: list.readUInt32LE(4) }, (_, i) => Number(list.readBigUInt64LE(8 + 8 * i)));
  };
  const everBefore = accounting(job).ever;
  const isAlive = (pid) => {
    try {
      return process.kill(pid, 0);
    } catch (error) {
      return error.code !== 'ESRCH'; // it may only be protected from us
    }
  };

  return {
    readBack() {
      const now = query(job, EXTENDED_LIMITS, 144);
      const set = now.readUInt32LE(16);
      const rate = query(job, CPU_RATE, 8);
      const wanted = cpuPercent ? cpuShare(cpuPercent) : 0;
      return {
        memoryMb: set & LIMIT_JOB_MEMORY ? Number(now.readBigUInt64LE(120)) / 1048576 : NaN,
        maxProcesses: set & LIMIT_ACTIVE_PROCESS ? now.readUInt32LE(40) : NaN,
        // Windows stores a rounded share, so the answer is the limit itself if the share matches.
        cpuPercent: rate.readUInt32LE(0) === (CPU_ENABLE | CPU_HARD_CAP) && rate.readUInt32LE(4) === wanted ? cpuPercent : NaN,
      };
    },
    /** Whether the command joined the job. A command that already ended is found by the count. */
    includes: (pid) => pids().includes(pid) || (!isAlive(pid) && accounting(job).ever > everBefore),
    failed: new Promise(() => {}),
    usage() {
      const now = query(job, EXTENDED_LIMITS, 144);
      const { ever, refused } = accounting(job);
      const peakBytes = Number(now.readBigUInt64LE(136));
      // Windows refuses memory instead of ending the program, and the peak counts the refused request.
      // It counts a refused process only in some cases, so a run can hit that limit and still end as `exited`.
      const stoppedFor = memoryMb && peakBytes >= memoryMb * 1048576 ? 'memory' : refused > 0 ? 'processes' : null;
      return { stoppedFor, peakMemoryMb: Math.round(peakBytes / 1048576), processesEver: ever };
    },
    current() {
      // Not every Windows version answers this question, and the number is only shown.
      let memoryMb;
      try {
        memoryMb = Math.round(Number(query(job, MEMORY_USAGE, 16).readBigUInt64LE(0)) / 1048576);
      } catch { /* the page shows no number */ }
      return { memoryMb, processes: accounting(job).now };
    },
    async finish() { return this.usage(); },
  };
}

/**
 * Ends the job. True only after it was seen gone or empty, `lookForMs` long. The job is
 * opened only here, because an open handle would keep it alive.
 */
export async function stopJob(name, { lookForMs, limitMs }) {
  if (!/^Local\\sandboxing-[0-9a-f-]{36}$/.test(name ?? '')) return false;
  const { openJob, terminateJob, close, lastError } = kernel32();
  const isEmpty = () => {
    const job = openJob(ACCESS_QUERY | ACCESS_TERMINATE, 0, name);
    if (!job) return lastError() === ERROR_FILE_NOT_FOUND;
    try {
      if (accounting(job).now === 0) return true;
      terminateJob(job, 1);
      return false;
    } catch {
      return false;
    } finally {
      close(job);
    }
  };
  const awake = startAwakeClock();
  let quietSince;
  for (;;) {
    const empty = isEmpty();
    const now = awake();
    if (empty) {
      quietSince ??= now;
      if (now - quietSince >= lookForMs) return true;
    } else {
      quietSince = undefined;
    }
    if (now >= limitMs) return false;
    await sleep(50);
  }
}
