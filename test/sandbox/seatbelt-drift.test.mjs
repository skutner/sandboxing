// Notices when MXC changes. Our macOS profile starts from the text that MXC 1.3.0 generates,
// so another MXC has to be compared with it first. docs/SPEC.md, "Noticing an MXC change".

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { checkVersions, describe as describeEngine, installedVersions } from '../../src/engine/mxc.mjs';

const mac = { skip: process.platform !== 'darwin' && 'macOS only' };
const DEVELOPER = /(;; --- active developer directory .*\n\(allow file-read\* \(subpath ")[^"]+/;

function generated(network) {
  const request = {
    version: '1.0.0',
    containment: 'seatbelt',
    process: { commandLine: 'true', cwd: '/', timeout: 5000 },
    filesystem: {
      readwritePaths: ['/private/tmp/mxc-golden/box/work', '/private/tmp/mxc-golden/box/home'],
      readonlyPaths: ['/private/tmp/mxc-golden/tools'],
    },
    network: { egress: { default: network === 'on' ? 'allow' : 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: true, clipboard: 'none', injection: false },
    seatbelt: { extraMachLookups: ['dev.sandboxing.run.00000000-0000-4000-8000-000000000000'] },
  };
  const sdk = path.dirname(createRequire(import.meta.url).resolve('@microsoft/mxc-sdk/package.json'));
  const text = execFileSync(path.join(sdk, 'bin', 'arm64', 'mxc-exec-mac'), ['--debug', '--config-base64', Buffer.from(JSON.stringify(request)).toString('base64')], { encoding: 'utf8' });
  const [, after] = text.split('Seatbelt: --- begin generated profile ---\n');
  return after.split('Seatbelt: --- end generated profile ---')[0];
}

for (const network of ['off', 'on']) {
  test(`the installed MXC still generates the reviewed profile, network ${network}`, mac, () => {
    const golden = fs.readFileSync(new URL(`../fixtures/mxc-1.3.0-seatbelt-${network}.sb`, import.meta.url), 'utf8');
    const plain = (text) => {
      assert.match(text, DEVELOPER); // the only part that differs between computers
      return text.replace(DEVELOPER, '$1DEVELOPER');
    };
    assert.equal(plain(generated(network)), plain(golden));
  });
}

test('the library that the app loads has the reviewed version, and so does its package', mac, () => {
  assert.deepEqual(installedVersions(), { package: '1.3.0', library: '1.3.0' });
  assert.equal(describeEngine().version, '1.3.0');
  assert.equal(describeEngine().supported, true, describeEngine().reason);
});

test('another MXC version is refused on macOS', () => {
  const versions = (all, library = all) => ({ package: all, library });
  assert.doesNotThrow(() => checkVersions(versions('1.3.0'), 'darwin'));
  for (const other of ['1.3.1', '1.2.9', '1.3.0-beta', '']) assert.throws(() => checkVersions(versions(other), 'darwin'), { kind: 'unavailable' });
  assert.doesNotThrow(() => checkVersions(versions('1.3.1'), 'linux'));
  for (const os of ['darwin', 'linux', 'win32']) assert.throws(() => checkVersions(versions('1.3.0', '1.3.1'), os), { kind: 'unavailable' });
});

test('a variable that makes MXC load other files is refused', () => {
  for (const name of ['MXC_FFI_DIR', 'MXC_BIN_DIR']) {
    process.env[name] = '/tmp';
    try {
      assert.throws(installedVersions, { kind: 'unavailable' });
    } finally {
      delete process.env[name];
    }
  }
});
