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

## Current state

There is no application code yet. `prototypes/limits/` holds the programs that prove the resource limits work around MXC.

- `npm ci` installs the dependencies. Install scripts are turned off in `.npmrc`.
- `npm run check:limits` checks isolation and limits on the current computer, in about 15 seconds. `.github/workflows/limit-checks.yml` runs the same checks on Linux and Windows.

Each run is a separate `runner.mjs` process that takes on the limits and then starts MXC, so the limits never apply to the app itself. Linux wraps the runner in a systemd user scope, Windows puts it in a Job Object through `koffi`, and macOS adds a watcher thread. The watcher finds the run's processes by a random service name in their Seatbelt profile, because orphans can't be traced through parent processes.

When application code lands, extend this section with its commands (including how to run a single test) and its architecture.
