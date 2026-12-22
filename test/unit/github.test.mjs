import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { downloadSnapshot, parseGitHubUrl } from '../../src/source/github.mjs';

const MB = 1024 ** 2;
const project = { owner: 'some-owner', repo: 'some.repo' };
const SNAPSHOT = 'https://codeload.github.com/some-owner/some.repo/tar.gz/HEAD';

let base;
let server;
let answer; // (request, response) => void, set by each test
let asked; // every address the downloader asked for
let received; // the headers of every request
let file;

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxing-github-'));
  server = http.createServer((request, response) => {
    received.push(request.headers);
    answer(request, response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(base, { recursive: true, force: true });
});
let count = 0;
beforeEach(() => {
  asked = [];
  received = [];
  file = path.join(base, `${count += 1}.tar.gz`);
});

// The real fetch with the real https address swapped for the local server at the last moment.
const localFetch = (url, options) => {
  asked.push(url);
  return fetch(`http://127.0.0.1:${server.address().port}/?${encodeURIComponent(url)}`, options);
};
const download = (options) => downloadSnapshot(project, file, { fetch: localFetch, ...options });
const redirect = (response, location, status = 302) => response.writeHead(status, { location }).end('moved');
const rejects = async (promise, code, message) => {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'AppError', error.stack);
    assert.equal(error.code, code);
    assert.match(error.message, message);
    return true;
  });
  assert.equal(fs.existsSync(file), false, 'the file is removed after a failure');
};

test('accepts project addresses', () => {
  const url = 'https://github.com/octocat/Hello-World';
  for (const text of [url, `${url}/`, `${url}.git`, `${url}.git/`]) {
    assert.deepEqual(parseGitHubUrl(text), { owner: 'octocat', repo: 'Hello-World', url });
  }
  assert.equal(parseGitHubUrl('https://github.com/a/.github').repo, '.github');
  assert.equal(parseGitHubUrl('https://github.com/a/b_c.d-e').repo, 'b_c.d-e');
});

test('refuses every other address', () => {
  for (const text of [
    undefined, null, 5, {}, ['https://github.com/a/b'], '', 'a/b', 'github.com/a/b',
    'http://github.com/a/b', 'ssh://git@github.com/a/b', 'git@github.com:a/b.git', 'file:///etc/passwd', 'HTTPS://github.com/a/b',
    'https://user@github.com/a/b', 'https://user:password@github.com/a/b', 'https://github.com@evil.example/a/b',
    'https://github.com:443/a/b', 'https://github.com:8443/a/b',
    'https://github.com/a/b?x=1', 'https://github.com/a/b?', 'https://github.com/a/b#x', 'https://github.com/a/b#',
    'https://github.com/a/%62', 'https://github.com/a/b%2f..', 'https://github.com/a%00/b',
    'https://github.com/a/.', 'https://github.com/a/..', 'https://github.com/../b', 'https://github.com/./b',
    'https://github.com/a/.git', 'https://github.com/a/..git', 'https://github.com/a/...git',
    'https://github.com/a', 'https://github.com/a/', 'https://github.com//b', 'https://github.com/a//b', 'https://github.com/a/b//',
    'https://github.com/a/b/tree/main', 'https://github.com/a/b/../c', 'https://github.com/a\\b', 'https:\\\\github.com\\a\\b',
    'https://www.github.com/a/b', 'https://github.com.evil.example/a/b', 'https://evilgithub.com/a/b', 'https://github.co/a/b',
    'https://github.com./a/b', 'https://g\u0456thub.com/a/b', 'https://github\u3002com/a/b', 'https://codeload.github.com/a/b',
    ' https://github.com/a/b', 'https://github.com/a/b ', 'https://github.com/a/b\n', 'https://git\thub.com/a/b', 'https://github.com/a/b\0',
    'https://github.com/a/\u00e9', 'https://github.com/a_b/c', 'https://github.com/-a/b', `https://github.com/${'a'.repeat(40)}/b`, `https://github.com/a/${'b'.repeat(200)}`,
  ]) {
    // "..git" is "." plus ".git", and "...git" is ".." plus ".git".
    assert.throws(() => parseGitHubUrl(text), { name: 'AppError', code: 'bad-request', field: 'source.url' }, JSON.stringify(text));
  }
});

test('saves the exact bytes and sends no credentials', async () => {
  const body = Buffer.alloc(3 * MB, 'snapshot');
  answer = (request, response) => response.end(body);
  const progress = [];
  assert.deepEqual(await download({ onProgress: (bytes) => progress.push(bytes) }), { bytes: body.length });
  assert.ok(fs.readFileSync(file).equals(body));
  assert.deepEqual(asked, [SNAPSHOT]);
  assert.equal(progress.at(-1), body.length);
  assert.ok(progress.every((bytes, i) => i === 0 || bytes > progress[i - 1]));
  for (const name of ['authorization', 'cookie', 'proxy-authorization', 'referer']) assert.equal(received[0][name], undefined);
});

test('refuses a project name that would change the address, without asking anyone', async () => {
  for (const bad of [{ owner: '..', repo: 'b' }, { owner: 'a', repo: '../../c/d' }, { owner: 'a', repo: 'b?x' }, { owner: 'a@evil.example', repo: 'b' }]) {
    await rejects(downloadSnapshot(bad, file, { fetch: localFetch }), 'bad-request', /address/);
  }
  assert.deepEqual(asked, []);
});

test('follows three redirects between the two GitHub hosts, and not a fourth', async () => {
  const hops = ['https://github.com/one', '/two', 'https://codeload.github.com/three', '/four'];
  answer = (request, response) => (asked.length <= 3 ? redirect(response, hops[asked.length - 1], [301, 307, 308][asked.length - 1]) : response.end('done'));
  assert.deepEqual(await download(), { bytes: 4 });
  assert.deepEqual(asked, [SNAPSHOT, 'https://github.com/one', 'https://github.com/two', 'https://codeload.github.com/three']);

  asked = [];
  file += '.second';
  answer = (request, response) => redirect(response, hops[asked.length - 1]);
  await rejects(download(), 'failed', /too many times/);
  assert.equal(asked.length, 4);
});

test('never contacts another host, or GitHub without https', async () => {
  for (const location of [
    'https://evil.example/x', '//evil.example/x', 'http://github.com/x', 'http://codeload.github.com/x', 'https://github.com:8443/x',
    'https://github.com.evil.example/x', 'https://api.github.com/x', 'https://user@github.com/x', 'https://user:password@codeload.github.com/x',
    'https://127.0.0.1/x', 'http://169.254.169.254/latest', 'file:///etc/passwd', 'data:text/plain,x', 'https://', undefined,
  ]) {
    asked = [];
    answer = (request, response) => (location ? redirect(response, location) : response.writeHead(302).end());
    await rejects(download(), 'failed', /not allowed/);
    assert.deepEqual(asked, [SNAPSHOT], String(location));
  }
});

test('explains a missing, private or blocked project', async () => {
  for (const [status, code, message] of [
    [404, 'not-found', /no public project some-owner\/some\.repo.*Private projects are not supported/],
    [401, 'failed', /Private/], [403, 'failed', /Private/], [451, 'failed', /public access/],
    [429, 'failed', /limiting/], [500, 'failed', /500/], [204, 'failed', /204/],
  ]) {
    answer = (request, response) => response.writeHead(status).end(status === 204 ? undefined : 'no');
    await rejects(download(), code, message);
  }
});

test('refuses a packed body, because the size cap would count the wrong bytes', async () => {
  answer = (request, response) => {
    assert.equal(request.headers['accept-encoding'], 'identity');
    response.writeHead(200, { 'content-encoding': 'gzip' }).end('x');
  };
  await rejects(download(), 'failed', /unexpected form/);
});

test('stops at 500 MB', async (t) => {
  await t.test('when the server announces more', async () => {
    let progress = 0;
    answer = (request, response) => {
      response.writeHead(200, { 'content-length': 500 * MB + 1 });
      response.write('x');
    };
    await rejects(download({ onProgress: () => { progress += 1; } }), 'too-large', /500 MB/);
    assert.equal(progress, 0);
  });

  // Without a length, only the bytes that arrive can be counted.
  const send = (extra) => async (request, response) => {
    const chunk = Buffer.alloc(MB);
    for (let i = 0; i < 500 && !response.destroyed; i += 1) {
      if (!response.write(chunk)) {
        await new Promise((resolve) => {
          const go = () => { response.off('drain', go).off('close', go); resolve(); };
          response.on('drain', go).on('close', go);
        });
      }
    }
    response.end(extra);
  };
  await t.test('when more arrives than allowed', async () => {
    answer = send('x');
    let largest = 0;
    await rejects(download({ onProgress: (bytes) => { largest = bytes; } }), 'too-large', /500 MB/);
    assert.ok(largest > 498 * MB && largest <= 500 * MB, `stopped after ${largest}`);
  });
  await t.test('and accepts exactly 500 MB', async () => {
    answer = send();
    assert.deepEqual(await download(), { bytes: 500 * MB });
    assert.equal(fs.statSync(file).size, 500 * MB);
    fs.rmSync(file);
  });
});

test('stops after 5 minutes in total', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalls = {
    'before any answer': () => {},
    'in the middle of the body': (request, response) => { response.write('x'); },
    'after a redirect': (request, response) => { if (asked.length === 1) redirect(response, '/next'); },
  };
  for (const [name, stall] of Object.entries(stalls)) {
    await t.test(name, async () => {
      asked = [];
      let arrived;
      const waiting = new Promise((resolve) => { arrived = resolve; });
      const last = name === 'after a redirect' ? 2 : 1;
      answer = (request, response) => {
        stall(request, response);
        if (asked.length === last && name !== 'in the middle of the body') arrived();
      };
      let settled = false;
      const result = download({ onProgress: () => arrived() });
      result.catch(() => {}).finally(() => { settled = true; });
      await waiting;
      t.mock.timers.tick(5 * 60 * 1000 - 1);
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.equal(settled, false, 'still running just before the deadline');
      t.mock.timers.tick(1);
      await rejects(result, 'failed', /5 minutes/);
    });
  }
});

test('a caller can stop it, and gets its own reason back', async () => {
  answer = (request, response) => { response.write('x'); };
  const stop = new AbortController();
  const reason = new Error('stopped by the user');
  await assert.rejects(download({ signal: stop.signal, onProgress: () => stop.abort(reason) }), reason);
  assert.equal(fs.existsSync(file), false);

  asked = [];
  await assert.rejects(download({ signal: AbortSignal.abort(reason) }), reason);
  // While the file is being opened, before the first request.
  const early = new AbortController();
  const waiting = download({ signal: early.signal, fetch: () => assert.fail('nothing may be downloaded') });
  early.abort(reason);
  await assert.rejects(waiting, reason);
  assert.deepEqual(asked, []);
  assert.equal(fs.existsSync(file), false);
});

test('a download that is cut off fails', async () => {
  answer = (request, response) => {
    response.writeHead(200, { 'content-length': 100 });
    response.write('x', () => response.destroy());
  };
  await rejects(download(), 'failed', /cut off|could not be reached/);
  answer = (request, response) => { response.write('x', () => response.destroy()); };
  await rejects(download(), 'failed', /cut off|could not be reached/);
  answer = (request) => request.socket.destroy();
  await rejects(download(), 'failed', /could not be reached/);
});

test('never touches a file that already exists', async () => {
  fs.writeFileSync(file, 'mine');
  await assert.rejects(download(), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
  assert.deepEqual(asked, []);
});
