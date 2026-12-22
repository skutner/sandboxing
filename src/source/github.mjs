// Downloads a public GitHub project as a snapshot of its default branch. The archive is only
// stored here, never opened: src/inside/extract.mjs unpacks it inside the sandbox.

import fs from 'node:fs/promises';
import { AppError } from '../contracts.mjs';

const MAX_BYTES = 500 * 1024 ** 2;
const MAX_MS = 5 * 60 * 1000;
const MAX_REDIRECTS = 3;
const HOSTS = new Set(['github.com', 'codeload.github.com']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Matched against the raw text, because the URL class quietly repairs what must be refused:
// it drops ":443", resolves "..", folds case and removes tabs.
const PROJECT_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,104})\/?$/;

/**
 * @param {unknown} text
 * @returns {{ owner: string, repo: string, url: string }}
 */
export function parseGitHubUrl(text) {
  const [, owner, name] = (typeof text === 'string' && PROJECT_URL.exec(text)) || [];
  const repo = name?.replace(/\.git$/, '');
  if (!repo || repo === '.' || repo === '..') {
    throw new AppError('bad-request', 'Enter a GitHub project address like https://github.com/owner/project.', { field: 'source.url' });
  }
  return { owner, repo, url: `https://github.com/${owner}/${repo}` };
}

function redirectTarget(location, from) {
  let url;
  try {
    url = new URL(location, from);
  } catch {
    // handled below, together with a missing location
  }
  if (!location || !url || url.protocol !== 'https:' || !HOSTS.has(url.host) || url.username || url.password) {
    throw new AppError('failed', 'GitHub sent the download to an address that is not allowed.');
  }
  return url.href;
}

function checkStatus(status, project) {
  if (status === 200) return;
  if (status === 404) {
    throw new AppError('not-found', `GitHub has no public project ${project} with files in it. Check the address. Private projects are not supported.`);
  }
  if (status === 401 || status === 403 || status === 451) {
    throw new AppError('failed', `GitHub does not give public access to ${project}. Private projects are not supported.`);
  }
  if (status === 429) throw new AppError('failed', 'GitHub is limiting downloads from this address. Try again later.');
  throw new AppError('failed', `GitHub answered with an error (${status}). Try again later.`);
}

async function open(address, project, signal, fetch) {
  let url = address;
  for (let redirects = 0; ; redirects += 1) {
    // Without "identity", fetch could unpack the body, and the size cap would count the wrong bytes.
    const response = await fetch(url, {
      redirect: 'manual', credentials: 'omit', signal, headers: { 'accept-encoding': 'identity' },
    });
    try {
      if (!REDIRECTS.has(response.status)) {
        checkStatus(response.status, project);
        if ((response.headers.get('content-encoding') ?? 'identity') !== 'identity' || !response.body) {
          throw new AppError('failed', 'GitHub sent the project in an unexpected form.');
        }
        return response;
      }
      if (redirects === MAX_REDIRECTS) throw new AppError('failed', 'GitHub redirected the download too many times.');
      url = redirectTarget(response.headers.get('location'), url);
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    await response.body?.cancel().catch(() => {});
  }
}

/**
 * Saves the project's default branch as a .tar.gz in `file`, which must not exist yet.
 * After any failure the file is gone. When `signal` aborts, its reason is thrown.
 * @param {{ owner: string, repo: string }} project
 * @param {string} file
 * @param {{ signal?: AbortSignal, onProgress?: (bytes: number) => void, fetch?: typeof globalThis.fetch }} [options]
 *   `onProgress` gets the total received so far
 * @returns {Promise<{ bytes: number }>}
 */
export async function downloadSnapshot({ owner, repo }, file, { signal, onProgress, fetch = globalThis.fetch } = {}) {
  // Checked again, so that no caller can put anything else into the address.
  const project = parseGitHubUrl(`https://github.com/${owner}/${repo}`);
  signal?.throwIfAborted();

  const handle = await fs.open(file, 'wx', 0o600);
  const stop = new AbortController();
  const onAbort = () => stop.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  // One deadline for every redirect and the whole body.
  const deadline = setTimeout(() => stop.abort(new AppError('failed', 'The download took longer than 5 minutes and was stopped.')), MAX_MS);

  let bytes = 0;
  let complete = false;
  try {
    if (signal?.aborted) onAbort(); // it was aborted while the file was being opened
    stop.signal.throwIfAborted();
    const tooLarge = () => new AppError('too-large', 'The project is larger than 500 MB, so it was not downloaded.');
    const address = `https://codeload.github.com/${project.owner}/${project.repo}/tar.gz/HEAD`;
    const response = await open(address, `${project.owner}/${project.repo}`, stop.signal, fetch);
    if (Number(response.headers.get('content-length')) > MAX_BYTES) {
      await response.body.cancel().catch(() => {});
      throw tooLarge();
    }
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) throw tooLarge();
      await handle.writeFile(chunk).catch((cause) => {
        throw new AppError('failed', 'The download could not be saved on this computer.', { cause });
      });
      stop.signal.throwIfAborted();
      onProgress?.(bytes);
    }
    stop.signal.throwIfAborted();
    complete = true;
    return { bytes };
  } catch (error) {
    if (stop.signal.aborted) throw stop.signal.reason;
    if (error instanceof AppError) throw error;
    // fetch reports every network problem as a TypeError; anything else is a local fault.
    if (error instanceof TypeError) {
      throw new AppError('failed', bytes ? 'The download from GitHub was cut off. Try again.' : 'GitHub could not be reached. Check the internet connection.', { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', onAbort);
    await handle.close();
    if (!complete) await fs.rm(file, { force: true });
  }
}
