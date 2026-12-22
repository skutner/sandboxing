// Turns what a finished run left behind into a fixed list of changes. The blobs and that list
// are the only truth afterwards: nothing reads the run's folders again.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../contracts.mjs';
import { MAX_LINES, diffOf } from './diff.mjs';
import { byPath, clearPartialBlobs, explain, lstatOrNull, readJson, renamePatiently, runAll, snapshot, writeJson } from './files.mjs';
import { NOT_SHOWN, TURNED_BINARY, folderOfHead, looksLikeSource, repositoryRisk, risksOf } from './risky.mjs';
import { checkIdentities, unlockBox } from './state-root.mjs';

const LINKS_STAY = 'Links are never kept.';
const MAX_COMPARED = 128 * 1048576; // bytes of source code; a hostile project can make each comparison slow

/** The id of a seal covers everything a person reviews and everything Keep acts on. */
export function sealIdOf({ sourceKind, changes, skipped, tooLarge }) {
  return createHash('sha256').update(JSON.stringify({ sourceKind, changes, skipped, tooLarge })).digest('hex');
}

/**
 * Renames `box` to `sealed`, a path that was never granted. This stops new access by path, but
 * a surviving process can still write to files it has open. Works again after a crash.
 */
async function moveAway(paths, identities) {
  const moved = (await lstatOrNull(paths.sealed)) !== null;
  if (!moved) {
    await checkIdentities(paths, identities);
    await unlockBox(paths);
    await renamePatiently(paths.box, paths.sealed);
  } else if ((await lstatOrNull(paths.box)) !== null) {
    throw new AppError('failed', 'The run has two sets of folders, so the app will not review it.');
  }
  await checkIdentities(paths, identities, paths.sealed);
}

/**
 * Compares the sealed tree with the baseline. `unsure` holds the paths and sizes of the changes
 * that a diff may not be able to show; see flagHidden(), which also limits how many are compared.
 */
function compare(baseline, found, github) {
  const files = new Map(baseline.files.map((file) => [file.path, file]));
  const links = new Map(baseline.links.map((link) => [link.path, link.target]));
  const seen = new Set();
  const unsure = new Map();
  const changes = [];

  for (const { path: name, hash, size, executable, program, text } of found.files) {
    seen.add(name);
    const old = files.get(name);
    const wasLink = links.has(name);
    const kind = old ? (old.hash === hash && old.executable === executable ? 'unchanged' : 'changed') : wasLink ? 'changed' : 'added';
    if (kind === 'unchanged' && !github) continue;
    const change = { path: name, kind, size, hash, before: old?.hash ?? null, executable, risks: risksOf(name, { executable, program }), keepable: true };
    // In the user's folder this path is still a link, and Keep never touches links.
    if (wasLink && !github) Object.assign(change, { keepable: false, reason: `It replaced a link. ${LINKS_STAY}` });
    changes.push(change);
    if (kind === 'unchanged') continue;
    const source = looksLikeSource(name);
    // Of the old side only the size is known here. If it is not text, there is nothing to compare with.
    if (old) {
      if (source || !text) unsure.set(name, size + old.size);
    // A new file always fits when it has fewer bytes than a diff may have lines. One that is flagged
    // already needs no second look.
    } else if (source && (!text || size >= MAX_LINES) && change.risks.length === 0) unsure.set(name, size);
  }
  for (const { path: name, target } of found.links) {
    seen.add(name);
    const same = links.get(name) === target;
    if (same && !github) continue;
    const kind = same ? 'unchanged' : links.has(name) || files.has(name) ? 'changed' : 'added';
    changes.push({
      path: name, kind, size: 0, hash: null, before: files.get(name)?.hash ?? null, executable: false,
      risks: risksOf(name), keepable: false, reason: `A link to "${target}". ${LINKS_STAY}`,
    });
  }

  // What could not be read is unknown, not deleted. That includes everything inside a folder
  // that could not be listed.
  const unknown = new Set(found.skipped.map((entry) => entry.path));
  const isUnknown = (name) => {
    if (unknown.has('')) return true;
    for (let end = name.length; end > 0; end = name.lastIndexOf('/', end - 1)) if (unknown.has(name.slice(0, end))) return true;
    return false;
  };
  for (const old of baseline.files) {
    if (seen.has(old.path) || isUnknown(old.path)) continue;
    const change = { path: old.path, kind: 'deleted', size: old.size, hash: null, before: old.hash, executable: old.executable, risks: risksOf(old.path), keepable: !github };
    if (github) change.reason = 'There is nothing to delete in a new folder.';
    changes.push(change);
  }
  for (const link of baseline.links) {
    if (seen.has(link.path) || isUnknown(link.path)) continue;
    changes.push({
      path: link.path, kind: 'deleted', size: 0, hash: null, before: null, executable: false,
      risks: risksOf(link.path), keepable: false, reason: `A link to "${link.target}". ${LINKS_STAY}`,
    });
  }

  // Git's settings can be changed next to a HEAD that was there before and is not in this list.
  const heads = new Set([...found.files, ...found.links, ...baseline.files, ...baseline.links].map((entry) => folderOfHead(entry.path)).filter((folder) => folder !== null));
  for (const change of changes) change.risks = [...new Set([...change.risks, ...repositoryRisk(change.path, heads)])];
  return { changes: changes.sort(byPath).map((change, i) => ({ n: i + 1, ...change })), unsure };
}

/**
 * Adds a risk where a person cannot see what they would keep: text that became binary, and
 * source code whose diff is cut or missing. After a lot of large source files the rest is
 * flagged without a comparison.
 */
async function flagHidden(paths, { changes, unsure }, signal) {
  const candidates = [];
  let compared = 0;
  for (const change of changes) {
    if (!unsure.has(change.path)) continue;
    if (looksLikeSource(change.path)) compared += Math.min(unsure.get(change.path), 2 * 1048576);
    if (looksLikeSource(change.path) && compared > MAX_COMPARED) change.risks.push(NOT_SHOWN);
    else candidates.push(change);
  }
  await runAll(candidates, async (change) => {
    signal?.throwIfAborted();
    const diff = await diffOf({ paths, change });
    if (diff.complete) return;
    const wasText = change.before !== null && (await diffOf({ paths, change: { kind: 'deleted', hash: null, before: change.before } })).kind !== 'binary';
    if (diff.kind === 'binary' && wasText) change.risks.push(TURNED_BINARY);
    if (looksLikeSource(change.path)) change.risks.push(NOT_SHOWN);
  }, 8);
}

/**
 * Seals a run. Call it only after `killRun` confirmed that the run has ended. After a crash at
 * any step, or after an error, call it again: a finished seal is returned as it was saved.
 * @param {{ paths: import('../contracts.mjs').RunPaths, identities: object,
 *   baseline: import('../contracts.mjs').Manifest, sourceKind: 'folder' | 'github',
 *   signal?: AbortSignal, caps?: object, maxBytes?: number, minFreeMb?: number }} request
 *   `maxBytes`: the most the project may hold now, which is the size of the baseline plus the
 *   disk limit of the run. A sparse file takes no space until it is read, and then all of it.
 *   Over `maxBytes` the seal is `tooLarge`, for good. With less than `minFreeMb` (1024) left on
 *   the disk it throws `low-space` and saves nothing, because the user can free some space.
 * @returns {Promise<import('../contracts.mjs').Seal & { sourceKind: string }>}
 */
export async function seal({ paths, identities, baseline, sourceKind, signal, caps, maxBytes, minFreeMb }) {
  if (sourceKind !== 'folder' && sourceKind !== 'github') throw new AppError('failed', 'The kind of project is not known.');
  const saved = await readJson(paths.seal);
  if (saved !== null) {
    if (sealIdOf(saved) !== saved.sealId) throw new AppError('failed', 'The saved review is damaged.');
    return saved;
  }
  try {
    await moveAway(paths, identities);
    await clearPartialBlobs(paths);
    let found = null;
    try {
      found = await snapshot(path.join(paths.sealed, 'work'), { paths, caps, maxBytes, minFreeMb, signal });
    } catch (error) {
      if (error.code !== 'too-large') throw error;
    }
    const compared = found ? compare(baseline, found, sourceKind === 'github') : { changes: [], unsure: new Map() };
    await flagHidden(paths, compared, signal);
    const content = {
      sourceKind,
      changes: compared.changes,
      skipped: found?.skipped ?? [],
      tooLarge: found === null,
    };
    const result = { sealId: sealIdOf(content), ...content };
    await writeJson(paths.seal, result);
    return result;
  } catch (error) {
    throw explain(error);
  }
}
