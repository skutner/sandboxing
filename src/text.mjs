// Makes hostile text harmless to show. Programs, file names and file contents can carry terminal
// commands, characters that reverse the reading direction, and characters nobody can see.
// This is not HTML escaping: the page only ever uses textContent, so `<script>` stays as it is.

import { StringDecoder } from 'node:string_decoder';

// A sequence longer than this is not removed but shown, so that nothing can hide behind one that
// never ends, and so that a stream never holds back much text.
const LONGEST = 4096;

const CSI = String.raw`(?:\x1b\[|\x9b)[0-?]{0,64}[ -\/]{0,8}`; // colours, cursor movement
const OSC = String.raw`(?:\x1b\]|\x9d)[^\p{Cc}]{0,${LONGEST}}`; // window title, links, clipboard
const STRING = String.raw`(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\p{Cc}]{0,${LONGEST}}`;
const SHORT = String.raw`\x1b[ -\/]{0,8}`; // reset, character sets

const SEQUENCE = [
  String.raw`${CSI}[@-~]`,
  String.raw`${OSC}(?:\x07|\x1b\\|\x9c)`,
  String.raw`${STRING}(?:\x1b\\|\x9c)`,
  String.raw`${SHORT}(?![\[\]PX^_])[0-~]`,
].join('|');

// Everything invisible or blank except the space and the tab: control, format, private and
// unassigned characters, half surrogates, unusual spaces, and characters that draw nothing.
const HIDDEN = String.raw`(?![ \t])[\p{C}\p{Z}\p{DI}\u2800]`;

const IN_ONE_LINE = new RegExp(`(?<sequence>${SEQUENCE})|${HIDDEN}`, 'gu');
const IN_LINES = new RegExp(`(?<sequence>${SEQUENCE})|\\r?\\n|${HIDDEN}`, 'gu');
const ANY_SEQUENCE = new RegExp(SEQUENCE, 'u');
const UNFINISHED = new RegExp(`^(?:${CSI}|${OSC}\\x1b?|${STRING}\\x1b?|${SHORT})$`, 'u');
const INTRODUCER = /[\x1b\x90\x98\x9b\x9d-\x9f]/;

const code = (character) => `\\u{${character.codePointAt(0).toString(16).toUpperCase()}}`;

function replace(match, sequence) {
  if (sequence !== undefined) return '';
  if (match.endsWith('\n')) return '\n';
  // Progress bars return to the start of the line. Show that, and keep each step readable.
  return match === '\r' ? `${code(match)}\n` : code(match);
}

/**
 * One line of text, such as a file name or a message. A line break is shown as a code too, so a
 * name cannot pretend to be two lines. Applying it twice changes nothing.
 * @param {string} text
 */
export function visible(text) {
  return String(text).replace(IN_ONE_LINE, (match, sequence) => (sequence === undefined ? code(match) : ''));
}

/** Text of several lines, such as program output. Line breaks are kept. @param {string} text */
export function visibleLines(text) {
  return String(text).replace(IN_LINES, replace);
}

/**
 * True when visible() would leave something out instead of showing it as a code. A reviewer must
 * be told, because a sequence can hide the text inside it.
 * @param {string} text
 */
export function hasEscapeSequence(text) {
  return ANY_SEQUENCE.test(text);
}

/** Where an unfinished sequence, line break or character starts at the end of `text`. */
function unfinishedAt(text) {
  if (/[\r\ud800-\udbff]$/.test(text) && !/[\ud800-\udbff][\udc00-\udfff]$/.test(text)) {
    return Math.min(text.length - 1, unfinishedSequenceAt(text));
  }
  return unfinishedSequenceAt(text);
}

function unfinishedSequenceAt(text) {
  // The last introducer may be the end of the sequence that the one before it started.
  let start = text.length;
  let end = text.length;
  for (let tries = 0; tries < 2; tries += 1) {
    end -= 1;
    while (end >= 0 && !INTRODUCER.test(text[end])) end -= 1;
    if (end < 0) break;
    if (UNFINISHED.test(text.slice(end))) start = end;
  }
  return start;
}

/**
 * visibleLines() for output that arrives in pieces. Text that could still become an escape
 * sequence or a character is held back until the next piece, or until end().
 * @returns {{ write(piece: Uint8Array | string): string, end(): string }}
 */
export function createVisibleStream() {
  const decoder = new StringDecoder('utf8');
  let held = '';
  return {
    write(piece) {
      const text = held + (typeof piece === 'string' ? piece : decoder.write(Buffer.from(piece)));
      const at = unfinishedAt(text);
      held = text.slice(at);
      return visibleLines(text.slice(0, at));
    },
    end() {
      const text = held + decoder.end();
      held = '';
      return visibleLines(text);
    },
  };
}
