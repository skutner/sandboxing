// Rules about the source itself, checked by reading it: which files may know MXC, which may start
// programs, and what no file may use. Criterion 15 in docs/SPEC.md.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.join(import.meta.dirname, '..', '..');
const sources = ['bin', 'src'].flatMap((top) => fs.readdirSync(path.join(root, top), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name)))
  .map((file) => ({ name: path.relative(root, file).replaceAll('\\', '/'), text: fs.readFileSync(file, 'utf8') }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));

const RULES = {
  // The name in quotes is enough: import, import() and require() all need it.
  mxc: /['"`]@microsoft\/mxc-sdk/,
  profile: /profileOverride/,
  programs: /child_process/,
  // The setup steps for Linux show commands that begin with sudo. As the first word of a longer
  // text it cannot run, because `shell` below keeps every start of a program free of a shell.
  sudo: /(?<!['"`])\bsudo\b|\bsudo\b(?! )/,
  shell: /\bshell\s*:|\bexec(Sync)?\b(?=[^;]*child_process)|child_process['"`]\)?\s*\.\s*exec(Sync)?\b/,
  html: /innerHTML|insertAdjacentHTML|document\s*\.\s*write/,
};
const filesWith = (rule) => sources.filter(({ text }) => RULES[rule].test(text)).map(({ name }) => name);

test('each rule finds what it is for, and nothing else', () => {
  const examples = {
    mxc: [["import { spawn } from '@microsoft/mxc-sdk/v1';", 'await import("@microsoft/mxc-sdk")', "require('@microsoft/mxc-sdk')"], ['// Starts a command through MXC.']],
    profile: [['config: { profileOverride: text }', "config['profileOverride'] = text"], ['buildProfile(spec)']],
    programs: [["import { spawn } from 'node:child_process';", "require('child_process')", "await import('node:child_process')"], ['spawn(file)']],
    sudo: [["spawn('sudo', ['rm'])", "execFile('/usr/bin/sudo', args)", 'run(`sudo`)', '// needs sudo'], ["commands: ['sudo apt-get install iptables']", '`sudo rm ${file}`', 'pseudo-terminal']],
    shell: [["import { exec } from 'node:child_process';", "import { spawn, execSync } from 'child_process';", "require('node:child_process').exec(text)", 'spawn(file, { shell: true })'],
      ["import { execFile, spawn } from 'node:child_process';", '/a/.exec(text)', "const { spawnSync } = require('node:child_process');"]],
    html: [['box.innerHTML = name', "box.insertAdjacentHTML('beforeend', name)", 'document.write(name)', 'document .write(name)'], ['box.textContent = name', 'response.write(name)']],
  };
  assert.deepEqual(Object.keys(examples), Object.keys(RULES));
  for (const [rule, [found, passed]] of Object.entries(examples)) {
    for (const text of found) assert.match(text, RULES[rule], `${rule} must find it`);
    for (const text of passed) assert.doesNotMatch(text, RULES[rule], `${rule} must let it pass`);
  }
});

test('the whole source is read', () => {
  const names = sources.map(({ name }) => name);
  for (const name of ['bin/sandboxing.mjs', 'src/engine/mxc.mjs', 'src/inside/probe.mjs', 'src/server/page/app.mjs', 'src/server/page/index.html']) assert.ok(names.includes(name), name);
});

test('only mxc.mjs imports MXC and names profileOverride', () => {
  assert.deepEqual(filesWith('mxc'), ['src/engine/mxc.mjs']);
  assert.deepEqual(filesWith('profile'), ['src/engine/mxc.mjs']);
});

// An exact list, so that a file that no longer starts programs leaves it. The run manager is in
// the list of docs/SPEC.md, but starts everything through src/limits.
test('only the limits, state-root, capabilities and entry files start programs', () => {
  assert.deepEqual(filesWith('programs'), [
    'bin/sandboxing.mjs', // opens the browser
    'src/capabilities.mjs', // the self-test
    'src/limits/index.mjs', // the runner
    'src/limits/linux.mjs', // systemctl
    'src/workspace/state-root.mjs', // deleting safely, and whoami on Windows
  ]);
});

test('nothing runs sudo or a shell', () => {
  assert.deepEqual(filesWith('sudo'), []);
  assert.deepEqual(filesWith('shell'), []);
  // The text of the setup steps, which the user reads and runs.
  assert.deepEqual(sources.filter(({ text }) => /\bsudo\b/.test(text)).map(({ name }) => name), ['src/limits/linux.mjs']);
});

test('no text can become HTML', () => {
  assert.deepEqual(filesWith('html'), []);
});
