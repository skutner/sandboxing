// Helpers for tests that start commands in the real sandbox.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computerFacts, grantsFor } from '../../src/engine/policy.mjs';
import { start } from '../../src/engine/mxc.mjs';

export const mac = { skip: process.platform !== 'darwin' && 'macOS only' };

async function text(stream) {
  let all = '';
  for await (const chunk of stream) all += chunk;
  return all.trim();
}

/**
 * A folder that stands in for the state root, with its own runs. On Windows the home folder
 * is denied as a whole, so it has to be somewhere else.
 */
export function makePlace(name) {
  const parent = process.platform === 'win32' ? path.parse(os.homedir()).root : os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, `sandboxing-${name}-`)));
  const shared = path.join(root, 'shared');
  const hidden = path.join(root, 'hidden');
  fs.mkdirSync(shared);
  fs.mkdirSync(hidden);
  return {
    root,
    shared, // to be granted read-only
    hidden, // never granted
    makeRun() {
      const run = path.join(root, `run-${randomUUID().slice(0, 8)}`);
      const box = path.join(run, 'box');
      const paths = { root, run, input: path.join(run, 'input'), box, work: path.join(box, 'work'), home: path.join(box, 'home'), tmp: path.join(box, 'tmp') };
      for (const folder of [paths.input, paths.work, paths.home, paths.tmp]) fs.mkdirSync(folder, { recursive: true });
      return paths;
    },
    remove: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

/** Runs a shell command in the sandbox with the folders that a real run gets. */
export async function inSandbox(place, command, { paths = place.makeRun(), network = false, readable = [], computer = computerFacts(), timeoutMs = 60000 } = {}) {
  const grants = grantsFor({ phase: 'run', stateRoot: place.root, paths, network }, computer);
  const run = await start({ ...grants, readable: [...grants.readable, ...readable], command, timeoutMs, marker: `dev.sandboxing.run.${randomUUID()}` });
  const [stdout, stderr, { exitCode, timedOut }] = await Promise.all([text(run.stdout), text(run.stderr), run.wait()]);
  run.close();
  return { stdout, stderr, exitCode, timedOut, paths };
}

/** Runs the same shell command without a sandbox, to prove that it works at all. */
export async function outside(place, command, { paths = place.makeRun() } = {}) {
  const child = spawn('/bin/sh', ['-c', command], { cwd: paths.work, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: paths.home, TMPDIR: paths.tmp }, stdio: ['ignore', 'pipe', 'pipe'] });
  const [stdout, stderr, exitCode] = await Promise.all([text(child.stdout), text(child.stderr), new Promise((resolve) => { child.once('close', resolve); })]);
  return { stdout, stderr, exitCode, paths };
}
