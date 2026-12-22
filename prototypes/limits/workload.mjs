// Test programs that run INSIDE the sandbox. Each mode misbehaves in one way,
// so that a check can see whether the sandbox or a limit stopped it.
//
//   node workload.mjs <mode> <workspace> [values...]
//
// Results go to files in the workspace, because a killed process loses its output. It is
// copied elsewhere with src/inside/probe.mjs beside it, so it imports nothing from this project.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, workspace, ...values] = process.argv.slice(2);
const [value] = values;
const self = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Appends, because a process killed while rewriting a file would leave it empty.
function report(name, data) {
  fs.appendFileSync(path.join(workspace, `${name}.jsonl`), `${JSON.stringify(data)}\n`);
}

function start(args, options = {}) {
  return spawn(process.execPath, [self, ...args], { stdio: 'ignore', ...options });
}

function finished(child) {
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ error: error.code ?? error.message }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

function attempt(action) {
  try {
    action();
    return 'succeeded';
  } catch (error) {
    return error.code ?? error.message;
  }
}

const modes = {
  // Allocates and touches memory in 16 MB steps, recording how far it got.
  async alloc() {
    const target = Number(value);
    const held = [];
    for (let done = 16; done <= target; done += 16) {
      held.push(Buffer.alloc(16 * 1024 * 1024, 1));
      report('alloc', { reachedMb: done, finished: done >= target });
    }
    await sleep(1500);
    return held.length > 0 ? 0 : 1;
  },

  // Runs another mode two processes further down: this process -> child -> grandchild.
  async grandchild() {
    const result = await finished(start(['child', workspace, ...values], { stdio: 'inherit' }));
    return result.code ?? 1;
  },
  async child() {
    const [inner, ...rest] = values;
    const result = await finished(start([inner, workspace, ...rest], { stdio: 'inherit' }));
    return result.code ?? 1;
  },

  // Starts another mode from a parent that exits at once, so the process is orphaned.
  async orphan() {
    await finished(start(['abandon', workspace, ...values]));
    await sleep(8000);
    return 0;
  },
  async abandon() {
    const [inner, ...rest] = values;
    start([inner, workspace, ...rest], { detached: true }).unref();
    await sleep(200);
    return 0;
  },

  // Uses as much CPU as it can in two processes and records the CPU time received.
  async burn() {
    const seconds = Number(value);
    const results = await Promise.all([1, 2].map((id) => finished(start([`spin`, workspace, `${id}:${seconds}`]))));
    return results.every((result) => result.code === 0) ? 0 : 1;
  },
  async spin() {
    const [id, seconds] = value.split(':').map(Number);
    const began = Date.now();
    while (Date.now() - began < seconds * 1000) Math.sqrt(Math.random());
    const { user, system } = process.cpuUsage();
    report(`spin-${id}`, { cpuMs: (user + system) / 1000, wallMs: Date.now() - began });
    return 0;
  },

  // Starts many idle processes and records how many were alive together.
  async crowd() {
    const wanted = Number(value);
    let alive = 0;
    let peak = 0;
    const failures = {};
    const children = [];
    for (let i = 0; i < wanted; i += 1) {
      try {
        const child = start(['idle', workspace]);
        child.once('spawn', () => { alive += 1; peak = Math.max(peak, alive); });
        child.once('error', (error) => { failures[error.code] = (failures[error.code] ?? 0) + 1; });
        child.once('exit', () => { alive -= 1; });
        children.push(child);
      } catch (error) {
        failures[error.code] = (failures[error.code] ?? 0) + 1;
      }
      await sleep(20);
      report('crowd', { wanted, peak, alive, failures });
    }
    await sleep(1000);
    report('crowd', { wanted, peak, alive, failures });
    for (const child of children) child.kill('SIGKILL');
    return 0;
  },
  async idle() {
    await sleep(15000);
    return 0;
  },

  // Keeps writing the time, so a check can tell when it really stopped.
  async heartbeat() {
    for (let i = 0; i < 300; i += 1) {
      report('heartbeat', { at: Date.now() });
      await sleep(100);
    }
    return 0;
  },

  // Tries to reach things outside the workspace. The probe prints what happened.
  async probe() {
    process.argv = [process.argv[0], path.join(path.dirname(self), 'probe.mjs'), ...values];
    await import('./probe.mjs');
    return 0;
  },

  // Tries to get at a hidden file and a read-only file without opening them directly.
  async links() {
    const { hiddenFile, readonlyFile } = JSON.parse(fs.readFileSync(value, 'utf8'));
    const own = (name) => path.join(workspace, name);
    const read = (name) => { if (fs.readFileSync(own(name), 'utf8') !== 'original') throw new Error('other content'); };
    report('links', {
      hardLinkHidden: attempt(() => { fs.linkSync(hiddenFile, own('a')); read('a'); }),
      hardLinkReadonly: attempt(() => { fs.linkSync(readonlyFile, own('b')); fs.appendFileSync(own('b'), ''); }),
      cloneHidden: attempt(() => { fs.copyFileSync(hiddenFile, own('c'), fs.constants.COPYFILE_FICLONE); read('c'); }),
      symlinkHidden: attempt(() => { fs.symlinkSync(hiddenFile, own('d')); read('d'); }),
      writeReadonly: attempt(() => fs.appendFileSync(readonlyFile, '')),
      renameReadonly: attempt(() => fs.renameSync(readonlyFile, own('e'))), // last, because it moves the file
    });
    return 0;
  },

  // Linux: tries to raise its own memory limit through the control group files.
  async loosen() {
    const group = fs.readFileSync('/proc/self/cgroup', 'utf8').trim().split('\n').at(-1).split('::')[1];
    const candidates = JSON.parse(fs.readFileSync(path.join(workspace, 'targets.json'), 'utf8')).cgroupPaths ?? [];
    const tried = [`/sys/fs/cgroup${group}/memory.max`, ...candidates.map((dir) => `${dir}/memory.max`)];
    const results = Object.fromEntries(tried.map((file) => [file, attempt(() => fs.writeFileSync(file, 'max'))]));
    const bus = await finished(spawn('systemctl', ['--user', 'show-environment'], { stdio: 'ignore' }));
    report('loosen', { results, userServiceManager: bus.code === 0 ? 'reachable' : 'unreachable' });
    return 0;
  },
};

process.exitCode = await modes[mode]();
process.exit();
