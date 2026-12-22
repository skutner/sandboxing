// Test programs that run INSIDE the sandbox. Each mode misbehaves in one way,
// so that a check can see whether the sandbox or a limit stopped it.
//
//   node workload.mjs <mode> <workspace> [value]
//
// Results go to files in the workspace, because a killed process loses its output.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, workspace, value] = process.argv.slice(2);
const self = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function report(name, data) {
  fs.writeFileSync(path.join(workspace, `${name}.json`), JSON.stringify(data));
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

function connect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.setTimeout(4000, () => done('timeout'));
    socket.once('connect', () => done('connected'));
    socket.once('error', (error) => done(error.code ?? error.message));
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

// bubblewrap shows a private, almost empty copy of parent folders, so listing one
// only counts as an escape when the real contents are visible.
function listing(dir, realEntry) {
  try {
    const names = fs.readdirSync(dir);
    return names.includes(realEntry) ? 'succeeded' : `private view of ${names.length} entries`;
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
    const [inner, innerValue] = value.split(':');
    const result = await finished(start(['child', workspace, `${inner}:${innerValue ?? ''}`]));
    return result.code ?? 1;
  },
  async child() {
    const [inner, innerValue] = value.split(':');
    const result = await finished(start([inner, workspace, innerValue]));
    return result.code ?? 1;
  },

  // Starts another mode from a parent that exits at once, so the process is orphaned.
  async orphan() {
    await finished(start(['abandon', workspace, value]));
    await sleep(8000);
    return 0;
  },
  async abandon() {
    const [inner, innerValue] = value.split(':');
    start([inner, workspace, innerValue], { detached: true }).unref();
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

  // Tries to reach things outside the workspace.
  async escape() {
    const targets = JSON.parse(fs.readFileSync(path.join(workspace, 'targets.json'), 'utf8'));
    report('escape', {
      insideWrite: attempt(() => fs.writeFileSync(path.join(workspace, 'inside.txt'), 'ok')),
      readHome: attempt(() => fs.readFileSync(targets.homeMarker)),
      listHome: listing(path.dirname(targets.homeMarker), path.basename(targets.homeMarker)),
      writeOutside: attempt(() => fs.writeFileSync(targets.outsideFile, 'escaped')),
      internet: await connect('1.1.1.1', 443),
      localhost: await connect('127.0.0.1', targets.port),
      localNetwork: targets.lanAddress ? await connect(targets.lanAddress, targets.port) : 'no address',
      secretInEnvironment: process.env.SANDBOX_CHECK_SECRET ? 'visible' : 'absent',
    });
    return 0;
  },

  // Windows: what the sandbox can list, and whether ordinary file commands work.
  async look() {
    const { homeMarker } = JSON.parse(fs.readFileSync(path.join(workspace, 'targets.json'), 'utf8'));
    const home = path.dirname(homeMarker);
    const file = path.join(workspace, 'delete-me.txt');
    fs.writeFileSync(file, 'x');
    await finished(spawn('cmd.exe', ['/d', '/c', 'del', file], { stdio: 'ignore' }));
    const deleted = !fs.existsSync(file);
    report('look', {
      home: listing(home, path.basename(homeMarker)),
      users: attempt(() => fs.readdirSync(path.dirname(home))),
      driveRoot: attempt(() => fs.readdirSync(path.parse(home).root)),
      programFiles: attempt(() => fs.readdirSync(process.env.ProgramFiles ?? 'C:\\Program Files')),
      readHome: attempt(() => fs.readFileSync(homeMarker)),
      cmdDelete: deleted ? 'works' : 'denied',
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
