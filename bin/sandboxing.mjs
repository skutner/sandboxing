#!/usr/bin/env node
// Starts the app: node bin/sandboxing.mjs [--port <number>] [--no-browser]

import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { openManager } from '../src/runs/manager.mjs';
import { startServer } from '../src/server/http.mjs';
import { visible } from '../src/text.mjs';

const say = (line) => console.log(visible(line));
/** `npm start` passes Ctrl+C on, so one press can arrive twice. */
const SAME_PRESS_MS = 1000;

function readOptions() {
  try {
    const { values } = parseArgs({ options: { port: { type: 'string', default: '0' }, 'no-browser': { type: 'boolean', default: false } } });
    const port = Number(values.port);
    if (/^\d+$/.test(values.port) && port <= 65535) return { port, browser: !values['no-browser'] };
  } catch { /* handled below */ }
  console.error('Usage: node bin/sandboxing.mjs [--port <number from 0 to 65535>] [--no-browser]');
  process.exit(2);
}

/** Opens the plain address. The code is never part of it, because other users can read it there. */
function openBrowser(url) {
  const [file, ...args] = {
    darwin: ['/usr/bin/open', url],
    win32: [`${process.env.SystemRoot}\\System32\\rundll32.exe`, 'url.dll,FileProtocolHandler', url],
  }[process.platform] ?? ['/usr/bin/xdg-open', url];
  const child = spawn(file, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // the address is on the terminal too
  child.unref();
}

const options = readOptions();
let server;
let stopping;
let failure; // why the app could not start

async function stop() {
  if (stopping !== undefined) {
    if (performance.now() - stopping > SAME_PRESS_MS) process.exit(130);
    return;
  }
  stopping = performance.now();
  say('Stopping. Press Ctrl+C again to quit at once; the next start then cleans up.');
  const manager = await opening.catch((error) => { failure = error; });
  await server?.close();
  await manager?.close();
  const run = manager?.state().run;
  if (run?.state === 'stuck') {
    say('Some programs of the last run may still be running.');
    // Without a readable record the next start cannot end them either. The problem says what to do.
    say(run.canRetry ? 'Start the app again to end them.' : run.problem);
  }
  if (failure) console.error(visible(failure.message));
  process.exit(failure ? 1 : 0);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
// When the terminal window is closed, writing to it fails. The run must still be stopped cleanly.
for (const stream of [process.stdin, process.stdout, process.stderr]) stream.on('error', () => {});

say('Testing what this computer can enforce. This takes a few seconds.');
const opening = openManager();
try {
  const manager = await opening;
  if (stopping === undefined) {
    server = await startServer({ manager, port: options.port, print: say });
    server.newCode();
    say('Press Enter for a new code, and Ctrl+C to stop.');
    process.stdin.on('data', () => server.newCode());
    if (options.browser) openBrowser(server.url);
  }
} catch (error) {
  failure = error;
  if (stopping === undefined) { // otherwise stop() reports it
    console.error(visible(error.message));
    await opening.then((manager) => manager.close(), () => {});
    process.exit(1);
  }
}
