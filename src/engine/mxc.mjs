// Starts one sandboxed command through MXC. This is the only file that knows MXC, so that the
// engine can be replaced. It adds no limits: src/limits does that, from outside.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { getPlatformSupport, spawn } from '@microsoft/mxc-sdk/v1';
import koffi from 'koffi';
import { EngineError, MARKER } from '../contracts.mjs';
import { buildProfile } from './seatbelt.mjs';

/** The macOS profile was reviewed against this version. "Noticing an MXC change" in docs/SPEC.md says how to upgrade. */
export const REVIEWED_VERSION = '1.3.0';

const BACKEND = { darwin: 'seatbelt', linux: 'bubblewrap', win32: 'processcontainer' }[process.platform];
const LIBRARY = { darwin: 'libmxc_ffi.dylib', linux: 'libmxc_ffi.so', win32: 'mxc_ffi.dll' }[process.platform];

const refused = (message) => new EngineError('refused', message);
const unavailable = (message) => new EngineError('unavailable', message);

/** The versions of the installed package and of the library that MXC loads from it. */
export function installedVersions() {
  // These variables make MXC load its programs from somewhere else.
  const redirect = ['MXC_FFI_DIR', 'MXC_BIN_DIR'].find((name) => process.env[name]);
  if (redirect) throw unavailable(`The variable ${redirect} is set. It would replace the sandbox engine, so remove it.`);
  try {
    const manifest = createRequire(import.meta.url).resolve('@microsoft/mxc-sdk/package.json');
    const library = path.join(path.dirname(manifest), 'bin', process.arch === 'arm64' ? 'arm64' : 'x64', LIBRARY);
    return {
      package: JSON.parse(fs.readFileSync(manifest, 'utf8')).version,
      library: koffi.load(library).func('const char *mxc_version(void)')(),
    };
  } catch {
    throw unavailable('The sandbox engine does not include files for this computer.');
  }
}

/** On macOS the profile is ours, so an MXC version that nobody compared it with is refused. */
export function checkVersions(versions, platform = process.platform) {
  if (versions.package !== versions.library) throw unavailable('The sandbox engine is damaged: its parts have different versions.');
  if (platform === 'darwin' && versions.package !== REVIEWED_VERSION) {
    throw unavailable(`This app was checked with MXC ${REVIEWED_VERSION}, but ${versions.package} is installed. Reinstall the app.`);
  }
}

/** @returns {{ supported: boolean, reason?: string, name: string, version: string, notes: string[] }} */
export function describe() {
  const result = { supported: false, name: 'MXC', version: '', notes: [] };
  try {
    const versions = installedVersions();
    result.version = versions.package;
    checkVersions(versions);
    const support = getPlatformSupport();
    result.supported = support.isSupported && support.availableMethods.includes(BACKEND);
    if (!result.supported) result.reason = support.unavailableReasons?.[BACKEND] || support.reason || 'The sandbox engine does not work on this computer.';
  } catch (error) {
    result.reason = asEngineError(error, 'unavailable').message;
  }
  if (process.platform === 'win32') result.notes.push('The sandbox engine, Microsoft MXC, sends required usage data to Microsoft. This cannot be turned off.');
  return result;
}

/** Whether root owns a path and every folder above it. */
export function ownedByRoot(start, ownerOf = (file) => fs.lstatSync(file).uid) {
  for (let current = start; ; current = path.dirname(current)) {
    if (ownerOf(current) !== 0) return false;
    if (current === path.dirname(current)) return true;
  }
}

/**
 * The folder with Apple's command line tools. Only root may have chosen it, because the
 * sandbox may read all of it.
 */
function developerFolder() {
  const link = '/private/var/select/developer_dir';
  try {
    const target = fs.realpathSync.native(link);
    return ownedByRoot(link) && ownedByRoot(target) && fs.statSync(target).isDirectory() ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuses a folder that is not exactly where the caller checked it, for example because a
 * link took its place in the meantime.
 */
function resolveFolder(folder) {
  let real;
  try {
    real = fs.realpathSync.native(folder);
    if (!fs.statSync(real).isDirectory()) throw new Error('not a folder');
  } catch {
    throw refused('A folder that the sandbox needs is missing.');
  }
  const plain = (text) => (process.platform === 'win32' ? text.toLowerCase() : text);
  if (plain(real) !== plain(folder)) throw refused('A folder that the sandbox needs was moved or replaced by a link.');
  return real;
}

// With the network on, a sandbox on Linux could reach this computer and its neighbours
// through their local addresses. 10.0.2.3 is the sandbox's own name server.
function linuxDeniedAddresses() {
  const own = Object.values(os.networkInterfaces()).flat().filter((entry) => !entry.internal)
    .map(({ address, family }) => ({ cidr: family === 'IPv4' ? `${address}/32` : `${address.split('%')[0]}/128` }));
  return [
    { cidr: '10.0.0.0/8', except: ['10.0.2.3/32'] },
    ...['100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16'].map((cidr) => ({ cidr })),
    ...own.filter(({ cidr }) => cidr !== '10.0.2.3/32'),
  ];
}

const platformParts = {
  darwin: (spec) => ({
    command: spec.command,
    ui: { disable: true, clipboard: 'none', allowInputInjection: false },
    containment: {
      type: 'seatbelt',
      // MXC ignores `filesystem`, `network` and `ui` when it gets a profile. They are still
      // sent, so that its own restrictions apply if the profile were ever ignored.
      config: { profileOverride: checkProfile(buildProfile({ ...spec, developerDir: developerFolder() })) },
    },
  }),
  linux: (spec) => ({
    command: spec.command,
    ui: { disable: true, clipboard: 'none', allowInputInjection: false },
    deniedAddresses: spec.network === 'on' ? linuxDeniedAddresses() : undefined,
    containment: { type: 'bubblewrap' },
  }),
  win32: (spec) => ({
    // With /s, cmd.exe removes exactly these outer quotes and keeps the rest as it is.
    // Windows points TEMP at a folder of the sandbox itself, inside the run's own home folder,
    // but does not create it. The parentheses keep the command out of the `if`.
    command: `"${process.env.SystemRoot}\\System32\\cmd.exe" /d /s /c "(if not exist "%TEMP%" mkdir "%TEMP%")&${spec.command}"`,
    // Programs that load USER32, Node included, cannot start with the UI turned off.
    ui: { disable: false, clipboard: 'none', allowInputInjection: false },
    deniedPaths: [os.homedir()],
    // Node resolves every parent of a script file, up to the drive root. That also exposes
    // file names everywhere below it, so the home folder is denied as a whole.
    containment: { type: 'processcontainer', config: { filesystem: { enumeratePaths: [path.parse(spec.cwd).root] } } },
  }),
};

function checkProfile(profile) {
  if (!profile.startsWith('(version 1)\n(deny default)\n')) throw refused('The sandbox rules could not be built.');
  if (profile.includes('com.microsoft.mxc.run.')) throw refused('A folder has a name that the sandbox engine uses itself. Rename it.');
  return profile;
}

/** Windows cannot start a program without these two. The values must not come from this process. */
function windowsEnvironment(env) {
  const has = (name) => Object.keys(env).some((key) => key.toUpperCase() === name);
  const profile = env.USERPROFILE ?? env.TEMP;
  return {
    ...env,
    ...(!has('SYSTEMROOT') && { SystemRoot: process.env.SystemRoot }),
    ...(!has('LOCALAPPDATA') && profile && { LOCALAPPDATA: profile }),
  };
}

function check(spec) {
  if (typeof spec.command !== 'string' || spec.command.trim() === '' || spec.command.includes('\0')) throw refused('The command is empty or not valid.');
  // cmd.exe would run only the first line and say nothing about the rest.
  if (process.platform === 'win32' && /[\r\n]/.test(spec.command)) throw refused('On Windows the command must be a single line. Join commands with &&.');
  if (typeof spec.marker !== 'string' || !MARKER.test(spec.marker)) throw refused('The run marker is not valid.');
  if (spec.network !== 'off' && spec.network !== 'on') throw refused('The network setting is not valid.');
  if (!Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs <= 0) throw refused('The time limit is not valid.');
  if (Object.entries(spec.env).some(([name, value]) => typeof value !== 'string' || /[=\0]/.test(name) || value.includes('\0'))) {
    throw refused('The environment is not valid.');
  }
}

/** Keeps MXC's message, but never its `details`, which can hold paths. */
function asEngineError(error, kind = 'failed') {
  if (error instanceof EngineError) return error;
  const text = [error?.message, error?.remediation].filter((part) => typeof part === 'string' && part).join(' ');
  return new EngineError(kind, text.slice(0, 1000) || 'The sandbox engine failed.');
}

/**
 * Starts the command. The caller must read both output streams.
 * @param {import('../contracts.mjs').EngineSpec} spec
 * @returns {Promise<import('../contracts.mjs').EngineRun>}
 */
export async function start(spec) {
  if (!BACKEND) throw unavailable('The sandbox does not work on this operating system.');
  checkVersions(installedVersions());
  check(spec);
  const writable = spec.writable.map(resolveFolder);
  const readable = spec.readable.map(resolveFolder);
  const cwd = resolveFolder(spec.cwd);
  if (!writable.some((folder) => cwd === folder || cwd.startsWith(folder + path.sep))) throw refused('The command must start in a writable folder.');

  const { command, ui, containment, deniedPaths = [], deniedAddresses } = platformParts[process.platform]({ ...spec, writable, readable, cwd });
  let child;
  try {
    child = await spawn({
      command,
      workingDirectory: cwd,
      filesystem: { readwritePaths: writable, readonlyPaths: readable, deniedPaths },
      network: {
        egress: { default: spec.network === 'on' ? 'allow' : 'deny', ...(deniedAddresses && { deny: [{ to: deniedAddresses }] }) },
        ingress: { default: 'deny', hostLoopback: 'deny' },
      },
      ui,
      environment: process.platform === 'win32' ? windowsEnvironment(spec.env) : spec.env,
      inheritDefaultEnvironment: false,
      timeoutMs: spec.timeoutMs,
      containment,
    });
  } catch (error) {
    throw asEngineError(error);
  }
  // Without this, a program that waits for input would wait until the time limit.
  child.standardInput?.end();
  const { standardOutput: stdout, standardError: stderr } = child;
  return {
    pid: child.id,
    stdout,
    stderr,
    async wait() {
      try {
        const { exitCode, timedOut } = await child.wait();
        return { exitCode, timedOut, warnings: [...child.warnings] };
      } catch (error) {
        throw asEngineError(error);
      }
    },
    kill() {
      try {
        child.kill();
      } catch (error) {
        throw asEngineError(error);
      }
    },
    close() {
      try {
        child.dispose();
      } catch (error) {
        throw asEngineError(error);
      }
    },
  };
}
