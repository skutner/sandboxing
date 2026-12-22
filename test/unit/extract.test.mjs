// Runs a copy of extract.mjs without any sandbox, because the script must be safe on its own.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { FILE_CAPS } from '../../src/contracts.mjs';

const source = fileURLToPath(new URL('../../src/inside/extract.mjs', import.meta.url));
const windows = process.platform === 'win32';
let base;
let script;
let foldsCase;

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxing-extract-'));
  script = path.join(base, 'extract.mjs');
  fs.copyFileSync(source, script);
  foldsCase = fs.existsSync(path.join(base, 'EXTRACT.MJS'));
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Building archives

const octal = (value, length) => `${value.toString(8).padStart(length - 1, '0')}\0`;

/** One tar entry. `size` can lie about `data`; `patch` changes the header before its checksum. */
function entry(name, { type = '0', data = '', mode = 0o664, size, magic = 'ustar\x0000', prefix = '', link = '', patch, checksum } = {}) {
  const content = Buffer.from(data);
  const block = Buffer.alloc(512);
  Buffer.from(name).copy(block, 0, 0, 100);
  block.write(octal(mode, 8), 100, 'latin1');
  block.write(octal(0, 8), 108, 'latin1');
  block.write(octal(0, 8), 116, 'latin1');
  block.write(octal(size ?? content.length, 12), 124, 'latin1');
  block.write(octal(0, 12), 136, 'latin1');
  block.write(type, 156, 'latin1');
  block.write(link, 157, 'latin1');
  block.write(magic, 257, 'latin1');
  block.write(prefix, 345, 'latin1');
  patch?.(block);
  block.fill(' ', 148, 156);
  block.write(`${(checksum ?? block.reduce((sum, byte) => sum + byte, 0)).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return Buffer.concat([block, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}

function record(key, value) {
  const rest = Buffer.concat([Buffer.from(` ${key}=`), Buffer.from(value), Buffer.from('\n')]);
  let length = rest.length;
  while (String(length).length + rest.length !== length) length = String(length).length + rest.length;
  return Buffer.concat([Buffer.from(String(length)), rest]);
}
const pax = (values, type = 'x') => entry('pax', { type, data: Buffer.concat(Object.entries(values).map(([key, value]) => record(key, value))) });
const longName = (name) => entry('././@LongLink', { type: 'L', data: `${name}\0`, magic: 'ustar  \0' });
const folder = (name) => entry(`${name}/`, { type: '5', mode: 0o775 });
const END = Buffer.alloc(1024);
const top = [pax({ comment: 'a'.repeat(40) }, 'g'), folder('repo-abc')];
const tar = (...entries) => Buffer.concat([...top, ...entries, END]);

// ---------------------------------------------------------------------------
// Running and comparing

function listTree(root) {
  const found = {};
  for (const name of fs.readdirSync(root, { recursive: true }).sort()) {
    const full = path.join(root, name);
    const stat = fs.lstatSync(full);
    found[name.replaceAll(path.sep, '/')] = stat.isDirectory() ? 'folder' : stat.isSymbolicLink() ? 'LINK' : fs.readFileSync(full, 'latin1');
  }
  return found;
}

let count = 0;
/** Unpacks into place/work and proves that nothing beside it changed. */
function extract(archive, { prepare, args = [], packed = false } = {}) {
  const place = path.join(base, String(count += 1));
  const work = path.join(place, 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(place, 'outside.txt'), 'untouched');
  fs.writeFileSync(path.join(place, 'archive'), packed ? archive : gzipSync(archive, { level: 1 }));
  prepare?.(work, place);
  const around = () => Object.fromEntries(Object.entries(listTree(place)).filter(([name]) => !name.startsWith('work/')));
  const before = around();
  const done = spawnSync(process.execPath, [...args, script, path.join(place, 'archive'), work], { encoding: 'utf8', cwd: place, maxBuffer: 1e8 });
  assert.deepEqual(around(), before, 'nothing outside the folder changed');
  assert.equal(done.stderr, '');
  assert.match(done.stdout, /^[^\n]+\n$/, 'exactly one line');
  const result = JSON.parse(done.stdout);
  assert.equal(done.status, result.ok ? 0 : 1);
  const tree = listTree(work);
  assert.ok(!Object.values(tree).includes('LINK'), 'no link was made');
  return { result, tree, work, output: done.stdout };
}
/** The code is compared, so that a mistake in the test archive cannot pass as a refusal. */
function refuses(code, archive, options) {
  const { result, ...rest } = extract(archive, options);
  assert.equal(result.code, code, JSON.stringify(result).slice(0, 400));
  assert.equal(typeof result.message, 'string');
  return { result, ...rest };
}

// ---------------------------------------------------------------------------

test('uses the shared caps', () => {
  const text = fs.readFileSync(source, 'utf8');
  const value = (name) => new RegExp(`^const ${name} = ([0-9* ]+);`, 'm').exec(text)[1].split('*').filter(Boolean).map(Number);
  assert.deepEqual(value('MAX_ENTRIES'), [FILE_CAPS.entries]);
  assert.deepEqual(value('MAX_DEPTH'), [FILE_CAPS.depth]);
  assert.match(text, /^const MAX_BYTES = 10 \* 1024 \*\* 3;/m);
  assert.equal(FILE_CAPS.bytes, 10 * 1024 ** 3);
});

test('unpacks a normal snapshot without its top folder', () => {
  const large = Buffer.alloc(300000, 'large');
  const odd = `caf\u00e9 \u202e${windows ? '' : '<b>:'}x`; // Windows cannot hold the extra characters
  const { result, tree, work } = extract(tar(
    entry('repo-abc/README.md', { data: 'hello' }),
    folder('repo-abc/src'),
    entry('repo-abc/src/run.sh', { data: '#!/bin/sh\n', mode: 0o775 }),
    entry('repo-abc/src/setuid', { data: 's', mode: 0o6777 }),
    entry('repo-abc/empty'),
    entry('repo-abc/implied/a/b.txt', { data: 'b' }),
    entry('repo-abc/old-style', { type: '\0', data: 'old' }),
    folder('repo-abc/later'), folder('repo-abc/later'),
    entry('repo-abc/large.bin', { data: large }),
    entry(`repo-abc/${odd}`, { data: 'name' }),
  ));
  assert.deepEqual(tree, {
    'README.md': 'hello', src: 'folder', 'src/run.sh': '#!/bin/sh\n', 'src/setuid': 's', empty: '',
    implied: 'folder', 'implied/a': 'folder', 'implied/a/b.txt': 'b', 'old-style': 'old', later: 'folder',
    'large.bin': large.toString('latin1'), [odd]: 'name',
  });
  assert.deepEqual(result, { ok: true, files: 8, folders: 4, bytes: 300024, skippedCount: 0, skipped: [] });
  if (windows) return; // it has no such permissions
  const mode = (name) => fs.statSync(path.join(work, name)).mode & 0o7777;
  assert.equal(mode('README.md') & 0o111, 0);
  assert.equal(mode('src/run.sh') & 0o100, 0o100);
  assert.equal(mode('src/setuid') & 0o7022, 0, 'no setuid bit, not writable by others');
});

test('reads long names in every format', () => {
  const long = (letter) => `repo-abc/${letter.repeat(60)}/${letter.repeat(60)}/${letter.repeat(60)}`;
  const { result, tree } = extract(tar(
    entry(`${'a'.repeat(60)}`, { prefix: `repo-abc/${'a'.repeat(60)}/${'a'.repeat(60)}`, data: 'ustar' }),
    longName(long('b')), entry(long('b').slice(0, 100), { magic: 'ustar  \0', data: 'gnu', patch: (block) => block.write('12345', 345) }),
    pax({ path: long('c'), comment: 'x=y\nz' }), entry('repo-abc/short', { data: 'pax' }),
    longName('repo-abc/loses'), pax({ path: 'repo-abc/wins' }), entry('repo-abc/also-loses', { data: 'both' }),
    pax({ size: '3' }), entry('repo-abc/size', { size: 0, data: 'big' }),
    entry('repo-abc/binary-size', { data: 'four', patch: (block) => { block.fill(0, 124, 136); block[124] = 0x80; block[135] = 4; } }),
    entry('repo-abc/plain', { data: 'p' }),
  ));
  assert.equal(result.ok, true, JSON.stringify(result));
  const name = (letter) => long(letter).slice('repo-abc/'.length);
  assert.equal(tree[name('a')], 'ustar');
  assert.equal(tree[name('b')], 'gnu');
  assert.equal(tree[name('c')], 'pax');
  assert.equal(tree.wins, 'both');
  assert.equal(tree.size, 'big');
  assert.equal(tree['binary-size'], 'four');
  assert.equal(tree.plain, 'p', 'long names apply to one entry only');
  assert.equal(result.files, 7);
});

test('refuses names that could leave the folder', () => {
  const place = path.join(base, 'absolute.txt');
  for (const name of [
    'repo-abc/../../outside.txt', 'repo-abc/../outside.txt', 'repo-abc/a/../../../outside.txt', '../outside.txt', 'repo-abc/..', '..',
    '/repo-abc/x', '//repo-abc/x', 'repo-abc//x', 'repo-abc/./x', './repo-abc/x', 'repo-abc/x/',
    'repo-abc/a\\b', 'repo-abc/..\\..\\outside.txt', 'C:\\outside.txt', '',
  ]) {
    const after_ = entry('repo-abc/after', { data: 'x' });
    const plain = refuses('unsafe-name', tar(entry(name, { data: 'x' }), after_));
    assert.deepEqual(plain.tree, {}, name);
    refuses('unsafe-name', tar(longName(name), entry('repo-abc/x', { data: 'x' })));
    if (name) refuses('unsafe-name', tar(pax({ path: name }), entry('repo-abc/x', { data: 'x' })));
    refuses('unsafe-name', tar(entry(name, { type: '2', link: 'x' })));
    if (!name.endsWith('/')) refuses('unsafe-name', tar(entry(`${name}/`, { type: '5' })));
  }
  refuses('unsafe-name', tar(longName(place), entry('repo-abc/x', { data: 'x' })));
  refuses('unsafe-name', tar(entry('outside.txt', { prefix: 'repo-abc/..', data: 'x' })));
  assert.equal(fs.existsSync(place), false);
});

test('refuses NUL characters and names that are too long', () => {
  refuses('unsafe-name', tar(pax({ path: 'repo-abc/a\0b' }), entry('repo-abc/x')));
  refuses('unsafe-name', tar(longName('repo-abc/a\0b'), entry('repo-abc/x')));
  refuses('unsafe-name', tar(entry('repo-abc/a\0b')));
  refuses('unsafe-name', tar(pax({ path: `repo-abc/${'n/'.repeat(3000)}n` }), entry('repo-abc/x')));
  refuses('unsafe-name', tar(pax({ path: `repo-abc/${'n'.repeat(300)}` }), entry('repo-abc/x')));
});

test('refuses names that Windows would read differently', () => {
  // On other systems the check is switched on by claiming to be Windows.
  const args = windows ? [] : ['--import', 'data:text/javascript,Object.defineProperty(process,"platform",{value:"win32"})'];
  for (const name of ['C:x', 'file:stream', 'file::$DATA', '.. /x', '.../x', 'dot.', 'space ', 'NUL', 'con.txt', 'aux .c', 'COM1', 'lpt9.log', 'COM\u00b9', 'a?b', 'a*b', 'a|b', 'a<b', 'a"b', 'a\u0001b']) {
    const { tree } = refuses('unsafe-name', tar(entry(`repo-abc/${name}`, { data: 'x' })), { args });
    assert.deepEqual(tree, {}, name);
  }
  const { tree } = extract(tar(entry('repo-abc/console.txt', { data: 'x' }), entry('repo-abc/.env', { data: 'x' }), entry('repo-abc/com10')), { args });
  assert.deepEqual(Object.keys(tree), ['.env', 'com10', 'console.txt']);
});

test('lists links and special files without making them, and never writes through one', () => {
  const { result, tree } = extract(tar(
    entry('repo-abc/escape', { type: '2', link: '..' }),
    entry('repo-abc/escape/outside.txt', { data: 'planted' }),
    entry('repo-abc/target', { type: '2', link: '../outside.txt' }),
    entry('repo-abc/target', { data: 'planted' }),
    entry('repo-abc/hard', { type: '1', link: '../outside.txt' }),
    entry('repo-abc/character', { type: '3' }), entry('repo-abc/block', { type: '4' }), entry('repo-abc/pipe', { type: '6' }),
    entry('repo-abc/odd', { type: 'Z', data: 'content to step over' }),
    pax({ 'GNU.sparse.major': '1' }), entry('repo-abc/sparse', { data: 'map' }),
    entry(Buffer.from('repo-abc/\xff\xfe', 'latin1'), { data: 'x' }),
    entry('repo-abc/last', { data: 'last' }),
  ));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(tree, { escape: 'folder', 'escape/outside.txt': 'planted', target: 'planted', last: 'last' });
  assert.deepEqual(result.skipped, [
    { path: 'escape', reason: 'link' }, { path: 'target', reason: 'link' }, { path: 'hard', reason: 'hard link' },
    { path: 'character', reason: 'device' }, { path: 'block', reason: 'device' }, { path: 'pipe', reason: 'pipe' },
    { path: 'odd', reason: 'unknown type' }, { path: 'sparse', reason: 'sparse file' },
    { path: '\ufffd\ufffd', reason: 'name is not valid Unicode' },
  ]);
  assert.equal(result.skippedCount, 9);
});

test('refuses duplicate names and keeps the first file', () => {
  const twice = refuses('duplicate', tar(entry('repo-abc/a', { data: 'first' }), entry('repo-abc/a', { data: 'second' })));
  assert.deepEqual(twice.tree, { a: 'first' });
  assert.equal(twice.result.path, 'a');
  refuses('duplicate', tar(entry('repo-abc/a', { data: 'first' }), entry('repo-abc/a/b', { data: 'second' })));
  refuses('duplicate', tar(entry('repo-abc/a', { data: 'first' }), folder('repo-abc/a')));
  refuses('duplicate', tar(entry('repo-abc/a/b', { data: 'first' }), entry('repo-abc/a', { data: 'second' })));
});

test('names that differ only by case are refused where the disk cannot tell them apart', () => {
  for (const [one, two] of [['Read', 'READ'], ['Folder/a', 'folder/b']]) {
    const archive = tar(entry(`repo-abc/${one}`, { data: '1' }), entry(`repo-abc/${two}`, { data: '2' }));
    if (foldsCase) {
      const { tree } = refuses('duplicate', archive);
      assert.equal(tree[one], '1');
    } else {
      assert.equal(extract(archive).result.files, 2);
    }
  }
});

test('applies the entry cap, also to skipped entries and implied folders', () => {
  const link = entry('repo-abc/link', { type: '2', link: 'x' });
  const links = (n) => Buffer.concat(Array(n).fill(link));
  const full = extract(tar(links(FILE_CAPS.entries - 1)));
  assert.equal(full.result.ok, true, 'the shared header counts as one entry');
  assert.equal(full.result.skippedCount, FILE_CAPS.entries - 1);
  assert.ok(full.output.length < 200000, 'the list is cut short');
  assert.ok(full.result.skipped.length > 1000);
  refuses('too-many', tar(links(FILE_CAPS.entries), entry('repo-abc/a')));

  // Repeating the top folder makes nothing, but must not go on for ever either.
  assert.deepEqual(refuses('too-many', tar(Buffer.concat(Array(FILE_CAPS.entries + 1).fill(folder('repo-abc'))))).tree, {});

  const { result, tree } = refuses('too-many', tar(links(FILE_CAPS.entries - 3), entry('repo-abc/a/b/c/d')));
  assert.equal(result.skippedCount, FILE_CAPS.entries - 3);
  assert.equal(tree['a/b/c/d'], undefined);
});

test('applies the size cap before writing the entry', () => {
  const over = String(FILE_CAPS.bytes - 4);
  const { tree } = refuses('too-large', tar(entry('repo-abc/a', { data: '12345' }), pax({ size: over }), entry('repo-abc/b', { data: 'x' })));
  assert.deepEqual(tree, { a: '12345' });
  // A skipped entry still has to be unpacked to step over it.
  refuses('too-large', tar(pax({ size: String(FILE_CAPS.bytes + 1) }), entry('repo-abc/odd', { type: 'Z' })));
  refuses('too-large', tar(entry('pax', { type: 'x', size: 2 ** 20 + 1 })));
  // At the cap itself the declared size is accepted, and the missing content is what fails.
  refuses('cut-off', tar(pax({ size: String(FILE_CAPS.bytes - 100) }), entry('repo-abc/b')));
});

test('applies the depth cap', () => {
  const deep = (n) => tar(pax({ path: `repo-abc/${'d/'.repeat(n - 1)}f` }), entry('repo-abc/x', { data: 'x' }));
  const { result } = extract(deep(FILE_CAPS.depth));
  assert.deepEqual([result.ok, result.folders], [true, FILE_CAPS.depth - 1]);
  assert.deepEqual(refuses('too-deep', deep(FILE_CAPS.depth + 1)).tree, {});
});

test('refuses anything without one single top folder', () => {
  refuses('not-a-snapshot', tar(entry('other/x', { data: 'x' })));
  refuses('not-a-snapshot', tar(entry('repo-abc', { data: 'x' })));
  refuses('not-a-snapshot', tar(entry('repo-abc', { type: '2', link: '..' })));
  refuses('not-a-snapshot', END);
});

test('refuses cut-off archives', () => {
  const whole = tar(entry('repo-abc/a', { data: 'x'.repeat(5000) }), entry('repo-abc/b', { data: 'y' }));
  const packed = gzipSync(whole);
  for (const length of [0, 5, 40, packed.length - 9, packed.length - 8, packed.length - 1]) {
    refuses('cut-off', packed.subarray(0, length), { packed: true });
  }
  // The gzip layer is intact here; only the archive inside ends early.
  for (const length of [700, 512 * 5 + 100, 512 * 6, whole.length - 1024, whole.length - 512]) {
    refuses('cut-off', whole.subarray(0, length));
  }
});

test('refuses wrong checksums and damaged headers', () => {
  const good = tar(entry('repo-abc/a', { data: 'x' }));
  for (const offset of [8, 4]) { // the checksum, then the length
    const packed = gzipSync(good);
    packed[packed.length - offset] ^= 1;
    refuses('damaged', packed, { packed: true });
  }
  refuses('damaged', good, { packed: true });
  refuses('damaged', Buffer.from('<html>not an archive</html>'), { packed: true });
  refuses('damaged', tar(entry('repo-abc/a', { checksum: 1 })));
  refuses('damaged', tar(entry('repo-abc/a', { patch: (block) => block.write('9'.repeat(11), 124) })));
  refuses('damaged', tar(entry('repo-abc/a', { patch: (block) => block.fill(0xff, 124, 136) })));
  refuses('damaged', tar(entry('repo-abc/a', { patch: (block) => { block.fill(0xff, 125, 136); block[124] = 0x80; } })));
  refuses('damaged', tar(entry('repo-abc/link', { type: '2', data: 'content' })));
  for (const data of ['nonsense', '5 a=b\n', '99 path=x\n', '6 path\n', '0 a=\n']) {
    refuses('damaged', tar(entry('pax', { type: 'x', data }), entry('repo-abc/a')));
  }
  refuses('damaged', tar(pax({ size: '-1' }), entry('repo-abc/a')));
  refuses('damaged', tar(pax({ path: 'repo-abc/x' }, 'g'), entry('repo-abc/a')));
  refuses('damaged', tar(pax({ path: 'repo-abc/x' }), pax({ path: 'repo-abc/y' }), entry('repo-abc/a')));
  refuses('damaged', tar(pax({ path: 'repo-abc/x' })));
});

test('refuses data and endless padding after the end', () => {
  const good = tar(entry('repo-abc/a', { data: 'x' }));
  assert.equal(extract(Buffer.concat([good, Buffer.alloc(9216)])).result.ok, true);
  refuses('damaged', Buffer.concat([good, entry('repo-abc/hidden', { data: 'x' })]));
  refuses('damaged', Buffer.concat([good, Buffer.alloc(3 * 1024 ** 2)]));
  // A second gzip part continues the first one, so it must not get around the checks.
  refuses('damaged', Buffer.concat([gzipSync(good), gzipSync(entry('repo-abc/hidden', { data: 'x' }))]), { packed: true });
});

test('only unpacks into an empty, real folder', () => {
  const good = tar(entry('repo-abc/a', { data: 'x' }));
  refuses('bad-folder', good, { prepare: (work) => fs.writeFileSync(path.join(work, 'here'), 'x') });
  refuses('failed', good, { prepare: (work, place) => fs.rmSync(path.join(place, 'archive')) });
  const place = fs.mkdtempSync(path.join(base, 'link-'));
  fs.mkdirSync(path.join(place, 'real'));
  fs.symlinkSync(path.join(place, 'real'), path.join(place, 'work'), 'junction');
  fs.writeFileSync(path.join(place, 'archive'), gzipSync(good));
  const linked = spawnSync(process.execPath, [script, path.join(place, 'archive'), path.join(place, 'work')], { encoding: 'utf8' });
  assert.equal(JSON.parse(linked.stdout).code, 'bad-folder');
  assert.equal(linked.status, 1);
  assert.deepEqual(fs.readdirSync(path.join(place, 'real')), []);

  const usage = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(JSON.parse(usage.stdout).code, 'usage');
  assert.equal(usage.status, 1);
});
