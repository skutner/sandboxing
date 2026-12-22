// Copying a project in: what is copied, what is left out, and what is refused.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

// A stand-in home, set before anything asks for it, so that no test can reach the real one.
const HOME = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-home-')));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.on('exit', () => fs.rmSync(HOME, { recursive: true, force: true }));

const { copyIn, holdsPrivateKey, holdsYarnToken, isContainedLink, isHeldBackName, readBaseline } = await import('../../src/workspace/copy-in.mjs');
const { Unreadable, decodeName, placeBlob, storeFile } = await import('../../src/workspace/files.mjs');
const { createRunFolders, openStateRoot } = await import('../../src/workspace/state-root.mjs');

const posix = { skip: process.platform === 'win32' && 'needs POSIX files', timeout: 60000 };
const mac = { skip: process.platform !== 'darwin' && 'needs a macOS disk image', timeout: 180000 };
const sha = (data) => createHash('sha256').update(data).digest('hex');
const names = (list) => list.map((entry) => entry.path);

function tempFolder(t) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}

/** A project folder and an empty run. */
async function setUp(t, files = {}, base = tempFolder(t)) {
  const project = path.join(base, 'project');
  fs.mkdirSync(project);
  write(project, files);
  const { root } = await openStateRoot({ base });
  const { paths } = await createRunFolders(root, randomBytes(8).toString('hex'));
  return { base, project, paths, copy: (more) => copyIn({ source: { kind: 'folder', path: project }, paths, ...more }) };
}

/**
 * Replaces one file system call for a test, to make something happen at an exact moment.
 * Only used in groups that run one test after another.
 */
function patch(t, name, make) {
  const real = fs.promises[name];
  fs.promises[name] = make(real);
  syncBuiltinESMExports();
  t.after(() => { fs.promises[name] = real; syncBuiltinESMExports(); });
}

const everyBlob = (paths) => fs.readdirSync(paths.blobs).map((name) => ({ name, data: fs.readFileSync(path.join(paths.blobs, name)) }));

const hdiutil = (...args) => execFileSync('hdiutil', [...args, '-quiet'], { timeout: 60000 }); // can take many seconds
const attached = new Map();
process.on('exit', () => {
  // Only after a failure: nothing may stay attached when a test was cut off.
  for (const [mount, folder] of attached) {
    try { hdiutil('detach', mount, '-force'); } catch { /* it was not attached */ }
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

/** Attaches a small case-sensitive disk image. Call `detach` before the test ends. */
function caseSensitiveDisk(t, at) {
  const folder = tempFolder(t);
  const image = path.join(folder, 'disk.dmg');
  const mount = at ?? path.join(folder, 'mount');
  fs.mkdirSync(mount, { recursive: true });
  hdiutil('create', '-size', '40m', '-fs', 'Case-sensitive APFS', '-volname', 'sbx-test', image);
  attached.set(mount, folder);
  hdiutil('attach', image, '-nobrowse', '-mountpoint', mount);
  return { mount, detach: () => { hdiutil('detach', mount, '-force'); attached.delete(mount); } };
}

describe('copy-in', { concurrency: true }, () => {
  test('copies files, folders and the program bit, and keeps every original as a blob', posix, async (t) => {
    const { project, paths, copy } = await setUp(t, { 'a.txt': 'one', 'src/b.txt': 'one', 'src/empty': '', 'run.sh': '#!/bin/sh\n', 'ünï – 名.txt': 'x' });
    fs.mkdirSync(path.join(project, 'nothing/inside'), { recursive: true });
    fs.chmodSync(path.join(project, 'run.sh'), 0o4755);
    const { baseline, skipped, heldBack } = await copy();
    assert.deepEqual({ skipped, heldBack }, { skipped: [], heldBack: [] });
    assert.deepEqual(names(baseline.files), ['a.txt', 'run.sh', 'src/b.txt', 'src/empty', 'ünï – 名.txt']);
    assert.deepEqual(baseline.folders, ['nothing', 'nothing/inside', 'src']);
    for (const file of baseline.files) {
      const original = fs.readFileSync(path.join(project, file.path));
      assert.deepEqual(fs.readFileSync(path.join(paths.work, file.path)), original);
      assert.deepEqual(fs.readFileSync(path.join(paths.blobs, file.hash)), original);
      assert.equal(file.hash, sha(original));
      assert.equal(file.size, original.length);
    }
    assert.equal(fs.statSync(path.join(paths.work, 'run.sh')).mode & 0o7777, 0o700, 'setuid does not survive');
    assert.equal(fs.statSync(path.join(paths.work, 'a.txt')).mode & 0o7777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.baseline)), baseline);
    // Changing the copy changes neither the original nor the blob.
    fs.appendFileSync(path.join(paths.work, 'a.txt'), ' changed');
    assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'one');
    assert.equal(fs.readFileSync(path.join(paths.blobs, sha('one')), 'utf8'), 'one');
  });

  test('hard links become separate files', posix, async (t) => {
    const { base, project, paths, copy } = await setUp(t, { 'a.txt': 'shared' });
    write(base, { 'outside.txt': 'outside' });
    fs.linkSync(path.join(project, 'a.txt'), path.join(project, 'b.txt'));
    fs.linkSync(path.join(base, 'outside.txt'), path.join(project, 'c.txt'));
    await copy();
    fs.writeFileSync(path.join(paths.work, 'c.txt'), 'broken');
    fs.writeFileSync(path.join(paths.work, 'a.txt'), 'broken');
    assert.equal(fs.readFileSync(path.join(paths.work, 'b.txt'), 'utf8'), 'shared');
    assert.equal(fs.readFileSync(path.join(base, 'outside.txt'), 'utf8'), 'outside');
    for (const name of ['a.txt', 'b.txt', 'c.txt']) assert.equal(fs.lstatSync(path.join(paths.work, name)).nlink, 1);
  });

  test('recreates only links that cannot lead out, also through a second link', posix, async (t) => {
    const { base, project, paths, copy } = await setUp(t, { 'src/deep/f.txt': 'x', 'top.txt': 'x' });
    write(base, { 'secret.txt': 'SECRET' });
    const links = {
      'ok-file': 'top.txt', 'ok-folder': 'src/deep', 'src/deep/ok-up': '../../top.txt', 'src/ok-dot': './deep/./f.txt',
      'bad-up': '../secret.txt', 'bad-absolute': path.join(base, 'secret.txt'), 'src/bad-up2': '../../secret.txt',
      // Looks contained by counting, but `ok-folder` leads two levels down, or up, when followed.
      'bad-chain': 'ok-folder/../../../secret.txt', 'src/bad-middle': 'deep/../../../secret.txt', 'bad-home': '/etc/passwd',
    };
    for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(project, name));
    const { baseline, skipped } = await copy();
    assert.deepEqual(names(baseline.links), Object.keys(links).filter((name) => name.includes('ok-')).sort());
    assert.deepEqual(names(skipped), Object.keys(links).filter((name) => name.includes('bad-')).sort());
    for (const name of names(skipped)) assert.equal(fs.lstatSync(path.join(paths.work, name), { throwIfNoEntry: false }), undefined);
    for (const { path: name } of baseline.links) {
      assert.ok(fs.realpathSync(path.join(paths.work, name)).startsWith(`${paths.work}${path.sep}`), name);
    }
    assert.ok(!everyBlob(paths).some(({ data }) => data.includes('SECRET')));
  });

  test('judges link targets by their text', () => {
    for (const [link, target, ok] of [
      ['l', 'x', true], ['l', '..', false], ['a/l', '..', true], ['a/l', '../..', false], ['a/b/l', '../../x', true],
      ['a/b/l', 'x/../y', false], ['a/b/l', '../x/../y', false], ['l', '', false], ['l', '/x', false], ['a/l', './../x', true], ['a/l', '..//../x', false],
    ]) assert.equal(isContainedLink(link, target), ok, `${link} -> ${target}`);
  });

  test('lists pipes and sockets, and never waits on them', { ...posix, timeout: 15000 }, async (t) => {
    const { project, copy } = await setUp(t, { 'a.txt': 'x' });
    execFileSync('mkfifo', [path.join(project, 'pipe')]);
    const server = net.createServer().listen(path.join(project, 'sock'));
    t.after(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const { baseline, skipped } = await copy();
    assert.deepEqual(names(baseline.files), ['a.txt']);
    assert.deepEqual(names(skipped), ['pipe', 'sock']);
    for (const { reason } of skipped) assert.match(reason, /pipe, a socket or a device/);
  });

  test('refuses a file that is swapped between looking and opening', { ...posix, timeout: 15000 }, async (t) => {
    const { base, project, paths } = await setUp(t, { 'dir/a': 'x', 'dir/b': 'x', 'dir/c': 'x', 'dir/d': 'x' });
    write(base, { 'away/d': 'SECRET', secret: 'SECRET' });
    const budget = { entries: 0, bytes: 0, caps: { bytes: 1000 } };
    const swapped = async (name, swap) => {
      const full = path.join(project, 'dir', name);
      const stat = fs.lstatSync(full, { bigint: true });
      swap(full);
      await assert.rejects(storeFile({ full, stat, paths, budget }), Unreadable, name);
    };
    await swapped('a', (full) => { fs.unlinkSync(full); fs.symlinkSync(path.join(base, 'secret'), full); });
    await swapped('b', (full) => { fs.unlinkSync(full); execFileSync('mkfifo', [full]); });
    await swapped('c', (full) => { fs.renameSync(path.join(base, 'secret'), full); });
    await swapped('d', () => { fs.renameSync(path.join(project, 'dir'), path.join(project, 'old')); fs.symlinkSync(path.join(base, 'away'), path.join(project, 'dir')); });
    assert.deepEqual(everyBlob(paths), []);
  });

  test('a folder link in the middle of a path is refused even when the file is the same one', mac, async (t) => {
    const { project, paths } = await setUp(t, { 'dir/a': 'x' });
    fs.symlinkSync('dir', path.join(project, 'link'));
    const stat = fs.lstatSync(path.join(project, 'dir/a'), { bigint: true });
    const budget = { entries: 0, bytes: 0, caps: { bytes: 1000 } };
    await assert.rejects(storeFile({ full: path.join(project, 'link/a'), stat, paths, budget }), /ELOOP/);
  });

  test('holds back Git data and secrets, and stores none of their contents', posix, async (t) => {
    const secrets = {
      '.git/config': 'S3CRET', 'lib/.git': 'gitdir: S3CRET', 'other/.GIT/HEAD': 'S3CRET', '.env': 'S3CRET', 'a/.env.local': 'S3CRET', 'b/.ENV': 'S3CRET',
      'prod.env': 'S3CRET', 'infra/x.tfstate': 'S3CRET', '.yarnrc.yml': 'npmAuthToken: S3CRET', 'cloud.json': '{"private_key":"-----BEGIN PRIVATE KEY-----\\nS3CRET\\n"}',
      '.envrc': 'S3CRET', '.npmrc': 'S3CRET', '.pypirc': 'S3CRET', '.netrc': 'S3CRET', 'id_rsa': 'S3CRET', 'c/id_ed25519': 'S3CRET', 'tls/server.pem': 'S3CRET',
      'tls/server.KEY': 'S3CRET', 'deploy': '-----BEGIN OPENSSH PRIVATE KEY-----\nS3CRET\n',
    };
    const kept = { '.env.example': 'A=', 'a/.env.local.sample': 'A=', '.gitignore': 'x', 'id_rsa.pub': 'public', 'keys.md': 'text about -----BEGIN PRIVATE KEY-----', '.environment/x': 'S' };
    const { paths, copy } = await setUp(t, { ...secrets, ...kept });
    const { baseline, heldBack } = await copy();
    assert.deepEqual(heldBack, ['.env', '.environment', '.envrc', '.git', '.netrc', '.npmrc', '.pypirc', '.yarnrc.yml', 'a/.env.local', 'b/.ENV', 'c/id_ed25519', 'cloud.json', 'deploy', 'id_rsa', 'infra/x.tfstate', 'lib/.git', 'other/.GIT', 'prod.env', 'tls/server.KEY', 'tls/server.pem']);
    assert.deepEqual(names(baseline.files), ['.env.example', '.gitignore', 'a/.env.local.sample', 'id_rsa.pub', 'keys.md']);
    for (const { data } of everyBlob(paths)) assert.ok(!data.includes('S3CRET'));
    for (const name of heldBack) assert.ok(!fs.existsSync(path.join(paths.work, name)), name);
  });

  test('folds names before deciding what to hold back', () => {
    for (const name of ['.git', '.GIT', '.gi\u200Ct', '.git.', '.git ', '.Env', '.ENV.production', 'ID_RSA', 'x.Pem',
      'prod.env', 'app.production.env', 'terraform.tfstate', 'x.tfstate.backup', '.terraform.tfstate.lock.info', '.npmrc.bak', '.env.old', 'server.pem.bak', 'tls.key~',
      'id_rsa.bak', 'id_rsa.old', 'id_rsa~', 'id_rsa copy', 'id_rsa copy 2', 'id_rsa_work', 'id_ed25519-2024', 'id_ecdsa_sk', 'id_rsa.backup.2',
      '.dev.vars', '.dev.vars.production', '.pgpass', '.htpasswd', 'credentials.json', 'kubeconfig', 'secrets.yml', 'secrets.YAML', 'secrets.toml', 'terraform.tfvars', 'prod.auto.tfvars.json', 'credentials.json.bak']) assert.ok(isHeldBackName(name), JSON.stringify(name));
    for (const name of ['.gitignore', '.github', 'git', 'environment', '.env.example', '.ENV.Sample', 'id_rsa.pub', 'monkey',
      'example.env', 'app.example.env', 'environment.md', 'id_rsa.md', 'id_rsa_test.go', 'id_rsafoo', 'id_rsa_work.pub', 'tfstate.go', 'README.bak', '.yarnrc.yml', 'secrets.example.yml', 'example.tfvars', '.dev.vars.example', 'secrets.js', 'credentials.js', 'secrets.md']) assert.ok(!isHeldBackName(name), JSON.stringify(name));
  });

  test('finds a private key inside JSON, but not a text that mentions one', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg==\n-----END PRIVATE KEY-----\n';
    const json = (value) => Buffer.from(JSON.stringify(value, null, 2));
    for (const start of [
      json({ type: 'service_account', private_key: pem }), json({ key: pem.replaceAll('PRIVATE', 'RSA PRIVATE').replaceAll('\n', '\r\n') }), json([pem]), json({ private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' }),
      json({ key: '-----BEGIN EC PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n' }), Buffer.concat([Buffer.from('\uFEFF'), json({ pem })]), Buffer.from(`\uFEFF${pem}`),
      Buffer.from(JSON.stringify({ private_key: pem })), json({ key: '-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBF' }),
    ]) assert.ok(holdsPrivateKey(start), start.toString());
    for (const text of [
      `# Keys\nA key starts with -----BEGIN PRIVATE KEY-----`, `const PEM = "${pem.replaceAll('\n', '\\n')}";`, '{ "help": "It starts with -----BEGIN PRIVATE KEY-----" }',
      '{ "header": "-----BEGIN PRIVATE KEY-----" }', '{ "example": "-----BEGIN PRIVATE KEY-----\\n...\\n-----END PRIVATE KEY-----" }', '{ "example": "-----BEGIN PRIVATE KEY-----\\nYOUR_KEY_HERE\\n" }',
      '{ "key": "-----BEGIN PUBLIC KEY-----\\nMIIEvQIBADANBg==" }',
    ]) assert.ok(!holdsPrivateKey(Buffer.from(text)), text);
  });

  test('holds back Yarn settings only when they contain a password', () => {
    const holds = (text, name = '.yarnrc.yml') => holdsYarnToken(name, Buffer.from(text));
    for (const text of ['npmAuthToken: "npm_abc"', 'npmScopes:\n  me:\n    npmAuthToken: abc', "npmAuthIdent: 'user:pass'", '"npmAuthToken": x']) assert.ok(holds(text), text);
    for (const text of ['nodeLinker: node-modules', 'npmAuthToken: "${NPM_TOKEN}"', 'npmAuthToken: ${NPM_TOKEN:-none}', '# npmAuthToken: abc', 'npmAuthToken:', 'npmAlwaysAuth: true']) assert.ok(!holds(text), text);
    assert.ok(!holds('npmAuthToken: abc', 'notes.yml'));
  });

  test('a stored copy that was cut short by a power failure is replaced', posix, async (t) => {
    const { paths, copy } = await setUp(t, { a: 'the whole text' });
    const blob = path.join(paths.blobs, sha('the whole text'));
    fs.writeFileSync(blob, 'the who');
    await copy();
    assert.equal(fs.readFileSync(blob, 'utf8'), 'the whole text');
    assert.equal(fs.readFileSync(path.join(paths.work, 'a'), 'utf8'), 'the whole text');
  });

  test('stops before the disk is full, and at a limit in bytes', posix, async (t) => {
    const { copy } = await setUp(t, { a: '12345' });
    await assert.rejects(copy({ minFreeMb: Number.MAX_SAFE_INTEGER }), { code: 'low-space', message: /free disk space/ });
    const { paths } = await setUp(t);
    write(paths.work, { a: '12345', b: '12345' });
    await assert.rejects(readBaseline({ paths, minFreeMb: Number.MAX_SAFE_INTEGER }), { code: 'low-space', message: /free disk space/ });
    await assert.rejects(readBaseline({ paths, maxBytes: 9 }), { code: 'too-large' });
    assert.equal((await readBaseline({ paths, maxBytes: 10 })).baseline.files.length, 2);
  });

  test('stops at each cap, and accepts a project exactly at the cap', posix, async (t) => {
    const caps = { entries: 4, bytes: 10, depth: 2 };
    const files = { 'd/a': '12345', 'd/b': '12345', c: '' };
    await (await setUp(t, files)).copy({ caps });
    for (const more of [{ e: '' }, { c: '1' }, {}]) {
      const { project, copy } = await setUp(t, { ...files, ...more });
      if (Object.keys(more).length === 0) { fs.rmSync(path.join(project, 'd/a')); fs.mkdirSync(path.join(project, 'd/a')); fs.rmSync(path.join(project, 'c')); write(project, { 'd/a/x': '' }); }
      await assert.rejects(copy({ caps }), { code: 'too-large' });
    }
  });

  test('accepts 200 levels and refuses 201', posix, async (t) => {
    const chain = (levels) => `${'d/'.repeat(levels - 1)}f`;
    const { baseline } = await (await setUp(t, { [chain(200)]: 'x' })).copy();
    assert.equal(baseline.files.length, 1);
    await assert.rejects((await setUp(t, { [chain(201)]: 'x' })).copy(), { code: 'too-large' });
  });

  test('a file that cannot be read is listed and is not part of the baseline', { ...posix, skip: posix.skip || (process.getuid?.() === 0 && 'root can read everything') }, async (t) => {
    const { project, copy } = await setUp(t, { 'locked.txt': 'x', 'folder/inside.txt': 'x', 'ok.txt': 'x' });
    fs.chmodSync(path.join(project, 'locked.txt'), 0);
    fs.chmodSync(path.join(project, 'folder'), 0);
    const result = await copy().finally(() => fs.chmodSync(path.join(project, 'folder'), 0o700));
    assert.deepEqual(names(result.baseline.files), ['ok.txt']);
    assert.deepEqual(names(result.skipped), ['folder', 'locked.txt']);
  });

  test('refuses disks, home, folders above home, and anything overlapping the state root', posix, async (t) => {
    const { base, project, paths } = await setUp(t);
    const refuse = (folder) => assert.rejects(copyIn({ source: { kind: 'folder', path: folder }, paths }), { code: 'bad-request', field: 'source' }, folder);
    fs.symlinkSync(HOME, path.join(base, 'home-link'));
    write(base, { file: '' });
    for (const folder of ['/', HOME, path.dirname(HOME), path.join(base, 'home-link'), base, paths.root, paths.work, path.join(base, 'missing'), path.join(base, 'file'), 'project', '', 7]) await refuse(folder);
    if (process.platform === 'darwin') await refuse(HOME.toUpperCase());
    await assert.rejects(copyIn({ source: { kind: 'github', url: 'https://github.com/a/b' }, paths }), { code: 'bad-request' });
    await assert.rejects(copyIn({ source: null, paths }), { code: 'bad-request' });
    assert.deepEqual(fs.readdirSync(paths.work), []);
    await copyIn({ source: { kind: 'folder', path: project }, paths });
  });

  test('a name that is not valid Unicode is noticed', () => {
    assert.equal(decodeName(Buffer.from('ok \uFFFD ü')), 'ok \uFFFD ü');
    assert.equal(decodeName(Buffer.from([0x61, 0xff])), null);
  });

  test('stops when asked', posix, async (t) => {
    const { copy } = await setUp(t, { a: 'x' });
    await assert.rejects(copy({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  });

  test('a GitHub baseline stores every file, also risky and secret-looking ones', posix, async (t) => {
    const { paths } = await setUp(t);
    write(paths.work, { '.env': 'public anyway', 'src/a.js': 'x', '.git/config': 'planted' });
    fs.symlinkSync('/etc/passwd', path.join(paths.work, 'link'));
    execFileSync('mkfifo', [path.join(paths.work, 'pipe')]);
    const { baseline, skipped } = await readBaseline({ paths });
    assert.deepEqual(names(baseline.files), ['.env', '.git/config', 'src/a.js']);
    assert.deepEqual(baseline.links, [{ path: 'link', target: '/etc/passwd' }]);
    assert.deepEqual(names(skipped), ['pipe']);
    for (const { hash } of baseline.files) assert.equal(sha(fs.readFileSync(path.join(paths.blobs, hash))), hash);
    assert.deepEqual(Object.keys(baseline.files[0]), ['path', 'hash', 'size', 'executable']);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.baseline)), baseline);
  });
});

// One after another, because macOS gets very slow when several disk images are used at once.
describe('copy-in, on other disks', () => {
  test('names that differ only by case are refused when the copy cannot hold both', mac, async (t) => {
    const { mount, detach } = caseSensitiveDisk(t);
    try {
      for (const [one, two] of [['src/Read.me', 'src/READ.ME'], ['Lib/a', 'lib/b'], ['straße', 'STRASSE']]) {
        const { paths } = await setUp(t);
        const project = fs.mkdtempSync(path.join(mount, 'p-'));
        write(project, { [one]: '1', [two]: '2' });
        const clashing = (name) => (name.includes('/') && one[0] !== two[0] ? name.split('/')[0] : name);
        await assert.rejects(copyIn({ source: { kind: 'folder', path: project }, paths }), (error) => {
          assert.equal(error.code, 'bad-request');
          assert.ok(error.message.includes(`"${clashing(one)}"`) && error.message.includes(`"${clashing(two)}"`), error.message);
          return true;
        });
      }
    } finally {
      detach();
    }
  });

  test('names that differ only by case are both copied when the disk can hold both', posix, async (t) => {
    const disk = process.platform === 'darwin' ? caseSensitiveDisk(t) : null;
    try {
      const { paths, copy } = await setUp(t, { 'src/Read.me': '1', 'src/READ.ME': '2' }, disk?.mount);
      assert.deepEqual(names((await copy({ minFreeMb: 0 })).baseline.files), ['src/READ.ME', 'src/Read.me']);
      assert.equal(fs.readFileSync(path.join(paths.work, 'src/READ.ME'), 'utf8'), '2');
    } finally {
      disk?.detach();
    }
  });

  test('does not cross to another disk', mac, async (t) => {
    const { project, copy } = await setUp(t, { 'a.txt': 'x' });
    const { detach, mount } = caseSensitiveDisk(t, path.join(project, 'mounted'));
    try {
      write(mount, { 'other.txt': 'x' });
      const { baseline, skipped } = await copy();
      assert.deepEqual(names(baseline.files), ['a.txt']);
      assert.deepEqual(names(skipped), ['mounted']);
      await assert.rejects(copyIn({ source: { kind: 'folder', path: mount }, paths: (await setUp(t)).paths }), /whole disk/);
    } finally {
      detach();
    }
  });
});

describe('copy-in, when something changes in between', () => {
  test('a folder that is swapped for a link while it is listed is not read', posix, async (t) => {
    const { base, project, copy } = await setUp(t, { 'dir/a': 'x', b: 'x' });
    write(base, { 'private/PRIVATE-NAME': 'SECRET' });
    let swapped = false;
    patch(t, 'opendir', (real) => (folder, ...rest) => {
      if (String(folder) === path.join(project, 'dir') && !swapped) {
        swapped = true;
        fs.renameSync(path.join(project, 'dir'), path.join(base, 'moved'));
        fs.symlinkSync(path.join(base, 'private'), path.join(project, 'dir'));
      }
      return real(folder, ...rest);
    });
    const { baseline, skipped } = await copy();
    assert.ok(swapped);
    assert.deepEqual(names(baseline.files), ['b']);
    assert.deepEqual(names(skipped), ['dir']); // and not the names of the files behind the link
  });
});

test('files with the same content are stored once, however many arrive together', async (t) => {
  const { paths, copy } = await setUp(t, Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`f${i}`, i % 2 ? '' : 'same'])));
  const { baseline } = await copy();
  assert.equal(baseline.files.length, 400);
  assert.deepEqual(names(everyBlob(paths).map(({ name }) => ({ path: name }))).sort(), [sha(''), sha('same')].sort(), 'and nothing partial is left');
  assert.equal(fs.readFileSync(path.join(paths.work, 'f398'), 'utf8'), 'same');
});

test('content that another file stored at the same moment is used, and other errors are not hidden', async (t) => {
  const folder = tempFolder(t);
  const blob = path.join(folder, 'blob');
  const partial = (name) => { const file = path.join(folder, name); fs.writeFileSync(file, 'same'); return file; };
  // As Windows does it: while one rename works on a name, and once the name is taken, others are refused.
  let working = false;
  let refused = 0;
  const rename = async (from, to) => {
    if (working || fs.existsSync(to)) { refused += 1; throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }
    working = true;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    fs.renameSync(from, to);
    working = false;
  };
  await Promise.all(['a', 'b', 'c'].map((name) => placeBlob(partial(name), blob, 4, { rename, patient: true })));
  assert.equal(refused, 2);
  assert.deepEqual(fs.readdirSync(folder), ['blob']);

  const failing = (code) => ({ rename: async () => { throw Object.assign(new Error(code), { code }); } });
  await assert.rejects(placeBlob(partial('d'), path.join(folder, 'other'), 4, { ...failing('ENOSPC'), patient: true }), { code: 'ENOSPC' });
  await assert.rejects(placeBlob(partial('e'), path.join(folder, 'other'), 4, { ...failing('EPERM'), patient: false }), { code: 'EPERM' });
});
