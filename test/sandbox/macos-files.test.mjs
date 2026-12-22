// What the macOS profile hides and protects. Every attempt also runs without a sandbox, where
// it must work: an attempt that never works proves nothing.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { inSandbox, mac, makePlace, outside } from '../fixtures/sandbox.mjs';

const PROGRAMS = `
import koffi from './koffi/index.js';
const lib = koffi.load('/usr/lib/libSystem.B.dylib');
const sysctl = lib.func('int sysctl(void *name, uint32_t parts, _Out_ void *out, _Inout_ void *size, void *value, size_t length)');
const listPids = lib.func('int proc_listallpids(_Out_ void *buffer, int size)');
const nameOf = lib.func('int proc_name(int pid, _Out_ void *buffer, uint32_t size)');
const out = Buffer.alloc(8 << 20);
const ask = (...parts) => {
  const name = Buffer.alloc(4 * parts.length); parts.forEach((part, i) => name.writeInt32LE(part, i * 4));
  // macOS refuses a question about arguments when the buffer is larger than they can be.
  const size = Buffer.alloc(8); size.writeBigUInt64LE(parts[1] === 49 ? 1048576n : BigInt(out.length));
  return sysctl(name, parts.length, out, size, null, 0) === 0 ? Number(size.readBigUInt64LE()) : 0;
};
const other = Number(process.argv[2]);
console.log(JSON.stringify({
  works: ask(1, 2) > 0, // one value that is allowed, which proves that asking works
  everyProgram: ask(1, 14, 0, 0) > 0,
  myPrograms: ask(1, 14, 5, process.getuid()) > 0,
  oneProgram: ask(1, 14, 1, other) > 0,
  itsArguments: ask(1, 49, other) > 0,
  libraryList: listPids(out, out.length) > 0,
  libraryName: nameOf(other, out, 256) > 0,
}));`;

const EVENTS = `
#include <CoreServices/CoreServices.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
static const char *wanted; static int seen;
static void event(ConstFSEventStreamRef stream, void *info, size_t count, void *paths, const FSEventStreamEventFlags flags[], const FSEventStreamEventId ids[]) {
  for (size_t i = 0; i < count; i++) if (strstr(((char **)paths)[i], wanted)) seen = 1;
}
int main(int argc, char **argv) {
  wanted = argv[2];
  CFStringRef path = CFStringCreateWithCString(NULL, argv[1], kCFStringEncodingUTF8);
  CFArrayRef paths = CFArrayCreate(NULL, (const void **)&path, 1, &kCFTypeArrayCallBacks);
  FSEventStreamRef stream = FSEventStreamCreate(NULL, event, NULL, paths, strtoull(argv[3], NULL, 10), 0.1, kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer);
  FSEventStreamSetDispatchQueue(stream, dispatch_get_main_queue());
  if (!FSEventStreamStart(stream)) { puts("refused"); return 0; }
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ puts(seen ? "saw the name" : "saw nothing"); exit(0); });
  dispatch_main();
}`;
const LATEST = '#include <CoreServices/CoreServices.h>\n#include <stdio.h>\nint main() { printf("%llu", (unsigned long long)FSEventsGetCurrentEventId()); }';

describe('the macOS profile', { ...mac, concurrency: true }, () => {
  let place;
  before(() => {
    place = makePlace('files');
    const modules = path.join(path.dirname(fileURLToPath(import.meta.resolve('koffi'))), '..');
    for (const name of ['koffi', '@koromix']) fs.cpSync(path.join(modules, name), path.join(place.shared, name), { recursive: true });
    fs.writeFileSync(path.join(place.shared, 'programs.mjs'), PROGRAMS);
  });
  after(() => place.remove());

  test('running programs cannot be listed or named', async () => {
    const command = `"${process.execPath}" "${place.shared}/programs.mjs" ${process.pid}`;
    const all = { works: true, everyProgram: true, myPrograms: true, oneProgram: true, itsArguments: true, libraryList: true, libraryName: true };
    const none = Object.fromEntries(Object.keys(all).map((name) => [name, name === 'works']));
    assert.deepEqual(JSON.parse((await outside(place, command)).stdout), all);
    const inside = await inSandbox(place, command, { readable: [place.shared] });
    assert.deepEqual(JSON.parse(inside.stdout || '{}'), none, inside.stderr);
  });

  const attempts = {
    'a hard link to a hidden file': { target: 'hidden', command: (file) => `ln "${file}" a && cat a`, works: 'original' },
    'a hard link to a read-only file, to change it': { target: 'shared', command: (file) => `ln "${file}" b && echo changed >> b && cat b`, works: 'original\nchanged' },
    'a clone of a hidden file': { target: 'hidden', command: (file) => `/bin/cp -c "${file}" c && cat c`, works: 'original' },
    'moving a read-only file into the workspace': { target: 'shared', command: (file) => `mv "${file}" d && cat d`, works: 'original' },
    'reading a hidden file through a link': { target: 'hidden', command: (file) => `ln -s "${file}" e && cat e`, works: 'original' },
    'reading a hidden file directly': { target: 'hidden', command: (file) => `cat "${file}"`, works: 'original' },
    'changing a read-only file through a link': { target: 'shared', command: (file) => `ln -s "${file}" f && echo changed >> f && cat f`, works: 'original\nchanged' },
    'deleting a read-only file': { target: 'shared', command: (file) => `/bin/rm -f "${file}" && echo deleted`, works: 'deleted' },
    'listing a hidden folder': { target: 'hidden', command: (file) => `ls "$(dirname "${file}")" | grep -c file`, works: '1' },
  };
  for (const [name, { target, command, works }] of Object.entries(attempts)) {
    test(`${name} is refused`, async () => {
      const fresh = () => {
        const file = path.join(place[target], randomUUID(), 'file');
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, 'original\n');
        return file;
      };
      assert.equal((await outside(place, command(fresh()))).stdout, works, 'the attempt works without a sandbox');

      const file = fresh();
      const { ino, nlink } = fs.statSync(file);
      const inside = await inSandbox(place, `${command(file)}; echo end`, { readable: [place.shared] });
      assert.doesNotMatch(inside.stdout, /original|changed|deleted|^1/, inside.stderr);
      assert.match(inside.stdout, /end$/);
      assert.match(inside.stderr, /not permitted/i);
      assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');
      assert.deepEqual([fs.statSync(file).ino, fs.statSync(file).nlink], [ino, nlink]);
    });
  }

  test('names of files changed elsewhere are not reported, neither live nor from the past', async () => {
    const [watcher, latest] = [['events', EVENTS], ['latest', LATEST]].map(([name, source]) => {
      const file = path.join(place.shared, name);
      fs.writeFileSync(`${file}.c`, source);
      execFileSync('/usr/bin/cc', ['-o', file, `${file}.c`, '-framework', 'CoreServices']);
      return file;
    });
    const secret = `secret-${randomUUID()}`;
    const since = execFileSync(latest, { encoding: 'utf8' });
    fs.writeFileSync(path.join(place.hidden, secret), '');
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    // From `since` on, so this asks for a past event and for new ones.
    const command = `"${watcher}" / ${secret} ${since}`;
    assert.equal((await outside(place, command)).stdout, 'saw the name');
    assert.equal((await inSandbox(place, command, { readable: [place.shared] })).stdout, 'refused');
  });

  // The app finds every process of a run by a rule in its profile. A process that could leave
  // or replace its profile could not be found and stopped any more.
  test('a program cannot replace its sandbox, use root programs or start anything outside', async () => {
    const mark = path.join(place.hidden, randomUUID());
    const label = `dev.sandboxing.test.${randomUUID()}`;
    const inside = await inSandbox(place, `
      sandbox-exec -p '(version 1)(allow default)(deny mach-lookup)' /bin/echo REPLACED
      /bin/ps -ax && echo ROOT-PROGRAM
      /usr/bin/sudo -n true && echo ROOT-PROGRAM
      echo 'touch "${mark}"' | /usr/bin/at now && echo OUTSIDE
      launchctl submit -l ${label} -- /usr/bin/touch "${mark}" && echo OUTSIDE
      open -a TextEdit && echo OUTSIDE
      echo end`);
    assert.equal(inside.stdout, 'end', inside.stderr);
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    assert.equal(fs.existsSync(mark), false);
  });

  for (const name of ['a(b);c', 'a # d', 'é composed', 'é decomposed', '日本', "it's"]) {
    test(`a folder named ${JSON.stringify(name)} works as a read-only folder`, async () => {
      const folder = path.join(place.root, name);
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'file'), 'granted');
      const real = fs.realpathSync.native(folder);
      const { stdout, stderr } = await inSandbox(place, `cat "${real}/file"; echo x > "${real}/new" || echo; ls "${place.hidden}"`, { readable: [real] });
      assert.equal(stdout, 'granted', stderr);
      assert.deepEqual(fs.readdirSync(folder), ['file']);
    });
  }

  test('a folder whose name could change the rules is refused', async () => {
    const folder = path.join(place.root, 'x")(allow default)("');
    fs.mkdirSync(folder);
    await assert.rejects(inSandbox(place, 'true', { readable: [folder] }), { kind: 'refused', message: /cannot handle safely/ });
  });

  test('a folder that became a link is refused', async () => {
    const paths = place.makeRun();
    fs.rmdirSync(paths.work);
    fs.symlinkSync(place.hidden, paths.work);
    await assert.rejects(inSandbox(place, 'ls', { paths }), { kind: 'refused', message: /moved or replaced/ });
  });
});
