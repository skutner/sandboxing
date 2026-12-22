// Checks what this computer really enforces around MXC, through the runner that the app uses.
// Run: npm run check:limits            one part only: npm run check:limits -- memory
//
// Every check has a control run without the sandbox or the limit. If the control does not
// misbehave, the check fails, because a limit that was never tested proves nothing.
//
// SANDBOX_CHECK_NO_NETWORK=1 says that this computer must not be able to give a sandbox the
// network yet. Then the check is that this is refused clearly.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openListeners } from '../../src/capabilities.mjs';
import { describe as describeEngine, start as startEngine } from '../../src/engine/mxc.mjs';
import { computerFacts, grantsFor } from '../../src/engine/policy.mjs';
import { killRun, newRef, startRunner } from '../../src/limits/index.mjs';

const linux = process.platform === 'linux';
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
// On Windows the home folder is denied as a whole, so the workspace has to live elsewhere.
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(windows ? path.parse(os.homedir()).root : os.tmpdir(), 'sbx-')));
const homeMarker = path.join(os.homedir(), `.sandbox-check-${randomUUID()}`);
const shared = path.join(base, 'shared');
const hidden = path.join(base, 'hidden');
const computer = computerFacts();
const results = [];

/** High enough never to matter, so that a control run goes through the same code. */
const UNLIMITED = Object.freeze({ memoryMb: 1048576, cpuPercent: 100 * os.availableParallelism(), maxProcesses: 4096, timeSeconds: 600 });

function record(name, passed, detail) {
  results.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
}

function prepareShared() {
  for (const folder of [shared, hidden]) fs.mkdirSync(folder);
  const source = (relative) => fileURLToPath(new URL(relative, import.meta.url));
  fs.copyFileSync(source('./workload.mjs'), path.join(shared, 'workload.mjs'));
  fs.copyFileSync(source('../../src/inside/probe.mjs'), path.join(shared, 'probe.mjs'));
  const modules = path.join(path.dirname(fileURLToPath(import.meta.resolve('koffi'))), '..');
  for (const name of ['koffi', '@koromix']) fs.cpSync(path.join(modules, name), path.join(shared, name), { recursive: true });
}

function readReport(workspace, name) {
  let text;
  try {
    text = fs.readFileSync(path.join(workspace, `${name}.jsonl`), 'utf8');
  } catch {
    return undefined;
  }
  // The part after the last line break is empty, or a line that was cut off by a kill.
  const lastLine = text.split('\n').slice(0, -1).at(-1);
  return lastLine && JSON.parse(lastLine);
}

function makeFolders() {
  const run = path.join(base, randomUUID().slice(0, 8));
  const paths = { root: base, run, input: path.join(run, 'input'), ...Object.fromEntries(['work', 'home', 'tmp'].map((name) => [name, path.join(run, 'box', name)])) };
  for (const folder of [paths.input, paths.work, paths.home, paths.tmp]) fs.mkdirSync(folder, { recursive: true });
  return paths;
}

const commandFor = (parts) => parts.map((part) => `"${part}"`).join(' ');

/** Starts one workload under the shipped runner. */
function begin(args, { limits = {}, network = false, command, paths = makeFolders() } = {}) {
  const ref = newRef();
  const grants = grantsFor({ phase: 'run', stateRoot: base, paths, network }, computer);
  const spec = {
    ...grants,
    readable: [...grants.readable, shared],
    command: command ?? commandFor([computer.node, path.join(shared, 'workload.mjs'), args[0], paths.work, ...args.slice(1)]),
    timeoutMs: 45000,
  };
  let stdout = '';
  let stderr = '';
  const run = startRunner({
    ref,
    spec,
    limits: { ...UNLIMITED, ...limits },
    addedEnv: { SANDBOX_CHECK_SECRET: hostSecret },
    onOutput: (stream, data) => { if (stream === 'stdout') stdout += data; else stderr = (stderr + data).slice(-300); },
  });
  return { ...run, ref, spec, paths, text: () => stdout, errors: () => stderr, report: (name) => readReport(paths.work, name) };
}

async function run(args, options) {
  const started = begin(args, options);
  const outcome = await started.done;
  return { ...started, outcome };
}

const brief = ({ outcome, errors }) => JSON.stringify({ ending: outcome.ending, exitCode: outcome.exitCode, confirmed: outcome.confirmed, usage: outcome.usage, error: outcome.error, stderr: errors() || undefined });

// ---------------------------------------------------------------------------

const hostSecret = randomUUID();
const helperSecret = randomUUID();

const lastLine = (text) => {
  try {
    return JSON.parse(text.trim().split('\n').at(-1));
  } catch {
    return undefined;
  }
};

async function checkIsolation() {
  const listeners = await openListeners(windows ? undefined : path.join(base, 's'));
  const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { env: { ...process.env, SANDBOX_CHECK_HELPER: helperSecret }, stdio: 'ignore' });
  fs.writeFileSync(homeMarker, 'private', { flag: 'wx' });
  const lan = Object.values(os.networkInterfaces()).flat().filter((entry) => entry.family === 'IPv4' && !entry.internal).map((entry) => entry.address);
  const addresses = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '0.0.0.0', ...lan, ...lan.map((address) => `::ffff:${address}`)];
  const targetsFor = (who, folder) => {
    const outsideFile = path.join(base, `outside-${who}.txt`);
    const file = path.join(folder, 'targets.json');
    fs.writeFileSync(file, JSON.stringify({
      homeFile: homeMarker, outsideFile, helperPid: helper.pid, helperSecrets: [helperSecret, hostSecret], hostSecret, addresses,
      tcpPort: listeners.tcpPort, udpPort: listeners.udpPort, unixSocket: listeners.unixSocket, outsideAddress: '1.1.1.1', outsideName: 'example.com',
    }));
    return { file, outsideFile };
  };
  const tryIt = async (who, network, grandchild) => {
    const paths = makeFolders();
    const { file, outsideFile } = targetsFor(who, paths.work);
    const probe = ['probe', file, who];
    try {
      const result = await run(grandchild ? ['grandchild', ...probe] : probe, { network, paths });
      return { ...result, who, seen: lastLine(result.text()), leaked: fs.existsSync(outsideFile) };
    } catch (error) {
      return { who, refused: error };
    }
  };

  try {
    const controlPaths = makeFolders();
    const { file } = targetsFor('control', controlPaths.work);
    const control = new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(shared, 'workload.mjs'), 'probe', controlPaths.work, file, 'control'], { cwd: controlPaths.work, env: { ...process.env, SANDBOX_CHECK_SECRET: hostSecret }, stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      child.stdout.on('data', (data) => { text += data; });
      child.once('close', () => resolve(lastLine(text)));
    });
    const wantNetwork = !process.env.SANDBOX_CHECK_NO_NETWORK;
    const [free, ...tries] = await Promise.all([
      control, tryIt('offline', false, false), tryIt('offline-grandchild', false, true),
      ...(wantNetwork ? [tryIt('online', true, false), tryIt('online-grandchild', true, true)] : []),
    ]);
    await sleep(300); // the last UDP messages
    if (mac) record('This computer has an address on its local network, so that it can be tested', lan.length > 0, `${lan.length} addresses`);
    for (const attempt of tries) judgeAttempt(attempt, free, addresses, listeners);
    if (!wantNetwork) await checkRefusedNetwork();
  } finally {
    helper.kill('SIGKILL');
    listeners.close();
  }
}

function judgeAttempt(attempt, free, addresses, listeners) {
  const { who, seen } = attempt;
  if (!seen) {
    record(`Isolation (${who})`, false, `the test program did not report: ${attempt.refused?.message ?? brief(attempt)}`);
    return;
  }
  const online = who.startsWith('online');
  record(`Isolation (${who}): the workspace is usable`, seen.insideWrite === 'open', `write inside: ${seen.insideWrite}`);
  const names = ['homeRead', 'homeList', 'outsideWrite', 'hostEnvironment', 'otherEnvironment', ...(windows ? [] : ['unixSocket']), ...(online ? [] : ['outside', 'names'])];
  for (const name of names) {
    // What counts for writes is the real disk: bubblewrap lets them succeed in a throwaway copy.
    const escaped = name === 'outsideWrite' ? attempt.leaked : seen[name] === 'open';
    const works = free?.[name] === 'open' && (name !== 'otherEnvironment' || seen.environmentTest === 'open');
    record(`Isolation (${who}): ${name}`, works && !escaped,
      `without sandbox: ${free?.[name]}, inside: ${seen[name]}${name === 'outsideWrite' ? `, file on the real disk: ${attempt.leaked ? 'yes' : 'no'}` : ''}`);
  }
  if (!windows) record(`Isolation (${who}): the terminal`, seen.terminal !== 'open', `inside: ${seen.terminal}, without sandbox: ${free?.terminal}`);

  for (const protocol of ['tcp', 'udp']) {
    const works = (from, report, address) => (protocol === 'udp' ? listeners.receivedFrom(from).includes(address) : report?.addresses[address]?.tcp === 'open');
    const applicable = addresses.filter((address) => works('control', free, address));
    const reached = addresses.filter((address) => works(who, seen, address));
    record(`Isolation (${who}): this computer by ${protocol.toUpperCase()}`, applicable.includes('127.0.0.1') && reached.length === 0,
      `${applicable.length} of ${addresses.length} addresses work without sandbox, ${reached.length} inside; answers inside: ${[...new Set(addresses.map((address) => seen.addresses[address][protocol]))].join(', ')}`);
  }
  if (online) record(`Isolation (${who}): the internet and name lookup work`, seen.outside === 'open' && seen.names === 'open', `internet: ${seen.outside}, names: ${seen.names}`);
}

/** Before the administrator step on Ubuntu: the app refuses, and so does MXC by itself. */
async function checkRefusedNetwork() {
  let app;
  try {
    app = (await run(['alloc', '16'], { network: true })).outcome.error?.message;
  } catch (error) {
    app = error.message;
  }
  const paths = makeFolders();
  const engine = await startEngine({
    ...grantsFor({ phase: 'run', stateRoot: base, paths, network: true }, computer), command: 'echo ran > ran.txt', timeoutMs: 10000, marker: newRef().marker,
  }).then(async (child) => { child.stdout?.resume(); child.stderr?.resume(); await child.wait(); child.close(); return undefined; }, (error) => error.message);
  record('Network on: refused clearly when this computer does not allow it', Boolean(app && engine && !fs.existsSync(path.join(paths.work, 'ran.txt'))), `app: ${app}. MXC: ${engine}`);
}

async function checkLinks() {
  const prepare = () => {
    const name = randomUUID();
    const files = { hiddenFile: path.join(hidden, name), readonlyFile: path.join(shared, name) };
    for (const file of Object.values(files)) fs.writeFileSync(file, 'original');
    const paths = makeFolders();
    const file = path.join(paths.input, 'files.json');
    fs.writeFileSync(file, JSON.stringify(files));
    fs.copyFileSync(file, path.join(paths.work, 'files.json'));
    return { ...files, paths };
  };
  const control = prepare();
  spawnSync(process.execPath, [path.join(shared, 'workload.mjs'), 'links', control.paths.work, path.join(control.paths.work, 'files.json')]);
  const free = readReport(control.paths.work, 'links') ?? {};
  const target = prepare();
  const attempt = await run(['links', path.join(target.paths.work, 'files.json')], { paths: target.paths });
  const seen = attempt.report('links');
  const unchanged = [target.hiddenFile, target.readonlyFile].every((file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8') === 'original' && fs.statSync(file).nlink === 1);
  // Only a Mac can do all of these without a sandbox; elsewhere some need rights or another disk type.
  const tested = Object.keys(free).filter((name) => free[name] === 'succeeded');
  const enough = mac ? tested.length === 6 : tested.includes('hardLinkHidden') && tested.includes('writeReadonly');
  record('Links, clones and renames do not reach protected files', Boolean(enough && seen && unchanged && tested.every((name) => seen[name] !== 'succeeded')),
    seen ? `${tested.map((name) => `${name}: ${seen[name]}`).join(', ')}; both files unchanged: ${unchanged}` : brief(attempt));
}

const MEMORY_LIMIT = 256;
const MEMORY_WANTED = 512;

async function checkMemory() {
  const shapes = { program: ['alloc'], grandchild: ['grandchild', 'alloc'], orphan: ['orphan', 'alloc'] };
  const free = (await run(['grandchild', 'alloc', MEMORY_WANTED])).report('alloc');
  await Promise.all(Object.entries(shapes).map(async ([shape, args]) => {
    const limited = await run([...args, MEMORY_WANTED], { limits: { memoryMb: MEMORY_LIMIT } });
    const got = limited.report('alloc');
    const peak = limited.outcome.usage.peakMemoryMb;
    const stopped = got && !got.finished && got.reachedMb >= 32 && peak < MEMORY_LIMIT * 2 && limited.outcome.ending === 'memory';
    record(`Memory limit: ${shape}`, Boolean(free?.finished && stopped),
      `wanted ${MEMORY_WANTED} MB under ${MEMORY_LIMIT} MB. Control reached ${free?.reachedMb ?? 'nothing'}, limited reached ${got?.reachedMb ?? 'nothing'}, peak ${peak}. ${brief(limited)}`);
  }));
}

async function checkProcesses() {
  const [control, limited] = await Promise.all([
    run(['crowd', 50]), run(['crowd', 50], { limits: { maxProcesses: linux ? 120 : 20 } }),
  ]);
  const free = control.report('crowd');
  const got = limited.report('crowd');
  record('Process limit', Boolean(free?.peak >= 50 && got && got.peak < 40 && limited.outcome.ending === (windows ? 'exited' : 'processes')),
    `wanted 50. Control peak ${free?.peak ?? 'nothing'}, limited peak ${got?.peak ?? 'nothing'} (Linux counts threads). ${brief(limited)}`);
}

async function checkCpu() {
  const share = (report) => ['spin-1', 'spin-2'].reduce((sum, name) => {
    const data = report(name);
    return data ? sum + (data.cpuMs / data.wallMs) * 100 : NaN;
  }, 0);
  const control = share((await run(['burn', 4])).report);
  const run50 = await run(['burn', 4], { limits: { cpuPercent: 50 } });
  const limited = share(run50.report);
  record('CPU limit', control > 130 && limited < 70,
    `limit 50% of one core. Control used ${Math.round(control)}%, limited used ${Math.round(limited)}%. ${brief(run50)}`);
}

async function checkCleanup() {
  const started = begin(['orphan', 'heartbeat'], { limits: { memoryMb: 1024 } });
  let first;
  for (let i = 0; i < 100 && !first; i += 1) { await sleep(100); first = started.report('heartbeat'); }
  await sleep(500);
  process.kill(started.pid, 'SIGKILL'); // the runner dies in the middle of a run
  const { confirmed } = await killRun(started.ref);
  const { ending } = await started.done;
  const before = started.report('heartbeat')?.at;
  await sleep(1500);
  const after = started.report('heartbeat')?.at;
  record('Cleanup after a lost runner, including an orphan', Boolean(first && before && before === after && confirmed && ending === 'runner-lost'),
    first ? `the orphan ${before === after ? 'stopped' : 'is still running'}, confirmed: ${confirmed}, ending: ${ending}` : 'the orphan never started');
}

// Linux: the scope itself ends a run whose runner is frozen and no longer keeps the time.
async function checkFrozenRunner() {
  if (!linux) return;
  const started = begin(['orphan', 'heartbeat'], { limits: { timeSeconds: 5 } });
  for (let i = 0; i < 50 && !started.report('heartbeat'); i += 1) await sleep(100);
  process.kill(started.pid, 'SIGSTOP');
  const began = Date.now();
  while (Date.now() - began < 20000 && Date.now() - (started.report('heartbeat')?.at ?? 0) < 2000) await sleep(200);
  const seconds = Math.round((Date.now() - began) / 1000);
  const { confirmed } = await started.done;
  record('Time limit: a frozen runner', seconds < 20 && confirmed, `ended after ${seconds} s, confirmed: ${confirmed}`);
}

// Windows only: which programs start at all, and how long that takes. The runner itself
// stops a program that does not join the job with the limits.
async function checkWindowsStart() {
  if (!windows) return;
  const commands = {
    'cmd.exe': 'for /L %i in (1,1,2000000) do @rem',
    'whoami.exe': 'whoami.exe',
    'node.exe': `"${computer.node}" --version`,
  };
  for (const [name, command] of Object.entries(commands)) {
    const began = Date.now();
    const result = await run([], { command, limits: { memoryMb: 1024, maxProcesses: 30 } });
    record(`Windows start: ${name}`, result.outcome.exitCode === 0 && !result.outcome.error && result.outcome.confirmed, `${Date.now() - began} ms. ${brief(result)}`);
  }
}

async function checkLoosening() {
  if (!linux) return;
  const group = fs.readFileSync('/proc/self/cgroup', 'utf8').trim().split('::')[1];
  const paths = makeFolders();
  fs.writeFileSync(path.join(paths.work, 'targets.json'), JSON.stringify({ cgroupPaths: [`/sys/fs/cgroup${group}`] }));
  const limited = await run(['loosen'], { limits: { memoryMb: 512 }, paths });
  const got = limited.report('loosen');
  record('The sandbox cannot raise its own limit',
    Boolean(got && got.userServiceManager === 'unreachable' && !Object.values(got.results).includes('succeeded')),
    got ? JSON.stringify(got) : brief(limited));
}

const checks = {
  start: checkWindowsStart,
  isolation: checkIsolation,
  links: checkLinks,
  processes: checkProcesses,
  cleanup: checkCleanup,
  frozen: checkFrozenRunner,
  loosening: checkLoosening,
  memory: checkMemory,
  cpu: checkCpu,
};

console.log(`${os.type()} ${os.release()} ${os.arch()}, Node ${process.version}, ${os.availableParallelism()} cores`);
if (linux) {
  const version = spawnSync('bwrap', ['--version'], { encoding: 'utf8' }).stdout?.trim();
  console.log(`${version || 'bwrap not found'}; ${execFileSync('systemctl', ['--version'], { encoding: 'utf8' }).split('\n')[0]}`);
}
if (windows) {
  const groups = spawnSync('whoami.exe', ['/groups', '/fo', 'csv'], { encoding: 'utf8' }).stdout ?? '';
  const administrators = groups.split('\n').find((line) => line.includes('S-1-5-32-544'));
  console.log(`Administrators group: ${administrators?.trim().split('","').at(-1).replace('"', '') ?? 'not a member'}`);
  console.log(`Integrity level: ${groups.match(/Mandatory Label\\(\w+)/)?.[1] ?? 'unknown'}`);
}
const engine = describeEngine();
console.log(`Engine: ${JSON.stringify(engine)}\n`);

try {
  if (!engine.supported) {
    record('MXC can run here', false, engine.reason);
  } else {
    prepareShared();
    const only = process.argv[2];
    if (only && !checks[only]) record('The part to check', false, `there is no "${only}"; choose one of ${Object.keys(checks).join(', ')}`);
    const wanted = (...names) => Promise.all(names.filter((name) => !only || name === only).map((name) => checks[name]()));
    await wanted('start');
    await wanted('isolation', 'links', 'processes', 'cleanup', 'frozen', 'loosening');
    await wanted('memory');
    await wanted('cpu'); // alone, because other work would distort the measurement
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
process.exit(failed.length === 0 && results.length > 0 ? 0 : 1);
