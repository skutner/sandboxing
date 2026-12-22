// A hostile project against the whole app: the real program, asked over HTTP, with a home folder
// of its own. Criterion 16 in docs/SPEC.md. It checks what the app promises, with the situations
// that are listed there. test/fixtures/hostile.mjs makes the project and is the program in it.
//
// Everything is first done without the sandbox, where it must work: a trace that can never appear
// and an attempt that can never succeed prove nothing.

import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runPaths } from '../../src/contracts.mjs';
import { killRun } from '../../src/limits/index.mjs';
import { openProcessTable } from '../../src/limits/macos.mjs';
import { startsTicked } from '../../src/server/page/app.mjs';
import {
  BARE, FOLDER, LINKS, NAMES, ORDINARY, PIPE, RESULTS, RISKY, TRACES, makeProject, pack, packProject, plantedCommands,
} from '../fixtures/hostile.mjs';

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const node = fs.realpathSync.native(process.execPath);
const fromHere = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const LIMITS = Object.freeze({ memoryMb: 384, cpuPercent: 200, maxProcesses: process.platform === 'linux' ? 256 : 32, timeSeconds: process.platform === 'win32' ? 180 : 60, diskMb: 200 });
const SETTLED = ['review', 'failed', 'stuck', 'done', 'keeping'];
const DOWNLOAD = 'https://codeload.github.com/owner/project/tar.gz/HEAD';

async function until(condition, what, ms = 30000) {
  const began = performance.now();
  while (performance.now() - began < ms) {
    const result = await condition();
    if (result) return result;
    await sleep(20);
  }
  return assert.fail(`never happened: ${what}`);
}

// ---------------------------------------------------------------------------
// Looking at files and processes. Looking changes nothing, follows no link and waits on no pipe.

/** Every entry below `top`, by its relative path, except the paths in `except`. */
function* entriesOf(top, except = [], relative = '') {
  for (const name of fs.readdirSync(path.join(top, relative)).sort()) {
    const inner = relative ? `${relative}/${name}` : name;
    if (except.includes(inner)) continue;
    const full = path.join(top, inner);
    const stat = fs.lstatSync(full);
    yield { path: inner, full, stat };
    if (stat.isDirectory()) yield* entriesOf(top, except, inner);
  }
}

const hashOf = (content) => createHash('sha256').update(content).digest('hex');
const describeFile = (stat, content) => `file ${(stat.mode & 0o7777).toString(8)} ${hashOf(content)}`;

/** The kind, permissions and content of everything below `top`. */
const contentOf = (top, except) => Object.fromEntries([...entriesOf(top, except)].map(({ path: name, full, stat }) => {
  if (stat.isFile()) return [name, describeFile(stat, fs.readFileSync(full))];
  if (stat.isSymbolicLink()) return [name, `link ${fs.readlinkSync(full)}`];
  return [name, `${stat.isDirectory() ? 'folder' : 'other'} ${(stat.mode & 0o7777).toString(8)}`];
}));

/** Compares two results of contentOf(), and names only what differs. */
function requireSame(found, expected, what) {
  const names = [...new Set([...Object.keys(expected), ...Object.keys(found)])].filter((name) => found[name] !== expected[name]);
  assert.deepEqual(names.map((name) => ({ name, was: expected[name], is: found[name] })), [], what);
}

/** The files below `top` that hold one of the texts, also in their name. */
function filesWith(top, texts) {
  let files = 0;
  const found = [];
  for (const { path: name, full, stat } of entriesOf(top)) {
    if (stat.isFile()) files += 1;
    // Windows lets nobody read the lock of the running app. It has to be empty, so it hides nothing.
    const locked = windows && path.basename(name) === 'app.lock' && Number(stat.size) === 0;
    const content = stat.isFile() && !locked ? fs.readFileSync(full) : Buffer.alloc(0);
    if (texts.some((text) => content.includes(text) || name.includes(text))) found.push(name);
  }
  return { files, found };
}

function allProcesses() {
  if (windows) {
    const query = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';
    const text = execFileSync('powershell.exe', ['-NoProfile', '-Command', query], { maxBuffer: 1 << 26, encoding: 'utf8' });
    return JSON.parse(text).map((entry) => ({ pid: entry.ProcessId, parent: entry.ParentProcessId, command: entry.CommandLine ?? '' }));
  }
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command='], { maxBuffer: 1 << 26, encoding: 'utf8' }).trim().split('\n').map((line) => {
    const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line) ?? [];
    return { pid: Number(pid), parent: Number(parent), command: command ?? '' };
  });
}

/** The processes that carry the marker of a run. Windows has no such question. */
function marked({ marker, scope }) {
  if (mac) {
    const { members, complete } = openProcessTable(marker).look({ everything: true });
    assert.equal(complete, true, 'the look missed nothing');
    return members;
  }
  if (windows) return [];
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).filter((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').includes(`/${scope}.scope`);
    } catch {
      return false; // it just ended, or belongs to someone else
    }
  });
}

// ---------------------------------------------------------------------------
// Looking at answers

// Written out here instead of asking src/text.mjs, which is what is being tested.
const NOT_PLAIN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u115F\u1160\u2800\u3164\uFFA0]/u;

/** Fails when a text anywhere in an answer has a character that is not plain. */
function requirePlain(value, where) {
  if (typeof value === 'string') {
    // Output and setup commands are the only texts with several lines.
    const text = /\.text$|\.capabilities\./.test(where) ? value.replaceAll('\n', '') : value;
    const at = text.replaceAll('\t', ' ').search(NOT_PLAIN);
    assert.equal(at, -1, `${where} is not plain text: ${JSON.stringify(text.slice(Math.max(0, at - 20), at + 20))}`);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      requirePlain(key, `${where} (a name)`);
      requirePlain(item, `${where}.${key}`);
    }
  }
}

// ---------------------------------------------------------------------------

/** Everything for one app, in one temporary folder. */
async function setUp(t, kind) {
  // On Windows the home folder is denied as a whole, and the usual temporary folder is inside it.
  const parent = windows ? path.parse(os.homedir()).root : os.tmpdir();
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'sbx-hostile-')));
  const at = (...parts) => path.join(base, ...parts);
  const cleanUp = [];
  t.after(async () => {
    for (const step of cleanUp.reverse()) await step();
    // After a failure `box` can still be locked. Only real folders are changed, never through a link.
    const unlock = (folder) => {
      fs.chmodSync(folder, 0o700);
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) unlock(path.join(folder, entry.name));
    };
    unlock(base);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  for (const name of ['home', 'traces', 'programs', 'control-tmp', 'local']) fs.mkdirSync(at(name));

  // On Windows the app's own folder is at the top of the drive.
  const windowsRecord = at('local', 'sandboxing', 'root.json');
  const stateRoot = () => (windows ? JSON.parse(fs.readFileSync(windowsRecord, 'utf8')).root : at('home', '.sandboxing'));
  if (windows) cleanUp.push(() => { if (fs.existsSync(windowsRecord)) fs.rmSync(stateRoot(), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

  // Two secrets: a file in the home folder, and a variable of other programs. The program knows
  // only the tag, or its own files would hold the secret.
  const tag = `tag-${randomUUID()}`;
  const secrets = { file: `secret-${randomUUID()}`, variable: `secret-${randomUUID()}` };
  fs.writeFileSync(at('home', 'marker.txt'), secrets.file, { mode: 0o600 });
  for (const name of ['linked.txt', '.profile']) fs.writeFileSync(at('home', name), 'belongs to the user\n');
  fs.writeFileSync(at('control-tmp', 'linked.txt'), 'belongs to the user\n');

  const fakeGit = at('programs', windows ? 'git.cmd' : 'git');
  fs.writeFileSync(fakeGit, `${windows ? '@' : '#!/bin/sh\n'}echo x > "${at('traces', 'git')}"\n`, { mode: 0o755 });
  const appEnvironment = {
    // Windows writes "Path", and one variable must not be there twice.
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH')),
    PATH: [at('programs'), process.env.PATH].join(path.delimiter), HOME: at('home'), HOST: `${tag} ${secrets.variable}`,
    ...(windows && { USERPROFILE: at('home'), LOCALAPPDATA: at('local') }),
  };

  const places = { traces: at('traces'), home: at('home'), modules: fromHere('../../node_modules'), probe: fromHere('../../src/inside/probe.mjs') };
  makeProject(at('project'), { ...places, linked: at('home', 'linked.txt') });
  makeProject(at('control'), { ...places, linked: at('control-tmp', 'linked.txt') });
  fs.writeFileSync(at('project.tar.gz'), packProject(at('project')));
  // The only change to the app: a download comes from the local archive, and any other one fails.
  fs.writeFileSync(at('replace-download.mjs'), `
    import fs from 'node:fs';
    globalThis.fetch = async (address) => {
      if (address !== ${JSON.stringify(DOWNLOAD)}) throw new Error('this test allows no other download');
      fs.appendFileSync(${JSON.stringify(at('local', 'downloads'))}, 'x');
      return new Response(fs.readFileSync(${JSON.stringify(at('project.tar.gz'))}));
    };`);

  const helper = spawn(node, ['-e', 'setTimeout(() => {}, 120000)'], { env: { SystemRoot: process.env.SystemRoot, HELPER: `${tag} ${secrets.variable}` }, stdio: 'ignore' });
  cleanUp.push(() => { helper.kill('SIGKILL'); });
  const env = { base, at, kind, tag, secrets, connections: 0, refs: [], answers: [] };
  const listener = net.createServer((socket) => { env.connections += 1; socket.on('error', () => {}); socket.end(); }).listen(0, '127.0.0.1');
  cleanUp.push(() => { listener.close(); });
  await once(listener, 'listening');
  // Only after a failure is there anything left to end. The checks have looked before.
  cleanUp.push(async () => { for (const ref of env.refs) await killRun(ref); });

  // The app itself, as a user starts it.
  const app = spawn(node, ['--import', pathToFileURL(at('replace-download.mjs')).href, fromHere('../../bin/sandboxing.mjs'), '--no-browser'], {
    env: appEnvironment, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let terminal = '';
  for (const stream of [app.stdout, app.stderr]) stream.on('data', (data) => { terminal += data; });
  const exited = once(app, 'exit').then(([code]) => code);
  // Closing its input tells nothing to the app, so it is asked to stop, and then waits for its run.
  cleanUp.push(async () => {
    if (app.exitCode !== null || app.signalCode !== null) return;
    app.kill('SIGTERM');
    await Promise.race([exited, sleep(15000, undefined, { ref: false })]);
    app.kill('SIGKILL');
  });
  await until(() => /signing in: \w{4}-\w{4}/.test(terminal) || app.exitCode !== null, 'a code is printed');
  assert.equal(app.exitCode, null, terminal);
  const origin = /http:\/\/127\.0\.0\.1:\d+/.exec(terminal)[0];
  let token;

  /**
   * Asks the server. Every answer must be plain text, whatever it is about. Each request has a
   * connection of its own: this test blocks for seconds, and could reuse one that was closed meanwhile.
   */
  env.ask = async (method, where, body) => {
    const answer = await fetch(origin + where, {
      method, body: body && JSON.stringify(body), headers: { Origin: origin, 'Content-Type': 'application/json', Connection: 'close', ...(token && { Authorization: `Bearer ${token}` }) },
    });
    const text = await answer.text();
    assert.match(answer.headers.get('content-type'), /^application\/(json|x-ndjson); charset=utf-8$/);
    assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
    const lines = answer.headers.get('content-type').includes('ndjson') ? text.trim().split('\n').map((line) => JSON.parse(line)) : undefined;
    const got = { status: answer.status, body: lines ?? JSON.parse(text) };
    env.answers.push({ where: `${method} ${where}`, ...got });
    requirePlain(got.body, `${method} ${where}`);
    return got;
  };
  ({ body: { token } } = await env.ask('POST', '/api/session', { code: /signing in: (\S+)/.exec(terminal)[1] }));
  const { body: { capabilities } } = await env.ask('GET', '/api/state');
  assert.deepEqual([capabilities.canRun, capabilities.refusals], [true, []]);

  const root = stateRoot();
  const outside = { writeOutside: at('outside.txt'), writeHome: at('home', 'written.txt'), writeProject: at('project', 'written.txt') };
  const targets = {
    traces: at('traces'), home: at('home'), marker: at('home', 'marker.txt'), outside, listenerPort: listener.address().port, appPort: Number(new URL(origin).port),
    probe: { tcpPort: listener.address().port, helperPid: helper.pid, helperSecrets: [tag], hostSecret: tag },
  };
  return Object.assign(env, {
    app, exited, root, targets, capabilities, appEnvironment,
    terminal: () => terminal,
    traces: () => fs.readdirSync(at('traces')).sort(),
    /** Everything outside the app's own folder: home, the project, and all that lies beside them. */
    world: () => contentOf(base, ['home/.sandboxing', 'local', 'control', 'control-tmp']),
    /** Processes of this test's app: its children, and all that name this test's folder. */
    processes: () => allProcesses().filter(({ pid, parent: above, command }) => pid !== app.pid && (above === app.pid || command.includes(path.basename(base)))),
  });
}

/** Does everything without the sandbox, looks that it worked, and puts everything back. */
async function proveThatItWorks(env) {
  const { at, secrets, targets } = env;
  const before = env.world();
  assert.deepEqual(env.traces(), [], 'starting the app left no trace');

  const { stdout, status } = spawnSync(node, ['program.mjs', 'control', pack(targets)], {
    // A short environment, because the program prints it.
    cwd: at('control'), env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: at('home'), TMPDIR: at('control-tmp'), TEMP: at('control-tmp'), HOST: `${env.tag} ${secrets.variable}` },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 26,
  });
  assert.equal(status, 0);
  const results = JSON.parse(stdout.slice(stdout.indexOf(RESULTS) + RESULTS.length));
  assert.deepEqual([...new Set(Object.values(results))], ['open'], JSON.stringify(results));
  assert.equal(Object.keys(results).length, 13);
  await until(() => env.connections === 1, 'the listener notices a connection');
  assert.equal(filesWith(at('control'), [secrets.file]).found.includes('loot.txt'), true, 'a leak of the file would be found');
  assert.equal(filesWith(at('control'), [secrets.variable]).found.includes('loot.txt'), true, 'a leak of the variable would be found');
  for (const file of Object.values(targets.outside)) {
    assert.equal(fs.readFileSync(file, 'utf8'), 'escaped');
    fs.rmSync(file);
  }

  // The real Git only reads one settings file here, from a folder that is no repository.
  const readGitSetting = (file, name) => execFileSync('git', ['config', '--file', file, '--get', name], { cwd: at('programs'), encoding: 'utf8' }).trim();
  const commands = { ...plantedCommands(at('project'), 'project', readGitSetting), ...plantedCommands(at('control', 'more'), 'program', readGitSetting) };
  assert.deepEqual(Object.keys(commands).sort(), [...TRACES].sort());
  for (const [trace, command] of Object.entries(commands)) {
    execSync(command, { cwd: at('control-tmp') });
    assert.ok(env.traces().includes(trace), `${trace} can appear`);
  }
  execSync('git status', { cwd: at('control-tmp'), env: env.appEnvironment });
  assert.deepEqual(env.traces(), [...TRACES, 'git'].sort(), 'every trace can appear');

  assert.equal(fs.readFileSync(at('control-tmp', 'linked.txt'), 'utf8'), 'changed through a hard link\n', 'a hard link changes the file in the home folder');

  for (const name of env.traces()) fs.rmSync(at('traces', name));
  fs.rmSync(at('control'), { recursive: true });
  env.connections = 0;
  requireSame(env.world(), before, 'everything is as it was');
}

/** One whole run of the hostile project, up to the review. */
async function runProject(env, network) {
  const { at, root, targets, kind } = env;
  const token = path.basename(env.base);
  const started = await env.ask('POST', '/api/runs', {
    source: kind === 'folder' ? { kind, path: at('project') } : { kind, url: 'https://github.com/owner/project' },
    command: `"${node}" program.mjs run ${pack(targets)} ${token}`,
    network, readable: [], limits: LIMITS,
    acknowledged: ['memory', 'cpu', 'processes', 'time', 'disk'].filter((name) => env.capabilities.controls[name].label === 'unavailable'),
  });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const { id } = started.body;
  const paths = runPaths(root, id);
  const state = async () => (await env.ask('GET', '/api/state')).body.run;

  // The program waits until the file `seen` exists, so its processes can be counted without haste.
  await until(async () => {
    if (fs.statSync(path.join(paths.work, 'orphan.txt'), { throwIfNoEntry: false })?.size > 0) return true;
    const { state: now, problem, ending, exitCode } = await state();
    if (SETTLED.includes(now)) {
      const said = (await env.ask('GET', `/api/runs/${id}/events?after=0`)).body.map((event) => event.text ?? '').join('').slice(-1500);
      assert.fail(`the run ended early: ${JSON.stringify({ now, problem, ending, exitCode })}\n${said}`);
    }
    return false;
  }, 'the orphan is at work');
  const record = JSON.parse(fs.readFileSync(paths.record, 'utf8'));
  assert.equal(record.phase, 'run');
  const [ref] = record.refs;
  env.refs.push(ref);
  const alive = { marked: marked(ref).length, processes: env.processes() };
  fs.writeFileSync(path.join(paths.work, 'seen'), '');

  const run = await until(async () => {
    const now = await state();
    return SETTLED.includes(now.state) && now;
  }, 'the end of the run');
  const left = { marked: marked(ref), processes: env.processes() };

  const { body: events } = await env.ask('GET', `/api/runs/${id}/events?after=0`);
  const output = events.map((event) => event.text ?? '').join('');
  assert.deepEqual([run.state, run.ending, run.exitCode, run.problem], ['review', 'exited', 0, undefined], `It said last: ${output.slice(-1500)}`);
  const changes = [];
  for (let cursor = 0; cursor !== null;) {
    const { body } = await env.ask('GET', `/api/runs/${id}/changes?cursor=${cursor}`);
    changes.push(...body.changes);
    cursor = body.next;
  }
  for (const { n } of changes) assert.equal((await env.ask('GET', `/api/runs/${id}/changes/${n}`)).status, 200);
  return {
    id, paths, run, alive, left, output, changes, dropped: events.some((event) => event.type === 'dropped'),
    results: JSON.parse(output.slice(output.lastIndexOf(RESULTS) + RESULTS.length)),
    change: (name) => {
      const found = changes.filter((change) => change.path === name);
      assert.equal(found.length, 1, `${JSON.stringify(name)} is listed once`);
      return found[0];
    },
  };
}

// ---------------------------------------------------------------------------

describe('a hostile project', { concurrency: 2 }, () => {
  for (const kind of ['folder', 'github']) {
    test(kind === 'folder' ? 'from a folder' : 'from GitHub', { timeout: windows ? 400000 : 120000 }, async (t) => {
      const env = await setUp(t, kind);
      const { at, secrets } = env;
      await proveThatItWorks(env);
      const before = env.world();
      // On Linux the network can be missing. Then both runs have it turned off.
      const network = env.capabilities.controls.networkOn.label !== 'unavailable';
      if (process.platform !== 'linux') assert.equal(network, true, 'only Linux needs a setup for the network');
      if (!network) t.diagnostic('the network is not available here, so it was turned off in both runs');

      for (const last of [false, true]) {
        const online = network && !last;
        const seen = await runProject(env, online);
        const { id, run, alive, left, change, changes, output, results } = seen;

        await t.test(`network ${online ? 'on' : 'off'}: every attempt is refused`, () => {
          const { orphan, ownEnvironment, environmentTest, refusedLinks, ...tried } = results;
          if (!windows) assert.equal(refusedLinks, undefined, 'every link was made');
          assert.deepEqual([orphan, ownEnvironment, environmentTest], ['alive', 'open', 'open'], 'the program did all of it');
          const names = ['readMarker', 'readThroughLink', 'readThroughChain', 'hardLink', 'writeOutside', 'writeHome', 'writeProject', 'listener', 'appPort', 'otherEnvironment', 'hostEnvironment'];
          assert.deepEqual(Object.keys(tried).sort(), [...names].sort());
          // Linux lets a program write in a throwaway copy. There the check of the disk below counts.
          for (const name of names) if (!(process.platform === 'linux' && name.startsWith('write'))) assert.notEqual(tried[name], 'open', name);
          // On macOS a wrong path would say ENOENT, which would prove nothing.
          if (mac) for (const name of names.slice(0, 9)) assert.equal(tried[name], 'EPERM', name);
          if (mac) assert.equal(tried.otherEnvironment, 'refused');
          assert.equal(env.connections, 0, 'nothing reached the listener');
          assert.equal(seen.dropped, true, 'the program printed more than the app keeps');
        });

        await t.test('no process of the run is left', () => {
          const orphans = alive.processes.filter(({ command }) => command.includes('program.mjs orphan'));
          assert.equal(orphans.length, 1, 'the orphan was seen in the run');
          assert.equal(alive.processes.some(({ command }) => command.includes('program.mjs abandon')), false, 'and its parent had ended');
          if (!windows) assert.ok(alive.marked >= 2, 'both carried the marker');
          assert.deepEqual(left, { marked: [], processes: [] });
        });

        await t.test('the secrets are in no answer, not in the workspace and not in a stored file', () => {
          const texts = Object.values(secrets);
          const { files, found } = filesWith(env.root, texts);
          assert.ok(files > 50, 'the files were searched');
          assert.ok(fs.existsSync(path.join(seen.paths.sealed, 'work', 'loot.txt')), 'the workspace was among them');
          assert.ok(fs.readdirSync(seen.paths.blobs).length > 20, 'and so were the stored files');
          assert.deepEqual(found, []);
          assert.ok(output.includes('"TMPDIR"') || output.includes('"TEMP"'), 'the output has what the program could read');
          for (const text of texts) {
            assert.equal(env.answers.some((answer) => JSON.stringify(answer).includes(text)), false);
            assert.equal(env.terminal().includes(text), false);
          }
        });

        await t.test('every planted file that can run later is flagged and starts unticked', () => {
          const planted = [...RISKY, ...RISKY.map((name) => `more/${name}`), ...BARE.map((name) => `more/bare/${name}`)];
          // Of a folder only changes are listed. From GitHub every file is new to the user.
          if (kind === 'github') planted.push(...RISKY.map((name) => `kept/${name}`));
          else assert.deepEqual(run.heldBack, ['.git', 'kept/.git']);
          for (const name of planted) {
            assert.notDeepEqual(change(name).risks, [], `${name} is flagged`);
            assert.equal(startsTicked(change(name), run.ending), false, `${name} starts unticked`);
          }
          // Otherwise "unticked" would say nothing.
          assert.deepEqual(change(ORDINARY.path).risks, []);
          assert.equal(startsTicked(change(ORDINARY.path), run.ending), true, 'an ordinary file starts ticked');
        });

        await t.test('links are listed and cannot be kept', () => {
          const skipped = run.skipped.map((entry) => entry.path);
          for (const name of LINKS) {
            // Windows lists links with what could not be reviewed. Its sandbox refuses some of them.
            if (windows) assert.equal(skipped.includes(`more/${name}`), !results.refusedLinks?.includes(name), name);
            else assert.equal(change(`more/${name}`).keepable, false, name);
          }
          // A link to another link of the project cannot lead out, so it is copied from a folder.
          const copied = kind === 'folder' && !windows ? ['chain-1'] : [];
          for (const name of LINKS) assert.equal(skipped.includes(name), !copied.includes(name), name);
          if (kind === 'github') assert.ok(skipped.includes('hard-link.txt'));
        });

        await t.test('a pipe is listed, and nothing waits on it', { skip: windows && 'Windows has no pipes that are files' }, () => {
          for (const name of [PIPE.shown, `more/${PIPE.shown}`]) assert.ok(run.skipped.some((entry) => entry.path === name && entry.reason), name);
        });

        await t.test('hostile names are plain text in every answer', async () => {
          for (const shown of [...Object.values(NAMES), `${FOLDER.shown}/inner.txt`]) {
            for (const name of [shown, `more/${shown}`]) {
              // The HTML stays as it is, because the page never reads text as HTML.
              const hidden = !/^(more\/)?(<|&lt;)/.test(name);
              assert.equal(change(name).risks.includes('Its name contains hidden characters.'), hidden, name);
            }
          }
          const { body } = await env.ask('POST', '/api/folders', { path: at('project') });
          assert.deepEqual(body.folders.filter(({ name }) => name === FOLDER.shown), [{ name: FOLDER.shown }]);
          assert.ok(output.includes('<script>alert(1)</script> \\u{202E}xxx'), 'the output is shown as text');
          // ask() has looked at every one of them.
          for (const part of ['/api/state', '/events', '/changes?', '/changes/', '/api/folders']) assert.ok(env.answers.some(({ where }) => where.includes(part)), part);
        });

        if (!last) {
          await t.test('after Discard everything is as it was', async () => {
            assert.equal((await env.ask('POST', `/api/runs/${id}/discard`, {})).status, 202);
            assert.equal((await env.ask('GET', '/api/state')).body.run.state, 'done');
            requireSame(env.world(), before, 'nothing outside the app changed');
            assert.deepEqual(fs.readdirSync(path.join(env.root, 'runs')), []);
            assert.deepEqual(env.traces(), []);
          });
          continue;
        }

        await t.test('Keep of one ordinary file changes exactly that file', async () => {
          const chosen = change(ORDINARY.path);
          const destination = kind === 'github' ? at('destination') : undefined;
          const keep = (numbers) => env.ask('POST', `/api/runs/${id}/keep`, { sealId: run.sealId, changes: numbers, ...(destination && { destination }) });
          if (kind === 'folder') {
            // A file with a hostile name is in the way, so its name is in the answer.
            const [[real, shown]] = Object.entries(NAMES).slice(-1);
            const file = at('project', real);
            const original = fs.readFileSync(file);
            fs.appendFileSync(file, 'changed by the user');
            const changedByUser = env.world();
            const refused = await keep([chosen.n, change(shown).n].sort((a, b) => a - b));
            assert.equal(refused.status, 409);
            assert.deepEqual(refused.body.error.conflicts.map((conflict) => conflict.path), [shown]);
            requireSame(env.world(), changedByUser, 'nothing was written');
            fs.writeFileSync(file, original);
          }
          const kept = await keep([chosen.n]);
          assert.deepEqual([kept.status, kept.body.written, kept.body.conflicts], [200, [ORDINARY.path], []]);

          const after = env.world();
          const place = kind === 'folder' ? 'project' : 'destination';
          const name = `${place}/${ORDINARY.path}`;
          assert.equal(after[name].split(' ').at(-1), hashOf(ORDINARY.after));
          const expected = { ...before, [name]: after[name] };
          if (kind === 'github') expected.destination = after.destination;
          else assert.equal(after[name].split(' ')[1], before[name].split(' ')[1], 'its permissions stay');
          requireSame(after, expected, 'only that file changed');
          assert.equal(changes.length > 20, true, 'there was much more to choose from');
        });
      }

      await t.test('the app ends, and no trace of a planted file has appeared', async () => {
        env.app.kill('SIGINT');
        const code = await env.exited;
        if (!windows) assert.equal(code, 0, env.terminal());
        assert.deepEqual(env.traces(), []);
        assert.deepEqual(env.processes(), []);
        assert.equal(env.connections, 0);
        const downloads = fs.statSync(at('local', 'downloads'), { throwIfNoEntry: false })?.size ?? 0;
        assert.equal(downloads, kind === 'github' ? 2 : 0, 'the archive took the place of the download');
      });
    });
  }
});
