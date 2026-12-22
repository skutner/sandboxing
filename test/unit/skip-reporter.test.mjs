import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const reporter = path.join(import.meta.dirname, '..', 'skip-reporter.mjs');

/** Runs a test file with the reporter in a process of its own. */
function runFile(source) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxing-reporter-'));
  try {
    if (source !== undefined) fs.writeFileSync(path.join(folder, 'x.test.mjs'), `import { describe, test } from 'node:test';\n${source}`);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // or the inner run would report to this one
    const { status, stdout } = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter.startsWith('/') ? reporter : `file:///${reporter.replaceAll('\\', '/')}`}`, `${folder.replaceAll('\\', '/')}/*.test.mjs`], { env, encoding: 'utf8' });
    return { status, stdout };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

test('a run with real tests passes', () => {
  assert.deepEqual(runFile("test('a', () => {}); describe('b', () => { test('c', () => {}); });"), { status: 0, stdout: '' });
});

for (const [name, source, message] of [
  ['a skipped test', "test('a', () => {}); test('b', { skip: 'why' }, () => {});", /skipped without permission: .*: b/],
  ['a test that skips itself', "test('a', () => {}); test('b', (t) => t.skip());", /skipped without permission: .*: b/],
  ['a skipped group', "test('a', () => {}); describe('b', { skip: true }, () => { test('c', () => {}); });", /skipped without permission: .*: b/],
  ['a test marked as todo', "test('b', { todo: true }, () => { throw new Error(); });", /"todo"/],
  ['a file without tests', '', /no tests in/],
  ['no files at all', undefined, /no tests were run/],
]) {
  test(`${name} fails the run`, () => {
    const { status, stdout } = runFile(source);
    assert.match(stdout, message);
    assert.equal(status, 1);
  });
}
