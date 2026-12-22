// Unpacks a GitHub snapshot (.tar.gz) into an empty folder, without its single top folder.
//
//   node extract.mjs <archive> <folder>
//
// It is copied elsewhere and runs in the offline sandbox, so it imports nothing from this
// project. The archive is hostile: anything unsafe or damaged stops the work at once.
//
// Prints one line of JSON and exits 0 only when everything was unpacked:
//   { ok: true, files, folders, bytes, skippedCount, skipped: [{ path, reason }] }
//   { ok: false, code, message, path?, skippedCount, skipped }   what was written so far stays
// `skipped` holds only the first entries when there are very many; `skippedCount` counts all.

import fs from 'node:fs';
import path from 'node:path';
import { createGunzip } from 'node:zlib';

// The same numbers as FILE_CAPS in src/contracts.mjs; a test compares them.
const MAX_ENTRIES = 250000;
const MAX_BYTES = 10 * 1024 ** 3;
const MAX_DEPTH = 200;

const BLOCK = 512;
const MAX_METADATA = 1024 ** 2; // one long name or pax header, which is held in memory
const MAX_PATH = 4096;
const MAX_PADDING = 1024 ** 2; // zeros after the last entry
const MAX_LISTED = 128 * 1024; // characters of JSON for the skipped entries

const windows = process.platform === 'win32';

class Refusal extends Error {
  constructor(code, message, entry) {
    super(message);
    this.code = code;
    this.entry = entry;
  }
}

const damaged = (message = 'The archive is damaged.') => new Refusal('damaged', message);

// ---------------------------------------------------------------------------
// Reading

/** Hands out exact amounts of the unpacked stream, keeping at most one chunk in memory. */
class Reader {
  constructor(stream) {
    this.chunks = stream[Symbol.asyncIterator]();
    this.rest = Buffer.alloc(0);
  }

  /** At most `limit` bytes, or null at the end. */
  async some(limit) {
    while (this.rest.length === 0) {
      const { value, done } = await this.chunks.next();
      if (done) return null;
      this.rest = value;
    }
    const part = this.rest.subarray(0, limit);
    this.rest = this.rest.subarray(part.length);
    return part;
  }

  async each(size, use) {
    for (let left = size; left > 0;) {
      const part = await this.some(left);
      if (!part) throw new Refusal('cut-off', 'The archive is cut off.');
      use?.(part);
      left -= part.length;
    }
  }

  async exactly(size) {
    const parts = [];
    await this.each(size, (part) => parts.push(part));
    return Buffer.concat(parts, size);
  }

  /** The content of an entry, then the filler up to the next block. */
  async content(size, use) {
    await this.each(size, use);
    await this.each((BLOCK - (size % BLOCK)) % BLOCK);
  }
}

// ---------------------------------------------------------------------------
// Tar headers

const isZero = (bytes) => bytes.every((byte) => byte === 0);

/** Text up to the first NUL. Bytes hidden behind it are refused, since readers disagree on them. */
function field(block, start, length) {
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(0);
  if (end === -1) return bytes;
  if (!isZero(bytes.subarray(end))) throw new Refusal('unsafe-name', 'A name contains a NUL character.');
  return bytes.subarray(0, end);
}

function number(block, start, length) {
  const bytes = block.subarray(start, start + length);
  let value;
  if (bytes[0] === 0x80) {
    // GNU: a binary number, for sizes that do not fit in octal digits
    value = bytes.subarray(1).reduce((sum, byte) => sum * 256 + byte, 0);
  } else {
    const digits = /^ *([0-7]+)[ \0]*$/.exec(bytes.toString('latin1'));
    if (digits) value = Number.parseInt(digits[1], 8);
  }
  if (!Number.isSafeInteger(value)) throw damaged();
  return value;
}

function parseHeader(block) {
  let sum = 8 * 0x20; // the checksum field itself counts as spaces
  for (let i = 0; i < BLOCK; i += 1) if (i < 148 || i >= 156) sum += block[i];
  if (sum !== number(block, 148, 8)) throw damaged();

  let name = field(block, 0, 100);
  // Only this format has a prefix; GNU archives keep times in the same place.
  if (block.toString('latin1', 257, 263) === 'ustar\0') {
    const prefix = field(block, 345, 155);
    if (prefix.length > 0) name = Buffer.concat([prefix, Buffer.from('/'), name]);
  }
  return { name, mode: number(block, 100, 8), size: number(block, 124, 12), type: String.fromCharCode(block[156] || 0x30) };
}

/** Pax records look like "<length> <key>=<value>\n", where the length covers the whole record. */
function parsePax(bytes) {
  const records = new Map();
  for (let at = 0; at < bytes.length;) {
    const digits = /^([1-9][0-9]{0,7}) /.exec(bytes.toString('latin1', at, at + 9));
    const end = at + Number(digits?.[1]);
    const equals = bytes.indexOf('=', at);
    if (!digits || end > bytes.length || bytes[end - 1] !== 0x0a || equals === -1 || equals >= end) throw damaged();
    const key = bytes.toString('latin1', at + digits[0].length, equals);
    records.set(key, bytes.subarray(equals + 1, end - 1));
    at = end;
  }
  return records;
}

// ---------------------------------------------------------------------------
// Names

const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|(com|lpt)[0-9\u00b9\u00b2\u00b3])[ ]*(\.|$)/i;

/** Splits a full name into its parts, the top folder first. */
function splitName(bytes, isFolder) {
  const name = bytes.toString('utf8');
  const refuse = (code, message) => { throw new Refusal(code, message, name); };
  if (bytes.length > MAX_PATH) refuse('unsafe-name', 'A name is too long.');
  if (name.includes('\0')) refuse('unsafe-name', 'A name contains a NUL character.');
  if (name.includes('\\')) refuse('unsafe-name', 'A name contains a backslash.');
  if (name.startsWith('/')) refuse('unsafe-name', 'A name is an absolute path.');
  const parts = (isFolder && name.endsWith('/') ? name.slice(0, -1) : name).split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') refuse('unsafe-name', 'A name has an empty, "." or ".." part.');
    // Drives and streams (":"), devices, and endings that Windows removes, which changes the name.
    if (windows && (/[<>:"|?*\u0000-\u001f]|[. ]$/.test(part) || WINDOWS_DEVICE.test(part))) {
      refuse('unsafe-name', 'A name is not safe on Windows.');
    }
  }
  if (parts.length - 1 > MAX_DEPTH) refuse('too-deep', `Folders are nested more than ${MAX_DEPTH} deep.`);
  return parts;
}

function isUnicode(bytes) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Unpacking

const SKIPPED_TYPES = {
  1: 'hard link', 2: 'link', 3: 'device', 4: 'device', 6: 'pipe', S: 'sparse file',
};

class Unpacker {
  constructor(folder) {
    this.folder = folder;
    this.known = new Set(['']); // folders made by this script, the only ones it writes into
    this.entries = 0;
    this.total = 0; // declared sizes of all entries, skipped ones and metadata included
    this.result = { files: 0, folders: 0, bytes: 0 };
    this.skipped = [];
    this.skippedCount = 0;
    this.listed = 0;
  }

  countEntry() {
    this.entries += 1;
    if (this.entries > MAX_ENTRIES) throw new Refusal('too-many', `The project has more than ${MAX_ENTRIES} entries.`);
  }

  /** Called before the content is read, so an entry that is too large is never started. */
  countBytes(size) {
    this.total += size;
    if (this.total > MAX_BYTES) throw new Refusal('too-large', 'The project is larger than 10 GB.');
  }

  skip(name, reason) {
    this.skippedCount += 1;
    const item = { path: name, reason };
    this.listed += JSON.stringify(item).length;
    if (this.listed <= MAX_LISTED) this.skipped.push(item);
  }

  create(name, make) {
    try {
      return make(path.join(this.folder, ...name.split('/')));
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Refusal('duplicate', 'Two entries have the same name, or names this disk cannot tell apart.', name);
      }
      // Windows says that the path is not found when it is too long. Its parent was made just before.
      if (error.code === 'ENAMETOOLONG' || (windows && error.code === 'ENOENT')) throw new Refusal('unsafe-name', 'A name is too long for this disk.', name);
      throw error;
    }
  }

  /** Makes every missing folder itself, one by one, so an existing file, link or alias is noticed. */
  makeFolder(name) {
    if (this.known.has(name)) return;
    const parts = name.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const folder = parts.slice(0, i).join('/');
      if (this.known.has(folder)) continue;
      // Folders that are only implied count too, or few entries could make very many of them.
      if (folder !== name) this.countEntry();
      this.create(folder, (target) => fs.mkdirSync(target, { mode: 0o755 }));
      this.known.add(folder);
      this.result.folders += 1;
    }
  }

  async writeFile(name, entry, reader) {
    const parent = name.split('/').slice(0, -1).join('/');
    if (!this.known.has(parent)) {
      this.countEntry();
      this.makeFolder(parent);
    }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const mode = entry.mode & 0o111 ? 0o755 : 0o644;
    const file = this.create(name, (target) => fs.openSync(target, flags, mode));
    try {
      await reader.content(entry.size, (part) => {
        for (let at = 0; at < part.length;) at += fs.writeSync(file, part, at);
      });
    } finally {
      fs.closeSync(file);
    }
    this.result.files += 1;
    this.result.bytes += entry.size;
  }

  async entry(entry, top, reader) {
    const isFolder = entry.type === '5';
    const parts = splitName(entry.name, isFolder);
    if (parts[0] !== (top ?? parts[0]) || (parts.length === 1 && !isFolder)) {
      throw new Refusal('not-a-snapshot', 'The archive does not have a single top folder.', parts.join('/'));
    }
    if (entry.size > 0 && '123456'.includes(entry.type)) throw damaged();
    this.countBytes(entry.size);
    const name = parts.slice(1).join('/');
    if (name !== '' || top !== undefined) this.countEntry(); // the top folder is free only once
    if (name === '') return parts[0];

    const reason = !'05'.includes(entry.type) ? SKIPPED_TYPES[entry.type] ?? 'unknown type'
      : entry.sparse ? 'sparse file'
        : !isUnicode(entry.name) ? 'name is not valid Unicode' : undefined;
    if (reason) {
      this.skip(name, reason);
      await reader.content(entry.size);
    } else if (isFolder) {
      this.makeFolder(name);
    } else {
      await this.writeFile(name, entry, reader);
    }
    return parts[0];
  }

  async run(reader) {
    let top;
    let pending = {}; // metadata for the next entry
    for (;;) {
      const block = await reader.exactly(BLOCK);
      if (isZero(block)) break;
      const header = parseHeader(block);

      if ('gxLK'.includes(header.type)) {
        if (header.size > MAX_METADATA) throw new Refusal('too-large', 'A long name or header is too large.');
        this.countBytes(header.size);
        const data = await reader.exactly(header.size);
        await reader.each((BLOCK - (header.size % BLOCK)) % BLOCK);
        if (header.type === 'g') {
          this.countEntry();
          const records = parsePax(data);
          // A shared name or size makes no sense, and readers disagree on what it means.
          if (['path', 'size', 'linkpath'].some((key) => records.has(key))) throw damaged();
          continue;
        }
        if (pending[header.type]) throw damaged(); // at most one of each, so this always ends
        pending[header.type] = header.type === 'x' ? parsePax(data) : data;
        continue;
      }

      const pax = pending.x ?? new Map();
      if (pax.get('path')?.length > 0) {
        header.name = pax.get('path');
      } else if (pending.L) {
        header.name = pending.L.at(-1) === 0 ? pending.L.subarray(0, -1) : pending.L;
      }
      if (pax.get('size')?.length > 0) {
        const digits = pax.get('size').toString('latin1');
        header.size = Number(digits);
        if (!/^[0-9]+$/.test(digits) || !Number.isSafeInteger(header.size)) throw damaged();
      }
      header.sparse = [...pax.keys()].some((key) => key.startsWith('GNU.sparse.'));
      pending = {};
      top = await this.entry(header, top, reader);
    }

    // Two zero blocks end an archive. Read on to the real end, or the gzip checksum is never checked.
    if (Object.keys(pending).length > 0 || !isZero(await reader.exactly(BLOCK))) throw damaged();
    for (let padding = 0, part; (part = await reader.some(MAX_PADDING));) {
      padding += part.length;
      if (padding > MAX_PADDING || !isZero(part)) throw damaged('There is data after the end of the archive.');
    }
    if (top === undefined) throw new Refusal('not-a-snapshot', 'The archive is empty.');
  }
}

function openFolder(given) {
  const folder = path.resolve(given);
  if (!fs.lstatSync(folder).isDirectory() || fs.readdirSync(folder).length > 0) {
    throw new Refusal('bad-folder', 'The target must be an empty folder.');
  }
  return folder;
}

async function main([archive, target, ...others]) {
  let unpacker;
  let input;
  let gunzip;
  let outcome;
  try {
    if (!archive || !target || others.length > 0) throw new Refusal('usage', 'Usage: node extract.mjs <archive> <folder>');
    unpacker = new Unpacker(openFolder(target));
    input = fs.createReadStream(archive);
    gunzip = createGunzip();
    input.on('error', (error) => gunzip.destroy(error));
    await unpacker.run(new Reader(input.pipe(gunzip)));
    outcome = { ok: true, ...unpacker.result };
  } catch (error) {
    let refusal = error;
    if (error.code === 'Z_BUF_ERROR') refusal = new Refusal('cut-off', 'The archive is cut off.');
    else if (error.code?.startsWith?.('Z_')) refusal = damaged();
    else if (!(error instanceof Refusal)) refusal = new Refusal('failed', `The archive could not be unpacked (${error.code ?? error.name}).`);
    outcome = { ok: false, code: refusal.code, message: refusal.message, path: refusal.entry?.slice(0, MAX_PATH) };
    process.exitCode = 1;
  } finally {
    input?.destroy();
    gunzip?.destroy();
  }
  console.log(JSON.stringify({ ...outcome, skippedCount: unpacker?.skippedCount ?? 0, skipped: unpacker?.skipped ?? [] }));
}

await main(process.argv.slice(2));
