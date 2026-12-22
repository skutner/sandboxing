// The local web server: who may talk to it, and how every answer leaves it. What the calls do is
// in api.mjs. docs/SPEC.md, "Local web server", names the threat behind each check.

import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { AppError, ERROR_STATUS } from '../contracts.mjs';
import { visible } from '../text.mjs';
import { createApi } from './api.mjs';
import { createAuth } from './auth.mjs';

const ADDRESS = '127.0.0.1';
const MAX_BODY_BYTES = 64 * 1024;

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'same-origin', // with no-referrer a browser may send `Origin: null` to us too
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// The only files the server can send. A request path is looked up here and never joined to a folder.
const PAGE_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

/** An answer that is about the connection, not about a run, so contracts.mjs has no code for it. */
class Refusal extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {object} options
 * @param {import('../contracts.mjs').RunManager} options.manager
 * @param {number} [options.port] 0 picks a free one
 * @param {(line: string) => void} [options.print] writes a line to the terminal
 * @param {{ requestMs?: number }} [options.timeouts] how long a client may take to send a request
 * @returns {Promise<{ url: string, newCode(): string, close(): Promise<void> }>}
 */
export async function startServer({ manager, port = 0, print = console.log, timeouts: { requestMs = 10000 } = {} }) {
  const auth = createAuth();
  const api = createApi({ manager });
  const files = new Map([...PAGE_FILES].map(([path, [name, type]]) => (
    [path, { type, content: fs.readFileSync(new URL(`page/${name}`, import.meta.url)) }])));
  const say = (line) => print(visible(line));
  let host;

  const server = createServer({
    requireHostHeader: false, // a missing Host gets the same 421 as a wrong one
    headersTimeout: requestMs,
    requestTimeout: requestMs,
    connectionsCheckingInterval: Math.min(1000, requestMs),
  }, async (request, response) => {
    try {
      await answer(request, response);
    } catch (error) {
      // A client that left, or was cut off for being slow, is not a fault of the app.
      if (!(error?.code === 'ECONNRESET' && request.destroyed)) sendError(response, error);
    }
  });
  server.maxConnections = 100;

  async function answer(request, response) {
    const hosts = request.headersDistinct.host ?? [];
    if (hosts.length !== 1 || hosts[0] !== host) {
      throw new Refusal(421, 'wrong-host', `Open this page at http://${host}/.`);
    }
    if (request.method !== 'GET') {
      if (request.headers.origin !== `http://${host}`) {
        throw new Refusal(403, 'wrong-origin', 'This request did not come from the app’s own page.');
      }
      if (!/^application\/json(?:; ?charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) {
        throw new Refusal(415, 'not-json', 'Send the request as JSON.');
      }
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      throw new Refusal(405, 'wrong-method', 'This address does not accept that kind of request.');
    }

    const [path, query = ''] = request.url.split('?', 2);
    if (!path.startsWith('/api/')) {
      const file = request.method === 'GET' ? files.get(path) : undefined;
      if (!file) throw new AppError('not-found', 'There is no such page.');
      send(response, 200, file.type, file.content);
      return;
    }
    if (path === '/api/session' && request.method === 'POST') {
      sendJson(response, 200, exchange(await readJson(request)));
      return;
    }
    if (!auth.accepts(request.headers.authorization)) {
      throw new Refusal(401, 'signed-out', 'Sign in with a code from the terminal.');
    }

    const closed = new AbortController();
    response.on('close', () => closed.abort());
    const result = await api({
      method: request.method,
      path,
      query: new URLSearchParams(query),
      body: request.method === 'POST' ? await readJson(request) : undefined,
      signal: closed.signal,
    });
    if (result.lines) await sendLines(response, result.lines, closed.signal);
    else sendJson(response, result.status, result.body);
  }

  function exchange({ code }) {
    if (typeof code !== 'string' || code.length > 100) {
      throw new AppError('bad-request', 'Type the code from the terminal.', { field: 'code' });
    }
    const result = auth.exchange(code);
    if (result.refused === 'too-fast') throw new Refusal(429, 'too-fast', 'Wait a second, then try again.');
    if (result.refused) {
      throw new Refusal(401, 'wrong-code', 'That code is not right, or it was already used. Press Enter in the terminal to get a new one.');
    }
    return { token: result.token };
  }

  function sendError(response, error) {
    let status = error instanceof Refusal ? error.status : undefined;
    if (error instanceof AppError) status = ERROR_STATUS[error.code];
    const answered = response.headersSent || response.destroyed;
    if (status === undefined || response.headersSent) {
      // The message may hold anything, so the page only hears that something failed.
      // The terminal gets the message as one line, so it cannot pretend to be another message.
      say(`Unexpected error: ${error?.message ?? error}`);
      for (const line of String(error?.stack).split('\n')) if (/^\s+at /.test(line)) say(line);
    }
    if (answered) {
      response.destroy(); // a cut-off stream must not look like a finished one
      return;
    }
    if (status === undefined) {
      sendJson(response, 500, { error: { code: 'failed', message: 'Something went wrong inside the app. The terminal shows the details.' } });
      return;
    }
    if (status === 413) response.setHeader('Connection', 'close');
    const { code, message, field, gaps, conflicts } = error;
    sendJson(response, status, { error: { code, message, field, gaps, conflicts } });
  }

  function newCode() {
    const code = auth.newCode();
    say(`Code for signing in: ${code.slice(0, 4)}-${code.slice(4)} (works once)`);
    return code;
  }

  server.listen(port, ADDRESS);
  await once(server, 'listening').catch((error) => { throw portProblem(error, port); });
  host = `${ADDRESS}:${server.address().port}`;
  const url = `http://${host}/`;
  say(`Open ${url} in your browser.`);

  return {
    url,
    newCode,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections(); // also ends open event streams
      await closed;
    },
  };
}

/** Says in plain words why the server could not start on the chosen port. */
function portProblem(error, port) {
  const why = { EADDRINUSE: 'Another program already uses', EACCES: 'Your computer does not let this app use' }[error.code];
  if (!why) return error;
  return new AppError('unavailable', `${why} port ${port}. Choose another one with --port, or leave --port out to get a free one.`, { cause: error });
}

/** Reads a JSON object. Counts the bytes that really arrive, because a length header can be missing. */
async function readJson(request) {
  const pieces = [];
  let size = 0;
  const tooLarge = () => new AppError('too-large', 'This request is too large. The limit is 64 KB.');
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) throw tooLarge();
  await new Promise((resolve, reject) => {
    request.on('data', (piece) => {
      size += piece.length;
      if (size <= MAX_BODY_BYTES) {
        pieces.push(piece);
        return;
      }
      pieces.length = 0;
      reject(tooLarge()); // what still arrives is thrown away
    });
    request.on('end', resolve);
    request.on('error', reject);
  });
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces)));
  } catch {
    throw new AppError('bad-request', 'The request is not valid JSON.');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AppError('bad-request', 'The request must be a JSON object.');
  }
  return value;
}

/** The only place that writes a complete answer. */
function send(response, status, type, content) {
  if (response.destroyed) return;
  response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(content) });
  response.end(content);
}

function sendJson(response, status, body) {
  send(response, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

/** Streams one JSON object per line. A client that reads slowly slows the source down. */
async function sendLines(response, lines, signal) {
  response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  response.flushHeaders();
  try {
    for await (const line of lines) {
      if (signal.aborted) return;
      if (!response.write(`${JSON.stringify(line)}\n`)) await once(response, 'drain', { signal });
    }
    response.end();
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
