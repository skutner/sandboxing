// What nearly every project needs has to work in the sandbox of each system. More macOS tools
// are in macos-tools.test.mjs.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { computerFacts } from '../../src/engine/policy.mjs';
import { inSandbox, makePlace } from '../fixtures/sandbox.mjs';

const windows = process.platform === 'win32';
const node = `"${computerFacts().node}"`;

describe('ordinary tools', { concurrency: true, timeout: 90000 }, () => {
  let place;
  before(() => { place = makePlace('tools'); });
  after(() => place.remove());

  /** Runs a command in a project with these files. */
  async function works(files, command, expected) {
    const paths = place.makeRun();
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(paths.work, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const { stdout, stderr, exitCode } = await inSandbox(place, command, { paths });
    assert.match(stdout, expected, stderr);
    assert.equal(exitCode, 0, stderr);
    return paths;
  }

  test('a program can write temporary files', () => works({
    'temp.cjs': `const fs = require('fs'), os = require('os'), path = require('path');
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'x-')); fs.writeFileSync(path.join(folder, 'f'), 'temporary');
      console.log(fs.readFileSync(path.join(folder, 'f'), 'utf8'), fs.realpathSync(folder).startsWith(fs.realpathSync(path.resolve('..'))));`,
  }, `${node} temp.cjs`, /^temporary true$/));

  test('a shell command can write temporary files, and its exit code arrives', async () => {
    await works({}, windows ? 'echo written> "%TEMP%\\f" && type "%TEMP%\\f"' : 'echo written > "$TMPDIR/f" && cat "$TMPDIR/f"', /^written$/);
    assert.equal((await inSandbox(place, 'exit 7')).exitCode, 7);
    assert.equal((await inSandbox(place, `${node} -e "process.exit(5)"`)).exitCode, 5);
  });

  test('Windows: the added start of the command does not change what the command means', { skip: !windows && 'Windows only' }, async () => {
    const said = async (command) => {
      const { stdout, exitCode } = await inSandbox(place, command);
      return [stdout.replaceAll('\r', '').trim().split('\n').map((line) => line.trim()), exitCode];
    };
    assert.deepEqual(await said('echo one& echo two'), [['one', 'two'], 0]);
    assert.deepEqual(await said('echo 100% (sure)'), [['100% (sure)'], 0]);
    assert.deepEqual(await said('(echo a& echo b) & echo "c & d"'), [['a', 'b', '"c & d"'], 0]);
    assert.deepEqual(await said('if 1==2 (echo wrong) else (echo right)'), [['right'], 0]);
    assert.deepEqual(await said('echo first&& exit 3'), [['first'], 3]);
    assert.equal((await inSandbox(place, `${node} -e "process.exit(4)" || exit 6`)).exitCode, 6);
  });

  test('npm runs a script', { skip: !computerFacts().npm && 'npm is not installed' }, () => works({
    'package.json': JSON.stringify({ name: 'p', version: '1.0.0', scripts: { hello: 'node hello.js' } }), 'hello.js': "console.log('hello from npm');",
  }, 'npm run -s hello', /^hello from npm$/));

  test('npm installs a package with an install script, without the network', { skip: !computerFacts().npm && 'npm is not installed' }, async () => {
    const paths = await works({
      'package.json': JSON.stringify({ name: 'p', version: '1.0.0' }),
      'lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', main: 'index.js', scripts: { postinstall: 'node made.js' } }),
      'lib/index.js': "module.exports = 'installed';", 'lib/made.js': "require('fs').writeFileSync('made.txt', 'x');",
    }, `npm install --offline --no-audit --no-fund --install-links ./lib && ${node} -p "require('lib')"`, /installed$/);
    assert.ok(fs.existsSync(path.join(paths.work, 'node_modules/lib/index.js')));
  });
});
