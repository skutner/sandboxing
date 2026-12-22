import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError, DEFAULT_LIMITS } from '../../src/contracts.mjs';
import { createAuth } from '../../src/server/auth.mjs';
import { startServer } from '../../src/server/http.mjs';
import { createFakeManager, HOSTILE } from '../fixtures/fake-manager.mjs';

const UNSAFE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/;
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'",
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

/** Starts a server, signs in, and returns ways to call it. */
async function open({ manager = createFakeManager(), timeouts } = {}) {
  const printed = [];
  const server = await startServer({ manager, print: (line) => printed.push(line), timeouts });
  const { host, port, origin } = new URL(server.url);
  const signIn = await fetch(`${server.url}api/session`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ code: server.newCode() }),
  });
  const { token } = await signIn.json();
  const authorization = `Bearer ${token}`;
  return {
    server, manager, printed, host, origin, authorization, port: Number(port),
    get: (address) => fetch(server.url + address, { headers: { Authorization: authorization } }),
    post: (address, body = {}, headers = {}) => fetch(server.url + address, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: authorization, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    /** Sends exactly these lines, and returns everything that comes back. fetch would change some headers. */
    raw: (lines, body = '') => new Promise((resolve, reject) => {
      const socket = net.connect(Number(port), '127.0.0.1');
      let answer = '';
      socket.setEncoding('utf8').on('data', (piece) => { answer += piece; });
      socket.on('close', () => resolve(answer)).on('error', reject);
      socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
    }),
  };
}

let app;
before(async () => { app = await open(); });
after(() => app.server.close());

const good = (changes = {}) => ({
  source: { kind: 'folder', path: os.homedir() }, command: 'npm test', network: false, readable: [], limits: { ...DEFAULT_LIMITS }, acknowledged: [], ...changes,
});
const status = (answer) => Number(/^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1]);
const errorOf = async (response) => (await response.json()).error;

async function reach(target, state) {
  for (let i = 0; i < 400; i += 1) {
    const { run } = await (await target.get('api/state')).json();
    if (run?.state === state) return run;
    await sleep(5);
  }
  throw new Error(`the run never reached ${state}`);
}
async function startRun(target, changes) {
  const response = await target.post('api/runs', good(changes));
  assert.equal(response.status, 201);
  return (await response.json()).id;
}

// ---------------------------------------------------------------------------
// Who may talk to the server

test('a request with a wrong, missing or second Host gets 421, even with a valid token', async () => {
  const token = `Authorization: ${app.authorization}`;
  for (const hosts of [
    ['Host: evil.example'], [`Host: localhost:${app.port}`], ['Host: 127.0.0.1'], [`Host: evil.example:${app.port}`],
    [], [`Host: ${app.host}`, 'Host: evil.example'], ['Host: evil.example', `Host: ${app.host}`],
  ]) {
    for (const target of ['/', '/api/state', '/app.mjs', `http://${app.host}/api/state`]) {
      const answer = await app.raw([`GET ${target} HTTP/1.1`, ...hosts, token, 'Connection: close']);
      assert.equal(status(answer), 421, `${target} with ${JSON.stringify(hosts)}`);
      assert.doesNotMatch(answer, /capabilities|<html/);
    }
  }
  const right = await app.raw(['GET /api/state HTTP/1.1', `Host: ${app.host}`, token, 'Connection: close']);
  assert.equal(status(right), 200);
});

test('a call that changes something needs the exact Origin', async () => {
  const send = (origins, target = '/api/capabilities/check') => app.raw([
    `POST ${target} HTTP/1.1`, `Host: ${app.host}`, ...origins, `Authorization: ${app.authorization}`,
    'Content-Type: application/json', 'Content-Length: 2', 'Connection: close',
  ], '{}');
  for (const origins of [[], ['Origin: null'], ['Origin: https://evil.example'], [`Origin: http://localhost:${app.port}`],
    ['Origin: http://127.0.0.1'], [`Origin: https://${app.host}`], [`Origin: ${app.origin}.evil.example`]]) {
    assert.equal(status(await send(origins)), 403, JSON.stringify(origins));
    assert.equal(status(await send(origins, '/api/session')), 403, `sign-in with ${JSON.stringify(origins)}`);
  }
  assert.equal(status(await send([`Origin: ${app.origin}`])), 202);
});

test('a call that changes something must be JSON', async () => {
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain; application/json', '']) {
    assert.equal((await app.post('api/capabilities/check', '{}', { 'Content-Type': type })).status, 415, type);
  }
  assert.equal((await app.post('api/capabilities/check', '{}', { 'Content-Type': 'application/json; charset=utf-8' })).status, 202);
});

test('every API call without a valid token gets 401 and reaches nothing', async () => {
  const id = '0123456789abcdef';
  const calls = [
    ['GET', '/api/state'], ['POST', '/api/capabilities/check'], ['POST', '/api/folders'], ['POST', '/api/runs'],
    ['POST', `/api/runs/${id}/stop`], ['POST', `/api/runs/${id}/discard`], ['GET', `/api/runs/${id}/events?after=0`],
    ['GET', `/api/runs/${id}/changes`], ['GET', `/api/runs/${id}/changes/1`], ['POST', `/api/runs/${id}/keep`],
    ['GET', '/api/session'], ['GET', '/api/nothing'],
  ];
  const before = app.manager.calls.length;
  const token = app.authorization.slice(7);
  const wrong = [undefined, 'Bearer ', `Bearer ${'A'.repeat(43)}`, token, `Basic ${token}`, `Bearer ${token.slice(0, -1)}`, `Bearer ${token}x`];
  for (const [method, target] of calls) {
    for (const header of wrong) {
      const response = await fetch(app.origin + target, {
        method,
        headers: { Origin: app.origin, 'Content-Type': 'application/json', ...(header && { Authorization: header }) },
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(response.status, 401, `${method} ${target} with ${header}`);
    }
  }
  assert.equal(app.manager.calls.length, before);
  assert.equal((await fetch(`${app.origin}/api/state?token=${token}`)).status, 401, 'a token in the address does not count');
});

test('no answer allows another site to read it, and preflight requests are refused', async () => {
  const response = await fetch(`${app.origin}/api/state`, {
    method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(response.status, 403);
  for (const answer of [response, await app.get('api/state'), await app.get('')]) {
    assert.deepEqual([...answer.headers.keys()].filter((name) => name.startsWith('access-control') || name === 'set-cookie'), []);
  }
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const other = await fetch(`${app.origin}/api/state`, { method, headers: { Origin: app.origin, 'Content-Type': 'application/json', Authorization: app.authorization } });
    assert.equal(other.status, 405, method);
  }
});

test('every kind of answer carries every security header', async (t) => {
  const failing = await open({ manager: Object.assign(createFakeManager(), { start: async () => { throw new Error('broken'); } }) });
  t.after(() => failing.server.close());
  const id = await startRun(app, { command: 'forever' });
  const stream = await app.get(`api/runs/${id}/events`);
  const answers = {
    page: await app.get(''),
    script: await app.get('app.mjs'),
    style: await app.get('style.css'),
    state: await app.get('api/state'),
    stream,
    'bad request': await app.post('api/runs', {}),
    'not signed in': await fetch(`${app.origin}/api/state`),
    'wrong origin': await app.post('api/runs', {}, { Origin: 'https://evil.example' }),
    'not found': await app.get('nothing'),
    'too large': await app.post('api/runs', 'x'.repeat(70000)),
    'malformed request': await app.post('api/runs/0123456789abcdef/keep', '['),
    'unexpected error': await failing.post('api/runs', good()),
  };
  assert.equal(answers['unexpected error'].status, 500);
  for (const [name, answer] of Object.entries(answers)) {
    for (const [header, value] of Object.entries(HEADERS)) assert.equal(answer.headers.get(header), value, `${header} on ${name}`);
  }
  const wrongHost = await app.raw(['GET / HTTP/1.1', 'Host: evil.example', 'Connection: close']);
  for (const [header, value] of Object.entries(HEADERS)) assert.ok(wrongHost.toLowerCase().includes(`${header}: ${value}`.toLowerCase()), `${header} on 421`);
  await stream.body.cancel();
  await app.post(`api/runs/${id}/stop`);
  await app.post(`api/runs/${id}/discard`);
});

test('the server listens on 127.0.0.1 only', async () => {
  // A control server on every address shows which addresses can be reached at all.
  const control = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => { control.listen(0, '::', resolve); });
  const reach = (host, port) => new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const end = (result) => { clearTimeout(timer); socket.destroy(); resolve(result); };
    const timer = setTimeout(end, 1500, false);
    socket.on('connect', () => end(true)).on('error', () => end(false));
  });
  try {
    const addresses = Object.values(os.networkInterfaces()).flat().filter(({ internal }) => !internal)
      .map(({ address, scopeid }) => (scopeid ? `${address}%${scopeid}` : address));
    const results = await Promise.all(['::1', '127.0.0.1', ...addresses].map(async (host) => (
      { host, control: await reach(host, control.address().port), app: await reach(host, app.port) })));
    const applicable = results.filter((result) => result.control);
    assert.ok(applicable.length > 1, 'at least one other address must be reachable for this test to mean anything');
    assert.deepEqual(applicable.filter((result) => result.app).map(({ host }) => host), ['127.0.0.1']);
  } finally {
    control.close();
  }
});

test('only the fixed list of files is served', async () => {
  for (const target of ['/index.html', '/api.mjs', '/../http.mjs', '/%2e%2e/http.mjs', '/..%2fhttp.mjs', '//app.mjs', '/app.mjs/', '/page/app.mjs', '/__proto__', '/constructor', '/etc/passwd', '*']) {
    const answer = await app.raw([`GET ${target} HTTP/1.1`, `Host: ${app.host}`, 'Connection: close']);
    assert.equal(status(answer), 404, target);
  }
  assert.equal((await fetch(`${app.origin}/`, { method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
});

// ---------------------------------------------------------------------------
// Signing in

const session = (target, body, headers) => fetch(`${target.origin}/api/session`, {
  method: 'POST', headers: { Origin: target.origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('a code works once, and guesses are limited to one per second for everyone', async () => {
  const target = await open();
  try {
    await sleep(1050);
    const code = target.server.newCode();
    assert.match(code, /^[2-9A-HJ-NP-Z]{8}$/);
    assert.equal((await session(target, { code: 'AAAAAAAA' })).status, 401);
    assert.equal((await session(target, { code })).status, 429, 'the right code, too soon after a wrong one');
    await sleep(1050);
    const first = await session(target, { code: `${code.slice(0, 4).toLowerCase()} - ${code.slice(4)}` });
    assert.equal(first.status, 200, 'a wrong guess does not use up the code; case and separators do not matter');
    assert.match((await first.json()).token, /^[\w-]{43}$/);
    await sleep(1050);
    assert.equal((await session(target, { code })).status, 401, 'the code was already used');
    for (const bad of [undefined, 5, null, ['A'], 'x'.repeat(101)]) assert.equal((await session(target, { code: bad })).status, 400);
  } finally {
    await target.server.close();
  }
});

test('a new code replaces the one before it, and earlier tokens keep working', () => {
  let time = 0;
  const auth = createAuth({ now: () => time });
  const guess = (code) => { time += 1000; return auth.exchange(code); };
  assert.deepEqual(guess(''), { refused: 'wrong' }, 'nothing matches before the first code');
  const old = auth.newCode();
  const first = guess(auth.newCode()).token;
  assert.deepEqual(guess(old), { refused: 'wrong' });
  const second = guess(auth.newCode()).token;
  assert.notEqual(first, second);
  assert.ok(auth.accepts(`Bearer ${first}`) && auth.accepts(`Bearer ${second}`));
});

test('a guess that comes too early is not compared and does not extend the wait', () => {
  let time = 0;
  const auth = createAuth({ now: () => time });
  const code = auth.newCode();
  assert.deepEqual(auth.exchange('WRONG'), { refused: 'wrong' });
  for (time of [1, 500, 999]) assert.deepEqual(auth.exchange(code), { refused: 'too-fast' });
  time = 1000;
  assert.ok(auth.exchange(code).token);
});

test('neither the code nor the token is ever in the address, and only the code is printed', () => {
  const token = app.authorization.slice(7);
  assert.equal(app.server.url, `http://127.0.0.1:${app.port}/`);
  assert.equal(app.printed.some((line) => line.includes(token)), false);
  assert.equal(app.printed.filter((line) => line.includes('http')).every((line) => line === `Open ${app.server.url} in your browser.`), true);
});

// ---------------------------------------------------------------------------
// Bodies

test('a body that is not a JSON object gets 400', async () => {
  for (const body of ['', '{', '{"a":1', 'null', '[]', '"text"', '5', '{}{}', '['.repeat(60000), '{"a":\u0000}']) {
    const response = await app.post('api/runs', body);
    assert.equal(response.status, 400, body.slice(0, 20));
    assert.equal((await errorOf(response)).code, 'bad-request');
  }
  const answer = await app.raw(['POST /api/session HTTP/1.1', `Host: ${app.host}`, `Origin: ${app.origin}`,
    'Content-Type: application/json', 'Content-Length: 13', 'Connection: close'], '{"code":"\\ud8');
  assert.equal(status(answer), 400);
  // Valid JSON, apart from one byte that is not UTF-8.
  const broken = Buffer.concat([Buffer.from(JSON.stringify(good()).slice(0, -1)), Buffer.from(',"install":"a'), Buffer.from([0xff]), Buffer.from('"}')]);
  const response = await fetch(`${app.origin}/api/runs`, { method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json', Authorization: app.authorization }, body: broken });
  assert.equal((await errorOf(response)).message, 'The request is not valid JSON.');
});

test('a body over 64 KB gets 413, with or without a length', async () => {
  const id = '0123456789abcdef';
  const large = await app.post(`api/runs/${id}/stop`, JSON.stringify({ a: 'x'.repeat(65536) }));
  assert.deepEqual([large.status, large.headers.get('connection')], [413, 'close'], 'the rest of the body is not waited for');
  assert.equal((await app.post('api/runs', good({ command: 'x'.repeat(65000) }))).status, 201, 'just under the limit is accepted');
  const head = ['POST /api/runs HTTP/1.1', `Host: ${app.host}`, `Origin: ${app.origin}`, `Authorization: ${app.authorization}`, 'Content-Type: application/json'];
  const chunk = `4000\r\n${'x'.repeat(0x4000)}\r\n`;
  assert.equal(status(await app.raw([...head, 'Transfer-Encoding: chunked'], `${chunk.repeat(5)}0\r\n\r\n`)), 413);
  assert.equal(status(await app.raw([...head, 'Content-Length: 99999999999'], 'x')), 413, 'answered before the body arrives');
  const { id: run } = await reach(app, 'review');
  await app.post(`api/runs/${run}/discard`);
});

test('a client that sends slowly is cut off, and the server keeps answering', async () => {
  const target = await open({ timeouts: { requestMs: 300 } });
  try {
    const printed = target.printed.length;
    const head = ['POST /api/session HTTP/1.1', `Host: ${target.host}`, `Origin: ${target.origin}`, 'Content-Type: application/json', 'Content-Length: 50'];
    const start = performance.now();
    const slow = Promise.all([
      target.raw(head, '{"code":'), // the body never arrives
      new Promise((resolve) => { // the headers never end
        const socket = net.connect(target.port, '127.0.0.1', () => socket.write('GET / HTTP/1.1\r\nHost: '));
        socket.on('data', () => {}).on('close', resolve).on('error', resolve);
      }),
    ]);
    assert.equal((await target.get('api/state')).status, 200);
    await Promise.race([slow, sleep(5000, undefined, { ref: false }).then(() => { throw new Error('the slow clients were not cut off'); })]);
    assert.ok(performance.now() - start < 3000);
    assert.equal((await target.get('api/state')).status, 200);
    assert.equal(target.printed.length, printed, 'nothing is reported as an error');
  } finally {
    await target.server.close();
  }
});

// ---------------------------------------------------------------------------
// What the calls accept

const MAX = Number.MAX_SAFE_INTEGER;
const refused = [
  ['source', { source: undefined }], ['source', { source: { kind: 'zip' } }], ['source', { source: 'folder' }], ['source', { source: null }],
  ['source.path', { source: { kind: 'folder' } }], ['source.path', { source: { kind: 'folder', path: 'relative/path' } }],
  ['source.path', { source: { kind: 'folder', path: '~/code' } }], ['source.path', { source: { kind: 'folder', path: '/a\0b' } }],
  ['source.path', { source: { kind: 'folder', path: '/a\ud800' } }], ['source.path', { source: { kind: 'folder', path: `/${'a'.repeat(5000)}` } }],
  ['source.url', { source: { kind: 'folder', path: '/a', url: 'x' } }],
  ['source.url', { source: { kind: 'github', url: 'https://github.com.evil.example/a/b' } }], ['source.url', { source: { kind: 'github', url: 'file:///etc' } }],
  ['source.url', { source: { kind: 'github' } }],
  ['command', { command: undefined }], ['command', { command: '' }], ['command', { command: ' \n ' }], ['command', { command: 5 }],
  ['command', { command: ['ls'] }], ['command', { command: 'a\0b' }],
  ['install', { install: '' }], ['install', { install: null }], ['install', { install: true }],
  ['network', { network: undefined }], ['network', { network: 'false' }], ['network', { network: 1 }],
  ['readable', { readable: undefined }], ['readable', { readable: '/a' }], ['readable', { readable: ['a'] }], ['readable', { readable: ['/a', '/a'] }],
  ['readable', { readable: [{}] }], ['readable', { readable: Array.from({ length: 33 }, (_, i) => `/${i}`) }],
  ['limits', { limits: undefined }], ['limits', { limits: [] }], ['limits', { limits: { ...DEFAULT_LIMITS, extra: 1 } }],
  ...Object.keys(DEFAULT_LIMITS).flatMap((name) => [0, -1, MAX, 1e300, 300.5, '300', null, undefined, true].map((value) => (
    [`limits.${name}`, { limits: { ...DEFAULT_LIMITS, [name]: value } }]))),
  ['acknowledged', { acknowledged: undefined }], ['acknowledged', { acknowledged: ['nothing'] }], ['acknowledged', { acknowledged: ['disk', 'disk'] }],
  ['skipLimits', { skipLimits: true }], ['__proto__', JSON.parse('{"__proto__":{"network":true}}')],
];

test('a run request with a wrong field is refused, and the answer names the field', async () => {
  const before = app.manager.calls.length;
  for (const [field, change] of refused) {
    const body = Object.hasOwn(change, '__proto__') ? `${JSON.stringify(good()).slice(0, -1)},"__proto__":{}}` : good(change);
    const response = await app.post('api/runs', body);
    const error = await errorOf(response);
    assert.deepEqual([response.status, error.field], [400, field], JSON.stringify(change).slice(0, 80));
    assert.ok(error.message);
  }
  assert.equal(app.manager.calls.length, before, 'none of them reached the manager');
});

test('the manager gets exactly what was asked, and nothing else', async () => {
  const request = good({ source: { kind: 'github', url: ' https://github.com/owner/project ' }, install: 'npm ci', network: true, readable: ['/opt/données'], acknowledged: ['disk'] });
  const id = await startRun(app, request);
  assert.deepEqual(app.manager.calls.at(-1), ['start', { ...request, source: { kind: 'github', url: 'https://github.com/owner/project' } }]);
  await reach(app, 'review');
  await app.post(`api/runs/${id}/discard`);
});

test('unknown runs, changes, addresses and numbers are refused', async () => {
  const id = await startRun(app);
  await reach(app, 'review');
  const other = 'ffffffffffffffff';
  const asked = new Set();
  const { changes } = app.manager;
  app.manager.changes = (run, ...rest) => { asked.add(run); return changes(run, ...rest); };
  for (const target of [`api/runs/${other}/events`, `api/runs/${other}/changes`, `api/runs/${other}/changes/1`, `api/runs/${id}/changes/9999`,
    'api/runs/../state/changes', 'api/runs/ABCDEF0123456789/changes', `api/runs/${id}`, `api/runs/${id}/stop`, `api/runs/${id}/stop/1`, 'api/nothing', 'api/']) {
    assert.equal((await app.get(target)).status, 404, target);
  }
  app.manager.changes = changes;
  assert.deepEqual([...asked], [other], 'something that is not a run ID never reaches the manager');
  for (const action of ['stop', 'discard']) assert.equal((await app.post(`api/runs/${other}/${action}`)).status, 404);
  for (const target of [`api/runs/${id}/constructor`, `api/runs/${id}/events`, `api/runs/${id}/start`]) assert.equal((await app.post(target)).status, 404, target);
  for (const target of ['changes/-1', 'changes/1.5', 'changes/x', 'changes/1e3', 'changes?cursor=-1', 'changes?cursor=x', 'events?after=-1', 'events?after=', 'events?after=9999999999999999999']) {
    assert.equal((await app.get(`api/runs/${id}/${target}`)).status, 400, target);
  }
  await app.post(`api/runs/${id}/discard`);
});

test('calls without fields refuse any field', async () => {
  const before = app.manager.calls.length;
  for (const target of ['api/runs/0123456789abcdef/stop', 'api/runs/0123456789abcdef/discard', 'api/capabilities/check', 'api/folders']) {
    const response = await app.post(target, { force: true });
    assert.deepEqual([response.status, (await errorOf(response)).field], [400, 'force'], target);
  }
  assert.equal(app.manager.calls.length, before);
});

test('two starts at once: one runs, the other gets 409', async () => {
  const answers = await Promise.all([app.post('api/runs', good()), app.post('api/runs', good())]);
  assert.deepEqual(answers.map(({ status: code }) => code).sort(), [201, 409]);
  assert.equal((await app.post('api/capabilities/check')).status, 409, 'and the self-test waits');
  const { id } = await reach(app, 'review');
  await app.post(`api/runs/${id}/discard`);
});

test('a control that is not available here must be acknowledged', async () => {
  const target = await open({ manager: createFakeManager({ scenario: 'gap' }) });
  try {
    const response = await target.post('api/runs', good());
    assert.equal(response.status, 409);
    assert.deepEqual((({ code, gaps }) => ({ code, gaps }))(await errorOf(response)), { code: 'needs-acknowledgement', gaps: ['processes'] });
    await startRun(target, { acknowledged: ['processes'] });
  } finally {
    await target.server.close();
  }
});

test('Stop and Discard can be repeated', async () => {
  const id = await startRun(app, { command: 'forever' });
  await reach(app, 'running');
  const stops = await Promise.all([1, 2, 3].map(() => app.post(`api/runs/${id}/stop`)));
  assert.deepEqual(stops.map(({ status: code }) => code), [202, 202, 202]);
  assert.equal((await reach(app, 'review')).ending, 'stopped');
  assert.equal((await app.post(`api/runs/${id}/stop`)).status, 202, 'Stop after the end');
  for (let i = 0; i < 3; i += 1) assert.equal((await app.post(`api/runs/${id}/discard`)).status, 202);
  assert.equal((await reach(app, 'done')).state, 'done');
});

test('Keep: a wrong seal, an empty choice and conflicts write nothing; a repeat gives the same answer', async () => {
  const id = await startRun(app);
  const { sealId } = await reach(app, 'review');
  const keep = (body) => app.post(`api/runs/${id}/keep`, body);
  assert.equal((await errorOf(await keep({ sealId: 'other', changes: [[1, 9999]] }))).code, 'wrong-seal');
  for (const [field, body] of [
    ['changes', { sealId, changes: [] }], ['changes', { sealId, changes: [1, 1] }], ['changes', { sealId, changes: ['0'] }],
    ['changes', { sealId, changes: [-1] }], ['changes', { sealId }], ['changes', { sealId, changes: { length: 1, 0: 1 } }], ['changes', { sealId, changes: 'all' }], ['sealId', { changes: [1] }],
    ['destination', { sealId, changes: [1], destination: 'here' }], ['force', { sealId, changes: [1], force: true }],
  ]) {
    const response = await keep(body);
    const error = await errorOf(response);
    assert.deepEqual([response.status, error.field], [400, field]);
    assert.doesNotMatch(error.message, /Infinity|undefined/);
  }
  const blocked = await keep({ sealId, changes: [1], destination: '/taken' });
  assert.equal(blocked.status, 409);
  const error = await errorOf(blocked);
  assert.deepEqual([error.code, error.conflicts[0].path], ['conflict', 'invoice\\u{202E}fdp.exe']);
  assert.equal((await reach(app, 'review')).state, 'review');
  const first = await keep({ sealId, changes: [1, 2] });
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.deepEqual(result, { written: ['src/index.js', 'src/new file with spaces.js'], deleted: [], conflicts: [] });
  assert.deepEqual(await (await keep({ sealId, changes: [1, 2] })).json(), result);
});

/** Starts a run and waits for the review. */
async function review(target, command = 'npm test') {
  const id = await startRun(target, { command });
  const { sealId } = await reach(target, 'review');
  return { id, sealId, keep: (changes) => target.post(`api/runs/${id}/keep`, { sealId, changes }) };
}

test('a partly completed Keep is a success with both lists; only a Keep that wrote nothing is a conflict', async () => {
  const target = await open();
  try {
    const { id, keep } = await review(target, 'partial');
    const response = await keep([[1, 3], 5]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      written: ['src/new file with spaces.js', 'docs/old.md', 'notes.txt'], // names are cleaned here as well
      deleted: ['docs/old.md'],
      conflicts: [{ path: 'src/index.js', reason: 'This file changed in your folder after the run started.' }],
    });
    assert.deepEqual((await (await target.get('api/state')).json()).keeps, { atWork: false, done: true });
    assert.deepEqual(await (await target.post(`api/runs/${id}/discard`)).json(), { kept: true });
    const next = await review(target, 'partial');
    assert.equal((await next.keep([1])).status, 409);
    assert.deepEqual(await (await target.post(`api/runs/${next.id}/discard`)).json(), { kept: false });
  } finally {
    await target.server.close();
  }
});

test('a Keep that wrote nothing is a conflict only when the run is back in the review', async () => {
  // After a crash the app can have changed a file that the user then edited: nothing is written now,
  // but the folder is not as it was, and the run is over.
  const manager = createFakeManager();
  const { keep } = manager;
  manager.keep = async (...args) => ({ ...await keep(...args), written: [], conflicts: [{ path: 'a', reason: 'x' }] });
  const target = await open({ manager });
  try {
    const response = await (await review(target)).keep([1]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { written: [], deleted: [], conflicts: [{ path: 'a', reason: 'x' }] });
  } finally {
    await target.server.close();
  }
});

test('collecting again and ending a Keep reach the manager, and refusals keep their code', async () => {
  const target = await open({ manager: createFakeManager({ run: { state: 'keeping', sealId: 'a', destinationGone: '/gone' } }) });
  try {
    const { run: { id } } = await (await target.get('api/state')).json();
    assert.equal((await errorOf(await target.post(`api/runs/${id}/collect`))).code, 'busy');
    for (const name of ['collect', 'end']) {
      assert.equal((await target.post(`api/runs/${id}/${name}`, { extra: 1 })).status, 400);
      assert.equal((await target.post(`api/runs/ffffffffffffffff/${name}`)).status, 404);
      assert.equal((await target.get(`api/runs/${id}/${name}`)).status, 404, 'looking never does anything');
    }
    const response = await target.post(`api/runs/${id}/end`);
    assert.equal(response.status, 200);
    const { written, conflicts } = await response.json();
    assert.deepEqual([written, conflicts], [['src/index.js'], [{ path: 'invoice\\u{202E}fdp.exe', reason: 'It was not written.' }]]);
    const { keeps } = await (await target.get('api/state')).json();
    assert.deepEqual(keeps, { atWork: false, done: true });
  } finally {
    await target.server.close();
  }
});

test('a port that is in use is named in plain words', async () => {
  await assert.rejects(startServer({ manager: createFakeManager(), port: app.port, print: () => {} }), (error) => {
    assert.ok(error instanceof AppError);
    assert.match(error.message, new RegExp(`^Another program already uses port ${app.port}\\. Choose another one with --port`));
    return true;
  });
});

test('names that Keep returns are cleaned', async () => {
  const manager = createFakeManager();
  const { keep } = manager;
  manager.keep = async (...args) => ({ ...await keep(...args), conflicts: [{ path: HOSTILE.direction, reason: 'x\x1b[31m\u200by' }] });
  const target = await open({ manager });
  try {
    const answer = await (await (await review(target)).keep([6, 7])).json();
    assert.deepEqual(answer, {
      written: ['invoice\\u{202E}fdp.exe', 'READ\\u{200B}ME.md'], deleted: [], conflicts: [{ path: 'invoice\\u{202E}fdp.exe', reason: 'x\\u{200B}y' }],
    });
  } finally {
    await target.server.close();
  }
});

test('while a Keep is at work, the state says so; when its files are not known, no names are guessed', async () => {
  const manager = createFakeManager();
  const { keep } = manager;
  const gate = Promise.withResolvers();
  manager.keep = async (...args) => { await gate.promise; return keep(...args); };
  const target = await open({ manager });
  try {
    const keeps = async () => (await (await target.get('api/state')).json()).keeps;
    const { keep: send } = await review(target);
    assert.deepEqual(await keeps(), { atWork: false, done: false });
    manager.changes = () => { throw new AppError('busy', 'This run has no changes to review.'); };
    const answer = send([1]);
    for (let i = 0; i < 100 && !(await keeps()).atWork; i += 1) await sleep(5);
    assert.deepEqual(await keeps(), { atWork: true, done: false });
    gate.resolve();
    assert.deepEqual(await (await answer).json(), { written: ['src/index.js'], conflicts: [] });
    assert.deepEqual(await keeps(), { atWork: false, done: true });
  } finally {
    await target.server.close();
  }
});

test('Keep reaches the manager only for the current run, and only with its seal', async () => {
  const { id, sealId, keep } = await review(app);
  const before = app.manager.calls.length;
  assert.equal((await app.post('api/runs/ffffffffffffffff/keep', { sealId, changes: [1] })).status, 404);
  assert.equal((await app.post(`api/runs/${id}/keep`, { sealId: 'other', changes: [1] })).status, 409);
  assert.equal(app.manager.calls.length, before);
  assert.equal((await keep([1])).status, 200);
});

test('Keep accepts pairs, and the manager gets plain numbers', async () => {
  const id = await startRun(app, { command: 'many' });
  const { sealId, counts } = await reach(app, 'review');
  const count = Object.values(counts).reduce((sum, some) => sum + some, 0);
  assert.equal(count, 1513);
  const before = app.manager.calls.length;
  const bad = [
    [[1, count + 1]], [[1, Number.MAX_SAFE_INTEGER]], [[1, 1e300]], [count + 1], [[0, 2]], [0], [[-5, 2]], [[3, 2]], [1, [4, 3], 6], // out of range, or backwards
    [2, 1], [[1, 5], 5], [[1, 5], [5, 9]], [[1, 5], [2, 3]], [[4, 6], [1, 2]], [3, [1, 5]], // out of order, or twice
    [[1]], [[1, 2, 3]], [[]], [[1, [2, 3]]], [[[1, 2], 3]], [['1', 2]], [[1, null]], [[1.5, 2]], [[1, 2.5]], [{ from: 1, to: 2 }], [null],
  ];
  for (const changes of bad) {
    const response = await app.post(`api/runs/${id}/keep`, { sealId, changes });
    assert.deepEqual([response.status, (await errorOf(response)).field], [400, 'changes'], JSON.stringify(changes));
  }
  assert.equal(app.manager.calls.length, before, 'none of them reached the manager');
  const response = await app.post(`api/runs/${id}/keep`, { sealId, changes: [1, [2, 4], [6, 6], [1510, count]] });
  assert.equal(response.status, 200);
  assert.deepEqual(app.manager.calls.at(-1)[2].changes, [1, 2, 3, 4, 6, 1510, 1511, 1512, 1513]);
});

test('without a count of the changes, no pair can grow', async () => {
  const target = await open({ manager: createFakeManager({ run: { state: 'review', sealId: 'a' } }) });
  try {
    const { run } = await (await target.get('api/state')).json();
    assert.equal((await target.post(`api/runs/${run.id}/keep`, { sealId: 'a', changes: [[1, 1000]] })).status, 400);
  } finally {
    await target.server.close();
  }
});

test('a name with any hidden character is listed as one to look at first', async () => {
  const id = await startRun(app);
  await reach(app, 'review');
  const { changes } = await (await app.get(`api/runs/${id}/changes`)).json();
  const flagged = changes.filter(({ risks }) => risks.includes('Its name contains hidden characters.')).map(({ path: name }) => name);
  assert.deepEqual(flagged, ['notes.txt', 'invoice\\u{202E}fdp.exe', 'READ\\u{200B}ME.md', 'safe.txt\\u{A}deleted: nothing.txt']);
  await app.post(`api/runs/${id}/discard`);
});

test('an interrupted Keep can be finished with an empty choice', async () => {
  const target = await open({ manager: createFakeManager({ run: { state: 'keeping', sealId: 'a' } }) });
  try {
    const { run } = await (await target.get('api/state')).json();
    const response = await target.post(`api/runs/${run.id}/keep`, { sealId: 'a', changes: [] });
    assert.equal((await errorOf(response)).code, 'wrong-seal', 'the empty choice reached the manager');
  } finally {
    await target.server.close();
  }
});

// ---------------------------------------------------------------------------
// Hostile text

test('hostile names, output and messages leave every call as inert text', async () => {
  const id = await startRun(app, { command: 'echo \x1b]0;title\x07 \u202E' });
  const events = await (await app.get(`api/runs/${id}/events?after=0`)).text();
  const state = await (await app.get('api/state')).text();
  const changes = await (await app.get(`api/runs/${id}/changes`)).text();
  const diffs = await Promise.all(Array.from({ length: 13 }, async (_, i) => (await app.get(`api/runs/${id}/changes/${i + 1}`)).text()));
  const strings = [];
  const collect = (value) => {
    if (typeof value === 'string') strings.push(value);
    else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect);
  };
  events.trim().split('\n').map(JSON.parse).forEach(collect);
  [state, changes, ...diffs].map(JSON.parse).forEach(collect);
  assert.deepEqual(strings.filter((text) => UNSAFE.test(text)), []);
  assert.ok(strings.includes('invoice\\u{202E}fdp.exe'));
  assert.ok(strings.includes('safe.txt\\u{A}deleted: nothing.txt'), 'a name stays on one line');
  assert.ok(strings.includes(HOSTILE.html), 'HTML is text, and is not changed');
  assert.ok(strings.includes('Compiling… ok\n'), 'output keeps its line breaks');
  await app.post(`api/runs/${id}/discard`);
});

test('what the state says about this computer and the run is cleaned; setup commands keep their lines', async () => {
  const backups = [{ folder: `/x/${HOSTILE.direction}`, project: `/${HOSTILE.title}`, deletedAt: 5 }];
  const manager = createFakeManager({ backups, run: { state: 'failed', problem: `x${HOSTILE.direction}`, heldBack: [HOSTILE.twoLines], skipped: [{ path: HOSTILE.title, reason: 'a\u200b' }] } });
  const { capabilities } = manager.state();
  capabilities.tools = [{ path: '/opt/\x1b]0;x\x07\u202E', reason: 'x' }];
  capabilities.setup = [{ title: 'x', commands: ['one\ntwo\u200b'], undo: [] }];
  const target = await open({ manager });
  try {
    const { capabilities: shown, run, backups: listed } = await (await target.get('api/state')).json();
    assert.deepEqual(listed, [{ folder: '/x/invoice\\u{202E}fdp.exe', project: '/notes.txt', deletedAt: 5 }]);
    assert.equal(shown.tools[0].path, '/opt/\\u{202E}');
    assert.deepEqual(shown.setup[0].commands, ['one\ntwo\\u{200B}']);
    assert.deepEqual([run.problem, run.heldBack, run.skipped], ['xinvoice\\u{202E}fdp.exe', ['safe.txt\\u{A}deleted: nothing.txt'], [{ path: 'notes.txt', reason: 'a\\u{200B}' }]]);
  } finally {
    await target.server.close();
  }
});

test('text that an escape sequence would hide is pointed out in the review', async () => {
  const id = await startRun(app);
  await reach(app, 'review');
  const { changes } = await (await app.get(`api/runs/${id}/changes`)).json();
  const change = changes.find(({ path: name }) => name === 'notes.txt');
  assert.deepEqual(change.risks, ['Its name contains hidden characters.']);
  const { diff } = await (await app.get(`api/runs/${id}/changes/${change.n}`)).json();
  assert.equal(diff.lines.at(-1).text, 'true ');
  assert.equal(diff.complete, false, 'the diff says that something is not shown');
  assert.equal((await (await app.get(`api/runs/${id}/changes/1`)).json()).diff.complete, true);
  await app.post(`api/runs/${id}/discard`);
});

test('an unexpected error tells the page nothing, and is inert in the terminal', async () => {
  const response = await app.post('api/runs', good({ command: 'explode' }));
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /secret|Users|curl/);
  const at = app.printed.findIndex((line) => line.includes('secret path'));
  const printed = app.printed.slice(at);
  assert.match(printed[0], /^Unexpected error: secret path/);
  assert.match(printed[1], /^\s+at .*fake-manager\.mjs/, 'where it happened is shown on lines of its own');
  assert.deepEqual(printed.filter((line) => UNSAFE.test(line) || line.includes('\n')), []);
});

test('an expected error is cleaned too', async () => {
  const manager = createFakeManager();
  manager.start = async () => { throw new AppError('unavailable', 'No\x1b]0;x\x07 \u202Eway', { field: 'a\u200b' }); };
  const target = await open({ manager });
  try {
    const response = await target.post('api/runs', good());
    assert.equal(response.status, 503);
    assert.deepEqual(await errorOf(response), { code: 'unavailable', message: 'No \\u{202E}way', field: 'a\\u{200B}' });
  } finally {
    await target.server.close();
  }
});

// ---------------------------------------------------------------------------
// Folder picker

test('the folder picker lists real folders only, and cannot open a name it had to change', async (t) => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'picker-')));
  t.after(() => fs.rmSync(folder, { recursive: true }));
  for (const name of ['b', 'a &b', ...(process.platform === 'win32' ? [] : ['a <b>', 'x\u202Ey', 'line\nbreak'])]) fs.mkdirSync(path.join(folder, name));
  fs.writeFileSync(path.join(folder, 'file.txt'), '');
  fs.symlinkSync(os.homedir(), path.join(folder, 'link'), 'junction');
  const list = async (body) => app.post('api/folders', body);
  const body = await (await list({ path: folder })).json();
  assert.deepEqual([body.path, body.parent, body.complete], [folder, path.dirname(folder), true]);
  const plain = body.folders.filter(({ path: target }) => target).map(({ name }) => name);
  assert.ok(plain.includes('b') && plain.includes('a &b') && !plain.includes('link') && !plain.includes('file.txt'));
  if (process.platform !== 'win32') {
    assert.deepEqual(body.folders.filter(({ path: target }) => !target).map(({ name }) => name).sort(), ['line\\u{A}break', 'x\\u{202E}y']);
    assert.equal((await list({ path: path.join(folder, 'x\u202Ey') })).status, 400);
  }
  assert.equal((await (await list({})).json()).path, os.homedir());
  for (const bad of ['relative', path.join(folder, 'nothing'), path.join(folder, 'file.txt'), 5, '']) {
    assert.deepEqual([(await list({ path: bad })).status], [400], String(bad));
  }
});

test('the folder picker stops at 1,000 folders and says so', async (t) => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'picker-')));
  t.after(() => fs.rmSync(folder, { recursive: true }));
  for (let i = 0; i < 1000; i += 1) fs.mkdirSync(path.join(folder, `f${i}`));
  const list = async () => (await app.post('api/folders', { path: folder })).json();
  assert.deepEqual((({ complete, folders }) => [complete, folders.length])(await list()), [true, 1000]);
  fs.mkdirSync(path.join(folder, 'one more'));
  assert.deepEqual((({ complete, folders }) => [complete, folders.length])(await list()), [false, 1000]);
});

// ---------------------------------------------------------------------------
// The event stream

test('events continue after the number asked for, and end when the run leaves the active states', async () => {
  const id = await startRun(app, { command: 'forever' });
  await reach(app, 'running');
  const waiting = app.get(`api/runs/${id}/events?after=2`).then((response) => response.text());
  await sleep(50);
  await app.post(`api/runs/${id}/stop`);
  const events = (await waiting).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(({ n }) => n), events.map((_, i) => i + 3));
  assert.equal(events.at(-1).state, 'review');
  await app.post(`api/runs/${id}/discard`);
});

function endless() {
  const manager = createFakeManager({ run: { state: 'running' } });
  const seen = { sent: 0, ended: false };
  manager.events = async function* (id, from, signal) {
    try {
      for (let n = 1; !signal.aborted && n < 20000; n += 1) {
        seen.sent = n;
        yield { n, at: 0, type: 'output', phase: 'run', stream: 'stdout', text: 'x'.repeat(10000) };
        if (n % 50 === 0) await sleep(1);
      }
    } finally {
      seen.ended = true;
    }
  };
  return { manager, seen };
}

test('a client that reads slowly does not make the server collect output, and leaving ends the stream', async () => {
  const { manager, seen } = endless();
  const target = await open({ manager });
  try {
    const { run } = await (await target.get('api/state')).json();
    const socket = net.connect(target.port, '127.0.0.1');
    socket.pause();
    socket.write(`GET /api/runs/${run.id}/events HTTP/1.1\r\nHost: ${target.host}\r\nAuthorization: ${target.authorization}\r\n\r\n`);
    await sleep(700);
    const held = seen.sent;
    assert.ok(held > 0 && held < 1000, `${held} events of 10 KB were taken from the manager`);
    await sleep(300);
    assert.equal(seen.sent, held, 'the manager is not asked for more');
    assert.equal((await target.get('api/state')).status, 200, 'others are still answered');
    socket.destroy();
    for (let i = 0; i < 100 && !seen.ended; i += 1) await sleep(10);
    assert.equal(seen.ended, true);
  } finally {
    await target.server.close();
  }
});

test('a client that leaves while nothing happens ends the wait of the manager, and is not an error', async () => {
  const manager = createFakeManager({ run: { state: 'running' } });
  let left = false;
  manager.events = async function* events(id, after, signal) {
    yield { n: 1, at: 0, type: 'state', state: 'running' };
    await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
    left = true;
    throw signal.reason;
  };
  const target = await open({ manager });
  try {
    const { run } = await (await target.get('api/state')).json();
    const stream = await target.get(`api/runs/${run.id}/events`);
    const reader = stream.body.getReader();
    await reader.read();
    const printed = target.printed.length;
    await reader.cancel();
    for (let i = 0; i < 100 && !left; i += 1) await sleep(10);
    assert.equal(left, true);
    await sleep(20);
    assert.deepEqual(target.printed.slice(printed), []);
  } finally {
    await target.server.close();
  }
});

test('a stream that fails is cut off, never finished, and the terminal says why', async () => {
  const manager = createFakeManager({ run: { state: 'running' } });
  manager.events = async function* events() {
    yield { n: 1, at: 0, type: 'state', state: 'running' };
    await sleep(20);
    throw new Error('broken \u202E log\nsecond line');
  };
  const target = await open({ manager });
  try {
    const { run } = await (await target.get('api/state')).json();
    await assert.rejects((await target.get(`api/runs/${run.id}/events`)).text());
    assert.ok(target.printed.includes('Unexpected error: broken \\u{202E} log\\u{A}second line'), target.printed.join('\n'));
  } finally {
    await target.server.close();
  }
});

test('an unexpected error is printed even when the client has left', async () => {
  const manager = createFakeManager({ run: { state: 'running' } });
  const called = Promise.withResolvers();
  const gate = Promise.withResolvers();
  manager.stop = async () => { called.resolve(); await gate.promise; throw new Error('stop is broken'); };
  const target = await open({ manager });
  try {
    const { run } = await (await target.get('api/state')).json();
    const leave = new AbortController();
    const answer = fetch(`${target.origin}/api/runs/${run.id}/stop`, {
      method: 'POST', signal: leave.signal, headers: { Origin: target.origin, 'Content-Type': 'application/json', Authorization: target.authorization }, body: '{}',
    }).catch(() => 'left');
    await called.promise;
    leave.abort();
    assert.equal(await answer, 'left');
    await sleep(50);
    gate.resolve();
    await sleep(20);
    assert.ok(target.printed.includes('Unexpected error: stop is broken'));
  } finally {
    await target.server.close();
  }
});

test('close ends open streams', async () => {
  const target = await open({ manager: createFakeManager() });
  const id = await startRun(target, { command: 'forever' });
  const stream = await target.get(`api/runs/${id}/events`);
  const reading = stream.text().then(() => 'finished', () => 'cut off');
  await Promise.race([target.server.close(), sleep(3000, undefined, { ref: false }).then(() => { throw new Error('close is waiting for the stream'); })]);
  assert.equal(await reading, 'cut off');
  await target.manager.stop(id); // the fake run would keep this process alive
});
