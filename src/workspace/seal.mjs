// Turns what a finished run left behind into a fixed list of changes. The blobs and that list
// are the only truth afterwards: nothing reads the run's folders again.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../contracts.mjs';
import { byPath, clearPartialBlobs, explain, lstatOrNull, readJson, snapshot, writeJson } from './files.mjs';
import { risksOf } from './risky.mjs';
import { checkIdentities, unlockBox } from './state-root.mjs';

const LINKS_STAY = 'Links are never kept.';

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
    await fs.rename(paths.box, paths.sealed);
  } else if ((await lstatOrNull(paths.box)) !== null) {
    throw new AppError('failed', 'The run has two sets of folders, so the app will not review it.');
  }
  await checkIdentities(paths, identities, paths.sealed);
}

/** Compares the sealed tree with the baseline. */
function compare(baseline, found, github) {
  const files = new Map(baseline.files.map((file) => [file.path, file]));
  const links = new Map(baseline.links.map((link) => [link.path, link.target]));
  const seen = new Set();
  const changes = [];

  for (const { path: name, hash, size, executable, program } of found.files) {
    seen.add(name);
    const old = files.get(name);
    const wasLink = links.has(name);
    const kind = old ? (old.hash === hash && old.executable === executable ? 'unchanged' : 'changed') : wasLink ? 'changed' : 'added';
    if (kind === 'unchanged' && !github) continue;
    const change = { path: name, kind, size, hash, before: old?.hash ?? null, executable, risks: risksOf(name, { executable, program }), keepable: true };
    // In the user's folder this path is still a link, and Keep never touches links.
    if (wasLink && !github) Object.assign(change, { keepable: false, reason: `It replaced a link. ${LINKS_STAY}` });
    changes.push(change);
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
  return changes.sort(byPath).map((change, i) => ({ n: i + 1, ...change }));
}

/**
 * Seals a run. Call it only after `killRun` confirmed that the run has ended. After a crash at
 * any step, call it again: a finished seal is returned as it was saved.
 * @param {{ paths: import('../contracts.mjs').RunPaths, identities: object,
 *   baseline: import('../contracts.mjs').Manifest, sourceKind: 'folder' | 'github',
 *   signal?: AbortSignal, caps?: object }} request
 * @returns {Promise<import('../contracts.mjs').Seal & { sourceKind: string }>}
 */
export async function seal({ paths, identities, baseline, sourceKind, signal, caps }) {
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
      found = await snapshot(path.join(paths.sealed, 'work'), { paths, caps, signal });
    } catch (error) {
      if (error.code !== 'too-large') throw error;
    }
    const content = {
      sourceKind,
      changes: found ? compare(baseline, found, sourceKind === 'github') : [],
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
