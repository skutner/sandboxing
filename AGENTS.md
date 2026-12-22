# AGENTS.md

This file provides guidance to Claude Code (claude.ai/code) and other coding agents when working with code in this repository.

## Project

A local app that runs a project, from a folder or a GitHub URL, inside a light OS-native sandbox on Linux, macOS and Windows 11. It detects the OS, and the user chooses the sandbox's permissions and its CPU, RAM, process, time and disk limits on a local web page.

## Decisions (2026-12-22)

- **Engine:** `@microsoft/mxc-sdk` provides the isolation (bubblewrap, Seatbelt, ProcessContainer), behind a small adapter so that it can be replaced. Do not write a sandbox engine here. On macOS, MXC still applies the sandbox, starts the program and cleans up, but the profile is ours (`src/engine/seatbelt.mjs`), because MXC 1.3.0's own profile lets sandboxed code read the environment of the user's other programs and see which files change in the home folder. Never upgrade MXC by its version number alone: run `test/sandbox/seatbelt-drift.test.mjs`, read every difference, change the golden files and the builder together, rerun every macOS check, and only then change `REVIEWED_VERSION` in `src/engine/mxc.mjs`.
- **Stack:** JavaScript ES modules on Node.js 24 or later, npm, and `node:test`. No TypeScript.
- **Order:** prove the resource limits around MXC on each OS before building any interface.
- **Test hosts:** Windows and Linux tests run in GitHub Actions. macOS tests run locally.

## Rules that keep the sandbox honest

- MXC sets no CPU, RAM or process limits, so this project adds them from outside. Label every control "enforced", "watched" or "not available here", according to what the current machine can really do.
- Refuse to run when a layer of protection is missing. Never fall back silently to a weaker one.
- Run on a disposable copy of the project, and let the user review changes before they reach the real folder.
- Never run git or any project tool on the host over an untrusted folder.
- Do not describe the sandbox as safe for unknown code. It shares the host kernel, so unknown code belongs in a VM.

## Commands

- `npm ci` installs the dependencies. Install scripts are turned off in `.npmrc`.
- `npm start` starts the app. Add `-- --no-browser` or `-- --port <number>`.
- `npm test` runs the unit tests, and `npm run test:sandbox` the tests that start real sandboxes. Both fail on a skip that `test/skips.json` does not list for this OS.
- One file: `node --test test/unit/keep.test.mjs`. One test: add `--test-name-pattern='<part of its name>'`.
- `npm run check:limits` shows what this computer really enforces, with a control run for each check. `npm run check:limits -- memory` runs one group.
- One sandbox test needs a Node inside the home folder, as from nvm. `SANDBOXING_TEST_NODE=<path to node>` can name one.
- `node test/fixtures/fake-manager.mjs serve` shows the page with made-up data, without a sandbox.

To try the app on macOS or Linux without touching your own `~/.sandboxing`, start it with `HOME` set to an empty folder.

## Architecture

`docs/SPEC.md` holds the design with its reasons, and `src/contracts.mjs` the names and shapes that the modules share.

```
bin/sandboxing.mjs -> src/runs/manager.mjs -> src/runner/runner.mjs -> MXC -> the user's command
        |                   |-- src/workspace   copy in, seal, diff, Keep, delete
   src/server               |-- src/source      GitHub snapshot
   (page and API)           |-- src/limits      start with limits, find and end a run
                            `-- src/capabilities.mjs   self-test, labels, refusals
```

- **The runner is a separate process for each command** and takes on the limits before it starts MXC, so they never apply to the app. Linux uses a systemd user scope, Windows a Job Object through `koffi`, and macOS a watcher thread.
- **A run is found again by its marker, never by a process ID.** The marker is saved before every start, also for unpacking and the self-test. Nothing in the workspace is read or deleted until `killRun` has confirmed that all processes ended.
- **`src/engine/mxc.mjs` is the only file that knows MXC.** `policy.mjs` decides what each phase may read, write and reach.
- **The blobs are the only truth after a run.** Sealing reads each file once into `blobs/`. The page, the diffs and Keep never read the workspace again.
- **Text from a project, a program or the engine is hostile.** It goes through `src/text.mjs` before it is shown, and the page uses only `textContent`.
- **Deleting goes through `removeRun`, `removeCopies` and `removeOriginals`** in `src/workspace/state-root.mjs`. Do not use `fs.rm` on a run: it can be led outside by a swapped folder.

A folder on Linux can look changed from inside the sandbox without being changed, because bubblewrap shows a throwaway copy. Tests judge by the real disk.
