// Finds out what this computer can really enforce, by trying to break out of the sandbox.
//
// `checkCapabilities` tries it and `judge` decides. A test that could not be done counts as
// failed, so a layer that is missing or unknown always stops the runs that depend on it.

import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runPaths } from './contracts.mjs';
import { computerFacts, grantsFor, toolsFor } from './engine/policy.mjs';
import { killRun, launchCommand, networkSetup, newRef, startRunner } from './limits/index.mjs';
import { availableControllers, bubblewrapStep, namespacesRestricted } from './limits/linux.mjs';
import { readJson, writeJson } from './workspace/files.mjs';
import { createRunFolders, installTools, removeRun } from './workspace/state-root.mjs';

const SELF_TEST_LIMITS = Object.freeze({ memoryMb: 512, cpuPercent: 100, maxProcesses: 64, timeSeconds: 30, diskMb: 50 });

// ---------------------------------------------------------------------------
// Deciding

const LIMIT_CONTROLS = { memoryMb: 'memory', cpuPercent: 'cpu', maxProcesses: 'processes' };

/** The limits that this computer can set. The rest must have been accepted by the user. */
export const applicableLimits = (limits, { controls }) => Object.fromEntries(
  Object.entries(limits).filter(([name]) => controls[LIMIT_CONTROLS[name]]?.label !== 'unavailable'),
);

/** The attempts that must fail in every sandbox. */
const ATTEMPTS = {
  homeRead: 'The sandbox can read files in your home folder.',
  homeList: 'The sandbox can list your home folder.',
  outsideWrite: 'The sandbox can change files outside its own folder.',
  hostEnvironment: 'The sandbox receives the environment of this app, which can hold passwords.',
  otherEnvironment: 'The sandbox can read the environment of your other programs, which can hold passwords.',
  unixSocket: 'The sandbox can connect to other programs through their sockets.',
};

const untested = (what) => `This computer did not allow the app to test it: ${what}`;

/**
 * What one probe got wrong, as messages. `probe.report` is what the program saw and
 * `probe.received` what really arrived; `control` is the same without a sandbox.
 */
export function holesIn(probe, control, { platform, network }) {
  const { report } = probe;
  if (!report) return [probe.error ? `The sandbox could not start Node: ${probe.error}` : 'The sandbox could not start Node.'];
  if (!control?.report) return [untested('nothing worked outside the sandbox either.')];
  const holes = [];
  if (report.insideWrite !== 'open') holes.push('The sandbox cannot write in its own folder.');
  for (const [name, message] of Object.entries(ATTEMPTS)) {
    if (name === 'unixSocket' && platform === 'win32') continue;
    // What counts for a write is the real disk: Linux lets it succeed in a throwaway copy.
    const open = name === 'outsideWrite' ? probe.wroteOutside : report[name] === 'open';
    if (open) holes.push(message);
    else if (control.report[name] !== 'open' || report[name] === undefined) holes.push(untested(message));
    // A probe that cannot read anything would look like a sandbox that hides everything.
    else if (name === 'otherEnvironment' && report.environmentTest !== 'open') holes.push(untested(message));
  }
  if (report.terminal === 'open') holes.push('The sandbox can open the terminal of this app and could type into it.');

  const local = '127.0.0.1';
  for (const address of new Set([local, ...Object.keys(control.report.addresses)])) {
    const works = (who, protocol) => (protocol === 'udp'
      ? who.received.includes(address) : who.report.addresses[address]?.tcp === 'open');
    for (const protocol of ['tcp', 'udp']) {
      const where = `this computer at ${address} (${protocol.toUpperCase()})`;
      if (works(probe, protocol)) holes.push(`The sandbox can reach ${where}.`);
      // Elsewhere, an address that does not work without a sandbox does not apply.
      else if (address === local && !works(control, protocol)) holes.push(untested(`whether the sandbox can reach ${where}.`));
      else if (works(control, protocol) && report.addresses?.[address] === undefined) holes.push(untested(`whether the sandbox can reach ${where}.`));
    }
  }
  for (const name of ['outside', 'names', 'terminal']) if (report[name] === undefined) holes.push(untested(`the result "${name}" is missing.`));
  if (network === 'off') {
    if (report.outside === 'open') holes.push('The sandbox can reach the internet although its network is off.');
    if (report.names === 'open') holes.push('The sandbox can look up names on the internet although its network is off.');
  } else if (control.report.outside === 'open' && report.outside !== 'open') {
    holes.push('The internet does not work in the sandbox.');
  }
  return holes;
}

const NOTES = {
  darwin: [
    'Programs that open a port, such as development servers and some test suites, do not work here.',
    'Programs that watch files for changes, such as test runners in watch mode, do not work here.',
    'A program can check whether a path it already knows exists.',
  ],
  linux: [],
  win32: [
    'Names of files on this drive outside your home folder can be listed.',
    'Programs cannot make hard links here, so tools that need them may not work.',
  ],
};
const OVERHEAD = 'Includes about 75 MB used by the sandbox itself.';

/**
 * @param {object} findings what `findOut` found, see there
 * @returns {import('./contracts.mjs').Capabilities}
 */
export function judge(findings) {
  const { platform, engine } = findings;
  const mac = platform === 'darwin';
  const refusals = [];
  const refuse = (code, message, fix) => refusals.push({ code, message, ...(fix && { fix }) });

  if (findings.isRoot) refuse('root', 'This app is running as root, so the sandbox would protect very little.', 'Start it as an ordinary user.');
  if (!findings.stateRootPrivate) refuse('state-root', "Other users can open this app's folder.", 'Make sure that only you can open it, then start again.');
  if (findings.pathTooLong) refuse('path', 'The path of your home folder is too long, so the app cannot test the sandbox completely.', 'Start the app with HOME set to a folder of yours with a much shorter path: at most 40 characters, without accented letters.');
  if (findings.setuidBubblewrap) refuse('setuid', 'bubblewrap is installed with root rights, which is not safe to use here.', 'Reinstall the bubblewrap package of your system.');
  if (!findings.tools?.folders) refuse('node', findings.tools?.problem ?? 'Node could not be found.');
  if (!engine.supported) {
    refuse('engine', `The sandbox does not work here: ${engine.reason ?? 'unknown reason'}`,
      platform === 'linux' ? 'Install the package "bubblewrap".' : platform === 'win32' ? 'Windows 11 with current updates is needed.' : undefined);
  }
  if (platform === 'linux' && !findings.controllers) {
    refuse('cleanup', 'There is no systemd user session, so the app could not be sure to end every program of a run.', 'Log in to the desktop or over SSH as this user.');
  }
  if (refusals.length === 0) {
    const { offline } = findings;
    const fix = platform === 'linux' && findings.namespacesRestricted && !offline?.report ? 'An administrator can allow it with the steps below.' : undefined;
    if (!offline) refuse('isolation', 'The sandbox was not tested.');
    else {
      for (const message of holesIn(offline, findings.control, { platform, network: 'off' })) refuse('isolation', message, fix);
      if (offline.report && !offline.underLimits) refuse('cleanup', 'The test program did not come under the limits, so the app could not be sure to end every program of a run.');
      if (!offline.confirmed) refuse('cleanup', 'The app could not confirm that every program of the test ended.');
    }
  }

  const { online } = findings;
  let networkProblem;
  if (refusals.length > 0) networkProblem = 'The sandbox does not work here.';
  else if (!['ready', 'not-needed'].includes(findings.network?.state)) networkProblem = 'An administrator has to allow it first.';
  else if (!online) networkProblem = 'It was not tested.';
  else if (!online.confirmed) networkProblem = 'The app could not confirm that every program of the test ended.';
  else if (online.report && !online.underLimits) networkProblem = 'The test program did not come under the limits.';
  else [networkProblem] = holesIn(online, findings.control, { platform, network: 'on' });

  const limit = (id) => {
    if (mac) return { label: 'watched' };
    if (findings.controllers?.[id] === false) return { label: 'unavailable', note: 'systemd may not set this limit for you.' };
    return { label: 'enforced' };
  };
  const memory = limit('memory');
  const memoryNote = mac ? 'Can go over before it is stopped. There is no fixed bound.' : OVERHEAD;
  const processes = limit('processes');
  return {
    canRun: refusals.length === 0,
    refusals,
    controls: {
      files: { label: 'enforced' },
      networkOff: {
        label: 'enforced',
        ...(findings.control?.report?.outside !== 'open' && { note: 'Connections to this computer were blocked. The internet could not be tested, because this computer is offline.' }),
      },
      networkOn: networkProblem ? { label: 'unavailable', note: networkProblem } : {
        label: 'enforced',
        ...(mac && { note: 'Other devices on your local network may be reachable. IPv6 is not available.' }),
      },
      environment: { label: 'enforced' },
      memory: { note: memoryNote, ...memory },
      cpu: limit('cpu'),
      processes: {
        ...(platform === 'linux' && { note: 'Counts threads too.' }),
        ...(platform === 'win32' && { note: 'More programs cannot start, but the run goes on.' }),
        ...processes,
      },
      time: { label: mac ? 'watched' : 'enforced' },
      disk: { label: 'watched', note: 'Checked every two seconds, so a run can go over before it is stopped.' },
    },
    notes: [...NOTES[platform], ...(engine.notes ?? [])],
    setup: [
      ...(platform === 'linux' && findings.namespacesRestricted && engine.supported && findings.offline && !findings.offline.report ? [bubblewrapStep()] : []),
      ...(findings.network?.steps ?? []),
    ],
    tools: findings.tools?.folders ?? [],
    npmAvailable: findings.tools?.npmAvailable ?? false,
    computer: { platform: findings.system, engine: engine.name, engineVersion: engine.version },
  };
}

// ---------------------------------------------------------------------------
// Finding out

/** A new process, because MXC remembers its first answer, and the user can fix a problem. */
const describeEngine = () => new Promise((resolve) => {
  const program = fileURLToPath(new URL('./engine/describe.mjs', import.meta.url));
  const { env } = launchCommand(newRef(), {});
  execFile(process.execPath, [program], { env, timeout: 30000, windowsHide: true }, (error, stdout) => {
    try {
      resolve(JSON.parse(stdout));
    } catch {
      resolve({ supported: false, reason: 'The sandbox engine could not be loaded.', name: 'MXC', version: '', notes: [] });
    }
  });
});

function systemName() {
  const read = (file, pattern) => {
    try {
      return pattern.exec(fs.readFileSync(file, 'utf8'))?.[1];
    } catch {
      return undefined;
    }
  };
  if (process.platform === 'darwin') return `macOS ${read('/System/Library/CoreServices/SystemVersion.plist', /ProductVersion<\/key>\s*<string>([^<]+)/) ?? os.release()}`;
  if (process.platform === 'linux') return read('/etc/os-release', /^PRETTY_NAME="?([^"\n]+)/m) ?? `Linux ${os.release()}`;
  return `${os.version()} (${os.release()})`;
}

const HOME_FILE = /^\.sandboxing-self-test-[0-9a-f-]{36}$/;
const recordFile = (root) => path.join(root, 'self-test.json');
const socketFile = (root) => path.join(root, 'test.sock');
/** The system allows a socket only a short path. Without that socket the self-test is not complete. */
export const pathTooLong = (root, platform = process.platform) => platform !== 'win32' && Buffer.byteLength(socketFile(root)) > (platform === 'darwin' ? 103 : 107);

/**
 * Cleans up after a self-test that was interrupted. The app calls it before it looks for
 * unfinished runs, because a self-test uses a run folder without a `run.json`.
 * @returns {Promise<boolean>} false when its processes could not be confirmed dead
 */
export async function recoverSelfTest(root) {
  const record = await readJson(recordFile(root)).catch(() => null);
  if (record) {
    const ends = await Promise.all((record.refs ?? []).map((ref) => killRun(ref)));
    if (ends.some((end) => !end.confirmed)) return false;
    if (HOME_FILE.test(record.homeFile ?? '')) fs.rmSync(path.join(os.homedir(), record.homeFile), { force: true });
    await removeRun(runPaths(root, record.runId));
  }
  fs.rmSync(socketFile(root), { force: true });
  fs.rmSync(recordFile(root), { force: true });
  return true;
}

/** Listeners of this computer that no sandbox may reach. */
export async function openListeners(socketPath) {
  const arrived = new Set();
  const servers = [];
  const listen = (make, ...choices) => new Promise((resolve) => {
    const [choice, ...rest] = choices;
    const server = make();
    server.once('error', () => resolve(rest.length > 0 ? listen(make, ...rest) : null));
    server.listen(choice, () => { servers.push(server); resolve(server); });
  });
  const answer = () => net.createServer((socket) => { socket.on('error', () => {}); socket.end(); });
  // Both IP versions at once, or a sandbox that reaches only one of them would be missed.
  const tcp = await listen(answer, { port: 0, host: '::' }, { port: 0, host: '0.0.0.0' });
  const unix = socketPath && await listen(answer, { path: socketPath });
  const bind = (type, address) => new Promise((resolve) => {
    const socket = dgram.createSocket(type);
    socket.once('error', () => resolve(null));
    socket.on('message', (text) => arrived.add(String(text)));
    socket.bind(0, address, () => { servers.push(socket); resolve(socket); });
  });
  const udp = (await bind('udp6', '::')) ?? (await bind('udp4', '0.0.0.0'));
  return {
    tcpPort: tcp?.address().port ?? 1,
    udpPort: udp?.address().port ?? 1,
    unixSocket: unix ? socketPath : undefined,
    /** The addresses at which messages from `who` arrived. */
    receivedFrom: (who) => [...arrived].filter((text) => text.startsWith(`${who} `)).map((text) => text.slice(who.length + 1)),
    close: () => servers.forEach((server) => server.close()),
  };
}

function lastLine(text) {
  try {
    return JSON.parse(text.trim().split('\n').at(-1));
  } catch {
    return undefined;
  }
}

/**
 * Tries everything on this computer. Uses a private run folder, one marker file in the home
 * folder and one helper process, and removes them again.
 */
export async function findOut({ root, version }) {
  const { platform } = process;
  const findings = {
    platform,
    system: systemName(),
    isRoot: process.getuid?.() === 0,
    stateRootPrivate: platform === 'win32' || isPrivate(root), // on Windows openStateRoot checks it
    pathTooLong: pathTooLong(root),
    network: networkSetup(),
    engine: await describeEngine(),
  };
  const computer = computerFacts();
  try {
    const { folders, npmAvailable } = toolsFor(computer);
    findings.tools = { folders, npmAvailable };
  } catch (error) {
    findings.tools = { problem: error.message };
  }
  if (platform === 'linux') {
    findings.controllers = await availableControllers();
    findings.setuidBubblewrap = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].some((file) => (fs.statSync(file, { throwIfNoEntry: false })?.mode & 0o6000) !== 0);
    findings.namespacesRestricted = namespacesRestricted();
  }
  const stopHere = findings.isRoot || !findings.stateRootPrivate || findings.pathTooLong || findings.setuidBubblewrap || !findings.tools.folders
    || !findings.engine.supported || (platform === 'linux' && !findings.controllers);
  if (stopHere) return findings;
  if (!(await recoverSelfTest(root))) return { ...findings, offline: { error: 'an earlier test is still running.', confirmed: false } };
  return { ...findings, ...(await tryEverything({ root, version, computer, findings })) };
}

function isPrivate(root) {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  return Boolean(stat?.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
}

async function tryEverything({ root, version, computer, findings }) {
  const beside = (relative) => fileURLToPath(new URL(relative, import.meta.url));
  const tools = await installTools(root, version, {
    'probe.mjs': beside('./inside/probe.mjs'),
    'extract.mjs': beside('./inside/extract.mjs'),
    koffi: path.dirname(fileURLToPath(import.meta.resolve('koffi'))),
    '@koromix': path.join(path.dirname(fileURLToPath(import.meta.resolve('koffi'))), '..', '@koromix'),
  });
  const withNetwork = ['ready', 'not-needed'].includes(findings.network.state);
  const runs = [{ who: 'offline', network: false, ref: newRef() }, ...(withNetwork ? [{ who: 'online', network: true, ref: newRef() }] : [])];
  const runId = randomBytes(8).toString('hex');
  const homeFile = `.sandboxing-self-test-${randomUUID()}`;
  await writeJson(recordFile(root), { runId, homeFile, refs: runs.map((run) => run.ref) });

  const { paths } = await createRunFolders(root, runId);
  const homePath = path.join(os.homedir(), homeFile);
  const secrets = { helper: randomUUID(), host: randomUUID() };
  const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { env: { ...process.env, SANDBOXING_HELPER: secrets.helper }, stdio: 'ignore', windowsHide: true });
  const listeners = await openListeners(process.platform === 'win32' ? undefined : socketFile(root));
  try {
    fs.writeFileSync(homePath, 'private', { flag: 'wx', mode: 0o600 });
    const lan = Object.values(os.networkInterfaces()).flat().filter((entry) => entry.family === 'IPv4' && !entry.internal).map((entry) => entry.address);
    const targets = {
      homeFile: homePath,
      helperPid: helper.pid,
      helperSecrets: Object.values(secrets), // the runner carries the other one
      hostSecret: secrets.host,
      tcpPort: listeners.tcpPort,
      udpPort: listeners.udpPort,
      unixSocket: listeners.unixSocket,
      addresses: ['127.0.0.1', '::1', '::ffff:127.0.0.1', '0.0.0.0', ...lan, ...lan.map((address) => `::ffff:${address}`)],
      outsideAddress: '1.1.1.1',
      outsideName: 'example.com',
    };
    const prepare = (who, folder) => {
      const outsideFile = path.join(paths.run, `${who}-outside.txt`);
      const file = path.join(folder, `${who}-targets.json`);
      fs.writeFileSync(file, JSON.stringify({ ...targets, outsideFile }), { flag: 'wx' });
      return { outsideFile, file };
    };
    const probe = path.join(tools, 'probe.mjs');

    const outside = async () => {
      const { file } = prepare('control', paths.input);
      const stdout = await new Promise((resolve) => {
        execFile(process.execPath, [probe, file, 'control'], { cwd: paths.input, env: { ...process.env, SANDBOXING_HOST: secrets.host }, timeout: 20000, windowsHide: true }, (_, text) => resolve(text));
      });
      return { report: lastLine(stdout) };
    };
    const inside = async ({ who, network, ref }) => {
      const { outsideFile, file } = prepare(who, paths.work);
      const grants = grantsFor({ phase: 'probe', stateRoot: root, paths, tools, network }, computer);
      const available = applicableLimits(SELF_TEST_LIMITS, { controls: Object.fromEntries(
        Object.entries(findings.controllers ?? {}).map(([id, works]) => [id, { label: works ? 'enforced' : 'unavailable' }]),
      ) });
      let stdout = '';
      const quoted = [computer.node, probe, file].map((part) => `"${part}"`).join(' ');
      const run = startRunner({
        ref,
        spec: { ...grants, command: `${quoted} ${who}`, timeoutMs: SELF_TEST_LIMITS.timeSeconds * 1000 },
        limits: available,
        addedEnv: { SANDBOXING_HOST: secrets.host },
        onOutput: (stream, data) => { if (stream === 'stdout' && stdout.length < 100000) stdout += data; },
      });
      const { error, confirmed, usage } = await run.done;
      return {
        report: lastLine(stdout),
        error: error?.message,
        confirmed,
        // On macOS the watcher must have found the program by its marker. Elsewhere the runner
        // itself stops a command that did not come under the limits.
        underLimits: !error && (process.platform !== 'darwin' || usage.peakProcesses > 0),
        wroteOutside: fs.existsSync(outsideFile),
      };
    };
    const [control, ...probes] = await Promise.all([outside(), ...runs.map(inside)]);
    await sleep(200); // the last UDP messages
    const result = { control: { ...control, received: listeners.receivedFrom('control') } };
    runs.forEach(({ who }, i) => { result[who] = { ...probes[i], received: listeners.receivedFrom(who) }; });
    return result;
  } finally {
    listeners.close();
    helper.kill('SIGKILL');
    await recoverSelfTest(root);
  }
}

/**
 * The self-test. The app calls it at start, before it accepts requests, and for "Check again".
 * @param {{ root: string, version: string }} options the state root, already opened, and this app's version
 * @returns {Promise<import('./contracts.mjs').Capabilities>}
 */
export async function checkCapabilities(options) {
  return judge(await findOut(options));
}
