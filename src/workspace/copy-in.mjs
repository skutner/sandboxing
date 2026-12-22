// Makes the disposable copy of a project, and keeps every original as a blob.

import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../contracts.mjs';
import {
  Unreadable, big, blobPath, byPath, contains, explain, inside, linkTarget, snapshot, storeFile, walk, writeJson,
} from './files.mjs';
import { foldName, looksLikeSource } from './risky.mjs';

const windows = process.platform === 'win32';
const badSource = (message) => new AppError('bad-request', message, { field: 'source' });

/** Returns the real path of a folder that may be copied, or refuses it. */
async function checkSource(source, root) {
  if (source?.kind !== 'folder' || typeof source.path !== 'string' || !path.isAbsolute(source.path)) {
    throw badSource('Choose a folder by its full path.');
  }
  let folder;
  let stat;
  try {
    folder = await fs.realpath(source.path);
    stat = await fs.stat(folder, big);
  } catch (cause) {
    throw new AppError('bad-request', 'This folder does not exist or cannot be opened.', { field: 'source', cause });
  }
  if (!stat.isDirectory()) throw badSource('This is not a folder.');
  const parent = path.dirname(folder);
  if (parent === folder || (await fs.stat(parent, big)).dev !== stat.dev) throw badSource('This is a whole disk. Choose a project folder.');
  for (const home of new Set([os.homedir(), os.userInfo().homedir])) {
    const real = await fs.realpath(home).catch(() => null);
    if (real !== null && (await contains(folder, real))) throw badSource('This folder contains your home folder. Choose a project folder.');
  }
  if ((await contains(folder, root)) || (await contains(root, folder))) throw badSource('This folder overlaps the folder this app works in.');
  return folder;
}

/** Git's own data and files that usually hold passwords. Case and Unicode form do not matter. */
export function isHeldBackName(name) {
  // A backup holds the same secret as the file it was made from.
  const folded = foldName(name).replace(/((\.(bak|old|orig|save|backup|copy)|~| copy)( ?\d+)?)+$/, '');
  if (folded === '.git' || ['.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.pgpass', '.htpasswd', 'credentials.json', 'kubeconfig'].includes(folded)) return true;
  if (/^secrets\.(ya?ml|json|toml)$|\.tfvars(\.json)?$/.test(folded) || folded.startsWith('.dev.vars')) return !/(^|[._-])(example|sample|template|dist)([._-]|$)/.test(folded);
  if (folded.startsWith('.env')) return !/[._-](example|sample|template|dist)$/.test(folded);
  if (folded.endsWith('.env')) return !/(^|[._-])(example|sample|template|dist)\.env$/.test(folded);
  // Keys are often kept as id_rsa_work or id_rsa.2024. Public keys, notes and code are not secret.
  if (/^id_(rsa|dsa|ecdsa|ed25519)(?![a-z0-9])/.test(folded)) return !/\.(pub|md)$/.test(folded) && !looksLikeSource(folded);
  return /\.(pem|key|p12|pfx|ppk|jks|keystore)$|\.tfstate(\.|$)/.test(folded);
}

/**
 * A private key under any other name, also as a text inside JSON, as in the key files of cloud
 * services. Inside JSON the key itself must follow, so a text that only names the header passes.
 */
export function holdsPrivateKey(start) {
  const text = start.subarray(0, 4096).toString('latin1').replace(/^\u00EF\u00BB\u00BF/, '');
  if (/^\s*(-----BEGIN [A-Z0-9 ]*PRIVATE KEY|PuTTY-User-Key-File)/.test(text)) return true;
  return /^\s*[{[]/.test(text) && /"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\\r|\\n)+(?:Proc-Type|[A-Za-z0-9+/=]{3,}(?:["\\]|$))/.test(text);
}

/** Yarn's settings file is ordinary, except with a password in it instead of a variable's name. */
export function holdsYarnToken(name, start) {
  return foldName(name) === '.yarnrc.yml' && /^\s*["']?npmAuth(Token|Ident)["']?\s*:\s*["']?(?!\$\{)[^\s"'#]/m.test(start.toString('latin1'));
}

/**
 * True when a link cannot lead out of the project: relative, with `..` only at the start and
 * no more of them than the link's depth. `a/../../x` looks contained, but can escape through
 * a second link.
 */
export function isContainedLink(link, target) {
  if (target === '' || target.startsWith('/')) return false;
  const parts = target.split('/').filter((part) => part !== '' && part !== '.');
  const ups = parts.findIndex((part) => part !== '..');
  const count = ups === -1 ? parts.length : ups;
  return !parts.slice(count).includes('..') && count <= link.split('/').length - 1;
}

/** The disk just said that a name is taken. Only a name it treats as equal can be the cause. */
async function clash(destination, relative) {
  const key = (name) => name.normalize('NFD').toUpperCase().normalize('NFD');
  const name = path.basename(destination);
  const names = await fs.readdir(path.dirname(destination));
  const other = names.find((taken) => taken !== name && key(taken) === key(name)) ?? 'another file';
  const folder = relative.slice(0, relative.length - name.length);
  return badSource(`"${folder}${other}" and "${relative}" differ only by case, and this disk cannot hold both. Rename one of them.`);
}

/**
 * Copies a folder into `work`. Not repeatable: on an error, remove the run.
 * @param {{ source: import('../contracts.mjs').Source, paths: import('../contracts.mjs').RunPaths,
 *   signal?: AbortSignal, caps?: object, minFreeMb?: number }} request
 * @returns {Promise<{ baseline: import('../contracts.mjs').Manifest,
 *   skipped: import('../contracts.mjs').Skipped[], heldBack: string[] }>}
 *   `baseline` is also saved at `paths.baseline`
 */
export async function copyIn({ source, paths, signal, caps, minFreeMb }) {
  const from = await checkSource(source, paths.root);
  const files = [];
  const folders = [];
  const found = [];
  const links = [];
  const heldBack = [];
  const skipped = [];

  /** Creates one entry in `work`. The disk itself decides whether two names clash. */
  const place = async (relative, create) => {
    const destination = inside(paths.work, relative);
    try {
      await create(destination);
    } catch (error) {
      if (error.code === 'EEXIST') throw await clash(destination, relative);
      if (error.code === 'ENAMETOOLONG') throw new Unreadable('Its path is too long to copy.');
      throw error;
    }
  };

  try {
    skipped.push(...(await walk(from, {
      caps,
      minFreeMb,
      signal,
      async visit({ path: relative, full, kind, stat, budget }) {
        if (isHeldBackName(path.basename(full))) {
          heldBack.push(relative);
          return false;
        }
        if (kind === 'folder') {
          await place(relative, (destination) => fs.mkdir(destination, { mode: 0o700 }));
          folders.push(relative);
        } else if (kind === 'file') {
          const stored = await storeFile({ full, stat, paths, budget, signal, holdBack: (start) => holdsPrivateKey(start) || holdsYarnToken(path.basename(full), start) });
          if (stored === null) {
            heldBack.push(relative);
            return false;
          }
          const { hash, size, executable } = stored;
          await place(relative, async (destination) => {
            // Takes no extra space where the disk can share contents between files.
            await fs.copyFile(blobPath(paths, hash), destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            await fs.chmod(destination, executable ? 0o700 : 0o600);
          });
          files.push({ path: relative, hash, size, executable });
        } else {
          if (windows) throw new Unreadable('Links are not copied on Windows.');
          const target = await linkTarget(full);
          if (!isContainedLink(relative, target)) throw new Unreadable('It is a link that leads, or could lead, out of the project.');
          found.push({ path: relative, target });
        }
        return true;
      },
    })));
    // Links come last, so that nothing above is ever written through one.
    for (const link of found) {
      try {
        await place(link.path, (destination) => fs.symlink(link.target, destination));
        links.push(link);
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        skipped.push({ path: link.path, reason: error.message });
      }
    }
    const baseline = { files: files.sort(byPath), links: links.sort(byPath), folders: folders.sort() };
    await writeJson(paths.baseline, baseline);
    return { baseline, skipped: skipped.sort(byPath), heldBack: heldBack.sort() };
  } catch (error) {
    throw explain(error);
  }
}

/**
 * Records a project that was extracted straight into `work`. Every file is stored.
 * Call it only after `killRun` confirmed that extraction has ended. Throws `too-large` over a
 * cap or over `maxBytes`, and `low-space` with less than `minFreeMb` (1024) left on the disk.
 * @returns {Promise<{ baseline: import('../contracts.mjs').Manifest, skipped: import('../contracts.mjs').Skipped[] }>}
 */
export async function readBaseline({ paths, signal, caps, maxBytes, minFreeMb }) {
  try {
    const { files, links, folders, skipped } = await snapshot(paths.work, { paths, caps, maxBytes, minFreeMb, signal });
    const baseline = { files: files.map(({ path: name, hash, size, executable }) => ({ path: name, hash, size, executable })), links, folders };
    await writeJson(paths.baseline, baseline);
    return { baseline, skipped };
  } catch (error) {
    throw explain(error);
  }
}
