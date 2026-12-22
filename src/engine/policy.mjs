// Decides which folders, network access and environment a sandboxed command gets.
//
// `grantsFor` and `toolsFor` are pure: they work on facts about the computer that
// `computerFacts` collects. Every path they get must already be resolved. They refuse
// instead of giving less than was asked for.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineError } from '../contracts.mjs';

const refused = (message) => new EngineError('refused', message);

const HOMEBREW = '/opt/homebrew';
// Never `var` or the rest of `etc`, which can hold databases and passwords.
const HOMEBREW_FOLDERS = ['bin', 'sbin', 'lib', 'opt', 'Cellar', 'include', 'share', 'etc/openssl@3', 'etc/ca-certificates'];

// Folders that the engine lets every sandbox read.
const SYSTEM_FOLDERS = {
  darwin: ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/libexec', '/usr/share', '/System', '/Library'],
  linux: ['/bin', '/sbin', '/lib', '/lib64', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share'],
  win32: [],
};
const SYSTEM_PATH = {
  darwin: ['/usr/bin', '/bin', '/usr/sbin', '/sbin'],
  linux: ['/usr/sbin', '/usr/bin', '/sbin', '/bin'],
};

// Folders that hold passwords, keys or other programs' sockets.
const NEVER_READABLE = ['/run', '/var', '/tmp', '/private/var', '/private/tmp', '/dev', '/proc', '/sys', '/root'];
const NEVER_READABLE_IN_HOME = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config', '.password-store', '.gem/credentials', '.cargo/credentials.toml',
  '.local/share/keyrings', '.mozilla', '.thunderbird', '.claude', '.codex', 'Library/Keychains', 'Library/Cookies', 'Library/Mail',
  'Library/Messages', 'Library/Safari', 'Library/Application Support', 'Library/Containers', 'Library/Group Containers', 'Library/Preferences'];

// What a program needs from Node's own folder. The rest can belong to others: with Node in
// ~/.local, for example, `share` holds the saved passwords of the desktop.
const NODE_FOLDERS = ['bin', 'lib', 'include'];

/** How folders compare on each OS. Ignoring case can only refuse more. */
function comparer(platform) {
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const plain = (folder) => {
    const text = lib.normalize(folder);
    const cut = text.length > lib.parse(text).root.length ? text.replace(/[\\/]+$/, '') : text;
    return platform === 'linux' ? cut : cut.normalize('NFC').toLowerCase();
  };
  const within = (child, parent) => {
    const [a, b] = [plain(child), plain(parent)];
    return a === b || a.startsWith(b.endsWith(lib.sep) ? b : b + lib.sep);
  };
  return { lib, within, overlap: (a, b) => within(a, b) || within(b, a) };
}

/**
 * @typedef {object} Computer
 * @property {NodeJS.Platform} platform
 * @property {string} home
 * @property {string} node the resolved path of the Node program
 * @property {string} [npm] the resolved folder or file of npm, if there is one
 * @property {string[]} homebrew the Homebrew folders that exist, out of HOMEBREW_FOLDERS
 * @property {string[]} [nodeFolders] the folders that exist beside Node's `bin`, out of NODE_FOLDERS
 * @property {string} [systemRoot] Windows only
 */

/**
 * @param {string} [program] the Node program that the sandbox will use
 * @returns {Computer}
 */
export function computerFacts(program = process.execPath) {
  const real = (file) => {
    try {
      return fs.realpathSync.native(file);
    } catch {
      return undefined;
    }
  };
  const node = real(program);
  const beside = path.dirname(node);
  const npmPlaces = process.platform === 'win32'
    ? [path.join(beside, 'node_modules', 'npm')]
    : [path.join(beside, 'npm'), path.join(path.dirname(program), 'npm')];
  return {
    platform: process.platform,
    home: real(os.homedir()) ?? os.homedir(),
    node,
    npm: npmPlaces.map(real).find(Boolean),
    homebrew: HOMEBREW_FOLDERS.map((name) => `${HOMEBREW}/${name}`).filter((folder) => real(folder) === folder),
    nodeFolders: NODE_FOLDERS.map((name) => path.join(path.dirname(beside), name)).filter((folder) => real(folder) === folder),
    systemRoot: process.env.SystemRoot,
  };
}

const secretFolders = ({ platform, home }, lib) => (platform === 'win32' ? [] : [...NEVER_READABLE, ...NEVER_READABLE_IN_HOME.map((name) => lib.join(home, name))]);

/**
 * The program folders that every sandbox may read, and where commands are looked up.
 * @param {Computer} computer
 * @returns {{ folders: { path: string, reason: string }[], searchPath: string[], npmAvailable: boolean }}
 */
export function toolsFor(computer) {
  const { platform, home, node, npm } = computer;
  const { lib, within } = comparer(platform);
  const bin = lib.dirname(node);
  const system = SYSTEM_FOLDERS[platform];
  let folders;
  if (platform === 'win32') {
    if (within(bin, home)) throw refused('Node is installed in your home folder, which the sandbox cannot read. Install Node for all users.');
    folders = [{ path: bin, reason: 'Node' }];
  } else if (within(node, HOMEBREW)) {
    folders = computer.homebrew.map((folder) => ({ path: folder, reason: 'Homebrew, which Node comes from' }));
  } else if (system.some((folder) => within(node, folder))) {
    folders = [];
  } else {
    const root = lib.dirname(bin);
    if (lib.basename(node) !== 'node' || lib.basename(bin) !== 'bin') throw refused('Node is installed in an unusual place. Install it from nodejs.org or with a version manager.');
    if (within(home, root)) throw refused('Node is installed directly in your home folder, so the sandbox would have to read all of it. Install Node somewhere else.');
    const parts = computer.nodeFolders ?? [];
    if (!parts.some((folder) => within(bin, folder)) || parts.some((folder) => !within(folder, root))) throw refused('Node is installed in an unusual place. Install it from nodejs.org or with a version manager.');
    if (secretFolders(computer, lib).some((secret) => parts.some((folder) => within(secret, folder)))) throw refused('Node is installed in a folder that can also hold passwords or keys. Install Node somewhere else.');
    folders = parts.map((folder) => ({ path: folder, reason: 'Node' }));
  }
  const searchPath = platform === 'win32'
    ? [bin, ...['\\System32', '', '\\System32\\Wbem', '\\System32\\WindowsPowerShell\\v1.0'].map((end) => computer.systemRoot + end)]
    : [bin, ...folders.map((folder) => folder.path).filter((folder) => folder === `${HOMEBREW}/bin`), ...SYSTEM_PATH[platform]];
  return {
    folders,
    searchPath: [...new Set(searchPath)],
    npmAvailable: npm !== undefined && [...folders.map((folder) => folder.path), ...system].some((folder) => within(npm, folder)),
  };
}

/** Refuses an extra folder that would expose more than the user can mean to share. */
export function checkReadable(folder, { platform, home }, stateRoot) {
  const { lib, within, overlap } = comparer(platform);
  if (!lib.isAbsolute(folder)) throw refused('Choose a folder by its full path.');
  if (within(home, folder)) throw refused('Your home folder, or a folder above it, cannot be shared. Choose a smaller folder.');
  if (platform === 'win32' && within(folder, home)) throw refused('On Windows a folder inside your home folder cannot be shared.');
  if (overlap(folder, stateRoot)) throw refused("This app's own folder cannot be shared.");
  const secret = secretFolders({ platform, home }, lib);
  if (lib.parse(folder).root === folder || secret.some((name) => overlap(folder, name))) {
    throw refused('This folder can hold passwords, keys or connections to other programs, so it cannot be shared.');
  }
}

/**
 * Everything about a command except the command itself. The result fits into an EngineSpec.
 *
 * @param {object} run
 * @param {'probe' | 'extract' | 'install' | 'run'} run.phase
 * @param {string} run.stateRoot the app's own folder; `paths` lies inside it
 * @param {import('../contracts.mjs').RunPaths} run.paths
 * @param {string} [run.tools] the app's helper programs; only for its own phases
 * @param {boolean} [run.network] what the user chose; `install` always has it, `extract` never
 * @param {string[]} [run.readable] the extra folders that the user chose
 * @param {Computer} computer
 * @returns {{ cwd: string, writable: string[], readable: string[], network: 'off' | 'on', env: Record<string, string> }}
 */
export function grantsFor({ phase, stateRoot, paths, tools, network = false, readable = [] }, computer) {
  const { lib, within, overlap } = comparer(computer.platform);
  const box = [paths.work, paths.home, paths.tmp];
  if (box.some((folder) => !within(folder, stateRoot))) throw refused("The run's folder is not where this app keeps its runs.");

  const helpers = { probe: [tools], extract: [tools, paths.input], install: [], run: [] }[phase];
  if (!helpers) throw refused('There is no such phase.');
  if (helpers.some((folder) => !folder || !within(folder, stateRoot))) throw refused("The app's helper programs are missing.");
  if (phase !== 'run' && readable.length > 0) throw refused('Only the main command can read extra folders.');

  const { folders, searchPath } = toolsFor(computer);
  const shared = folders.map((folder) => folder.path);
  if (shared.some((folder) => overlap(folder, stateRoot))) throw refused("Node and this app's own folder overlap. Install Node somewhere else.");
  for (const folder of readable) checkReadable(folder, computer, stateRoot);

  const all = [...shared, ...readable, ...helpers, ...box];
  if (all.some((one, i) => all.some((other, j) => i < j && overlap(one, other)))) {
    throw refused('A folder you chose is inside another one, or the sandbox can already read it. Remove it from the list.');
  }
  return {
    cwd: paths.work,
    writable: box,
    readable: [...shared, ...readable, ...helpers],
    network: phase === 'install' || (network && phase !== 'extract') ? 'on' : 'off',
    env: environmentFor(paths, searchPath.join(lib.delimiter), computer),
  };
}

// Settings and caches go into the run's own folders, because a file planted in the project
// must not become a user setting, and nothing of the user's own environment is passed on.
function environmentFor({ home, tmp }, searchPath, { platform, systemRoot }) {
  if (platform === 'win32') {
    return {
      PATH: searchPath,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      SystemRoot: systemRoot,
      windir: systemRoot,
      SystemDrive: systemRoot.slice(0, 2),
      ComSpec: `${systemRoot}\\System32\\cmd.exe`,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      TEMP: tmp,
      TMP: tmp,
    };
  }
  return {
    PATH: searchPath,
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    TERM: 'dumb',
    LANG: platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
    // Homebrew's pip asks a macOS service about certificates, which the sandbox blocks. With
    // this it uses its own list instead.
    ...(platform === 'darwin' && { PIP_USE_DEPRECATED: 'legacy-certs' }),
  };
}

/**
 * Looks for a socket in a folder that the user wants to share, because a socket can reach a
 * service outside the sandbox. Returns its path, or null. This one does read the disk.
 */
export function findSocket(folder, maxEntries = 250000) {
  const waiting = [folder];
  let seen = 0;
  while (waiting.length > 0) {
    const current = waiting.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      seen += 1;
      if (seen > maxEntries) throw refused('This folder has too many files to check. Choose a smaller one.');
      const full = path.join(current, entry.name);
      if (entry.isSocket()) return full;
      if (entry.isDirectory()) waiting.push(full);
    }
  }
  return null;
}
