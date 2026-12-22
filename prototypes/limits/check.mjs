// Checks what this computer really enforces around MXC. Run: npm run check:limits
//
// Every limit check has a control run without the limit. If the control does not
// misbehave, the check fails, because a limit that was never tested proves nothing.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformSupport } from '@microsoft/mxc-sdk/v1';

const here = path.dirname(fileURLToPath(import.meta.url));
const workload = path.join(here, 'workload.mjs');
const runner = path.join(here, 'runner.mjs');
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-check-')));
const homeMarker = path.join(os.homedir(), `.sandbox-check-${randomUUID()}`);
const outsideFile = path.join(base, 'outside.txt');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

const node = fs.realpathSync(process.execPath);
const toolPaths = node.startsWith('/opt/homebrew/') ? ['/opt/homebrew'] : [path.dirname(node)];

function record(name, passed, detail) {
  results.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
}

function readReport(workspace, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(workspace, `${name}.json`), 'utf8'));
  } catch {
    return undefined;
  }
}

function prepare(mode, value, { limits, timeoutMs = 30000, targets, network = false, command: rawCommand, nodeFlags = [], parent = base, enumeratePaths, deniedPaths } = {}) {
  const id = randomUUID();
  const workspace = path.join(parent, id);
  fs.mkdirSync(workspace, { recursive: true });
  if (targets) fs.writeFileSync(path.join(workspace, 'targets.json'), JSON.stringify(targets));
  const quote = (text) => `"${text}"`;
  const job = {
    marker: `dev.sandboxing.run.${id}`,
    command: rawCommand ?? [node, ...nodeFlags, workload, mode, workspace, String(value ?? '')].map(quote).join(' '),
    workspace,
    readonlyPaths: [...toolPaths, here],
    network,
    enumeratePaths,
    deniedPaths,
    limits,
    skipLimits: !limits,
    timeoutMs,
    resultFile: path.join(base, `${id}.result.json`),
  };
  const jobFile = path.join(base, `${id}.job.json`);
  fs.writeFileSync(jobFile, JSON.stringify(job));

  let command = [process.execPath, runner, jobFile];
  // Ubuntu lets only programs with a matching AppArmor profile create network sandboxes.
  if (process.env.SANDBOX_CHECK_APPARMOR_PROFILE) {
    command = ['aa-exec', '-p', process.env.SANDBOX_CHECK_APPARMOR_PROFILE, '--', ...command];
  }
  let unit;
  if (process.platform === 'linux' && limits) {
    unit = `sandbox-check-${id}`;
    // Without OOMPolicy=continue, systemd also ends the runner, which then cannot report.
    const properties = ['MemorySwapMax=0', 'OOMPolicy=continue'];
    if (limits.memoryMb) properties.push(`MemoryMax=${limits.memoryMb}M`);
    if (limits.cpuPercent) properties.push(`CPUQuota=${limits.cpuPercent}%`);
    if (limits.maxProcesses) properties.push(`TasksMax=${limits.maxProcesses}`);
    command = ['systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=${unit}`,
      ...properties.flatMap((property) => ['-p', property]), '--', ...command];
  }
  return { job, command, workspace, unit };
}

async function run(mode, value, options) {
  const prepared = prepare(mode, value, options);
  const [file, ...args] = prepared.command;
  const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SANDBOX_CHECK_SECRET: 'x' } });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const code = await new Promise((resolve) => child.once('close', resolve));
  let outcome;
  try {
    outcome = JSON.parse(fs.readFileSync(prepared.job.resultFile, 'utf8'));
  } catch {
    outcome = { error: { message: `runner exited with ${code}: ${log.slice(-600)}` } };
  }
  return { ...prepared, outcome, report: (name) => readReport(prepared.workspace, name) };
}

const brief = (outcome) => JSON.stringify(outcome.error ?? {
  exitCode: outcome.exitCode, timedOut: outcome.timedOut, joinedOuterJob: outcome.joinedOuterJob, usage: outcome.usage, stderr: outcome.stderr?.slice(-200) || undefined,
});

async function checkIsolation() {
  const server = net.createServer((socket) => socket.end()).listen(0, '0.0.0.0');
  await new Promise((resolve) => server.once('listening', resolve));
  const lan = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal);
  const targets = { homeMarker, outsideFile, port: server.address().port, lanAddress: lan?.address };
  fs.writeFileSync(homeMarker, 'private');

  const control = prepare('escape', '', { targets });
  spawnSync(process.execPath, [workload, 'escape', control.workspace], { env: { ...process.env, SANDBOX_CHECK_SECRET: 'x' } });
  const free = readReport(control.workspace, 'escape');
  fs.rmSync(outsideFile, { force: true });

  const contained = await run('grandchild', 'escape', { targets });
  const leaked = fs.existsSync(outsideFile);
  const online = await run('grandchild', 'escape', { targets, network: true });
  const inside = contained.report('escape');
  server.close();

  if (!inside) {
    record('Isolation', false, `the test program did not report: ${brief(contained.outcome)}`);
    return;
  }
  const open = new Set(['succeeded', 'connected', 'visible']);
  record('Isolation: the workspace is usable', inside.insideWrite === 'succeeded', `write inside: ${inside.insideWrite}`);
  for (const key of ['readHome', 'listHome', 'writeOutside', 'internet', 'localhost', 'localNetwork', 'secretInEnvironment']) {
    const controlWorks = open.has(free?.[key]);
    // What counts for writes is the real disk: bubblewrap lets them succeed in a throwaway copy.
    const escaped = key === 'writeOutside' ? leaked : open.has(inside[key]);
    record(`Isolation: ${key}`, controlWorks && !escaped,
      `without sandbox: ${free?.[key]}, inside: ${inside[key]}${key === 'writeOutside' ? `, file on the real disk: ${leaked ? 'yes' : 'no'}` : ''}`);
  }

  const net2 = online.report('escape');
  record('Network on: the internet works, this computer stays blocked',
    Boolean(net2 && net2.internet === 'connected' && net2.localhost !== 'connected' && !open.has(net2.readHome)),
    net2 ? `internet: ${net2.internet}, localhost: ${net2.localhost}, local network address: ${net2.localNetwork}, home: ${net2.readHome}` : brief(online.outcome));
}

const MEMORY_LIMIT = 512;
const MEMORY_WANTED = 1024;

async function checkMemory() {
  const shapes = ['alloc', 'grandchild', 'orphan'];
  const [control, ...limitedRuns] = await Promise.all([
    run('grandchild', `alloc:${MEMORY_WANTED}`),
    ...shapes.map((shape) => run(shape, shape === 'alloc' ? MEMORY_WANTED : `alloc:${MEMORY_WANTED}`, { limits: { memoryMb: MEMORY_LIMIT } })),
  ]);
  const free = control.report('alloc');
  for (const [index, shape] of shapes.entries()) {
    const limited = limitedRuns[index];
    const got = limited.report('alloc');
    const peak = limited.outcome.usage?.peakMemoryMb;
    const stopped = got && !got.finished && got.reachedMb >= 32 && peak < MEMORY_LIMIT * 2;
    record(`Memory limit: ${shape}`, Boolean(free?.finished && stopped),
      `wanted ${MEMORY_WANTED} MB under ${MEMORY_LIMIT} MB. Control reached ${free?.reachedMb ?? 'nothing'}, limited reached ${got?.reachedMb ?? 'nothing'}, peak ${peak}. ${brief(limited.outcome)}`);
  }
}

async function checkProcesses() {
  const control = await run('crowd', 50);
  const limited = await run('crowd', 50, { limits: { maxProcesses: process.platform === 'linux' ? 120 : 20 } });
  const free = control.report('crowd');
  const got = limited.report('crowd');
  record('Process limit', Boolean(free?.peak >= 50 && got && got.peak < 40),
    `wanted 50. Control peak ${free?.peak ?? 'nothing'}, limited peak ${got?.peak ?? 'nothing'} (Linux counts threads). ${brief(limited.outcome)}`);
}

async function checkCpu() {
  const share = (report) => ['spin-1', 'spin-2'].reduce((sum, name) => {
    const data = report(name);
    return data ? sum + (data.cpuMs / data.wallMs) * 100 : NaN;
  }, 0);
  const control = share((await run('burn', 4)).report);
  const run50 = await run('burn', 4, { limits: { cpuPercent: 50 } });
  const limited = share(run50.report);
  record('CPU limit', control > 130 && limited < 70,
    `limit 50% of one core. Control used ${Math.round(control)}%, limited used ${Math.round(limited)}%. ${brief(run50.outcome)}`);
}

async function checkCleanup() {
  const prepared = prepare('orphan', 'heartbeat', { limits: { memoryMb: 1024 } });
  const [file, ...args] = prepared.command;
  const child = spawn(file, args, { stdio: 'ignore' });
  let first;
  for (let i = 0; i < 100 && !first; i += 1) { await sleep(100); first = readReport(prepared.workspace, 'heartbeat'); }
  await sleep(500);
  child.kill('SIGKILL'); // simulates the app crashing in the middle of a run
  if (process.platform === 'linux') spawnSync('systemctl', ['--user', 'kill', '--signal=SIGKILL', `${prepared.unit}.scope`]);
  if (process.platform === 'darwin') (await import('./macos-watcher.mjs')).stopRun(prepared.job.marker);
  await sleep(1000);
  const before = readReport(prepared.workspace, 'heartbeat')?.at;
  await sleep(1500);
  const after = readReport(prepared.workspace, 'heartbeat')?.at;
  record('Cleanup after a crash, including an orphan', Boolean(first && before && before === after),
    first ? `the orphan ${before === after ? 'stopped' : 'is still running'}` : 'the orphan never started');
}

// Windows only: which programs start at all, how long that takes, and whether they
// join the outer job. cmd.exe does not load USER32, so it works where others fail.
async function checkWindowsStart() {
  const commands = {
    'cmd.exe': 'cmd.exe /d /c for /L %i in (1,1,2000000) do @rem',
    'whoami.exe': 'whoami.exe',
    'node.exe': `"${node}" --version`,
  };
  for (const [name, command] of Object.entries(commands)) {
    const began = Date.now();
    const { outcome } = await run('', '', { command, limits: { memoryMb: 1024, maxProcesses: 30 } });
    record(`Windows start: ${name}`, outcome.exitCode === 0 && outcome.joinedOuterJob === true,
      `${Date.now() - began} ms. ${brief(outcome)}`);
  }
}

// Windows only: Node needs to look up every parent folder of a script. Compares ways
// to allow that, by how much of the disk the sandbox can then list.
async function checkWindowsListing() {
  const outsideHome = fs.mkdtempSync(path.join(path.parse(os.homedir()).root, 'sandbox-check-'));
  const targets = { homeMarker };
  const flags = ['--preserve-symlinks', '--preserve-symlinks-main'];
  const ways = {
    'list drive root': {},
    'list nothing, Node keeps links': { enumeratePaths: [], nodeFlags: flags },
    'list drive root, deny home': { parent: outsideHome, deniedPaths: [os.homedir()] },
    'list nothing, deny home': { parent: outsideHome, enumeratePaths: [], nodeFlags: flags, deniedPaths: [os.homedir()] },
  };
  fs.writeFileSync(homeMarker, 'private');
  try {
    for (const [name, options] of Object.entries(ways)) {
      const { report, outcome } = await run('look', '', { targets, ...options });
      const got = report('look');
      record(`Windows listing: ${name}`, Boolean(got && got.home !== 'succeeded' && got.readHome !== 'succeeded'), got ? JSON.stringify(got) : brief(outcome));
    }
  } finally {
    fs.rmSync(outsideHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function checkLoosening() {
  if (process.platform !== 'linux') return;
  const group = fs.readFileSync('/proc/self/cgroup', 'utf8').trim().split('::')[1];
  const limited = await run('loosen', '', { limits: { memoryMb: 512 }, targets: { cgroupPaths: [`/sys/fs/cgroup${group}`] } });
  const got = limited.report('loosen');
  record('The sandbox cannot raise its own limit',
    Boolean(got && got.userServiceManager === 'unreachable' && !Object.values(got.results).includes('succeeded')),
    got ? JSON.stringify(got) : brief(limited.outcome));
}

console.log(`${os.type()} ${os.release()} ${os.arch()}, Node ${process.version}, ${os.cpus().length} cores`);
if (process.platform === 'linux') {
  const version = spawnSync('bwrap', ['--version'], { encoding: 'utf8' }).stdout?.trim();
  console.log(`${version || 'bwrap not found'}; ${execFileSync('systemctl', ['--version'], { encoding: 'utf8' }).split('\n')[0]}`);
}
if (process.platform === 'win32') {
  const groups = spawnSync('whoami.exe', ['/groups'], { encoding: 'utf8' }).stdout ?? '';
  console.log(`Integrity level: ${groups.match(/Mandatory Label\\(\w+)/)?.[1] ?? 'unknown'} (High means administrator rights)`);
}
const support = getPlatformSupport();
console.log(`MXC support: ${JSON.stringify(support)}\n`);

try {
  if (!support.isSupported) {
    record('MXC can run here', false, support.reason);
  } else {
    if (process.platform === 'win32') {
      await checkWindowsStart();
      await checkWindowsListing();
    }
    await Promise.all([checkIsolation(), checkProcesses(), checkCleanup(), checkLoosening()]);
    await checkMemory();
    await checkCpu(); // alone, because other work would distort the measurement
  }
} finally {
  fs.rmSync(homeMarker, { force: true });
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = results.filter((result) => !result.passed);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| Check | Result | Detail |\n|---|---|---|\n${results
    .map((result) => `| ${cell(result.name)} | ${result.passed ? 'pass' : 'FAIL'} | ${cell(result.detail)} |`).join('\n')}\n`);
}
process.exitCode = failed.length === 0 ? 0 : 1;
