// Ordinary development tools have to keep working under the macOS profile. A tool that is
// not installed fails its test, so that a release is never checked with fewer tools.
//
// SANDBOXING_TEST_NODE can name the `node` of a version manager in an unusual place.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { computerFacts } from '../../src/engine/policy.mjs';
import { inSandbox, mac, makePlace } from '../fixtures/sandbox.mjs';

/** The computer as it would be with another Node. */
function withNode(node) {
  assert.ok(node && fs.existsSync(node), 'this Node is not installed on this computer');
  const real = fs.realpathSync.native(node);
  const npm = path.join(path.dirname(node), 'npm');
  assert.ok(fs.existsSync(npm), 'npm is installed with it');
  return { ...computerFacts(), node: real, npm: fs.realpathSync.native(npm) };
}

function versionManagerNode() {
  if (process.env.SANDBOXING_TEST_NODE) return process.env.SANDBOXING_TEST_NODE;
  const places = ['.nvm/versions/node/*/bin/node', '.local/share/fnm/node-versions/*/installation/bin/node', 'Library/Application Support/fnm/node-versions/*/installation/bin/node',
    '.volta/tools/image/node/*/bin/node', '.asdf/installs/nodejs/*/bin/node', '.local/share/mise/installs/node/*/bin/node'];
  return places.flatMap((pattern) => fs.globSync(path.join(os.homedir(), pattern))).at(-1);
}

describe('tools under the macOS profile', { ...mac, concurrency: true }, () => {
  let place;
  before(() => { place = makePlace('tools'); });
  after(() => place.remove());

  const works = async (command, expected, options) => {
    const { stdout, stderr, exitCode } = await inSandbox(place, command, options);
    assert.match(stdout, expected, stderr);
    assert.equal(exitCode, 0, stderr);
  };

  test('Node: child processes, worker threads and facts about the computer', () => works(`node -e "
    const { spawnSync } = require('child_process'), os = require('os'), { Worker } = require('worker_threads');
    const child = String(spawnSync('/bin/echo', ['child']).stdout).trim();
    new Worker('require(\\'worker_threads\\').parentPort.postMessage(\\'worker\\')', { eval: true }).on('message', (worker) => {
      console.log(child, worker, os.uptime() > 0, os.cpus().length > 0, os.totalmem() > 0, os.freemem() > 0, os.loadavg().length, process.memoryUsage().rss > 0);
    });"`, /^child worker true true true true 3 true$/));

  const INSTALL = `mkdir lib app && cd app &&
    echo '{"name":"lib","version":"1.0.0","scripts":{"postinstall":"echo hook > hook.txt"}}' > ../lib/package.json &&
    echo '{"scripts":{"hello":"echo script"}}' > package.json &&
    npm install --offline --no-audit --no-fund ../lib && ls node_modules && npm run -s hello && command -v node`;
  test('npm install and npm run, with the Node from Homebrew', () => (
    works(INSTALL, /added 1 package[^]*\nlib\nscript\n\/opt\/homebrew\/Cellar\/node\//, { computer: withNode('/opt/homebrew/bin/node') })));
  test('npm install and npm run, with a Node from a version manager in the home folder', () => {
    const computer = withNode(versionManagerNode());
    assert.ok(computer.node.startsWith(`${computer.home}/`), 'this Node is in the home folder');
    return works(INSTALL, new RegExp(`added 1 package[^]*\nlib\nscript\n${RegExp.escape(computer.node)}$`), { computer });
  });

  test('git commit', () => works(`git init -q repo && cd repo && echo x > file && git add file &&
    git -c user.name=t -c user.email=t@example.invalid commit -q -m first && git log --oneline | wc -l && git status --porcelain | wc -l`, /^1\s+0$/));
  test('python3', () => works(`/usr/bin/python3 -c "
import subprocess, platform, multiprocessing
from concurrent.futures import ThreadPoolExecutor
print(sum(len(x) for x in ThreadPoolExecutor(4).map(lambda i: subprocess.check_output(['/bin/echo', str(i)]), range(8))), multiprocessing.cpu_count() > 0, platform.machine())"`, /^16 True arm64$/));
  test('the C compiler', () => works(`printf '#include <stdio.h>\\nint main() { puts("compiled"); }' > t.c && cc t.c -o t && ./t`, /^compiled$/));
  test('make -j', () => works(`printf 'all: a b\\na b:\\n\\t@echo $@\\n' > Makefile && make -j4 | sort | tr '\\n' ' '`, /^a b$/));
  test('shell job control', () => works(`sleep 30 & kill $! ; wait $! ; echo "ended $?"; (sleep 0.1; echo late) & wait; uname -sm`, /^ended 143\nlate\nDarwin arm64$/));
  test('a new terminal inside the sandbox', () => works(`/usr/bin/python3 -c "
import os, pty
main, terminal = pty.openpty()
os.write(terminal, b'terminal')
print(os.read(main, 20).decode(), os.isatty(terminal))"`, /^terminal True$/));

  // These need the internet.
  test('downloads with the network on', () => works(`npm view is-number version && git ls-remote https://github.com/microsoft/mxc HEAD | wc -l &&
    node -e "fetch('https://example.com').then((answer) => console.log(answer.status))"`, /^\d+\.\d+\.\d+\s+1\s+200$/, { network: true }));
});
