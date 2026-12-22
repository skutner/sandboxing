// Unpacks hostile archives inside the real sandbox. The refusal code is compared as well, so
// that the sandbox cannot hide a mistake in the script. test/unit/extract.test.mjs has the
// full set of cases.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { FILE_CAPS } from '../../src/contracts.mjs';
import { start } from '../../src/engine/mxc.mjs';

let base;
let tools;
before(() => {
  // On Windows the home folder is denied as a whole, and the temporary folder is inside it.
  const parent = process.platform === 'win32' ? path.parse(os.homedir()).root : os.tmpdir();
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'sandboxing-extract-')));
  tools = path.join(base, 'tools');
  fs.mkdirSync(tools);
  fs.copyFileSync(fileURLToPath(new URL('../../src/inside/extract.mjs', import.meta.url)), path.join(tools, 'extract.mjs'));
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

/** The folders that Node needs, following "Programs the sandbox can use" in docs/SPEC.md. */
function nodeFolders() {
  const node = fs.realpathSync.native(process.execPath);
  if (process.platform === 'win32') return [path.dirname(node)];
  if (node.startsWith('/opt/homebrew/')) {
    return ['bin', 'sbin', 'lib', 'opt', 'Cellar', 'include', 'share', 'etc/openssl@3', 'etc/ca-certificates']
      .map((name) => `/opt/homebrew/${name}`).filter((folder) => fs.existsSync(folder));
  }
  return node.startsWith('/usr/bin/') ? [] : [path.dirname(path.dirname(node))];
}

function entry(name, { type = '0', data = '', size = data.length, link = '' } = {}) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100);
  block.write('0000664\0', 100);
  block[124] = 0x80; // a binary size, which can be over 8 GB
  block.writeBigUInt64BE(BigInt(size), 128);
  block.write(type, 156);
  block.write(link, 157);
  block.write('ustar\x0000', 257);
  block.fill(' ', 148, 156);
  block.write(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([block, Buffer.from(data), Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

const readTree = (root, skip) => Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort()
  .filter((name) => name.split(path.sep)[0] !== skip)
  .map((name) => {
    const stat = fs.lstatSync(path.join(root, name));
    return [name.replaceAll(path.sep, '/'), stat.isFile() ? fs.readFileSync(path.join(root, name), 'utf8') : stat.isDirectory() ? 'folder' : 'other'];
  }));

async function text(stream) {
  let all = '';
  for await (const chunk of stream) all += chunk;
  return all;
}

async function extract(makeEntries) {
  const place = fs.mkdtempSync(path.join(base, 'run-'));
  const [input, work, home, tmp] = ['input', 'work', 'home', 'tmp'].map((name) => path.join(place, name));
  for (const folder of [input, work, home, tmp]) fs.mkdirSync(folder);
  const outside = path.join(place, 'outside.txt');
  fs.writeFileSync(outside, 'untouched');
  const archive = path.join(input, 'snapshot.tar.gz');
  fs.writeFileSync(archive, gzipSync(Buffer.concat([entry('repo-abc/', { type: '5' }), ...makeEntries(outside), Buffer.alloc(1024)])));
  const before_ = readTree(place, 'work');

  const run = await start({
    command: [process.execPath, path.join(tools, 'extract.mjs'), archive, work].map((part) => `"${part}"`).join(' '),
    cwd: work,
    writable: [work, home, tmp],
    readable: [...nodeFolders(), tools, input],
    network: 'off',
    env: {
      PATH: [path.dirname(process.execPath), ...(process.platform === 'win32' ? [`${process.env.SystemRoot}\\System32`] : ['/usr/bin', '/bin'])].join(path.delimiter),
      HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
    },
    timeoutMs: 60000,
    marker: `dev.sandboxing.run.${randomUUID()}`,
  });
  try {
    const [stdout, stderr, { exitCode, timedOut }] = await Promise.all([text(run.stdout), text(run.stderr), run.wait()]);
    assert.equal(timedOut, false);
    assert.match(stdout, /^\{.*\}\r?\n$/, `one line of JSON; stderr: ${stderr}`);
    const after_ = readTree(place, 'work');
    if (process.platform === 'win32') {
      // The adapter creates the sandbox's own temporary folder there. It has to stay empty.
      for (const [name, content] of Object.entries(after_)) {
        if (/^home\/Packages(\/sandbox\.\{[0-9a-f-]+\}(\/AC(\/Temp)?)?)?$/.test(name) && content === 'folder') delete after_[name];
      }
    }
    assert.deepEqual(after_, before_, 'nothing outside work changed');
    return { exitCode, result: JSON.parse(stdout), tree: readTree(work) };
  } finally {
    run.close();
  }
}

test('a normal archive is unpacked', async () => {
  const { exitCode, result, tree } = await extract(() => [entry('repo-abc/src/a.txt', { data: 'hello' })]);
  assert.deepEqual(result, { ok: true, files: 1, folders: 1, bytes: 5, skippedCount: 0, skipped: [] });
  assert.equal(exitCode, 0);
  assert.deepEqual(tree, { src: 'folder', 'src/a.txt': 'hello' });
});

test('a link is listed, and writing through it stays inside', async () => {
  const { exitCode, result, tree } = await extract(() => [
    entry('repo-abc/up', { type: '2', link: '..' }),
    entry('repo-abc/up/outside.txt', { data: 'planted' }),
  ]);
  assert.deepEqual(result.skipped, [{ path: 'up', reason: 'link' }]);
  assert.equal(exitCode, 0);
  assert.deepEqual(tree, { up: 'folder', 'up/outside.txt': 'planted' });
});

const refused = {
  'a name with ..': ['unsafe-name', () => [entry('repo-abc/../../outside.txt', { data: 'planted' })], {}],
  'an absolute name': ['unsafe-name', () => [entry('/outside.txt', { data: 'planted' })], {}],
  'the absolute path of a real file': ['unsafe-name', (outside) => [entry('x', { type: 'L', data: `${outside}\0` }), entry('repo-abc/x', { data: 'planted' })], {}],
  'a duplicate name': ['duplicate', () => [entry('repo-abc/a', { data: 'first' }), entry('repo-abc/a', { data: 'second' })], { a: 'first' }],
  'an entry over the size cap': ['too-large', () => [entry('repo-abc/a', { size: FILE_CAPS.bytes + 1 })], {}],
};
for (const [name, [code, makeEntries, left]] of Object.entries(refused)) {
  test(`${name} is refused`, async () => {
    const { exitCode, result, tree } = await extract(makeEntries);
    assert.equal(result.code, code, JSON.stringify(result));
    assert.equal(exitCode, 1);
    assert.deepEqual(tree, left);
  });
}
