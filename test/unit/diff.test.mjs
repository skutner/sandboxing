// Diffs come from the blobs, are correct, and say when something is not shown.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { diffOf } from '../../src/workspace/diff.mjs';

const blobs = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
after(() => fs.rmSync(blobs, { recursive: true, force: true }));
const paths = { blobs };

function store(content) {
  if (content === null) return null;
  const hash = createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(path.join(blobs, hash), content);
  return hash;
}

function diff(before, after) {
  const kind = before === null ? 'added' : after === null ? 'deleted' : 'changed';
  return diffOf({ paths, change: { kind, before: store(before), hash: store(after) } });
}

const side = (lines, other) => lines.filter((line) => line.type !== other).map((line) => line.text);
const split = (text) => (text === '' ? [] : text.split('\n'));

test('both sides can be rebuilt from any diff', async () => {
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < 400; round += 1) {
    const text = () => Array.from({ length: random(14) }, () => 'abcd'[random(4)]).join('\n');
    const [before, after] = [text(), text()];
    const result = await diff(before, after);
    assert.equal(result.kind, 'text');
    assert.equal(result.complete, true);
    assert.deepEqual(side(result.lines, 'added'), split(before));
    assert.deepEqual(side(result.lines, 'removed'), split(after));
  }
});

test('finds the smallest change', async () => {
  const { lines } = await diff('a\nb\nc\na\nb\nb\na', 'c\nb\na\nb\na\nc');
  assert.equal(lines.filter((line) => line.type !== 'same').length, 5);
});

test('an added, a deleted and an empty file, and a missing last line break', async () => {
  assert.deepEqual((await diff(null, 'a\nb')).lines, [{ type: 'added', text: 'a' }, { type: 'added', text: 'b' }]);
  assert.deepEqual((await diff('a', null)).lines, [{ type: 'removed', text: 'a' }]);
  assert.deepEqual(await diff(null, ''), { kind: 'text', lines: [], complete: true });
  assert.deepEqual((await diff('a', 'a\n')).lines, [{ type: 'same', text: 'a' }, { type: 'added', text: '' }]);
  assert.deepEqual((await diff('a\r\nb', 'a\nb')).lines.map((line) => line.type), ['removed', 'added', 'same']);
});

test('links and binary files are not shown as text', async () => {
  assert.equal((await diffOf({ paths, change: { kind: 'added', before: null, hash: null } })).kind, 'link');
  for (const content of [Buffer.from([1, 0, 2]), Buffer.from([0xff, 0xfe, 0x41, 0x42]), Buffer.concat([Buffer.alloc(3e6, 65), Buffer.alloc(1)])]) {
    const result = await diff('text', content);
    assert.notEqual(result.kind, 'text');
    assert.deepEqual([result.lines, result.complete], [[], false]);
  }
  assert.equal((await diff(Buffer.from([0]), 'text')).kind, 'binary', 'the old side counts too');
});

test('a change deep in a long file is still shown', async () => {
  const lines = Array.from({ length: 30000 }, (_, i) => `line ${i}`);
  const changed = [...lines];
  changed[20000] = 'EVIL';
  const result = await diff(lines.join('\n'), changed.join('\n'));
  assert.equal(result.complete, true);
  assert.ok(result.lines.length < 20);
  assert.ok(result.lines.some((line) => line.type === 'added' && line.text === 'EVIL'));
  assert.match(result.lines[0].text, /19997 unchanged lines/);
});

test('says so when a change is not shown in full', async () => {
  const many = await diff(null, Array.from({ length: 5001 }, () => 'x').join('\n'));
  assert.deepEqual([many.kind, many.lines.length, many.complete], ['text', 5000, false]);
  const wide = await diff(null, 'é'.repeat(150000));
  assert.deepEqual([wide.lines.length, wide.complete], [1, false]);
  assert.ok(Buffer.byteLength(wide.lines[0].text) <= 200 * 1024 && !wide.lines[0].text.includes('\uFFFD'));
  assert.deepEqual(await diff(null, 'a\n'.repeat(1e6)), { kind: 'too-large', lines: [], complete: false });
});

test('two very different files are still compared quickly and correctly', { timeout: 20000 }, async () => {
  const text = (salt) => Array.from({ length: 2400 }, (_, i) => `${salt}${(i * 7919) % 997}`).join('\n');
  const [before, after] = [text('a'), text('b')];
  const { lines, complete } = await diff(before, after);
  assert.equal(complete, true);
  assert.deepEqual([side(lines, 'added'), side(lines, 'removed')], [split(before), split(after)]);
});

test('refuses a damaged blob and a hash that is a path', async () => {
  const hash = store('good');
  fs.writeFileSync(path.join(blobs, hash), 'evil');
  await assert.rejects(diffOf({ paths, change: { kind: 'added', before: null, hash } }), { code: 'failed' });
  await assert.rejects(diffOf({ paths, change: { kind: 'added', before: null, hash: '../../etc/passwd' } }), { code: 'failed' });
});
