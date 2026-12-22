// Real runs whose app, runner, or both are killed in every phase. After the next start nothing
// of the run may be left, and what it changed must be there to review.
//
// Nothing is killed by a number that was written down earlier. The name of the test's own
// temporary folder is in the command line of its app and of its programs; the runner is a child
// of that app; and sandboxed processes are found by their marker. Looking never kills, so a test
// cannot pass because it cleaned up itself.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { CONTROLS, runPaths } from '../../src/contracts.mjs';
import { computerFacts } from '../../src/engine/policy.mjs';
import { networkSetup } from '../../src/limits/index.mjs';
import { openProcessTable } from '../../src/limits/macos.mjs';
import { openManager } from '../../src/runs/manager.mjs';
import { createRunFolders, openStateRoot } from '../../src/workspace/state-root.mjs';

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const LIMITS = Object.freeze({ memoryMb: 512, cpuPercent: 200, maxProcesses: process.platform === 'linux' ? 256 : 32, timeSeconds: 60, diskMb: 200 });
const NETWORK = ['ready', 'not-needed'].includes(networkSetup().state);
const SETTLED = ['review', 'failed', 'stuck', 'done', 'keeping'];
const url = (relative) => JSON.stringify(new URL(relative, import.meta.url).href);

// The self-test has its own test. Here only the network can be missing.
const CAPABILITIES = {
  canRun: true, refusals: [], notes: [], setup: [], tools: [], npmAvailable: true, computer: { platform: 'a test', engine: 'MXC', engineVersion: '' },
  controls: Object.fromEntries(CONTROLS.map((id) => [id, { label: id === 'networkOn' && !NETWORK ? 'unavailable' : 'enforced' }])),
};

// A program with a child that leaves it. Both write until they are really dead.
const PROGRAM = `
  const beat = (name) => setInterval(() => require('fs').appendFileSync(name, '.'), 20);
  if (process.argv[3]) beat('orphan.txt');
  else {
    require('child_process').spawn(process.execPath, [__filename, process.argv[2], 'orphan'], { detached: true, stdio: 'ignore' }).unref();
    beat('main.txt');
  }`;

// ---------------------------------------------------------------------------
// Looking at processes, without touching them

function allProcesses() {
  if (windows) {
    const query = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';
    const text = execFileSync('powershell.exe', ['-NoProfile', '-Command', query], { maxBuffer: 1 << 26, encoding: 'utf8' });
    return JSON.parse(text).map((entry) => ({ pid: entry.ProcessId, parent: entry.ParentProcessId, command: entry.CommandLine ?? '' }));
  }
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command='], { maxBuffer: 1 << 26, encoding: 'utf8' }).trim().split('\n').map((line) => {
    const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    return { pid: Number(pid), parent: Number(parent), command };
  });
}

/** The processes that carry a marker. Windows has no such question; there only the names count. */
function marked({ marker, scope }) {
  if (mac) {
    const { members, complete } = openProcessTable(marker).look({ everything: true });
    assert.equal(complete, true, 'the look missed nothing');
    return members;
  }
  if (windows) return [];
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').includes(`/${scope}.scope`);
    } catch {
      return false; // it just ended, or belongs to someone else
    }
  });
}

async function until(condition, what, { ms = 30000, explain = () => '' } = {}) {
  const began = performance.now();
  while (performance.now() - began < ms) {
    if (await condition()) return;
    await sleep(20);
  }
  assert.fail(`never happened: ${what} ${explain()}`);
}

// ---------------------------------------------------------------------------

/** A tar entry of an empty file, or of a file with a short text. */
function entry(name, data = '', type = '0') {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100);
  block.write('0000644\0', 100);
  block.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  block.write(type, 156);
  block.write('ustar\x0000', 257);
  block.fill(' ', 148, 156);
  block.write(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return data ? Buffer.concat([block, Buffer.from(data.padEnd(512, '\0'))]) : block;
}
const archiveOf = (entries) => gzipSync(Buffer.concat([entry('repo-1/', '', '5'), ...entries, Buffer.alloc(1024)]), { level: 1 });
const FILES = 150000; // unpacking them takes some seconds, so it can be killed in the middle

let shared; // the big archive, for all tests
before(() => {
  shared = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-big-')));
  fs.writeFileSync(path.join(shared, 'big.tar.gz'), archiveOf(Array.from({ length: FILES }, (_, i) => entry(`repo-1/f${i}`))));
});
after(() => fs.rmSync(shared, { recursive: true, force: true }));

/** Also works after a failure in the middle of a run, when `box` is still locked. */
function removeAll(folder) {
  if (!windows) execFileSync('/bin/chmod', ['-R', 'u+rwx', folder]);
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Everything that one test needs, and nothing outside its own temporary folder. */
async function setUp(t) {
  const parent = windows ? path.parse(os.homedir()).root : os.tmpdir();
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'sbx-life-')));
  const token = path.basename(base);
  const project = path.join(base, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'program.cjs'), PROGRAM);
  const { root } = await openStateRoot({ base });
  const env = { base, token, project, root, app: undefined, manager: undefined };

  /** Who is alive now, by name. */
  env.named = () => allProcesses().filter(({ command }) => command.includes(token));
  env.find = () => {
    const all = allProcesses();
    const app = all.filter(({ command }) => command.includes(token) && command.includes('openManager'));
    assert.equal(app.length, 1, 'the app of this test runs once');
    const runner = all.filter(({ parent: above, command }) => above === app[0].pid && command.includes('runner.mjs'));
    assert.equal(runner.length, 1, 'its runner runs once');
    return { app: app[0].pid, runner: runner[0].pid };
  };
  t.after(async () => {
    env.app?.kill('SIGKILL'); // a handle, not a number: it does nothing once the app is gone
    await env.manager?.close();
    if (env.named().length > 0) { // only after a failure
      const last = await openManager({ root, selfTest: async () => CAPABILITIES });
      await last.close();
    }
    removeAll(base);
  });

  /** Starts a separate app, because it has to die, and starts a run in it. */
  env.startApp = (request, archive) => {
    env.app = spawn(process.execPath, ['--input-type=module', '-e', `
      const { openManager } = await import(${url('../../src/runs/manager.mjs')});
      const fs = await import('node:fs');
      const { root, request, archive, capabilities, settled } = JSON.parse(process.argv[1]);
      const manager = await openManager({ root, selfTest: async () => capabilities, fetch: async () => new Response(fs.readFileSync(archive)) });
      await manager.start(request);
      setInterval(() => {
        const { state, ending, problem } = manager.state().run;
        if (settled.includes(state)) { console.log(JSON.stringify({ state, ending, problem })); settled.length = 0; }
      }, 20);`, JSON.stringify({ root, request, archive, capabilities: CAPABILITIES, settled: SETTLED })], { stdio: ['ignore', 'pipe', 'inherit'] });
    env.said = once(env.app.stdout, 'data').then(([line]) => JSON.parse(line));
    env.said.then((end) => { env.heard = end; }, () => {});
  };
  env.restart = async (options = {}) => {
    env.manager = await openManager({ root, selfTest: async () => CAPABILITIES, ...options });
    return env.manager;
  };
  env.record = () => {
    const [id] = fs.readdirSync(path.join(root, 'runs'));
    if (!id) return undefined;
    const paths = runPaths(root, id);
    try {
      return { id, paths, ...JSON.parse(fs.readFileSync(paths.record, 'utf8')) };
    } catch {
      return undefined; // not written yet
    }
  };
  env.request = (more) => ({
    source: { kind: 'folder', path: project }, command: `"${computerFacts().node}" program.cjs ${token}`,
    network: false, readable: [], limits: LIMITS, acknowledged: [], ...more,
  });
  return env;
}

const size = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const github = { kind: 'github', url: 'https://github.com/owner/project' };

/** What each phase does while it is killed, and how to see that it is at work. */
const PHASES = {
  extract: {
    request: { source: github },
    atWork: ({ work }) => fs.readdirSync(work).length,
    enough: 100,
  },
  install: {
    request: { command: 'echo this must not run > main-ran.txt' },
    atWork: ({ work }) => Math.min(size(path.join(work, 'main.txt')), size(path.join(work, 'orphan.txt'))),
    enough: 5,
  },
  run: {
    request: {},
    atWork: ({ work }) => Math.min(size(path.join(work, 'main.txt')), size(path.join(work, 'orphan.txt'))),
    enough: 5,
  },
};

describe('killed in the middle', { concurrency: 3 }, () => {
  for (const [phase, { request, atWork, enough }] of Object.entries(PHASES)) {
    for (const victim of ['app', 'runner', 'both']) {
      test(`${phase}: ${victim}`, { timeout: 120000 }, async (t) => {
        const env = await setUp(t);
        const wanted = env.request({ ...request, ...(phase === 'install' && { install: `"${computerFacts().node}" program.cjs ${env.token}` }) });
        if (phase === 'install' && !NETWORK) {
          const manager = await env.restart();
          await assert.rejects(manager.start(wanted), { code: 'bad-request', field: 'install' });
          return;
        }
        env.startApp(wanted, path.join(shared, 'big.tar.gz'));

        // First the proof that everything is alive.
        await until(() => env.record()?.phase === phase && atWork(env.record().paths) >= enough, `${phase} is at work`, { explain: () => JSON.stringify({ heard: env.heard, exitCode: env.app.exitCode, state: env.record()?.state, phase: env.record()?.phase }) });
        const { id, paths, refs: [ref] } = env.record();
        const processes = phase === 'extract' ? 1 : 2;
        if (!windows) assert.ok(marked(ref).length >= processes, `${processes} processes carry the marker`);
        assert.ok(env.named().filter(({ command }) => !command.includes('openManager')).length >= processes);
        const amount = atWork(paths);
        await until(() => atWork(paths) > amount, 'it is still at work');

        const { app, runner } = env.find();
        const victims = { app: [app], runner: [runner], both: [app, runner] }[victim];
        // Frozen first, so that neither can react to the death of the other.
        if (!windows) for (const pid of victims) process.kill(pid, 'SIGSTOP');
        for (const pid of victims) process.kill(pid, 'SIGKILL');

        if (victim === 'runner') {
          // The app itself notices, and ends the run.
          const { state, ending, problem } = await env.said;
          if (phase === 'extract') assert.match(problem, /could not be unpacked/);
          assert.deepEqual([state, ending], phase === 'extract' ? ['failed', undefined] : ['review', 'runner-lost']);
          if (!windows) assert.deepEqual(marked(ref), [], 'nothing carries the marker');
          const gone = once(env.app, 'exit');
          process.kill(env.named().find(({ command }) => command.includes('openManager')).pid, 'SIGKILL');
          await gone;
        } else {
          if (env.app.exitCode === null && env.app.signalCode === null) await once(env.app, 'exit');
          if (mac && victim === 'both') {
            const later = atWork(paths);
            await until(() => atWork(paths) > later, 'the program goes on without the app and the runner');
            assert.ok(marked(ref).length >= processes, 'only the next start can end it');
          }
        }

        const manager = await env.restart();
        // Before anything can be asked, nothing of the run is left.
        if (!windows) assert.deepEqual(marked(ref), [], 'nothing carries the marker');
        assert.deepEqual(env.named(), []);

        if (phase === 'extract') {
          const { run } = manager.state();
          assert.equal(run?.state, victim === 'runner' ? undefined : 'failed');
          assert.equal(fs.existsSync(paths.run), false, 'the run folder is deleted');
          return;
        }
        await until(() => SETTLED.includes(manager.state().run.state), 'the changes are collected');
        const { run } = manager.state();
        assert.deepEqual([run.id, run.state, run.ending], [id, 'review', victim === 'runner' ? 'runner-lost' : 'interrupted']);
        const { changes } = manager.changes(id, 0);
        assert.deepEqual(changes.map((change) => [change.path, change.kind]), [['main.txt', 'added'], ['orphan.txt', 'added']]);
        for (const change of changes) assert.equal(size(path.join(paths.blobs, change.hash)), change.size);
        await manager.discard(id);
        assert.equal(fs.existsSync(paths.run), false);
      });
    }
  }
});

describe('the whole way', { concurrency: 3 }, () => {
  async function finished(manager) {
    await until(() => SETTLED.includes(manager.state().run.state), 'the end of the run');
    let output = '';
    for await (const event of manager.events(manager.state().run.id, 0, AbortSignal.timeout(5000))) output += event.text ?? '';
    return { ...manager.state().run, output };
  }

  test('a folder: run, review and Keep', { timeout: 60000 }, async (t) => {
    const env = await setUp(t);
    fs.writeFileSync(path.join(env.project, 'program.cjs'), `
      const fs = require('fs');
      console.log('hello from', process.cwd() === fs.realpathSync('.') ? 'the copy' : 'elsewhere');
      fs.writeFileSync('made.txt', 'made here');`);
    const manager = await env.restart();
    const { id } = await manager.start(env.request());
    const run = await finished(manager);
    assert.deepEqual([run.state, run.ending, run.exitCode, run.problem], ['review', 'exited', 0, undefined]);
    assert.equal(run.output.trim(), 'hello from the copy');
    assert.deepEqual(fs.readdirSync(env.project), ['program.cjs'], 'the project itself is untouched');
    assert.deepEqual(await manager.keep(id, { sealId: run.sealId, changes: [1] }), { written: ['made.txt'], conflicts: [] });
    assert.equal(fs.readFileSync(path.join(env.project, 'made.txt'), 'utf8'), 'made here');
  });

  test('a GitHub project: unpacked in the sandbox, then run', { timeout: 60000 }, async (t) => {
    const env = await setUp(t);
    const archive = archiveOf([entry('repo-1/README.md', 'read me'), entry('repo-1/link', '', '2'), entry('repo-1/src/', '', '5'), entry('repo-1/src/a.js', 'console.log(6 * 7)')]);
    const manager = await env.restart({ fetch: async () => new Response(archive) });
    await manager.start(env.request({ source: github, command: `"${computerFacts().node}" src/a.js` }));
    const run = await finished(manager);
    assert.deepEqual([run.state, run.ending, run.output.trim(), run.counts, run.skipped, run.problem], ['review', 'exited', '42', { unchanged: 2 }, [{ path: 'link', reason: 'link' }], undefined]);
  });

  test('a hostile archive is refused, and its copy is deleted', { timeout: 60000 }, async (t) => {
    const env = await setUp(t);
    const archive = archiveOf([entry('repo-1/ok.txt', 'x'), entry('repo-1/../../../../planted.txt', 'x')]);
    const manager = await env.restart({ fetch: async () => new Response(archive) });
    await manager.start(env.request({ source: github }));
    const run = await finished(manager);
    assert.equal(run.state, 'failed');
    assert.match(run.problem, /"\.\." part/);
    assert.deepEqual(fs.readdirSync(path.join(env.root, 'runs')), []);
  });
});

test('the app itself: signs in, runs, stops cleanly with Ctrl+C, and shows the run at the next start', { timeout: 120000, skip: windows && 'needs POSIX signals and HOME' }, async (t) => {
  const env = await setUp(t);
  const home = path.join(env.base, 'home'); // stands in for the real home folder, also in the self-test
  fs.mkdirSync(home);
  const program = fileURLToPath(new URL('../../bin/sandboxing.mjs', import.meta.url));
  const launch = () => {
    // The unknown last argument would be refused, so the token goes into the environment only.
    const app = spawn(process.execPath, [program, '--no-browser'], { env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => app.kill('SIGKILL'));
    let text = '';
    app.stdout.on('data', (data) => { text += data; });
    app.stderr.on('data', (data) => { text += data; });
    const exited = once(app, 'exit').then(([code]) => code);
    const codes = () => [...text.matchAll(/signing in: (\w{4}-\w{4})/g)].map((match) => match[1]);
    return { app, exited, codes, text: () => text, address: () => /http:\/\/127\.0\.0\.1:\d+/.exec(text)?.[0] };
  };
  const connect = async (app, code) => {
    const origin = app.address();
    const send = (method, where, body, token) => fetch(origin + where, {
      method, body: body && JSON.stringify(body), headers: { Origin: origin, 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    });
    const answer = await send('POST', '/api/session', { code });
    if (answer.status !== 200) return { status: answer.status };
    const { token } = await answer.json();
    return { status: 200, call: async (method, where, body) => { const got = await send(method, where, body, token); return { status: got.status, body: await got.json() }; } };
  };

  const first = launch();
  await until(() => first.codes().length === 1 || first.app.exitCode !== null, 'a code is printed');
  assert.equal(first.app.exitCode, null, first.text());
  const second = launch();
  assert.equal(await second.exited, 1);
  assert.match(second.text(), /already running/);
  assert.equal(second.codes().length, 0);

  first.app.stdin.write('\n');
  await until(() => first.codes().length === 2, 'Enter prints a new code');
  assert.equal((await connect(first, first.codes()[0])).status, 401, 'the old code no longer works');
  await sleep(1100); // one guess per second
  const { call } = await connect(first, first.codes()[1]);
  const { body: { capabilities, run } } = await call('GET', '/api/state');
  assert.deepEqual([capabilities.canRun, capabilities.refusals, run], [true, [], null]);
  const started = await call('POST', '/api/runs', env.request());
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const paths = runPaths(path.join(home, '.sandboxing'), started.body.id);
  await until(() => PHASES.run.atWork(paths) >= 5, 'the program is at work');
  const { refs: [ref] } = JSON.parse(fs.readFileSync(paths.record, 'utf8'));
  assert.ok(marked(ref).length >= 2);

  // Twice, because `npm start` passes Ctrl+C on. That must not count as "quit at once".
  first.app.kill('SIGINT');
  await until(() => /Stopping/.test(first.text()), 'the first one arrived'); // or both would become one
  first.app.kill('SIGINT');
  assert.equal(await first.exited, 0, first.text());
  assert.deepEqual(marked(ref), [], 'nothing carries the marker');
  assert.deepEqual(env.named(), []);

  const third = launch();
  await until(() => third.codes().length === 1, 'the app starts again');
  const again = await connect(third, third.codes()[0]);
  let state;
  await until(async () => { ({ body: { run: state } } = await again.call('GET', '/api/state')); return state.state === 'review'; }, 'the changes are collected');
  assert.deepEqual([state.id, state.ending, state.counts], [started.body.id, 'interrupted', { added: 2 }]);
  assert.equal((await again.call('POST', `/api/runs/${state.id}/discard`, {})).status, 202);
  third.app.kill('SIGTERM');
  assert.equal(await third.exited, 0);
  assert.deepEqual(fs.readdirSync(home), ['.sandboxing'], 'nothing else is left in the home folder');
  assert.deepEqual(fs.readdirSync(path.join(home, '.sandboxing', 'runs')), []);
});

test('the app itself: says what is in the way of the next run when it closes, and names a port that is in use', { timeout: 120000, skip: windows && 'needs POSIX signals and HOME' }, async (t) => {
  const env = await setUp(t);
  const home = path.join(env.base, 'home');
  fs.mkdirSync(home);
  const { root } = await openStateRoot({ base: home });
  const { paths } = await createRunFolders(root, '0123456789abcdef');
  fs.writeFileSync(paths.record, '{"state":"runn');
  fs.mkdirSync(path.join(paths.backup, '1'));
  const program = fileURLToPath(new URL('../../bin/sandboxing.mjs', import.meta.url));
  const launch = (...options) => {
    const app = spawn(process.execPath, [program, '--no-browser', ...options], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => app.kill('SIGKILL'));
    const said = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) app[name].on('data', (data) => { said[name] += data; });
    return { app, said, ended: once(app, 'close').then(([code]) => code) };
  };

  const other = net.createServer().listen(0, '127.0.0.1');
  t.after(() => other.close());
  await once(other, 'listening');
  const refused = launch('--port', String(other.address().port));
  assert.equal(await refused.ended, 1);
  assert.equal(refused.said.stderr, `Another program already uses port ${other.address().port}. Choose another one with --port, or leave --port out to get a free one.\n`);

  const { app, said, ended } = launch();
  await until(() => /signing in/.test(said.stdout), 'the app has started');
  app.kill('SIGINT');
  assert.equal(await ended, 0, said.stderr);
  const closing = said.stdout.slice(said.stdout.indexOf('Stopping'));
  assert.ok(closing.includes(`First save a copy of this folder in another place: ${paths.backup}`), closing);
  assert.doesNotMatch(closing, /Start the app again to end them/, 'a new start cannot do that without the record');
});
