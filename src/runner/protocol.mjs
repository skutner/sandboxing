// Messages between the app and a runner: one line of JSON each. src/contracts.mjs has the types.

import { MAX_MESSAGE_BYTES } from '../contracts.mjs';

const NEWLINE = 10;

/** @param {import('../contracts.mjs').ToRunner | import('../contracts.mjs').FromRunner} message */
export function encode(message) {
  const line = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) throw new RangeError('The message is too long.');
  return line;
}

/**
 * Yields every message. Throws on anything damaged, because a runner that sends it cannot be
 * trusted to report how the run ended.
 * @param {AsyncIterable<Buffer>} stream
 */
export async function* decode(stream) {
  let parts = [];
  let size = 0;
  for await (const chunk of stream) {
    let from = 0;
    for (let to = chunk.indexOf(NEWLINE); to !== -1; to = chunk.indexOf(NEWLINE, from)) {
      const line = Buffer.concat([...parts, chunk.subarray(from, to)]);
      if (line.length >= MAX_MESSAGE_BYTES) throw new RangeError('The message is too long.');
      parts = [];
      size = 0;
      from = to + 1;
      const message = JSON.parse(line.toString('utf8'));
      if (typeof message?.type !== 'string') throw new TypeError('The message has no type.');
      yield message;
    }
    parts.push(chunk.subarray(from));
    size += chunk.length - from;
    if (size >= MAX_MESSAGE_BYTES) throw new RangeError('The message is too long.');
  }
  if (size > 0) throw new TypeError('The last message was cut off.');
}

/**
 * Why a run ended, as one of ENDINGS. A limit that was reached comes first, because it is the
 * cause even when the user pressed Stop at the same moment.
 * @param {object | undefined} ended the runner's last message
 * @param {string} [asked] why the app asked the runner to stop
 * @param {{ log?: string }} [more] what the runner itself complained about. On Windows it shares
 *   the memory limit with the program, so it can run out of memory before it can say so. Node
 *   then names itself or its heap, which is tiny in the runner and only fails to grow at that limit.
 */
export function endingOf(ended, asked, { log = '' } = {}) {
  if (ended?.stoppedFor) return ended.stoppedFor;
  if (ended?.timedOut) return 'time';
  if (!ended && /(process|heap) out of memory/.test(log)) return 'memory';
  if (asked) return asked;
  // After an error nobody knows how far the command came, so this is not a normal end.
  return ended && !ended.error ? 'exited' : 'runner-lost';
}
