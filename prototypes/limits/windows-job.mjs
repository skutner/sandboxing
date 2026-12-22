// Puts the CURRENT process into a Windows Job Object with limits. Every process
// started afterwards joins the same job, unless Windows creates it elsewhere.
// Whether MXC's sandboxed processes join is what the checks have to find out.

import os from 'node:os';
import koffi from 'koffi';

const EXTENDED_LIMITS = 9;
const CPU_RATE = 15;
const BASIC_ACCOUNTING = 1;
const PROCESS_LIST = 3;

const LIMIT_ACTIVE_PROCESS = 0x8;
const LIMIT_JOB_MEMORY = 0x200;
const LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const CPU_ENABLE = 0x1;
const CPU_HARD_CAP = 0x4;

export function enterLimitedJob({ memoryMb, cpuPercent, maxProcesses }) {
  const kernel32 = koffi.load('kernel32.dll');
  const createJob = kernel32.func('void *CreateJobObjectW(void *attributes, void *name)');
  const setInfo = kernel32.func('int SetInformationJobObject(void *job, int kind, void *info, uint32_t length)');
  const queryInfo = kernel32.func('int QueryInformationJobObject(void *job, int kind, _Out_ void *info, uint32_t length, void *returned)');
  const assign = kernel32.func('int AssignProcessToJobObject(void *job, void *process)');
  const currentProcess = kernel32.func('void *GetCurrentProcess()');
  const lastError = kernel32.func('uint32_t GetLastError()');

  const check = (ok, what) => {
    if (!ok) throw new Error(`${what} failed with Windows error ${lastError()}`);
  };

  const job = createJob(null, null);
  check(job, 'CreateJobObject');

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
    // 100 means one full core. Windows wants a share of all cores, where 10000 is everything.
    const share = Math.max(1, Math.round((cpuPercent / os.cpus().length) * 100));
    const rate = Buffer.alloc(8);
    rate.writeUInt32LE(CPU_ENABLE | CPU_HARD_CAP, 0);
    rate.writeUInt32LE(Math.min(share, 10000), 4);
    check(setInfo(job, CPU_RATE, rate, rate.length), 'Setting the CPU limit');
  }

  check(assign(job, currentProcess()), 'Joining the job');

  return {
    // The handle stays open for the life of this process; closing it ends the whole job.
    job,
    pids() {
      const list = Buffer.alloc(8 + 8 * 256);
      check(queryInfo(job, PROCESS_LIST, list, list.length, null), 'Reading the job processes');
      return Array.from({ length: list.readUInt32LE(4) }, (_, i) => Number(list.readBigUInt64LE(8 + 8 * i)));
    },
    usage() {
      const now = Buffer.alloc(144);
      check(queryInfo(job, EXTENDED_LIMITS, now, now.length, null), 'Reading the job limits');
      const accounting = Buffer.alloc(48);
      check(queryInfo(job, BASIC_ACCOUNTING, accounting, accounting.length, null), 'Reading the job usage');
      return {
        peakMemoryMb: Math.round(Number(now.readBigUInt64LE(136)) / 1048576),
        processesEver: accounting.readUInt32LE(36),
        processesNow: accounting.readUInt32LE(40),
      };
    },
  };
}
