// Linux: every run lives in its own systemd scope of the user, which has the limits. The
// scope also finds every process of the run again, whatever its parent is.
//
// Also here: the launcher that Ubuntu needs before a sandbox can use the network.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { EngineError } from '../contracts.mjs';
import { startAwakeClock } from './awake.mjs';

const GROUPS = '/sys/fs/cgroup';
const LAUNCHER = '/usr/local/libexec/sandboxing-launch';
const SETUP = fileURLToPath(new URL('../../setup/ubuntu/', import.meta.url));
/** Extra seconds before systemd ends a run whose runner no longer keeps the time. */
const TIME_MARGIN = 10;

const readRaw = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};
const readText = (file) => readRaw(file)?.trim();

const ANSWER_MS = 3000;
const systemctl = (...args) => new Promise((resolve) => {
  execFile('/usr/bin/systemctl', ['--user', ...args], { timeout: ANSWER_MS }, (error, stdout) => resolve({ ok: !error, stdout, timedOut: error?.killed === true }));
});

// ---------------------------------------------------------------------------
// Limits

/** Puts `command` in a limited scope. A limit that is missing from `limits` is not set. */
export function scopeCommand(scope, limits, command) {
  // Without OOMPolicy=continue, systemd also ends the runner, which then cannot report.
  const properties = ['MemorySwapMax=0', 'OOMPolicy=continue', 'KillSignal=SIGKILL'];
  if (limits.memoryMb) properties.push(`MemoryMax=${limits.memoryMb}M`);
  if (limits.cpuPercent) properties.push(`CPUQuota=${limits.cpuPercent}%`);
  if (limits.maxProcesses) properties.push(`TasksMax=${limits.maxProcesses}`);
  if (limits.timeSeconds) properties.push(`RuntimeMaxSec=${limits.timeSeconds + TIME_MARGIN}`);
  return ['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=${scope}`,
    ...properties.flatMap((property) => ['-p', property]), '--', ...command];
}

const hasSwap = () => (readText('/proc/swaps')?.trim().split('\n').length ?? 2) > 1; // the first line is a heading

/** A computer without a controller has no number for it. Then nothing is reported, not even a zero. */
const measured = (numbers) => Object.fromEntries(Object.entries(numbers).filter(([, value]) => Number.isFinite(value)));
const toMb = (text) => Math.round(Number(text) / 1048576);

/**
 * Reads the limits of this process's own scope. The runner calls it before the command starts.
 * @param {(file: string) => string | undefined} [readFile] tests make their own
 */
export function applyInRunner(scope, readFile = readText) {
  const group = readFile('/proc/self/cgroup')?.split('\n').find((line) => line.startsWith('0::'))?.slice(3);
  if (!group?.endsWith(`/${scope}.scope`)) throw new EngineError('refused', 'The limits of this run were not applied.');
  const read = (file) => readFile(`${GROUPS}${group}/${file}`);
  const count = (file, name) => Number(read(file)?.match(new RegExp(`^${name} (\\d+)$`, 'm'))?.[1] ?? 0);
  return {
    readBack() {
      const [quota, period] = (read('cpu.max') ?? '').split(' ').map(Number);
      const swap = read('memory.swap.max');
      return {
        // With swap allowed, a run could use more memory than its limit. The file is missing
        // when the kernel does not count swap, which matters only if there is any.
        memoryMb: swap === '0' || (swap === undefined && !hasSwap()) ? Number(read('memory.max')) / 1048576 : NaN,
        cpuPercent: (quota / period) * 100,
        maxProcesses: Number(read('pids.max')),
      };
    },
    includes: () => true, // a process cannot leave the scope
    failed: new Promise(() => {}),
    usage() {
      const stoppedFor = count('memory.events', 'oom_kill') > 0 ? 'memory' : count('pids.events', 'max') > 0 ? 'processes' : null;
      return { stoppedFor, ...measured({ peakMemoryMb: toMb(read('memory.peak')), peakProcesses: Number(read('pids.peak')) }) };
    },
    current: () => measured({ memoryMb: toMb(read('memory.current')), processes: Number(read('pids.current')) }),
    async finish() { return this.usage(); },
  };
}

/** Which limits systemd may set for this user, or null without a systemd user session. */
export async function availableControllers() {
  const { ok, stdout } = await systemctl('show', '--property=ControlGroup', '--value');
  const names = ok ? readText(`${GROUPS}${stdout.trim()}/cgroup.controllers`)?.split(' ') : undefined;
  return names ? { memory: names.includes('memory'), cpu: names.includes('cpu'), processes: names.includes('pids') } : null;
}

/** True only when systemd says that the scope is gone or holds no process. */
async function isEmpty(unit, ask) {
  const { ok, stdout } = await ask('show', '--property=LoadState,ActiveState,ControlGroup', unit);
  if (!ok) return false;
  const state = Object.fromEntries(stdout.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  if (state.LoadState === 'not-found') return true;
  if (state.LoadState !== 'loaded') return false;
  if (state.ControlGroup) return /^populated 0$/m.test(readText(`${GROUPS}${state.ControlGroup}/cgroup.events`) ?? '');
  return state.ActiveState === 'inactive' || state.ActiveState === 'failed';
}

/** Ends the scope. True only after it was seen empty at least twice, `lookForMs` apart. */
export async function stopScope(scope, { lookForMs, limitMs, systemd = systemctl }) {
  if (!/^sandboxing-[0-9a-f-]{36}$/.test(scope ?? '')) return false;
  const unit = `${scope}.scope`;
  const awake = startAwakeClock();
  let waited = 0; // for answers that never came
  const ask = async (...args) => {
    const answer = await systemd(...args);
    if (answer.timedOut) waited += ANSWER_MS;
    return answer;
  };
  let quietSince;
  for (;;) {
    const empty = await isEmpty(unit, ask);
    const now = awake(waited);
    waited = 0;
    if (empty) {
      quietSince ??= now;
      if (now - quietSince >= lookForMs) return true;
    } else {
      quietSince = undefined;
      await ask('kill', '--kill-whom=all', '--signal=SIGKILL', unit);
    }
    if (now >= limitMs) return false;
    await sleep(50);
  }
}

// ---------------------------------------------------------------------------
// The launcher for network access

/** What the launcher check needs to know, read from the disk. Tests make their own. */
function launcherFacts() {
  const stat = (file) => {
    try {
      return fs.lstatSync(file);
    } catch {
      return null;
    }
  };
  const folders = [];
  for (let folder = path.dirname(LAUNCHER); ; folder = path.dirname(folder)) {
    folders.push(stat(folder));
    if (folder === '/') break;
  }
  return { file: stat(LAUNCHER), content: readRaw(LAUNCHER), expected: readRaw(`${SETUP}sandboxing-launch`), folders };
}

/**
 * The launcher may start programs that other programs may not, so it has to be exactly ours,
 * and only root may be able to change it.
 * @returns {'ready' | 'missing' | 'unsafe'}
 */
export function judgeLauncher({ file, content, expected, folders }) {
  if (!file) return 'missing';
  const onlyRootWrites = (stat) => stat?.uid === 0 && (stat.mode & 0o022) === 0;
  const safe = file.isFile() && onlyRootWrites(file) && (file.mode & 0o6000) === 0 && (file.mode & 0o001) !== 0
    && folders.every((folder) => folder?.isDirectory() && onlyRootWrites(folder))
    && typeof expected === 'string' && content === expected;
  return safe ? 'ready' : 'unsafe';
}

const quoted = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Ubuntu lets only programs with a matching AppArmor profile create user namespaces. */
export const namespacesRestricted = () => readText('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1';

/**
 * Whether a sandbox can use the network, and what an administrator can do about it.
 * `launcher` is the program to start the runner with, if one is needed.
 */
export function networkSetup(facts = {
  restricted: namespacesRestricted(),
  launcher: launcherFacts(),
  tools: ['slirp4netns', 'iptables', 'ip6tables', 'ip', 'unshare', 'nsenter'].filter((name) => (
    ['/usr/sbin', '/usr/bin', '/sbin', '/bin'].some((folder) => fs.existsSync(`${folder}/${name}`)))),
}) {
  const missing = ['slirp4netns', 'iptables', 'ip6tables', 'ip', 'unshare', 'nsenter'].filter((name) => !facts.tools.includes(name));
  const launcher = facts.restricted ? judgeLauncher(facts.launcher) : 'not-needed';
  const steps = [];
  if (missing.length > 0) {
    steps.push({
      title: 'Install the network tools',
      commands: ['sudo apt-get install slirp4netns iptables iproute2 util-linux'],
      undo: ['sudo apt-get remove slirp4netns'],
    });
  }
  if (launcher === 'missing' || launcher === 'unsafe') {
    steps.push({
      title: 'Allow sandboxes to use the network',
      commands: [
        `sudo install -D -o root -g root -m 0755 ${quoted(`${SETUP}sandboxing-launch`)} ${LAUNCHER}`,
        `sudo install -o root -g root -m 0644 ${quoted(`${SETUP}sandboxing-launch.apparmor`)} /etc/apparmor.d/sandboxing-launch`,
        'sudo apparmor_parser -r /etc/apparmor.d/sandboxing-launch',
      ],
      undo: [
        'sudo apparmor_parser -R /etc/apparmor.d/sandboxing-launch',
        `sudo rm /etc/apparmor.d/sandboxing-launch ${LAUNCHER}`,
      ],
      warning: 'Any program on this computer can use this launcher to create user namespaces, which Ubuntu restricts for security. Remove it when you no longer need network access.',
    });
  }
  const state = launcher === 'unsafe' ? 'unsafe' : missing.length > 0 || launcher === 'missing' ? 'missing' : launcher;
  return { state, missing: launcher === 'missing' ? [...missing, 'launcher'] : missing, steps, launcher: launcher === 'ready' ? LAUNCHER : undefined };
}

/** Ubuntu 24.04 lets bubblewrap itself start only with this profile. */
export const bubblewrapStep = () => ({
  title: 'Allow bubblewrap to create sandboxes',
  commands: [
    `sudo install -o root -g root -m 0644 ${quoted(`${SETUP}bwrap.apparmor`)} /etc/apparmor.d/bwrap`,
    'sudo apparmor_parser -r /etc/apparmor.d/bwrap',
  ],
  undo: ['sudo apparmor_parser -R /etc/apparmor.d/bwrap', 'sudo rm /etc/apparmor.d/bwrap'],
  warning: 'Any program on this computer can then use bubblewrap to create user namespaces, which Ubuntu restricts for security.',
});
