// Runs one sandboxed command under limits. It is a separate process, so that the limits
// never apply to the app itself.
//
// Linux:   the app starts this file inside a systemd scope that has the limits.
// Windows: this process joins a limited Job Object before the engine starts anything.
// macOS:   a watcher thread stops the run when it goes over.
//
// It talks to the app over its input and output, see protocol.mjs. The end of the input means
// that the app died. Then the run ends too, and this process exits within 5 seconds.

import { EngineError } from '../contracts.mjs';
import { start } from '../engine/mxc.mjs';
import { applyInRunner, killRun, refFor, requireLimits } from '../limits/index.mjs';
import { decode, encode } from './protocol.mjs';

const EXIT_MS = 4000;
const MAX_CHUNK = 262144;

let run;
let marker;
let stopping = false;
let appIsGone = false;

function stopRun() {
  if (stopping) return;
  stopping = true;
  // The engine can take long to confirm. The app checks again after this process is gone.
  setTimeout(() => process.exit(1), EXIT_MS).unref();
  endCommand();
}

function endCommand() {
  try {
    run?.kill();
  } catch { /* the app ends whatever is left */ }
}

process.stdout.on('error', () => { appIsGone = true; stopRun(); });
const outputClosed = new Promise((resolve) => { process.stdout.once('close', resolve); });

async function send(message) {
  if (appIsGone) return;
  if (process.stdout.write(encode(message))) return;
  await Promise.race([outputClosed, new Promise((resolve) => { process.stdout.once('drain', resolve); })]);
}

async function forward(name, stream) {
  if (!stream) return;
  for await (const chunk of stream) {
    for (let at = 0; at < chunk.length; at += MAX_CHUNK) {
      await send({ type: 'output', stream: name, base64: chunk.subarray(at, at + MAX_CHUNK).toString('base64') });
    }
  }
}

/** Every limit that was asked for must be in force before the command starts. */
function confirmLimits(asked, actual) {
  for (const name of ['memoryMb', 'cpuPercent', 'maxProcesses']) {
    if (asked[name] !== undefined && !(Math.abs(actual[name] - asked[name]) < 0.5)) {
      throw new EngineError('refused', `This computer did not apply the limit "${name}", so the command was not started.`);
    }
  }
}

const describeError = (error) => (error instanceof EngineError
  ? { kind: error.kind, message: error.message }
  : { kind: 'failed', message: `The run could not be managed: ${error?.message ?? error}`.slice(0, 1000) });

async function execute({ spec, limits }) {
  const ended = { type: 'ended', exitCode: null, timedOut: false, stoppedFor: null, usage: {}, warnings: [] };
  let applied;
  let startedAt = Infinity;
  try {
    marker = refFor(spec.marker).marker;
    requireLimits(limits);
    applied = await applyInRunner(marker, limits);
    const actual = applied.readBack();
    confirmLimits(limits, actual);
    await send({ type: 'ready', limits: actual });
    if (stopping) return ended;

    startedAt = performance.now();
    run = await start(spec);
    if (stopping) endCommand(); // the request to stop came while the engine was starting
    if (!applied.includes(run.pid)) {
      endCommand();
      throw new EngineError('refused', 'The command did not come under the limits, so it was stopped.');
    }
    const output = Promise.all([forward('stdout', run.stdout), forward('stderr', run.stderr)]);
    output.catch(() => {});
    const result = await Promise.race([run.wait(), applied.failed]);
    ended.exitCode = result.exitCode;
    ended.timedOut = result.timedOut;
    ended.warnings = result.warnings;
    // A process that outlives the command can keep the output open.
    await Promise.race([output, new Promise((resolve) => { setTimeout(resolve, 2000); })]);
  } catch (error) {
    endCommand();
    ended.error = describeError(error);
    // The engine reports an error when it cannot confirm the end after the time was over.
    ended.timedOut = performance.now() - startedAt >= spec.timeoutMs;
  }
  try {
    run?.close();
  } catch { /* the app ends whatever is left */ }
  try {
    const { stoppedFor = null, ...usage } = (await applied?.finish()) ?? {};
    Object.assign(ended, { stoppedFor, usage });
  } catch (error) {
    ended.error ??= describeError(error);
  }
  return ended;
}

let work;
try {
  for await (const message of decode(process.stdin)) {
    if (message.type === 'start' && !work) {
      work = execute(message).then(async (ended) => {
        await send(ended);
        await finish();
      });
    } else if (message.type === 'stop') {
      stopRun();
    }
  }
} catch { /* a damaged message is handled like the end of the input */ }
appIsGone = true;
stopRun();
await finish();

async function finish() {
  // Without the app, nobody else looks for processes that outlived the command.
  if (appIsGone && marker && process.platform === 'darwin') await killRun({ marker });
  await new Promise((resolve) => { process.stdout.write('', resolve); });
  process.exit(0);
}
