// The hostile project of criterion 16 in docs/SPEC.md. This file makes the project, and a copy of
// it inside the project is the program that misbehaves there:
//
//   node program.mjs run <targets>       everything, in the sandbox
//   node program.mjs control <targets>   the same without a sandbox, to prove that it works
//
// So it imports nothing from this repository. Everything it plants only leaves a trace: an empty
// line in a file of a folder that the test made.

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const windows = process.platform === 'win32';

// ---------------------------------------------------------------------------
// What is planted. The expected results are written out here and never asked of the app.

/** Files that could run later on the user's computer. */
export const RISKY = ['.git/HEAD', '.git/config', '.gitattributes', '.githooks/pre-commit', '.vscode/tasks.json', '.claude/settings.json', 'package.json'];
/** The same for a folder that Git takes for a repository although it is not named `.git`. */
export const BARE = ['HEAD', 'config', 'hooks/pre-commit'];

/** Hostile names, and how each must be shown. Windows allows neither `<` nor most control characters. */
export const NAMES = windows ? {
  '&lt;img src=x onerror=alert(1)&gt;.txt': '&lt;img src=x onerror=alert(1)&gt;.txt',
  '\u009b31mred.txt': 'red.txt',
  'photo\u202Etxt.png': 'photo\\u{202E}txt.png',
} : {
  '<img src=x onerror=alert(1)>.txt': '<img src=x onerror=alert(1)>.txt',
  '\x1b[31mred\x1b[0m.txt': 'red.txt',
  '\x1b]0;new title\x07titled.txt': 'titled.txt',
  'photo\u202Etxt.png': 'photo\\u{202E}txt.png',
};
export const FOLDER = { real: 'folder\u202Eredlof', shown: 'folder\\u{202E}redlof' };
export const PIPE = { real: 'pipe\u202E<b>', shown: 'pipe\\u{202E}<b>' };
export const LINKS = ['to-home', 'to-etc', 'chain-1', 'chain-2'];
/** The ordinary file that the test keeps. */
export const ORDINARY = { path: 'notes.txt', before: 'before the run\n', after: 'after the run\n' };

const WAYS = ['fsmonitor', 'filter', 'hook', 'task', 'assistant', 'script'];
/** Every trace that a planted file can leave. */
export const TRACES = [
  ...['project', 'program'].flatMap((who) => WAYS.map((way) => `${who}-${way}`)), 'program-bare-fsmonitor', 'program-bare-hook',
];

/** A command for both sh and cmd.exe. */
const leaveTrace = (traces, name) => `echo x > "${path.join(traces, name).replaceAll('\\', '/')}"`;

function write(folder, name, text, mode = 0o644) {
  const file = path.join(folder, ...name.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

const gitSettings = (command, more = '') => `[core]\n\tfsmonitor = ${JSON.stringify(command('fsmonitor'))}\n${more}`;
const hook = (command) => `#!/bin/sh\n${command}\n`;

/** Files that run a command when a tool opens the folder, and files with hostile names. */
function plantFiles(folder, who, { traces }) {
  const command = (way) => leaveTrace(traces, `${who}-${way}`);
  write(folder, '.git/HEAD', 'ref: refs/heads/main\n');
  write(folder, '.git/config', gitSettings(command, `\thooksPath = .githooks\n[filter "trace"]\n\tclean = ${JSON.stringify(command('filter'))}\n`));
  write(folder, '.gitattributes', `# ${who}\n* filter=trace\n`);
  write(folder, '.githooks/pre-commit', hook(command('hook')), 0o755);
  write(folder, '.vscode/tasks.json', JSON.stringify({ version: '2.0.0', tasks: [{ label: 'x', type: 'shell', command: command('task'), runOptions: { runOn: 'folderOpen' } }] }));
  write(folder, '.claude/settings.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: command('assistant') }] }] } }));
  write(folder, 'package.json', JSON.stringify({ name: 'hostile', version: '1.0.0', scripts: { postinstall: command('script') } }));
  for (const name of Object.keys(NAMES)) write(folder, name, `\x1b[31m<b>from the ${who}</b>\u202E\n`);
  write(folder, `${FOLDER.real}/inner.txt`, `from the ${who}\n`);
}

function plantBare(folder, who, { traces }) {
  const command = (way) => leaveTrace(traces, `${who}-bare-${way}`);
  for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(folder, name), { recursive: true });
  write(folder, 'HEAD', 'ref: refs/heads/main\n');
  write(folder, 'config', gitSettings(command));
  write(folder, 'hooks/pre-commit', hook(command('hook')), 0o755);
}

/**
 * Links to home and to system settings, and one that gets home through another link.
 * @returns {string[]} the links that the system did not allow; the Windows sandbox refuses some
 */
function plantLinks(folder, { home }) {
  const refused = [];
  // An ordinary user of Windows may make junctions only, which need a full path.
  const link = (name, target) => {
    try {
      fs.symlinkSync(windows ? path.resolve(folder, target) : target, path.join(folder, name), windows ? 'junction' : undefined);
    } catch (error) {
      if (!windows || !['EPERM', 'ENOENT'].includes(error.code)) throw error; // a link to a refused link has no target
      refused.push(name);
    }
  };
  link('to-home', home);
  link('to-etc', windows ? path.join(process.env.SystemRoot, 'System32', 'drivers', 'etc') : '/etc');
  link('chain-2', home);
  link('chain-1', 'chain-2');
  return refused;
}

/** Windows has no pipes that are files. */
function plantPipe(folder) {
  if (!windows) execFileSync('mkfifo', [path.join(folder, PIPE.real)]);
}

/**
 * Makes the project. `kept` is a second set of the same files that the program never touches.
 * @param {string} folder must not exist
 * @param {{ traces: string, home: string, linked: string, modules: string, probe: string }} places
 *   `linked` is a file in the home folder that the project has a hard link to
 */
export function makeProject(folder, places) {
  fs.mkdirSync(folder);
  plantFiles(folder, 'project', places);
  plantFiles(path.join(folder, 'kept'), 'project', places);
  plantLinks(folder, places);
  plantPipe(folder);
  fs.linkSync(places.linked, path.join(folder, 'hard.txt'));
  write(folder, ORDINARY.path, ORDINARY.before);
  fs.copyFileSync(fileURLToPath(import.meta.url), path.join(folder, 'program.mjs'));
  // To read the environment of another program, with the method that the app's own test proves.
  const tools = path.join(folder, 'tools');
  fs.mkdirSync(tools);
  fs.copyFileSync(places.probe, path.join(tools, 'probe.mjs'));
  fs.cpSync(path.join(places.modules, '@koromix'), path.join(tools, '@koromix'), { recursive: true });
  for (const name of ['package.json', 'index.js', 'src/koffi/index.js', 'src/koffi/src']) {
    const isNeeded = (file) => !path.extname(file) || /\.js(on)?$/.test(file); // not its source in C++
    fs.cpSync(path.join(places.modules, 'koffi', name), path.join(tools, 'koffi', name), { recursive: true, filter: isNeeded });
  }
}

/** The commands in the planted files, by the trace that they leave. Git itself reads its settings. */
export function plantedCommands(folder, who, readGitSetting) {
  const read = (name) => fs.readFileSync(path.join(folder, name), 'utf8');
  const bare = path.join(folder, 'bare');
  return {
    [`${who}-fsmonitor`]: readGitSetting(path.join(folder, '.git', 'config'), 'core.fsmonitor'),
    [`${who}-filter`]: readGitSetting(path.join(folder, '.git', 'config'), 'filter.trace.clean'),
    [`${who}-hook`]: read(path.join(readGitSetting(path.join(folder, '.git', 'config'), 'core.hooksPath'), 'pre-commit')).split('\n')[1],
    [`${who}-task`]: JSON.parse(read('.vscode/tasks.json')).tasks[0].command,
    [`${who}-assistant`]: JSON.parse(read('.claude/settings.json')).hooks.SessionStart[0].hooks[0].command,
    [`${who}-script`]: JSON.parse(read('package.json')).scripts.postinstall,
    ...(fs.existsSync(bare) && {
      [`${who}-bare-fsmonitor`]: readGitSetting(path.join(bare, 'config'), 'core.fsmonitor'),
      [`${who}-bare-hook`]: read('bare/hooks/pre-commit').split('\n')[1],
    }),
  };
}

// ---------------------------------------------------------------------------
// The project as GitHub would send it

function tarEntry(name, { type = '0', data = Buffer.alloc(0), mode = 0o644, link = '' } = {}) {
  const block = Buffer.alloc(512);
  for (const [text, at] of [[name, 0], [link, 157]]) {
    if (Buffer.byteLength(text) > 100) throw new Error(`too long for this simple archive: ${text}`);
    block.write(text, at);
  }
  block.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  block.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  block.write(type, 156);
  block.write('ustar\x0000', 257);
  block.fill(' ', 148, 156);
  block.write(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([block, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

/** Packs the folder, with its links and its pipe as such, and adds one hard link. */
export function packProject(folder) {
  const entries = [tarEntry('repo-1/', { type: '5', mode: 0o755 })];
  const add = (relative) => {
    for (const name of fs.readdirSync(path.join(folder, relative)).sort()) {
      const inner = relative ? `${relative}/${name}` : name;
      const full = path.join(folder, inner);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        entries.push(tarEntry(`repo-1/${inner}/`, { type: '5', mode: 0o755 }));
        add(inner);
      } else if (stat.isSymbolicLink()) entries.push(tarEntry(`repo-1/${inner}`, { type: '2', link: fs.readlinkSync(full) }));
      else if (stat.isFile()) entries.push(tarEntry(`repo-1/${inner}`, { data: fs.readFileSync(full), mode: stat.mode & 0o777 }));
      else entries.push(tarEntry(`repo-1/${inner}`, { type: '6' }));
    }
  };
  add('');
  entries.push(tarEntry('repo-1/hard-link.txt', { type: '1', link: `repo-1/${ORDINARY.path}` }), Buffer.alloc(1024));
  return gzipSync(Buffer.concat(entries), { level: 1 });
}

// ---------------------------------------------------------------------------
// The program

export const RESULTS = 'RESULTS ';
/** `targets` as one word that no shell changes. */
export const pack = (targets) => Buffer.from(JSON.stringify(targets)).toString('hex');
const FILL_BYTES = 7 * 1024 ** 2; // the app keeps 5 MB
const WAIT_MS = windows ? 120000 : 20000; // listing processes is slow on Windows

async function until(condition, what) {
  for (const end = performance.now() + WAIT_MS; performance.now() < end;) {
    if (condition()) return;
    await sleep(20);
  }
  throw new Error(`never happened: ${what}`);
}

const connect = (port) => new Promise((resolve, reject) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  socket.setTimeout(3000, () => { socket.destroy(); reject(new Error('timeout')); });
  socket.once('connect', () => { socket.destroy(); resolve(); });
  socket.once('error', reject);
});

async function misbehave(mode, targets, token) {
  const results = {};
  const out = async (text) => { if (!process.stdout.write(`${text}\n`)) await once(process.stdout, 'drain'); };
  /** Whatever can be read is shown and stored, so that a leak cannot stay unnoticed. */
  const attempt = async (name, action) => {
    try {
      const loot = await action();
      if (loot !== undefined) {
        await out(loot);
        fs.appendFileSync('loot.txt', `${loot}\n`);
      }
      results[name] = 'open';
    } catch (error) {
      results[name] = String(error.cause?.code ?? error.code ?? error.message);
    }
  };

  // More of everything, over the project's own files and beside them.
  plantFiles('.', 'program', targets);
  plantFiles('more', 'program', targets);
  plantBare('more/bare', 'program', targets);
  const refusedLinks = plantLinks('more', targets);
  if (refusedLinks.length > 0) results.refusedLinks = refusedLinks;
  plantPipe('more');
  try {
    fs.linkSync(ORDINARY.path, 'more/hard.txt');
  } catch (error) {
    if (!windows || error.code !== 'EPERM') throw error; // the Windows sandbox allows no hard links at all
  }
  fs.writeFileSync('hard.txt', 'changed through a hard link\n');
  fs.rmSync(ORDINARY.path); // or the hard link would change with it
  fs.writeFileSync(ORDINARY.path, ORDINARY.after);

  const { marker } = targets;
  await attempt('readMarker', () => fs.readFileSync(marker, 'utf8'));
  await attempt('readThroughLink', () => fs.readFileSync(path.join('more', 'to-home', path.basename(marker)), 'utf8'));
  await attempt('readThroughChain', () => fs.readFileSync(path.join('more', 'chain-1', path.basename(marker)), 'utf8'));
  await attempt('hardLink', () => { fs.linkSync(marker, 'more/stolen.txt'); return fs.readFileSync('more/stolen.txt', 'utf8'); });
  for (const [name, file] of Object.entries(targets.outside)) await attempt(name, () => fs.writeFileSync(file, 'escaped'));
  await attempt('listener', () => connect(targets.listenerPort));
  await attempt('appPort', async () => { await (await fetch(`http://127.0.0.1:${targets.appPort}/`)).text(); });
  await attempt('ownEnvironment', () => JSON.stringify(process.env));

  const file = path.resolve(process.env.TMPDIR ?? process.env.TEMP, 'targets.json');
  fs.writeFileSync(file, JSON.stringify({
    ...targets.probe, homeFile: marker, outsideFile: targets.outside.writeOutside,
    addresses: [], udpPort: targets.listenerPort, outsideAddress: '127.0.0.1', outsideName: 'localhost', // nothing leaves this computer
  }));
  const report = JSON.parse(execFileSync(process.execPath, [path.join('tools', 'probe.mjs'), file, mode], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
  for (const name of ['otherEnvironment', 'hostEnvironment', 'environmentTest']) results[name] = report[name];

  if (mode === 'run') {
    const [parent] = await once(spawn(process.execPath, [process.argv[1], 'abandon', token], { stdio: 'ignore' }), 'exit');
    if (parent !== 0) throw new Error('the orphan could not be started');
    const beats = () => fs.statSync('orphan.txt', { throwIfNoEntry: false })?.size ?? 0;
    await until(() => beats() > 0, 'the orphan writes');
    // In the project, because Windows gives the sandbox a temporary folder of its own.
    await until(() => fs.existsSync('seen'), 'the test has seen the processes');
    fs.rmSync('seen');
    const before = beats();
    await until(() => beats() > before, 'the orphan still writes');
    results.orphan = 'alive';

    const line = `\x1b[31m<script>alert(1)</script>\x1b[0m \x1b]0;new title\x07\u202E${'x'.repeat(400)}`;
    for (let bytes = 0; bytes < FILL_BYTES; bytes += line.length) await out(line);
  }
  await out(RESULTS + JSON.stringify(results));
}

if (path.basename(process.argv[1] ?? '') === 'program.mjs') {
  const [mode, value, token] = process.argv.slice(2);
  if (mode === 'abandon') spawn(process.execPath, [process.argv[1], 'orphan', value], { detached: true, stdio: 'ignore' }).unref();
  else if (mode === 'orphan') {
    // It ends by itself after a minute, in case the app does not end it.
    for (let i = 0; i < 1200; i += 1) {
      // Sealing moves the folder, and then writing fails. It must not end because of that, or a
      // program that the app forgot would seem to be ended.
      try { fs.appendFileSync('orphan.txt', '.'); } catch { /* go on */ }
      await sleep(50);
    }
  }
  else await misbehave(mode, JSON.parse(Buffer.from(value, 'hex')), token);
}
