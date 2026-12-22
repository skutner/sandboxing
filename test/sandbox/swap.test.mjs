// The run's own folders cannot be exchanged for others: not by the program, and not between the
// install command and the main command. Otherwise the second one could be given the home folder.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CONTROLS, runPaths } from '../../src/contracts.mjs';
import { computerFacts, grantsFor } from '../../src/engine/policy.mjs';
import { killRun, networkSetup, newRef, startRunner } from '../../src/limits/index.mjs';
import { openManager } from '../../src/runs/manager.mjs';
import { renamePatiently } from '../../src/workspace/files.mjs';
import { createRunFolders, openStateRoot } from '../../src/workspace/state-root.mjs';

const windows = process.platform === 'win32';
const linux = process.platform === 'linux';
const LIMITS = Object.freeze({ memoryMb: 512, cpuPercent: 200, maxProcesses: process.platform === 'linux' ? 256 : 32, timeSeconds: 60, diskMb: 200 });
const NETWORK = ['ready', 'not-needed'].includes(networkSetup().state);
const CANARY = 'canary-3f9a';
const node = `"${computerFacts().node}"`;

const CAPABILITIES = {
  canRun: true, refusals: [], notes: [], setup: [], tools: [], npmAvailable: true, computer: { platform: 'a test', engine: 'MXC', engineVersion: '' },
  controls: Object.fromEntries(CONTROLS.map((id) => [id, { label: 'enforced' }])),
};

/** Also works after a failure in the middle of a run, when `box` is still locked. */
function removeAll(folder) {
  if (!windows) execFileSync('/bin/chmod', ['-R', 'u+rwx', folder]);
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function setUp(t, engine, options) {
  const parent = windows ? path.parse(os.homedir()).root : os.tmpdir();
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'sbx-swap-')));
  const project = path.join(base, 'project');
  const home = path.join(base, 'home'); // stands in for the real one, which no test may risk
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'secret.txt'), CANARY);
  const { root } = await openStateRoot({ base });
  const manager = await openManager({ root, selfTest: async () => CAPABILITIES, ...(engine && { engine }), ...options });
  t.after(async () => {
    await manager.close();
    removeAll(base);
  });
  return {
    base, project, home, root, manager,
    request: (more) => ({ source: { kind: 'folder', path: project }, command: 'exit 0', network: false, readable: [], limits: LIMITS, acknowledged: [], ...more }),
    async finished() {
      for (let i = 0; i < 1500; i += 1) {
        const { run } = manager.state();
        if (['review', 'failed', 'stuck'].includes(run.state)) {
          let output = '';
          for await (const event of manager.events(run.id, 0, AbortSignal.timeout(5000))) output += event.text ?? '';
          return { ...run, output };
        }
        await sleep(20);
      }
      return assert.fail('the run never ended');
    },
  };
}

/** Tries to put something else in the place of each of its folders, and says what worked. */
const ATTACK = `
  const fs = require('fs');
  const path = require('path');
  const box = path.dirname(process.cwd());
  const home = process.argv[2];
  const tried = {};
  const attempt = (name, action) => { try { action(); tried[name] = 'worked'; } catch (error) { tried[name] = error.code; } };
  process.chdir(path.join(box, 'home'));
  attempt('open the box', () => fs.chmodSync(box, 0o700));
  attempt('move work away', () => fs.renameSync(path.join(box, 'work'), path.join(box, 'home', 'old')));
  attempt('put a link there', () => fs.symlinkSync(home, path.join(box, 'work')));
  attempt('replace tmp', () => { fs.rmdirSync(path.join(box, 'tmp')); fs.symlinkSync(home, path.join(box, 'tmp')); });
  console.log(JSON.stringify(tried));`;

describe('the folders of a run', { concurrency: true }, () => {
  test('the program cannot replace them, and could if the box were not locked', { skip: windows && 'needs POSIX permissions', timeout: 60000 }, async (t) => {
    let realMode; // of the box on the real disk, right after the program ended
    let env;
    const watched = (options) => {
      const runner = startRunner(options);
      const done = runner.done.then((result) => {
        realMode = fs.statSync(runPaths(env.root, env.manager.state().run.id).box).mode & 0o777;
        return result;
      });
      return { ...runner, done };
    };
    env = await setUp(t, { newRef, killRun, startRunner: watched });
    fs.writeFileSync(path.join(env.project, 'attack.cjs'), ATTACK);
    await env.manager.start(env.request({ command: `${node} attack.cjs "${env.home}"` }));
    const run = await env.finished();
    assert.deepEqual([run.state, run.ending, run.problem], ['review', 'exited', undefined]);
    const tried = JSON.parse(run.output);
    assert.equal(Object.keys(tried).length, 4);
    for (const [name, result] of Object.entries(tried)) {
      // Linux shows the program a throwaway copy of the box, which it may open.
      if (linux && name === 'open the box') continue;
      assert.notEqual(result, 'worked', name);
    }
    assert.equal(realMode, 0o500, 'the real box stayed locked');
    assert.equal(run.counts.deleted, undefined, 'the workspace is still there');

    // The same program without the lock. If it failed here too, the test above would prove nothing.
    const { paths } = await createRunFolders(env.root, 'aaaaaaaaaaaaaaaa');
    fs.writeFileSync(path.join(paths.work, 'attack.cjs'), ATTACK);
    let output = '';
    const ref = newRef();
    const { confirmed } = await startRunner({
      ref,
      spec: { ...grantsFor({ phase: 'run', stateRoot: env.root, paths }, computerFacts()), command: `${node} attack.cjs "${env.home}"`, timeoutMs: 30000 },
      limits: LIMITS,
      onOutput: (stream, data) => { output += data; },
    }).done;
    assert.equal(confirmed, true);
    const control = JSON.parse(output);
    if (linux) {
      // There each folder is a mount of its own, which cannot be replaced even without the lock.
      assert.notEqual(control['move work away'], 'worked', output);
      assert.ok(fs.lstatSync(paths.work).isDirectory());
      return;
    }
    assert.equal(control['move work away'], 'worked', output);
    assert.equal(control['put a link there'], 'worked', output);
    assert.equal(fs.readlinkSync(paths.work), env.home);
  });

  /** What takes the place of a folder. The last one is a real folder, which no path check notices. */
  const swaps = {
    'a link to another folder': (folder, { home }) => fs.symlinkSync(home, folder, windows ? 'junction' : 'dir'),
    'another real folder': (folder, { home }) => fs.cpSync(home, folder, { recursive: true }),
  };

  /** The real engine, but once its first command has ended, something else takes a folder's place. */
  function swapAfterFirst(name, put, getEnv) {
    const starts = [];
    const start = (options) => {
      starts.push(options);
      const runner = startRunner(options);
      if (starts.length > 1) return runner;
      const done = runner.done.then(async (result) => {
        const { root, base, manager } = getEnv();
        const paths = runPaths(root, manager.state().run.id);
        if (!windows) fs.chmodSync(paths.box, 0o700);
        await renamePatiently(paths[name], path.join(base, 'moved')); // or there would be nothing to notice
        put(paths[name]);
        return result;
      });
      return { ...runner, done };
    };
    return { starts, engine: { newRef, killRun, startRunner: start } };
  }

  // This one needs no network, so it also tests the way between two phases where install is not available.
  test('"work" is replaced after a GitHub project was unpacked: it is not read, and nothing starts', { timeout: 60000 }, async (t) => {
    let env;
    const { engine, starts } = swapAfterFirst('work', (folder) => {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'secret.txt'), CANARY);
      // The app lists a pipe that it meets, which shows whether it looked inside.
      if (!windows) execFileSync('/usr/bin/mkfifo', [path.join(folder, 'pipe')]);
    }, () => env);
    env = await setUp(t, engine, { fetch: async () => new Response(fs.readFileSync(path.join(env.base, 'repo.tar.gz'))) });
    fs.mkdirSync(path.join(env.base, 'repo-1'));
    fs.writeFileSync(path.join(env.base, 'repo-1', 'README.md'), 'hello');
    execFileSync('tar', ['-czf', 'repo.tar.gz', 'repo-1'], { cwd: env.base, env: { ...process.env, COPYFILE_DISABLE: '1' } });
    await env.manager.start(env.request({ source: { kind: 'github', url: 'https://github.com/owner/project' }, command: `${node} -e "console.log(require('fs').readdirSync('.'))"` }));
    const run = await env.finished();
    assert.equal(starts.length, 1, 'the main command did not start');
    assert.equal(run.state, 'failed');
    assert.match(run.problem, /"work" folder was replaced/);
    assert.deepEqual(run.skipped, [], 'the app did not look inside');
    assert.equal(run.output, '');
    assert.deepEqual(fs.readdirSync(path.join(env.root, 'runs')), [], 'the copy is deleted');
  });

  for (const [what, put] of Object.entries(swaps)) {
    for (const name of ['work', 'home', 'tmp']) {
      test(`"${name}" is replaced by ${what} between the phases: the next one does not start`, { timeout: 60000 }, async (t) => {
        let env;
        const { engine, starts } = swapAfterFirst(name, (folder) => put(folder, env), () => env);
        env = await setUp(t, engine);
        const show = `${node} -e "const fs = require('fs'); for (const d of ['../work', '../home', '../tmp']) for (const f of fs.readdirSync(d)) console.log(f, fs.readFileSync(d + '/' + f, 'utf8'))"`;
        const request = env.request({ install: `${node} -e "console.log('installed')"`, command: show });
        if (!NETWORK) {
          // Without a network there is no install, so there is no second phase that could be tricked.
          await assert.rejects(env.manager.start(request).then(() => env.finished()).then(({ problem }) => { throw new Error(problem); }), /network/i);
          return;
        }
        await env.manager.start(request);
        const run = await env.finished();
        assert.match(run.output, /installed/, 'the install did run');
        assert.equal(starts.length, 1, 'the main command did not start');
        assert.equal(run.output.includes(CANARY), false, 'the other folder was not read');
        assert.equal(run.state, 'failed', run.problem);
        assert.match(run.problem, new RegExp(`"${name}" folder was replaced`));
        const { run: folder, blobs, sealed } = runPaths(env.root, run.id);
        assert.ok(run.problem.includes(folder), 'the page says where the rest is');
        assert.equal(fs.existsSync(sealed), false, 'not sealed');
        assert.deepEqual(fs.readdirSync(blobs), [], 'nothing of it was stored');
        assert.equal(fs.readFileSync(path.join(env.home, 'secret.txt'), 'utf8'), CANARY);
        await env.manager.discard(run.id);
        assert.equal(fs.existsSync(folder), false);
        assert.equal(fs.readFileSync(path.join(env.home, 'secret.txt'), 'utf8'), CANARY, 'deleting does not follow the link');
      });
    }
  }
});
