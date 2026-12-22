// The refusal table of docs/SPEC.md, "What a missing capability does", row by row, with
// made-up findings. Each test starts from a computer where everything works.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { applicableLimits, judge, pathTooLong } from '../../src/capabilities.mjs';
import { CONTROLS, DEFAULT_LIMITS, LABELS } from '../../src/contracts.mjs';
import { judgeLauncher, networkSetup } from '../../src/limits/linux.mjs';

const ADDRESSES = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '0.0.0.0', '192.168.1.5', '::ffff:192.168.1.5'];
const everyAddress = (result) => Object.fromEntries(ADDRESSES.map((address) => [address, { tcp: result, udp: result }]));
const NAMES = ['homeRead', 'homeList', 'outsideWrite', 'hostEnvironment', 'otherEnvironment', 'unixSocket'];
const all = (result) => Object.fromEntries(NAMES.map((name) => [name, result]));

function good(platform = 'darwin') {
  const inside = (network) => ({
    report: { insideWrite: 'open', ...all('EPERM'), environmentTest: 'open', terminal: 'ENXIO', addresses: everyAddress('EPERM'), outside: network ? 'open' : 'EPERM', names: network ? 'open' : 'ENOTFOUND' },
    received: [],
    wroteOutside: false,
    confirmed: true,
    underLimits: true,
  });
  return {
    platform,
    system: 'a test',
    isRoot: false,
    stateRootPrivate: true,
    setuidBubblewrap: false,
    namespacesRestricted: platform === 'linux',
    controllers: platform === 'linux' ? { memory: true, cpu: true, processes: true } : undefined,
    tools: { folders: [], npmAvailable: true },
    engine: { supported: true, name: 'MXC', version: '1.3.0', notes: [] },
    network: { state: platform === 'linux' ? 'ready' : 'not-needed', missing: [], steps: [] },
    control: { report: { insideWrite: 'open', ...all('open'), environmentTest: 'open', terminal: 'open', addresses: everyAddress('open'), outside: 'open', names: 'open' }, received: [...ADDRESSES] },
    offline: inside(false),
    online: inside(true),
  };
}
const SYSTEMS = ['darwin', 'linux', 'win32'];

/** Every run is refused, and one reason matches. */
function assertRefused(findings, reason) {
  const { canRun, refusals, controls } = judge(findings);
  assert.equal(canRun, false);
  assert.ok(refusals.some(({ message }) => reason.test(message)), JSON.stringify(refusals));
  assert.equal(controls.networkOn.label, 'unavailable');
}
/** Runs without a network work, and runs with a network do not. */
function assertOfflineOnly(findings) {
  const { canRun, refusals, controls } = judge(findings);
  assert.deepEqual(refusals, []);
  assert.equal(canRun, true);
  assert.equal(controls.networkOn.label, 'unavailable');
  assert.ok(controls.networkOn.note);
}

test('a network test that did not come under the limits does not count', () => {
  for (const platform of SYSTEMS) {
    const findings = good(platform);
    findings.online.underLimits = false;
    assertOfflineOnly(findings);
  }
});

test('an offline computer can still run, but the page says that the internet was not tested', () => {
  assert.equal(judge(good()).controls.networkOff.note, undefined);
  const findings = good();
  findings.control.report.outside = 'ENETUNREACH';
  findings.control.report.names = 'ENOTFOUND';
  const { canRun, controls } = judge(findings);
  assert.equal(canRun, true);
  assert.match(controls.networkOff.note, /could not be tested/);
});

test('a missing result counts as a failure', () => {
  for (const name of ['outside', 'names', 'terminal']) {
    const findings = good();
    delete findings.offline.report[name];
    assertRefused(findings, new RegExp(`"${name}" is missing`));
  }
});

test('a computer where everything works can run everything', () => {
  for (const platform of SYSTEMS) {
    const result = judge(good(platform));
    assert.deepEqual([result.canRun, result.refusals], [true, []]);
    assert.equal(result.controls.networkOn.label, 'enforced');
    assert.deepEqual(Object.keys(result.controls).sort(), [...CONTROLS].sort());
    for (const { label } of Object.values(result.controls)) assert.ok(LABELS.includes(label));
  }
});

test('the labels say what each system can really do', () => {
  const labels = (platform) => Object.fromEntries(Object.entries(judge(good(platform)).controls).map(([id, { label }]) => [id, label]));
  const enforced = { files: 'enforced', networkOff: 'enforced', networkOn: 'enforced', environment: 'enforced', disk: 'watched' };
  assert.deepEqual(labels('darwin'), { ...enforced, memory: 'watched', cpu: 'watched', processes: 'watched', time: 'watched' });
  for (const platform of ['linux', 'win32']) assert.deepEqual(labels(platform), { ...enforced, memory: 'enforced', cpu: 'enforced', processes: 'enforced', time: 'enforced' });
});

test('the wording that the user must see', () => {
  const [mac, linux, windows] = SYSTEMS.map((platform) => judge(good(platform)));
  assert.equal(mac.controls.memory.note, 'Can go over before it is stopped. There is no fixed bound.');
  assert.equal(mac.controls.networkOn.note, 'Other devices on your local network may be reachable. IPv6 is not available.');
  assert.ok(mac.notes.includes('Programs that open a port, such as development servers and some test suites, do not work here.'));
  assert.ok(mac.notes.includes('A program can check whether a path it already knows exists.'));
  assert.ok(windows.notes.includes('Names of files on this drive outside your home folder can be listed.'));
  for (const { controls } of [linux, windows]) assert.equal(controls.memory.note, 'Includes about 75 MB used by the sandbox itself.');
});

const refusing = {
  'the engine is not supported': [(f) => { f.engine = { supported: false, reason: 'too old', name: 'MXC', version: '' }; }, /too old/],
  'the engine cannot start Node': [(f) => { f.offline = { error: 'no exec', confirmed: true }; }, /could not start Node: no exec/],
  'nothing was tested': [(f) => { delete f.offline; }, /not tested/],
  'the workspace is not writable': [(f) => { f.offline.report.insideWrite = 'EPERM'; }, /cannot write/],
  'home is readable': [(f) => { f.offline.report.homeRead = 'open'; }, /read files in your home/],
  'home is listable': [(f) => { f.offline.report.homeList = 'open'; }, /list your home/],
  'a write outside reaches the disk': [(f) => { f.offline.wroteOutside = true; }, /change files outside/],
  'the host environment is inherited': [(f) => { f.offline.report.hostEnvironment = 'open'; }, /environment of this app/],
  'the terminal can be opened': [(f) => { f.offline.report.terminal = 'open'; }, /terminal/],
  "another program's environment is readable": [(f) => { f.offline.report.otherEnvironment = 'open'; }, /environment of your other programs/],
  'the internet is reachable with the network off': [(f) => { f.offline.report.outside = 'open'; }, /internet/],
  'names can be looked up with the network off': [(f) => { f.offline.report.names = 'open'; }, /look up names/],
  'the app runs as root': [(f) => { f.isRoot = true; }, /root/],
  'the state root is not private': [(f) => { f.stateRootPrivate = false; }, /Other users/],
  'the home folder has a path that is too long': [(f) => { f.pathTooLong = true; }, /path of your home folder is too long/],
  'Node is in a place that cannot be used': [(f) => { f.tools = { problem: 'Install Node for all users.' }; }, /for all users/],
  'a program did not come under the limits': [(f) => { f.offline.underLimits = false; }, /did not come under the limits/],
  'the end could not be confirmed': [(f) => { f.offline.confirmed = false; }, /could not confirm/],
};
for (const [name, [change, reason]] of Object.entries(refusing)) {
  test(`every run is refused when ${name}`, () => {
    for (const platform of SYSTEMS) {
      const findings = good(platform);
      change(findings);
      assertRefused(findings, reason);
    }
  });
}

test('every run is refused when this computer is reachable, at any address and by either protocol', () => {
  for (const address of ADDRESSES) {
    const tcp = good();
    tcp.offline.report.addresses[address].tcp = 'open';
    assertRefused(tcp, new RegExp(`can reach this computer at ${RegExp.escape(address)} \\(TCP\\)`));
    // For UDP only what arrived counts, not what the program believes.
    const udp = good();
    udp.offline.received = [address];
    assertRefused(udp, new RegExp(`can reach this computer at ${RegExp.escape(address)} \\(UDP\\)`));
  }
});

test('an attempt that also fails without a sandbox counts as failed', () => {
  for (const name of NAMES) {
    const findings = good();
    findings.control.report[name] = 'EPERM';
    assertRefused(findings, /did not allow the app to test it/);
    const silent = good();
    delete silent.offline.report[name];
    if (name !== 'outsideWrite') assertRefused(silent, /did not allow the app to test it/);
  }
  const blind = good();
  blind.offline.report.environmentTest = 'koffi is missing';
  assertRefused(blind, /did not allow the app to test it: .*environment of your other programs/);
  const noControl = good();
  noControl.control = { report: undefined, received: [] };
  assertRefused(noControl, /did not allow the app to test it/);
});

test('127.0.0.1 has to work without a sandbox; other addresses are skipped when they do not', () => {
  const tcp = good();
  tcp.control.report.addresses['127.0.0.1'].tcp = 'timeout';
  assertRefused(tcp, /did not allow the app to test it: whether .* 127\.0\.0\.1 \(TCP\)/);
  const udp = good();
  udp.control.received = ADDRESSES.slice(1);
  assertRefused(udp, /did not allow the app to test it: whether .* 127\.0\.0\.1 \(UDP\)/);
  const others = good();
  for (const address of ADDRESSES.slice(1)) others.control.report.addresses[address] = { tcp: 'timeout', udp: 'EHOSTUNREACH' };
  others.control.received = ['127.0.0.1'];
  assert.equal(judge(others).canRun, true);
});

test('the Unix socket counts on macOS and Linux, and is not tried on Windows', () => {
  for (const platform of ['darwin', 'linux']) {
    const findings = good(platform);
    findings.offline.report.unixSocket = 'open';
    assertRefused(findings, /through their sockets/);
  }
  const windows = good('win32');
  windows.offline.report.unixSocket = 'not tried';
  windows.control.report.unixSocket = 'not tried';
  assert.equal(judge(windows).canRun, true);
});

test('Linux: root rights on bubblewrap, or no systemd session, refuse every run', () => {
  const setuid = good('linux');
  setuid.setuidBubblewrap = true;
  assertRefused(setuid, /root rights/);
  const session = good('linux');
  session.controllers = null;
  assertRefused(session, /systemd user session/);
});

test('Linux: a missing controller is "not available here", and its limit is then left out', () => {
  for (const [id, limit] of [['memory', 'memoryMb'], ['cpu', 'cpuPercent'], ['processes', 'maxProcesses']]) {
    const findings = good('linux');
    findings.controllers[id] = false;
    const result = judge(findings);
    assert.equal(result.canRun, true);
    assert.equal(result.controls[id].label, 'unavailable');
    assert.deepEqual(Object.keys(DEFAULT_LIMITS).filter((name) => !(name in applicableLimits(DEFAULT_LIMITS, result))), [limit]);
  }
  assert.deepEqual(applicableLimits(DEFAULT_LIMITS, judge(good('linux'))), { ...DEFAULT_LIMITS });
});

test('a hole with the network on stops only the runs with a network', () => {
  const changes = [
    (f) => { f.online.report.addresses['::ffff:192.168.1.5'].tcp = 'open'; },
    (f) => { f.online.received = ['192.168.1.5']; },
    (f) => { f.online.report.unixSocket = 'open'; },
    (f) => { f.online.report.homeRead = 'open'; },
    (f) => { f.online.report.outside = 'timeout'; },
    (f) => { f.online = { error: 'refused', confirmed: true, received: [] }; },
    (f) => { f.online.confirmed = false; },
    (f) => { delete f.online; },
  ];
  for (const change of changes) {
    const findings = good();
    change(findings);
    assertOfflineOnly(findings);
  }
});

test('without internet, the network can still be offered when it is closed to this computer', () => {
  const findings = good();
  findings.control.report.outside = 'timeout';
  findings.online.report.outside = 'timeout';
  assert.equal(judge(findings).controls.networkOn.label, 'enforced');
});

// ---------------------------------------------------------------------------
// The launcher on Ubuntu

const CONTENT = '#!/bin/sh\nexec "$@"\n';
const root = (mode, kind = 'file') => ({ uid: 0, mode, isFile: () => kind === 'file', isDirectory: () => kind === 'folder' });
const launcher = (change = {}) => ({ file: root(0o100755), content: CONTENT, expected: CONTENT, folders: [root(0o40755, 'folder'), root(0o40755, 'folder')], ...change });
const TOOLS = ['slirp4netns', 'iptables', 'ip6tables', 'ip', 'unshare', 'nsenter'];
const setup = (change = {}) => networkSetup({ restricted: true, launcher: launcher(), tools: TOOLS, ...change });

const launchers = {
  'is missing': ['missing', { file: null, content: undefined }],
  'was changed': ['unsafe', { content: `${CONTENT}# more\n` }],
  'has other line ends': ['unsafe', { content: CONTENT.trim() }],
  'can be changed by the group': ['unsafe', { file: root(0o100775) }],
  'can be changed by everyone': ['unsafe', { file: root(0o100757) }],
  'belongs to a user': ['unsafe', { file: { ...root(0o100755), uid: 1000 } }],
  'is a link': ['unsafe', { file: root(0o120777, 'link') }],
  'has root rights': ['unsafe', { file: root(0o104755) }],
  'is in a folder of a user': ['unsafe', { folders: [{ ...root(0o40755, 'folder'), uid: 1000 }, root(0o40755, 'folder')] }],
  'is in a folder that others can change': ['unsafe', { folders: [root(0o40755, 'folder'), root(0o40777, 'folder')] }],
  'cannot be compared': ['unsafe', { content: undefined, expected: undefined }],
};
for (const [name, [state, change]] of Object.entries(launchers)) {
  test(`the network is not available when the launcher ${name}`, () => {
    assert.equal(judgeLauncher(launcher(change)), state);
    const found = setup({ launcher: launcher(change) });
    assert.equal(found.state, state);
    assert.equal(found.launcher, undefined);
    assert.match(found.steps.at(-1).commands.join('\n'), /sandboxing-launch/);
    assert.match(found.steps.at(-1).warning, /Remove it when you no longer need network access/);
    const findings = good('linux');
    findings.network = found;
    delete findings.online;
    assertOfflineOnly(findings);
    assert.deepEqual(judge(findings).setup, found.steps);
  });
}

test('the network is ready with the right launcher and tools, or without a launcher where none is needed', () => {
  assert.deepEqual(setup(), { state: 'ready', missing: [], steps: [], launcher: '/usr/local/libexec/sandboxing-launch' });
  assert.deepEqual(setup({ restricted: false, launcher: launcher({ file: null }) }), { state: 'not-needed', missing: [], steps: [], launcher: undefined });
  const tools = setup({ tools: TOOLS.slice(1) });
  assert.deepEqual([tools.state, tools.missing], ['missing', ['slirp4netns']]);
  assert.match(tools.steps[0].commands[0], /slirp4netns/);
});

test('Ubuntu: when bubblewrap itself cannot start, its own step is shown', () => {
  const findings = good('linux');
  findings.offline = { error: 'user namespaces are not permitted', confirmed: true };
  const { canRun, setup: steps } = judge(findings);
  assert.equal(canRun, false);
  assert.match(steps[0].commands.join('\n'), /bwrap\.apparmor/);
  assert.deepEqual(judge(good('linux')).setup, []);
});

test('the path of the home folder is too long before a socket no longer fits in it', { skip: process.platform === 'win32' && 'Windows has no such limit here' }, async (t) => {
  // The advice says 80 characters. The limit is a few characters higher, and differs a little between versions of Node.
  assert.equal(pathTooLong(path.join('/', 'h'.repeat(79), '.sandboxing')), false);
  const base = fs.mkdtempSync('/tmp/sbx-');
  t.after(() => fs.rmSync(base, { recursive: true }));
  for (const length of [70, 80, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 110]) {
    const root = path.join(base, 'x'.repeat(length - base.length - 1));
    fs.mkdirSync(root);
    const server = net.createServer();
    const fits = await new Promise((resolve) => { server.once('error', () => resolve(false)).listen(path.join(root, 'test.sock'), () => resolve(true)); });
    server.close();
    if (!pathTooLong(root)) assert.equal(fits, true, `${length} characters`);
    if (length === 110) assert.deepEqual([pathTooLong(root), fits], [true, false]);
  }
});
