// The self-test that the app runs at start, on this computer.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkCapabilities, recoverSelfTest } from '../../src/capabilities.mjs';
import { networkSetup, newRef } from '../../src/limits/index.mjs';
import { openStateRoot } from '../../src/workspace/state-root.mjs';
import { writeJson } from '../../src/workspace/files.mjs';

const homeFiles = () => fs.readdirSync(os.homedir()).filter((name) => name.startsWith('.sandboxing-self-test-'));

async function withRoot(use) {
  const parent = process.platform === 'win32' ? path.parse(os.homedir()).root : os.tmpdir();
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'sbx-self-')));
  try {
    await use((await openStateRoot({ base })).root);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

test('this computer can run the sandbox, and the self-test leaves nothing behind', () => withRoot(async (root) => {
  const before = homeFiles();
  const capabilities = await checkCapabilities({ root, version: '0.0.0-test' });
  assert.deepEqual(capabilities.refusals, []);
  assert.equal(capabilities.canRun, true);
  const ready = ['ready', 'not-needed'].includes(networkSetup().state);
  assert.equal(capabilities.controls.networkOn.label, ready ? 'enforced' : 'unavailable', capabilities.controls.networkOn.note);
  assert.equal(capabilities.setup.length > 0, !ready);
  assert.deepEqual(homeFiles(), before);
  assert.deepEqual(fs.readdirSync(root).sort(), ['runs', 'tools']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'runs')), []);
}));

test('recovery stops, and keeps its record, while the end of an old self-test is not confirmed', () => withRoot(async (root) => {
  const record = path.join(root, 'self-test.json');
  await writeJson(record, { runId: '0123456789abcdef', refs: [{ marker: 'damaged' }], homeFile: '' });
  assert.equal(await recoverSelfTest(root), false);
  assert.ok(fs.existsSync(record));
}));

test('an interrupted self-test is cleaned up, and only its own file in the home folder is deleted', () => withRoot(async (root) => {
  const record = { runId: '0123456789abcdef', refs: [newRef()] };
  const other = path.join(root, 'keep.txt');
  fs.writeFileSync(other, '');
  await writeJson(path.join(root, 'self-test.json'), { ...record, homeFile: path.relative(os.homedir(), other) });
  assert.equal(await recoverSelfTest(root), true);
  assert.ok(fs.existsSync(other));
  assert.equal(fs.existsSync(path.join(root, 'self-test.json')), false);
}));
