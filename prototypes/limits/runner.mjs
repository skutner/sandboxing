// Applies the limits for this OS, then starts one sandboxed command through MXC.
// It is a separate process so that the limits never apply to the app itself.
//
//   node runner.mjs <job.json>
//
// Linux:   the caller starts this file inside a systemd scope that has the limits.
// Windows: this process joins a limited Job Object before MXC starts anything.
// macOS:   a watcher thread stops the run when it goes over.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from '@microsoft/mxc-sdk/v1';

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { limits = {} } = job;
const outcome = { platform: process.platform };

function readGroup(dir, file) {
  try {
    return fs.readFileSync(`${dir}/${file}`, 'utf8').trim();
  } catch {
    return undefined;
  }
}

async function collect(stream) {
  let text = '';
  if (stream) for await (const chunk of stream) text += chunk;
  return text.slice(-4000);
}

// Where each OS needs its own settings to start ordinary tools.
const containment = {
  darwin: () => ({ type: 'seatbelt', config: { extraMachLookups: [job.marker] } }),
  // Node resolves every parent of a script file, up to the drive root. That also exposes
  // file names everywhere below it, so the home folder is denied as a whole.
  win32: () => ({ type: 'processcontainer', config: { filesystem: { enumeratePaths: [path.parse(job.workspace).root] } } }),
  linux: () => ({ type: 'bubblewrap' }),
};
// Windows programs that load USER32, Node included, cannot start with the UI turned off.
const ui = process.platform === 'win32'
  ? { disable: false, clipboard: 'none', allowInputInjection: false }
  : { disable: true };

// With the network on, a sandbox on Linux could reach this computer and its neighbours
// through their local addresses. 10.0.2.3 is the sandbox's own name server.
const privateNetworks = [
  { cidr: '10.0.0.0/8', except: ['10.0.2.3/32'] },
  ...['100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16'].map((cidr) => ({ cidr })),
];
const egress = { default: job.network ? 'allow' : 'deny' };
if (job.network && process.platform === 'linux') egress.deny = [{ to: privateNetworks }];

let windowsJob;
let watcher;
try {
  if (process.platform === 'win32' && !job.skipLimits) {
    const { enterLimitedJob } = await import('./windows-job.mjs');
    windowsJob = enterLimitedJob(limits);
  }
  if (process.platform === 'darwin' && !job.skipLimits) {
    const { startWatcher } = await import('./macos-watcher.mjs');
    watcher = startWatcher(job.marker, limits);
    await watcher.ready;
  }

  const child = await spawn({
    command: job.command,
    workingDirectory: job.workspace,
    filesystem: { readwritePaths: [job.workspace], readonlyPaths: job.readonlyPaths, deniedPaths: process.platform === 'win32' ? [os.homedir()] : [] },
    network: { egress, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui,
    environment: job.environment,
    inheritDefaultEnvironment: true,
    timeoutMs: job.timeoutMs,
    containment: containment[process.platform](),
  });
  child.standardInput?.end();

  if (windowsJob) {
    outcome.joinedOuterJob = windowsJob.pids().includes(child.id);
  }
  const output = Promise.all([collect(child.standardOutput), collect(child.standardError)]);
  Object.assign(outcome, await child.wait());
  outcome.warnings = [...child.warnings];
  child.dispose();
  [outcome.stdout, outcome.stderr] = await Promise.race([
    output,
    new Promise((resolve) => setTimeout(() => resolve(['', 'output did not close']), 2000)),
  ]);
} catch (error) {
  outcome.error = { code: error.code, message: error.message, nativeCode: error.nativeCode, remediation: error.remediation };
}

if (watcher) outcome.usage = await watcher.finish();
if (windowsJob) outcome.usage = windowsJob.usage();
if (process.platform === 'linux') {
  const group = fs.readFileSync('/proc/self/cgroup', 'utf8').trim().split('::')[1];
  const dir = `/sys/fs/cgroup${group}`;
  outcome.usage = {
    group,
    memoryMax: readGroup(dir, 'memory.max'),
    cpuMax: readGroup(dir, 'cpu.max'),
    pidsMax: readGroup(dir, 'pids.max'),
    peakMemoryMb: Math.round(Number(readGroup(dir, 'memory.peak') ?? 0) / 1048576),
    memoryEvents: readGroup(dir, 'memory.events')?.replaceAll('\n', ', '),
    pidsEvents: readGroup(dir, 'pids.events')?.replaceAll('\n', ', '),
  };
}

fs.writeFileSync(job.resultFile, JSON.stringify(outcome, null, 2));
process.exit(0);
