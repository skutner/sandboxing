// The start of the app itself, when it fails. test/sandbox/lifecycle.test.mjs has the way that works.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newRef } from '../../src/limits/index.mjs';
import { createRunFolders, openStateRoot } from '../../src/workspace/state-root.mjs';

const program = fileURLToPath(new URL('../../bin/sandboxing.mjs', import.meta.url));
const posix = { skip: process.platform === 'win32' && 'needs POSIX signals and HOME', timeout: 60000 };

/**
 * A home folder in which the app cannot start: an earlier self-test seems to have run in the
 * folder of an interrupted Keep, which is never deleted. Before the app gets there, it looks for
 * the programs of that test for a second.
 */
async function brokenHome(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { root } = await openStateRoot({ base: home });
  const { paths } = await createRunFolders(root, '0123456789abcdef');
  fs.writeFileSync(paths.journal, '{"state":"working"}');
  fs.writeFileSync(path.join(root, 'self-test.json'), JSON.stringify({ runId: '0123456789abcdef', refs: [newRef()], homeFile: '' }));
  return home;
}

function launch(t, home) {
  const app = spawn(process.execPath, [program, '--no-browser'], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => app.kill('SIGKILL'));
  const said = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) app[name].on('data', (data) => { said[name] += data; });
  return { app, said, ended: once(app, 'close').then(([code]) => code) };
}

test('a start that fails ends with the reason and with exit code 1', posix, async (t) => {
  const { said, ended } = launch(t, await brokenHome(t));
  assert.equal(await ended, 1);
  assert.match(said.stderr, /^Keeping changes was interrupted\..*\n$/);
});

test('a start that fails after Ctrl+C does so too', posix, async (t) => {
  const { app, said, ended } = launch(t, await brokenHome(t));
  await once(app.stdout, 'data');
  app.kill('SIGINT');
  assert.equal(await ended, 1);
  assert.match(said.stdout, /Stopping/, 'the signal arrived first');
  assert.match(said.stderr, /^Keeping changes was interrupted\..*\n$/);
});
