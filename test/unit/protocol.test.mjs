import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENDINGS, MAX_MESSAGE_BYTES } from '../../src/contracts.mjs';
import { launchCommand, refFor } from '../../src/limits/index.mjs';
import { scopeCommand, stopScope } from '../../src/limits/linux.mjs';
import { decode, encode, endingOf } from '../../src/runner/protocol.mjs';

async function read(...chunks) {
  const messages = [];
  for await (const message of decode(chunks.map((chunk) => Buffer.from(chunk)))) messages.push(message);
  return messages;
}

test('messages survive any split into chunks', async () => {
  const sent = [{ type: 'stop' }, { type: 'output', stream: 'stdout', base64: 'w6k=' }, { type: 'x', text: 'é\n"日本' }];
  const bytes = Buffer.from(sent.map(encode).join(''));
  assert.deepEqual(await read(bytes), sent);
  assert.deepEqual(await read(...[...bytes].map((byte) => [byte])), sent);
});

test('damaged messages are errors, not silence', async () => {
  await assert.rejects(read('{"type":"stop"}\n{"type":"en'), /cut off/);
  await assert.rejects(read('{"type":\n'));
  await assert.rejects(read('null\n'), /no type/);
  await assert.rejects(read('{"kind":"stop"}\n'), /no type/);
});

test('a message over the limit is refused on both sides', async () => {
  assert.throws(() => encode({ type: 'x', text: 'a'.repeat(MAX_MESSAGE_BYTES) }), RangeError);
  await assert.rejects(read('a'.repeat(MAX_MESSAGE_BYTES), 'a\n'), RangeError);
  await assert.rejects(read(`{"type":"${'a'.repeat(MAX_MESSAGE_BYTES)}"}\n`), RangeError);
});

test('why a run ended', () => {
  const ended = (change) => ({ exitCode: 0, timedOut: false, stoppedFor: null, ...change });
  const cases = [
    [ended(), undefined, 'exited'],
    [ended({ exitCode: 1 }), undefined, 'exited'],
    [ended({ timedOut: true }), undefined, 'time'],
    [ended({ stoppedFor: 'memory' }), undefined, 'memory'],
    [ended({ stoppedFor: 'processes', timedOut: true }), 'stopped', 'processes'],
    [ended(), 'stopped', 'stopped'],
    [ended(), 'disk', 'disk'],
    [undefined, 'stopped', 'stopped'],
    [undefined, undefined, 'runner-lost'],
    [ended({ exitCode: null, error: { kind: 'failed', message: 'x' } }), undefined, 'runner-lost'],
    [ended({ exitCode: null, error: { kind: 'failed', message: 'x' }, timedOut: true }), undefined, 'time'],
  ];
  for (const [message, asked, expected] of cases) {
    assert.equal(endingOf(message, asked), expected);
    assert.ok(ENDINGS.includes(expected));
  }
  // The runner's own last words, as Node writes them. Both were seen on Windows under a memory limit.
  const lost = (log, asked) => endingOf(undefined, asked, { log });
  assert.equal(lost('FATAL ERROR: Zone Allocation failed - process out of memory\r\n'), 'memory');
  assert.equal(lost('FATAL ERROR: Zone Allocation failed - process out of memory\r\n', 'stopped'), 'memory');
  assert.equal(lost('FATAL ERROR: MarkCompactCollector: young object promotion failed Allocation failed - JavaScript heap out of memory'), 'memory');
  assert.equal(lost('Error: something else'), 'runner-lost');
  assert.equal(endingOf(ended(), undefined, { log: 'process out of memory' }), 'exited', 'a runner that reports knows better');
});

const ID = '01234567-89ab-4def-8123-456789abcdef';
test('every name of a run follows from its marker', () => {
  const marker = `dev.sandboxing.run.${ID}`;
  assert.deepEqual(refFor(marker, 'darwin'), { marker });
  assert.deepEqual(refFor(marker, 'linux'), { marker, scope: `sandboxing-${ID}` });
  assert.deepEqual(refFor(marker, 'win32'), { marker, job: `Local\\sandboxing-${ID}` });
  assert.throws(() => refFor('dev.sandboxing.run.x; rm'), { kind: 'refused' });
});

test("the runner gets a short, fixed environment and none of the app's", () => {
  process.env.SANDBOXING_TEST_SECRET = 'secret';
  try {
    const { env } = launchCommand(refFor(`dev.sandboxing.run.${ID}`), {});
    assert.ok(!Object.values(env).includes('secret'));
    if (process.platform !== 'win32') assert.deepEqual(Object.keys(env).filter((name) => !['PATH', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].includes(name)), []);
  } finally {
    delete process.env.SANDBOXING_TEST_SECRET;
  }
});

test('Linux: the scope has every limit, survives an out-of-memory kill and ends by itself', () => {
  const command = scopeCommand(`sandboxing-${ID}`, { memoryMb: 512, cpuPercent: 50, maxProcesses: 100, timeSeconds: 60 }, ['/bin/node', 'x']);
  assert.deepEqual(command, ['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=sandboxing-${ID}`,
    ...['MemorySwapMax=0', 'OOMPolicy=continue', 'KillSignal=SIGKILL', 'MemoryMax=512M', 'CPUQuota=50%', 'TasksMax=100', 'RuntimeMaxSec=70'].flatMap((item) => ['-p', item]),
    '--', '/bin/node', 'x']);
});

test('Linux: a scope name that is not ours is never confirmed and never used', async () => {
  for (const scope of [undefined, '', '*', 'user', `sandboxing-${ID}.scope`, '--all']) assert.equal(await stopScope(scope, { lookForMs: 0, limitMs: 10 }), false);
});
