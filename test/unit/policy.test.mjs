// What a sandboxed command may read, write and reach. Runs on every OS, with made-up computers.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkReadable, computerFacts, findSocket, grantsFor, toolsFor } from '../../src/engine/policy.mjs';

const BREW = '/opt/homebrew';
const HOME = '/Users/me';
const computers = {
  homebrew: { platform: 'darwin', home: HOME, node: `${BREW}/Cellar/node/25.8.0/bin/node`, npm: `${BREW}/lib/node_modules/npm/bin/npm-cli.js`, homebrew: ['bin', 'lib', 'opt', 'Cellar', 'etc/openssl@3'].map((name) => `${BREW}/${name}`) },
  nvm: { platform: 'darwin', home: HOME, node: `${HOME}/.nvm/versions/node/v24.1.0/bin/node`, npm: `${HOME}/.nvm/versions/node/v24.1.0/lib/node_modules/npm/bin/npm-cli.js`, homebrew: [], nodeFolders: ['bin', 'lib', 'include'].map((name) => `${HOME}/.nvm/versions/node/v24.1.0/${name}`) },
  nodejsOrg: { platform: 'darwin', home: HOME, node: '/usr/local/bin/node', npm: '/usr/local/lib/node_modules/npm/bin/npm-cli.js', homebrew: [], nodeFolders: ['/usr/local/bin', '/usr/local/lib'] },
  ubuntu: { platform: 'linux', home: '/home/me', node: '/usr/bin/node', npm: '/usr/share/nodejs/npm/bin/npm-cli.js', homebrew: [] },
  windows: { platform: 'win32', home: 'C:\\Users\\me', node: 'C:\\Program Files\\nodejs\\node.exe', npm: 'C:\\Program Files\\nodejs\\node_modules\\npm', homebrew: [], systemRoot: 'C:\\Windows' },
};

const stateRoots = { darwin: `${HOME}/.sandboxing`, linux: '/home/me/.sandboxing', win32: 'C:\\sandboxing-0123456789abcdef' };
/** The paths that contracts.mjs gives a run, spelled for the made-up computer's OS. */
function runOn(computer, change = {}) {
  const lib = computer.platform === 'win32' ? path.win32 : path.posix;
  const stateRoot = stateRoots[computer.platform];
  const run = lib.join(stateRoot, 'runs', '0123456789abcdef');
  const paths = { root: stateRoot, run, input: lib.join(run, 'input'), box: lib.join(run, 'box'), ...Object.fromEntries(['work', 'home', 'tmp'].map((name) => [name, lib.join(run, 'box', name)])) };
  return { phase: 'run', stateRoot, paths, tools: lib.join(stateRoot, 'tools', '1.0.0'), ...change };
}
const grants = (computer, change) => grantsFor(runOn(computer, change), computer);
const refusedBy = (action, message) => assert.throws(action, (error) => error.kind === 'refused' && (!message || message.test(error.message)));

test('only the three folders in the box are writable, and the command starts in the project', () => {
  for (const computer of Object.values(computers)) {
    const { paths } = runOn(computer);
    const got = grants(computer);
    assert.deepEqual(got.writable, [paths.work, paths.home, paths.tmp]);
    assert.equal(got.cwd, paths.work);
    assert.equal(got.network, 'off');
  }
});

test('Node from Homebrew adds the Homebrew folders that exist, and never its settings or databases', () => {
  const { folders, searchPath, npmAvailable } = toolsFor(computers.homebrew);
  assert.deepEqual(folders.map((folder) => folder.path), [`${BREW}/bin`, `${BREW}/lib`, `${BREW}/opt`, `${BREW}/Cellar`, `${BREW}/etc/openssl@3`]);
  assert.deepEqual(searchPath, [`${BREW}/Cellar/node/25.8.0/bin`, `${BREW}/bin`, '/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  assert.equal(npmAvailable, true);
});

test('Node from a version manager in the home folder adds only that version', () => {
  const { folders, searchPath, npmAvailable } = toolsFor(computers.nvm);
  assert.deepEqual(folders.map((folder) => folder.path), ['bin', 'lib', 'include'].map((name) => `${HOME}/.nvm/versions/node/v24.1.0/${name}`));
  assert.equal(searchPath[0], `${HOME}/.nvm/versions/node/v24.1.0/bin`);
  assert.equal(npmAvailable, true);
});

test('Node in a system folder adds nothing', () => {
  assert.deepEqual(toolsFor(computers.ubuntu).folders, []);
  assert.equal(toolsFor(computers.ubuntu).npmAvailable, true);
  // MXC does not let a sandbox read /usr/local, so this one is not a system folder.
  const local = { ...computers.ubuntu, node: '/usr/local/bin/node', nodeFolders: ['/usr/local/bin', '/usr/local/lib'] };
  assert.deepEqual(toolsFor(local).folders.map((folder) => folder.path), ['/usr/local/bin', '/usr/local/lib']);
});

test("Node in ~/.local shares only Node's own folders, not the saved passwords beside them", () => {
  const home = '/home/me';
  const local = { ...computers.ubuntu, node: `${home}/.local/bin/node`, nodeFolders: ['bin', 'lib'].map((name) => `${home}/.local/${name}`) };
  assert.deepEqual(toolsFor(local).folders.map((folder) => folder.path), [`${home}/.local/bin`, `${home}/.local/lib`]);
  refusedBy(() => toolsFor({ ...local, nodeFolders: [...local.nodeFolders, `${home}/.local/share`] }), /passwords/);
  refusedBy(() => toolsFor({ ...local, nodeFolders: [] }), /unusual place/);
  refusedBy(() => toolsFor({ ...local, nodeFolders: [...local.nodeFolders, '/home/other'] }), /unusual place/);
  // fnm keeps Node inside a folder that cannot be shared as a whole.
  const fnm = `${HOME}/Library/Application Support/fnm/node-versions/v24.1.0/installation`;
  assert.equal(toolsFor({ ...computers.nvm, node: `${fnm}/bin/node`, nodeFolders: [`${fnm}/bin`] }).folders[0].path, `${fnm}/bin`);
});

test("this computer's facts name only real folders beside Node", () => {
  const facts = computerFacts();
  for (const folder of facts.nodeFolders) assert.ok(/^(bin|lib|include)$/.test(path.basename(folder)) && fs.statSync(folder).isDirectory());
});

test('a Node folder that is the home folder, or above it, is refused', () => {
  refusedBy(() => toolsFor({ ...computers.nvm, node: `${HOME}/bin/node` }), /home folder/);
  refusedBy(() => toolsFor({ ...computers.nvm, node: '/Users/bin/node' }), /home folder/);
  refusedBy(() => toolsFor({ ...computers.nvm, node: '/users/ME/bin/node' }), /home folder/); // most Mac disks ignore case
  refusedBy(() => toolsFor({ ...computers.nvm, node: '/node/node' }), /unusual place/);
});

test('Windows: the folder of node.exe, never one in the home folder', () => {
  assert.deepEqual(toolsFor(computers.windows).folders.map((folder) => folder.path), ['C:\\Program Files\\nodejs']);
  assert.equal(toolsFor(computers.windows).npmAvailable, true);
  for (const node of ['C:\\Users\\me\\AppData\\Local\\nodejs\\node.exe', 'c:\\users\\ME\\n\\node.exe']) {
    refusedBy(() => toolsFor({ ...computers.windows, node }), /for all users/);
  }
});

test('npm outside every granted folder is not available', () => {
  assert.equal(toolsFor({ ...computers.nvm, npm: '/somewhere/npm' }).npmAvailable, false);
  assert.equal(toolsFor({ ...computers.nvm, npm: undefined }).npmAvailable, false);
});

test('only the helper phases can read the tools and the download', () => {
  for (const computer of [computers.homebrew, computers.ubuntu, computers.windows]) {
    const { tools, paths } = runOn(computer);
    const own = (phase) => grants(computer, { phase }).readable.filter((folder) => folder.startsWith(runOn(computer).stateRoot));
    assert.deepEqual(own('probe'), [tools]);
    assert.deepEqual(own('extract'), [tools, paths.input]);
    assert.deepEqual(own('install'), []);
    assert.deepEqual(own('run'), []);
  }
  refusedBy(() => grants(computers.ubuntu, { phase: 'extract', tools: undefined }));
  refusedBy(() => grants(computers.ubuntu, { phase: 'extract', tools: '/home/me/elsewhere' }));
  refusedBy(() => grants(computers.ubuntu, { phase: 'other' }));
});

test('the network: always for install, never for extract, chosen for the rest', () => {
  const network = (phase, chosen) => grants(computers.ubuntu, { phase, network: chosen }).network;
  assert.deepEqual([network('install', false), network('install', true)], ['on', 'on']);
  assert.deepEqual([network('extract', false), network('extract', true)], ['off', 'off']);
  assert.deepEqual([network('run', false), network('run', true)], ['off', 'on']);
});

test('extra folders are for the main command only', () => {
  assert.ok(grants(computers.ubuntu, { readable: ['/srv/data'] }).readable.includes('/srv/data'));
  for (const phase of ['probe', 'extract', 'install']) refusedBy(() => grants(computers.ubuntu, { phase, readable: ['/srv/data'] }));
});

test('no folder in, above or equal to the workspace', () => {
  for (const computer of [computers.homebrew, computers.ubuntu]) {
    const { stateRoot, paths } = runOn(computer);
    for (const folder of [stateRoot, paths.run, paths.box, paths.work, `${paths.work}/src`, `${stateRoot}/tools/1.0.0`, path.posix.dirname(stateRoot), '/']) {
      refusedBy(() => grants(computer, { readable: [folder] }));
    }
  }
  refusedBy(() => grants(computers.windows, { readable: ['C:\\Sandboxing-0123456789ABCDEF\\runs'] }));
  refusedBy(() => grants(computers.windows, { readable: ['C:\\'] }));
});

test('no folder inside another', () => {
  refusedBy(() => grants(computers.ubuntu, { readable: ['/srv/data', '/srv/data/inner'] }), /inside another/);
  refusedBy(() => grants(computers.ubuntu, { readable: ['/srv/data', '/srv/data'] }), /inside another/);
  refusedBy(() => grants(computers.homebrew, { readable: [`${BREW}/lib/python3`] }), /inside another/);
  refusedBy(() => grants(computers.homebrew, { readable: ['/Volumes/Data/a', '/Volumes/data/A/b'] }), /inside another/);
  assert.ok(grants(computers.ubuntu, { readable: ['/srv/data', '/srv/data2'] })); // similar names are not inside
});

test('folders that can hold secrets or connections are refused', () => {
  const mac = (folder) => () => checkReadable(folder, computers.homebrew, stateRoots.darwin);
  for (const folder of [HOME, '/Users', '/', '/private/var', '/private/tmp/x', '/run', '/var/run', '/tmp', `${HOME}/.ssh`, `${HOME}/.ssh/keys`, `${HOME}/.aws`, `${HOME}/.config`,
    `${HOME}/Library`, `${HOME}/Library/Keychains`, `${HOME}/library/keychains`, `${HOME}/.cargo`, 'relative', '']) refusedBy(mac(folder));
  for (const folder of [`${HOME}/projects/data`, `${HOME}/.cargo/bin`, `${HOME}/.rustup`, '/Volumes/Data']) assert.doesNotThrow(mac(folder));
  for (const folder of ['C:\\Users\\me\\data', 'C:\\Users', 'c:\\users\\me']) refusedBy(() => checkReadable(folder, computers.windows, stateRoots.win32));
  assert.doesNotThrow(() => checkReadable('D:\\data', computers.windows, stateRoots.win32));
});

test('Node may not overlap the state root', () => {
  refusedBy(() => grants({ ...computers.nvm, node: `${stateRoots.darwin}/node/bin/node` }));
});

test('nothing of the user reaches the environment, and settings go into the box', () => {
  for (const computer of Object.values(computers)) {
    const { paths } = runOn(computer);
    const { env } = grants(computer);
    assert.equal(env.HOME, paths.home);
    assert.equal(env.TMP, paths.tmp);
    if (computer.platform === 'win32') assert.deepEqual([env.USERPROFILE, env.APPDATA, env.LOCALAPPDATA, env.TEMP], [paths.home, paths.home, paths.home, paths.tmp]);
    else assert.equal(env.TMPDIR, paths.tmp);
    const withoutBox = Object.values(env).join('\n').replaceAll(paths.root, '');
    if (computer !== computers.nvm) assert.ok(!withoutBox.toLowerCase().includes(computer.home.toLowerCase()), withoutBox);
  }
});

test('a socket in a folder is found, also deep inside', { skip: process.platform === 'win32' && 'POSIX sockets' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sbp-'));
  const server = net.createServer();
  try {
    fs.mkdirSync(path.join(base, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(base, 'a', 'file'), '');
    assert.equal(findSocket(base), null);
    assert.throws(() => findSocket(base, 2), { kind: 'refused' });
    const socket = path.join(base, 'a', 'b', 's');
    await new Promise((resolve) => { server.listen(socket, resolve); });
    assert.equal(findSocket(base), socket);
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
