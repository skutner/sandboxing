// Who may use the server. A one-time code, read from the terminal and typed into the page, is
// exchanged for a token. Neither ever appears in an address or on a command line.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 characters, none that look alike
const CODE_LENGTH = 8;
const GUESS_INTERVAL_MS = 1000;

const digest = (text) => createHash('sha256').update(text).digest();

/** @param {{ now?: () => number }} [options] `now` must never go backwards */
export function createAuth({ now = () => performance.now() } = {}) {
  let codeDigest = null;
  let lastGuess = -Infinity;
  const tokenDigests = [];

  return {
    /** Replaces any code that was not used yet. */
    newCode() {
      const code = Array.from(randomBytes(CODE_LENGTH), (byte) => ALPHABET[byte % ALPHABET.length]).join('');
      codeDigest = digest(code);
      return code;
    },

    /**
     * One guess per second for everyone together, so that another user of this computer cannot
     * try many codes. A guess that comes too early is not compared at all.
     * @param {string} typed
     * @returns {{ token: string } | { refused: 'wrong' | 'too-fast' }}
     */
    exchange(typed) {
      const time = now();
      if (time - lastGuess < GUESS_INTERVAL_MS) return { refused: 'too-fast' };
      lastGuess = time;
      const given = digest(typed.replace(/[\s-]/g, '').toUpperCase());
      if (codeDigest === null || !timingSafeEqual(given, codeDigest)) return { refused: 'wrong' };
      codeDigest = null;
      const token = randomBytes(32).toString('base64url');
      tokenDigests.push(digest(token));
      return { token };
    },

    /** @param {string | undefined} header the Authorization header */
    accepts(header) {
      const token = /^Bearer ([\w-]{43})$/.exec(header ?? '')?.[1];
      if (token === undefined) return false;
      const given = digest(token);
      return tokenDigests.some((known) => timingSafeEqual(given, known));
    },
  };
}
