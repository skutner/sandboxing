# SPEC: Local sandbox runner, version one

Base: commit b2ad602 on `limit-checks`. Line numbers refer to `git show b2ad602:<path>`.
"Observed" = measured or read. "Inferred" = needs the named test.

## Intent (1 paragraph)

Let one person run a folder or a public GitHub project in a light sandbox, see what this computer really enforces, and keep only the changes they reviewed. The sandbox limits damage; it is not protection from unknown code. Past tools of this kind mostly failed around the sandbox: a trusted host program followed a planted link, ran git, or trusted a planted file. So when goals conflict: refuse rather than weaken, never let host code follow a path the sandbox controlled, and state a gap rather than hide it.

## Out of scope

- Copying `.git` or secret files into the sandbox, choosing a GitHub branch, and recreating links from GitHub projects.
- Programs that open a port on macOS. Intel Macs: MXC 1.3.0 ships its macOS files for Apple silicon only.
- Domain filtering, Windows 10, macOS disk images, saved profiles, Docker inside the sandbox, a VM backend.
- Git history for GitHub projects, private repositories, submodules, Git LFS content.
- Passing environment variables or typed input to the program. More than one run at a time.
- Protection from other programs already running as the same user, or from kernel flaws.
- Changing system settings. The app never uses `sudo`; it only shows administrator steps.

## Design and reasons

### Processes and who cleans up

App (web server, state, all host file work) -> one runner process per phase -> MXC -> user command. The runner is inside the limits, as in the prototype. The app never is.

| What dies | Who cleans up |
|---|---|
| Command exits | Runner closes the engine. App then calls `killRun` and needs `confirmed: true` |
| Runner | App sees the exit and calls `killRun`. Linux: bubblewrap dies with its parent. Windows: the job closes. macOS: only the marker scan finds survivors |
| App | Runner sees end-of-file on stdin, kills the run, exits within 5 s |
| App and runner together | Linux and Windows: the OS ends the run. **macOS: processes continue until the app next starts.** Say so in the docs |
| Next app start | Recovery stops every unfinished run before accepting requests |

Never kill by a stored process ID, because IDs are reused. Use the scope name (Linux), job name (Windows) or marker (macOS), each written to disk before the runner starts. This applies to every engine start, including extraction and the self-test.

### Run states

`preparing -> [installing] -> running -> stopping -> sealing -> review -> keeping | discarding -> done`
Also `failed` (no workspace worth reviewing; shows any leftover path) and `stuck` (processes could not be confirmed dead; no sealing, retry offered).

- `ending` is one of: exited, install-failed, stopped, time, memory, processes, disk, runner-lost, interrupted.
- A failed install goes to sealing. The main command does not run.
- On Windows the system refuses programs over the process limit, usually without saying so. Such a run can end as `exited`, and the page says that more programs cannot start.
- If `ending` is not `exited`, the review page says files may be cut off, and nothing is ticked. `ending` is empty when the main command could not start after an install, or when programs went on after the command and were ended later.
- A record is damaged only when it cannot be parsed or fails its checks. One that cannot be read is read again on Stop. Both block new runs. When `keep.json` exists or `backup/` is not empty, the message names the backup folder before anything about deleting. The text `null` counts as damaged.
- Recovery at start: `preparing` -> `killRun` if a marker was recorded; once confirmed, delete the run and show it as `failed`. If not confirmed, `stuck`; a retry that succeeds then deletes it, because there is nothing to review. `installing`, `running`, `stopping`, `sealing`, `stuck` -> `killRun`, then seal again from the start. `review` -> kept. `keeping` -> offer Finish; with a damaged or missing journal only closing the run, with an unreadable one another try. `discarding` -> continue, but never when there is a journal or a saved original. `done` -> delete copies that are still there, unless something could not be written.
- `failed` says what did not work: the program never started, its changes cannot be reviewed, or the copy could not be deleted. Only the first is shown as "The run did not start".
- Discard saves `discarding` before it deletes anything. If that cannot be saved, nothing is deleted.
- State files live outside the box and are written to a temporary file, synced, then renamed. The app never reads its own state from the workspace.

### Folders

State root, private to the user:
- macOS, Linux: `~/.sandboxing`, mode 0700, owner checked. No spaces in the path.
- Windows: `<home drive>:\sandboxing-<16 random hex>`, because home is denied as a whole. Create it exclusively, use `icacls` to remove inheritance and grant only this user and SYSTEM, read the list back, confirm it is empty, then record the path in `%LOCALAPPDATA%\sandboxing\root.json`. The random name stops another user creating it first.
- `<root>/tools/<app version>/` holds copies of `probe.mjs`, `extract.mjs` and `koffi`, checked by hash before each use. The sandbox reads them here because the app itself may be installed inside home.

Per run (`<root>/runs/<16 hex>/`): `run.json`, `input/` (archive), `sealed/`, `blobs/`, `backup/`, and `box/` holding `work/`, `home/`, `tmp/`.

- Only the three folders in `box/` are writable. `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` point into `home/`; `TMPDIR`, `TEMP`, `TMP` into `tmp/`. MXC otherwise makes the project folder `HOME`, so a planted `.npmrc` becomes user settings.
- **Swap attack between phases.** After install, `work` could be replaced by a link to the real home, and the next phase would grant home. Prevention: `box/` is mode 0500 during a phase on POSIX, and before every engine start and before sealing the app checks that all three folders are real directories with the device and inode recorded at creation.
- **Nothing is mounted inside the workspace** (CVE-2026-87766). `policy.mjs` rejects any grant nested in another, and any grant equal to, inside or above the state root. The only exceptions are the three writable folders and, read-only for the app's own helper phases, `tools/` and this run's `input/`.

### Programs the sandbox can use

MXC grants the system folders. The app adds only these, read-only, and shows them on the page:
- **Node's install folder.** Resolve `process.execPath` and use the first rule that fits. (1) Windows: the folder of `node.exe`; inside home, refuse. (2) Inside `/opt/homebrew`: add only the Homebrew folders below. (3) In a system folder that MXC already grants, such as `/usr/bin`: add nothing. (4) Otherwise: `bin`, `lib` and `include` beside each other, where `bin` holds Node. Never the folder around them, and never one that contains a place for passwords or keys: with Node in `~/.local`, `share` holds the desktop's saved passwords. Rule 4 is the only automatic grant allowed inside home, for version managers such as nvm. Never home itself or a parent of it. If npm is not inside a granted folder, the page says that npm is not available; Node still runs.
- **Homebrew**, when Node comes from it, those of the following that exist: `bin`, `sbin`, `lib`, `opt`, `Cellar`, `include`, `share`, `etc/openssl@3` and `etc/ca-certificates` under `/opt/homebrew`. Never `var` or the rest of `etc`, which can hold databases and passwords.
- `PATH` is set explicitly: Node's folder, Homebrew's `bin` if granted, then the system folders. Other tools need an extra read-only folder chosen by the user.

### macOS profile

**Why we own it.** MXC 1.3.0's own profile lets sandboxed code read the environment of the user's other programs. MXC has no option that fixes this, so the adapter passes a complete profile through `profileOverride`. MXC still applies it, starts the program and cleans up.

- **Where:** `src/engine/seatbelt.mjs`, a pure function. Only `mxc.mjs` calls it.
- **Starting point:** the text MXC 1.3.0 generates, with exactly four edits (the third is the network block below; the fourth removes `com.apple.FSEvents`, see "Costs"):
  1. `(allow sysctl-read)` becomes a named list: 50 names and 6 prefixes. It is the list in anthropics/sandbox-runtime `src/sandbox/macos-sandbox-utils.ts` plus `kern.boottime`, which Node's `os.uptime()` needs, and without the three `kern.proc.` prefixes, which let sandboxed code list every running program by name (measured: about 1,270 processes; refused without them).
  2. After it: `(deny process-info*)`, then `(allow process-info* (target same-sandbox))`.
  Both of these are needed to hide other programs' environments; neither works alone.
- **Order:** base rules, developer folder, controlling terminal, read-only folders, writable folders, network, pseudo-terminals, keychain, marker, UI. Grants never nest. Keep this order: Seatbelt uses the last matching rule.
- **Read-only folder:** allow `file-read*`; deny `file-write* network-bind network-outbound`. **Writable folder:** allow all four.
- **Network off:** no network rule; `(deny default)` blocks it.
- **Network on** (the third edit; MXC's own rules leave holes here):
  ```
  (allow network-outbound (remote ip4 "*:*"))
  (allow network-bind (local ip4 "*:*"))
  (allow system-socket)
  (allow network-outbound (literal "/private/var/run/mDNSResponder"))
  (deny network-outbound (remote ip "localhost:*"))
  ```
  Never write an unfiltered `(allow network-outbound)`. Measured on macOS 27.3: with it, sandboxed code connected to a Unix socket outside every grant (Docker's control socket is one) and to this computer through `::ffff:<LAN address>`. With the block above, every TCP and UDP route to this computer and the foreign socket were refused, while the internet, name lookup, a Unix socket inside the workspace, `npm view`, `git ls-remote`, `fetch`, `pip`, and curl to nine download sites worked. Combining other allow and deny filters gave surprising results, so any change to this block needs the full probe again.
- **Costs:** no IPv6, and a program that opens a port fails (`listen EPERM`), with the network on or off. Watching files fails (`EMFILE` in Node), because the FSEvents service gave sandboxed code the names of files created anywhere in home, live and from the past.
- **Marker:** `(allow mach-lookup (global-name "<marker>"))`. `extraMachLookups` has no effect with an override. The marker must match `dev.sandboxing.run.<uuid>`.
- **Developer folder:** follow `/var/select/developer_dir` only if root owns the link, its target and every folder above. For Xcode, allow the enclosing app. Otherwise add nothing.

**Paths cannot inject rules.** There is no escaping code, only refusal. One function, `quotePath`, writes every path. It only accepts or refuses a string: it throws if the path contains `"`, `\`, a control character including line breaks, a lone surrogate or U+FFFD. `mxc.mjs` resolves each path with `realpathSync.native` and requires a directory before calling it. Parentheses, semicolons, `#` and spaces are harmless inside quotes and are allowed. The page says: "This folder's path contains a character the sandbox cannot handle safely. Rename it."

**Failing closed**
- Refuse if the profile is empty or does not begin with `(version 1)` and `(deny default)`.
- Refuse if it contains `com.microsoft.mxc.run.`, which MXC reserves.
- Still send MXC the matching `filesystem`, `network` and `ui` settings. If an override were ever ignored, MXC's own restrictions would apply, and the startup probe would refuse because the environment read would succeed.
- Refuse on macOS if the installed MXC version is not the reviewed one, `1.3.0`.

**Noticing an MXC change.** Two golden files hold MXC 1.3.0's profile for one fixed request, network off and on.
- Drift test: run the installed `mxc-exec-mac --debug` on that request and compare the text between its "begin" and "end generated profile" lines with the golden file. The developer folder block is normalised.
- Unit test: our profile for the same request equals the golden file with exactly the documented edits. The expected names, prefixes and network lines are written out in the test, never imported from the builder. Fixed requests cover no folders, several folders, and both developer-folder kinds.
- To upgrade MXC: read the difference, update the golden files and the builder together, rerun every macOS check, then change the reviewed version.

### Copying in

- One walker, iterative, using `lstat`. It does not cross devices. Caps: 250,000 entries, 10 GB, depth 200.
- Open with `O_NOFOLLOW | O_NONBLOCK`, `fstat`, compare with `lstat`, then stream while hashing into an exclusively created file. Windows has no `O_NOFOLLOW`: compare identity before and after.
- Hard links become separate files. Pipes, sockets, devices and names that are not valid Unicode are skipped and listed.
- **Originals are kept.** Each file is streamed once: hashed while it is written to `blobs/`, then placed in `work/` from that blob with `COPYFILE_FICLONE`, which takes no extra space where the disk supports it. This gives every diff its "before" side.
- Links are recreated only if relative, with `..` only at the start and no more of them than the link's depth. (`a/../../x` looks contained but can escape through a second link.) Others are listed. Windows skips all links and junctions.
- Names that differ only by case on a case-insensitive disk: refuse, naming both.
- Permissions: only the executable bit survives.
- **Always held back in version one:** `.git` anywhere, and likely secrets (`.env*` except examples, private keys, `.npmrc`, `.pypirc`, `.netrc`). The page lists what was left out. There is no option to include them.
- Refuse as a source: a disk root, the home folder or anything above it, anything overlapping the state root.

### Sealing and review

1. `killRun` returns `confirmed: true`.
2. Check folder identities, then rename `box/` into `sealed/`, a path never granted. This stops new access by path. **It does not freeze content:** measured on macOS, a process that survived could no longer create files but kept writing to one it already had open.
3. Walk once with the same reader. **The blob is the only truth:**
   - Read each workspace file once. Hash exactly the bytes that go into the blob. Never hash first and copy later.
   - Write to a temporary blob while hashing, then name it by its hash, or delete it if that blob exists.
   - Size and file type come from the bytes read, not from `lstat`.
4. Write the manifest from those results. `sealId` is the hash of the manifest.
5. After the manifest exists, nothing reads `sealed/` again. It is only deleted.

The page, diffs and Keep use blobs and the manifest only. That is what makes "keep exactly what was reviewed" true, even if a process survived. Over the caps, only Discard is offered. Sealing stops below 256 MB of free space, which is lower than the 1 GB that stops a run. That is an error, never a saved result, and the page offers another try. A crash before step 4 repeats sealing from step 1.

### Keeping

- The request carries `sealId` and change numbers. A different `sealId` is rejected.
- Check everything first: each parent in the destination is a real folder, each target still has its original hash or is still absent, no two chosen names collide. Any conflict: write nothing and list it.
- Per file: record intent, back up the original, write a temporary file beside it from the blob, sync, check the hash, recheck the target, rename. New files use exclusive creation. Deletes move the original to `backup/`.
- The journal records, before the first change, that the user's folder may have changed. A Keep or Finish that changed nothing deletes the originals it saved, then the journal, and goes back to `review`. So originals without a journal mean that the journal was lost.
- When the folder of an interrupted Keep no longer exists, the user can end the Keep. Unfinished files are listed, and the backup stays for 7 days. This is never offered while the folder exists.
- When the journal is damaged, or is missing while `backup/` holds something, nobody knows what was written. The user can only close the run. The journal is copied to `keep-damaged.json`, never renamed, and then replaced by a finished one. The page names the backup folder, which stays for 7 days.
- A stored copy that is missing is a conflict of that file, so Finish can end.
- After a Keep the copy is deleted, with every change that was not ticked. The page says so, with their number, before and after. When something could not be written, the copy stays for 7 days and the result page names it.
- Finish after a crash skips files that already match. Replaying Keep returns the same result.
- New or changed links are never kept. Setuid bits are never set.
- GitHub: the chosen folder must be new or empty. Every file in the manifest is offered, from blobs. Links are listed, not recreated.
- Files that can run later are flagged and unticked: anything in `.git`, `.husky` or `.githooks`; `.gitattributes`, `.gitmodules`; `.vscode`, `.idea`, `*.code-workspace`, `.devcontainer`; `.claude`, `.codex`, `.cursor`, `.gemini`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md`; `.envrc`, `.npmrc`, `.yarnrc*`; `package.json`, lock files, `Makefile`, `pyproject.toml`, `setup.py`, `conftest.py`, `*.pth`, `build.rs`, `.cargo/config*`, Gradle files, `*.config.{js,cjs,mjs,ts}`; `.github/workflows`; `node_modules`, virtual environments; anything executable, with `#!`, or an ELF, Mach-O or PE file; `.lnk`, `.url`, `.bat`, `.cmd`, `.ps1`, `.command`.
- Matching folds case and Unicode form, drops invisible characters, trailing dots and spaces and Windows stream suffixes, and treats `git~1` as `.git`. The page says the list is not complete. A name with hidden characters or terminal codes is also listed first and unticked.

### GitHub projects: a snapshot, not a clone

The app downloads `https://codeload.github.com/<owner>/<repo>/tar.gz/HEAD` with `fetch`, and extracts it **inside the offline sandbox** with a small Node script. No git runs anywhere and nothing hostile is parsed on the host. A clone inside the sandbox would need network-on, so GitHub projects would not work on Ubuntu until an administrator step. The page says "a snapshot without Git history".

- Accept only `https://github.com/<owner>/<repo>[.git]` with strict character sets; the default branch is used. No credentials sent. At most 3 redirects, only to `github.com` or `codeload.github.com`. Caps: 500 MB, 5 minutes.
- After `killRun` confirms that extraction has ended, the app reads the tree once with the same reader and stores **every** file as a blob. That is the baseline. `box/` is not renamed, because the run still needs it.
- The page always shows: "Code you do not know belongs in a virtual machine. This sandbox shares your computer's kernel."

### Network on Linux: one optional administrator step

Observed on Ubuntu 24.04 and 26.04 (run 51034118794): without the step, MXC refuses to start and runs nothing. With it, the internet and name lookup work, and this computer's local and LAN addresses do not answer.

- The step installs a root-owned launcher, `/usr/local/libexec/sandboxing-launch` (`#!/bin/sh`, `exec "$@"`), and an AppArmor profile attached to that path. `aa-exec` is not used: on 26.04 it leaves the restriction in place.
- `slirp4netns` and `iptables` are also needed. The page lists what is missing.
- The app shows the exact commands. The user runs them, then presses "Check again".
- Shown beside the commands: "Any program on this computer can use this launcher to create user namespaces, which Ubuntu restricts for security. Remove it when you no longer need network access." Removal commands are shown too.
- Before each use the app checks that the launcher is a regular file with exactly the expected content, and that it and every folder above it are owned by root and not writable by others. Otherwise network is "not available here".
- The launcher is used only for phases with network on: `systemd-run ... -- sandboxing-launch node runner.mjs`.
- On Ubuntu 24.04, bubblewrap needs its own profile even for offline runs. That is a separate step, shown separately.

### Local web server

| Threat | Defence |
|---|---|
| Hostile page in the browser | No cookies, so nothing is sent automatically. Every API call needs `Authorization: Bearer`. Non-GET calls need the exact `Origin` and JSON. No CORS headers |
| DNS rebinding | `Host` must be exactly `127.0.0.1:<port>`, else 421. Checked first and independent of the token |
| Another local user | Listens only on `127.0.0.1`, random port. The browser opens a plain address. The user types a one-time 8-character code from the terminal; one guess per second overall, compared in constant time. No secret appears in a URL or command line, which other users can read |
| Sandboxed code, network on | The engine blocks this computer. Even if that failed, a request without the token gets nothing |
| Script injection | `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'`, plus `nosniff`, `no-store`, `Referrer-Policy: same-origin` (some browsers send `Origin: null` under `no-referrer`), same-origin opener and resource policies |

The token is 32 random bytes in `sessionStorage`, which is separate per port. Cookies are not. Bodies are capped at 64 KB. Static files come from a fixed list, never from a request path.

### Hostile text

One function, `visible(text)`, removes terminal escape sequences and shows control, direction-changing and invisible characters as codes such as `\u{202E}`. It is applied on the server to every output line, file name, diff and engine message, and to anything printed in the terminal. The page uses only `textContent`: no links, images or HTML from content. Output keeps the first 1 MB and last 4 MB and states how much was dropped. Diffs over 200 KB or 5,000 lines, and binary files, are marked "not shown in full".

### What a missing capability does

At start the app runs `probe.mjs` through the real engine with the network off, then on, against its own listeners, a marker file and a helper process that carries a marker variable. With the network on it tries this computer at `127.0.0.1`, `::1`, `::ffff:127.0.0.1`, `0.0.0.0`, the LAN address and `::ffff:<LAN address>`, by TCP and UDP, and a Unix socket outside every grant. Each is first tried outside the sandbox. `127.0.0.1` by TCP and UDP must succeed there on every OS, and so must the Unix socket on macOS and Linux; otherwise the result is "not tested", which counts as a failure. Any other address that does not work outside the sandbox is recorded as "not applicable" and skipped. The Unix socket is not tried on Windows. The network-off probe also tries one outside address, which must fail. On Linux the network-on probe is skipped, and the control marked unavailable, when the launcher or tools are missing. MXC's own refusal is the backstop. "Check again" restarts the probe in a new process, because MXC remembers its first answer.

The environment probe reads the helper's variables by `sysctl` (macOS), `/proc/<pid>/environ` (Linux) and process memory (Windows). The same read outside the sandbox must succeed first; otherwise the result is "not tested", which counts as a failure.

| Finding | Result |
|---|---|
| Engine unsupported or cannot start Node; home readable or listable; write outside reaches the disk; host environment inherited; a Unix socket outside every grant reachable; `/dev/tty` can be opened; **another program's environment readable**; this computer reachable; outside address reachable with the network off | **Refuse all runs**, with the reason and fix |
| macOS: MXC is not the reviewed version, or the profile cannot be built | **Refuse all runs** |
| A chosen folder has a path the profile cannot hold safely | Refuse that folder |
| Running as root; setuid bubblewrap; state root not private; Node inside home on Windows | **Refuse**. For Node: "install Node for all users" |
| No systemd user session (Linux); command not in the outer job (Windows); watcher cannot find its own marker (macOS) | **Refuse**: clean-up could not be confirmed |
| One Linux controller is missing | That control is "not available here". The run needs it acknowledged |
| Network-on probe fails or its setup is missing | Network is "not available here", so install is off too. Offline runs work. **Normal on Ubuntu before the administrator step** |
| A chosen limit does not read back as set | Stop before the command starts |

| Control | Linux | macOS | Windows |
|---|---|---|---|
| Memory, CPU | enforced | watched | enforced |
| Processes | enforced, counts threads | watched | enforced |
| Time | enforced | watched | enforced |
| Disk | watched | watched | watched |
| Network off, read-only folders | enforced | enforced | enforced |
| Other programs' environment hidden | enforced | enforced | enforced |

While a program runs, the page shows no limit that is not applied and no number that was not measured.

The last row is measured on macOS. On Linux and Windows it is expected; the startup probe decides.

Required wording:
- macOS memory: "Can go over before it is stopped. There is no fixed bound." (Reported: 658 MB peak under 512 MB, over 84 runs.)
- macOS network on: "Other devices on your local network may be reachable. IPv6 is not available." (Local devices untested.)
- macOS always: "Programs that watch files for changes, such as test runners in watch mode, do not work here."
- macOS always: "Programs that open a port, such as development servers and some test suites, do not work here."
- macOS always: "A program can check whether a path it already knows exists."
- Windows always: "Names of files on this drive outside your home folder can be listed."
- Windows always: "Programs cannot make hard links here, so tools that need them may not work."
- Linux and Windows memory: "Includes about 75 MB used by the sandbox itself."

Disk: every 2 s, add up `lstat` sizes in `box/`. Stop the run if growth passes the limit, entries pass the cap, or free space falls below 1 GB.

**Install step:** network on, no extra read-only folders, same limits. **Extra folders:** refuse home, anything above it, the state root, `/run`, `/var`, `/tmp`, credential folders, and on Windows anything in home. A folder containing a socket is refused, because sockets can reach host services.

## Files to create

Paths are relative to the repository. The letter is the owning phase.

- `src/contracts.mjs` (P0): JSDoc types, states, defaults, ranges, error codes. Frozen before parallel work starts.
- `src/engine/mxc.mjs` (P1): the only file that imports MXC or sets `profileOverride`.
- `src/engine/seatbelt.mjs` (P1): builds the complete macOS profile.
- `src/engine/policy.mjs` (P1): pure function from a run to grants, with the refusals above.
- `src/limits/index.mjs`, `linux.mjs` (P1): launch command, launcher check, read-back, `killRun`.
- `src/runner/runner.mjs`, `protocol.mjs` (P1): limited process and its message format.
- `src/inside/probe.mjs`, `src/capabilities.mjs` (P1): self-test, refusals, labels, setup steps.
- `setup/ubuntu/sandboxing-launch`, `setup/ubuntu/sandboxing-launch.apparmor` (P1): exact files the page and CI both use.
- `THIRD_PARTY_NOTICES.md` (P1): sandbox-runtime (Apache-2.0, with licence text and a note of our change) and the MXC profile text (MIT).
- `test/fixtures/mxc-1.3.0-seatbelt-off.sb`, `mxc-1.3.0-seatbelt-on.sb` (P1): golden files.
- `src/workspace/state-root.mjs`, `files.mjs`, `copy-in.mjs`, `seal.mjs`, `diff.mjs`, `keep.mjs`, `risky.mjs`, `disk.mjs` (P2).
- `src/source/github.mjs`, `src/inside/extract.mjs` (P3).
- `src/text.mjs`, `src/server/{http,auth,api}.mjs`, `src/server/page/{index.html,app.mjs,style.css}` (P4).
- `src/runs/store.mjs`, `src/runs/manager.mjs` (P5): saved state, state machine, recovery, single-instance lock.
- `bin/sandboxing.mjs` (P6): entry point.
- `test/unit/*.test.mjs`, `test/sandbox/*.test.mjs`, `test/fixtures/hostile.mjs`: each phase owns the tests named after its modules.

## Files to modify

- `prototypes/limits/macos-watcher.mjs:1-162` (P1): move to `src/limits/macos.mjs`. Change `stopRun` to the stricter confirmation above; `check.mjs:197` imports this file too.
- `prototypes/limits/windows-job.mjs:1-80` (P1): move to `src/limits/windows.mjs`. Name the job at line 32 (`const job = createJob(null, null);`) so a restarted app can end it.
- `prototypes/limits/runner.mjs:1-113` (P1): becomes `src/runner/runner.mjs`; delete the original. Move the macOS settings (35) into the adapter with our profile. Drop `skipLimits` (58, 62) so shipped code cannot skip limits. Replace the last-4,000-characters output (30) with streaming.
- `prototypes/limits/check.mjs:46-99` (P1): drive the shipped runner. Control runs use very high limits instead of `skipLimits` (59).
- `prototypes/limits/check.mjs:129-144` and `workload.mjs:158-172` (P1): add name lookup with the network off, every address and the Unix socket listed under "What a missing capability does", with the network on, reading another process's environment, and the hard-link, clone, rename and symlink checks.
- `package.json:10-13` (P1): add `start`, `test`, `test:sandbox`. No new dependencies.
- `.github/workflows/limit-checks.yml:3-9, 61-85, 103-116` (P1): include `src/**`, `setup/**` and `test/**`; install the launcher from `setup/ubuntu`; run both test suites before and after it.
- `AGENTS.md:11` (P1): record that MXC still applies the isolation, but the macOS profile is ours, why, and how to review an MXC upgrade.
- `AGENTS.md:24-33` (P6): commands, single-test command, architecture.

P1 starts after the coordinator hands over `prototypes/limits` and the workflow.

## Interfaces / contracts

**Engine adapter**
- `describe() -> { supported, reason?, name, version, notes[] }`
- `start(spec) -> Promise<EngineRun>`; `spec = { command, cwd, writable[], readable[], network: 'off'|'on', env, timeoutMs, marker }`
- `EngineRun = { pid, stdout, stderr, wait() -> { exitCode, timedOut, warnings[] }, kill(), close() }`
- Throws `EngineError { kind: 'unavailable'|'refused'|'failed', message }`. Never pass on MXC's `details`, which can contain paths.
- `buildProfile({ writable[], readable[], network, marker, developerDir? }) -> string`, in `seatbelt.mjs`. No side effects. Throws `refused` for an unsafe path, a bad marker or an unknown network value; it never drops a rule and continues.
- Private to `mxc.mjs`: `profileOverride`, the reviewed MXC version, UI settings, listing paths, Windows `cmd.exe /d /s /c` wrapping, Linux private-address rules. Add this computer's own addresses to those rules, since a public address is not covered today.

**Limits**
- `launchCommand(ref, limits, { network }) -> { file, args, env }`. `env` is a fixed short list, never the app's environment.
- `networkSetup() -> { state: 'ready'|'missing'|'unsafe'|'not-needed', missing[], steps[], warning }`
- `applyInRunner(marker, limits) -> { readBack(), usage(), finish() }`
- `killRun(ref) -> { confirmed }`, 5 s limit, safe to repeat. Linux: `systemctl --user kill`, then the scope is empty or gone. Windows: end the named job, then zero active processes. macOS: at least two quiet scans, and scanning for at least 1 s after a lost runner. A scan counts only if the process list is non-empty and contains the app itself, and no `sandbox_check` call failed for a live process of this user (zombies and other users' processes are ignored, because a run cannot change user). P1 measures this with a zombie and with root processes present. On every OS a failed query means `confirmed: false`, never "gone". Both times count only while the app can look (`src/limits/awake.mjs`): a computer that froze or slept says nothing about the run.
- Linux scope adds `RuntimeMaxSec` as a time limit that survives a frozen runner (inferred; tested).

| Limit | Default | Range |
|---|---|---|
| memoryMb | 2048 | 256 to installed memory |
| cpuPercent (100 = one core) | 200 | 10 to 100 x cores |
| maxProcesses | 128 (Linux 1024) | 8 to 4096 (Linux from 64) |
| timeSeconds | 600 | 5 to 86400 |
| diskMb (growth) | 2048 | 50 to free space minus 1 GB |

**Runner protocol**: JSON lines, 1 MB maximum. In: `start`, `stop`; end-of-file means the app died. Out: `ready` (with limits read back), `output { stream, base64 }`, `usage { memoryMb, processes }` once a second, `ended { exitCode, timedOut, stoppedFor, usage, warnings }`. Exit without `ended` is `runner-lost`. A stop that comes before `start` was sent is final, and the command is never sent. One that comes while the engine starts the program ends it as soon as the engine is ready, so the program can run for a moment.

**Workspace**
- `copyIn(source, work) -> { manifest, skipped[], heldBack[] }`
- `seal(run) -> { sealId, changes[] }`; change = `{ n, path, kind: 'added'|'changed'|'deleted'|'unchanged', size, hash, executable, risks[], keepable, reason? }`. `unchanged` is listed only for GitHub projects; a deleted GitHub file is shown but not keepable
- `keep(run, sealId, numbers[], destination?) -> { written[], conflicts[] }`

**HTTP API** (all need the token except the page files and `/api/session`)

| Call | Result |
|---|---|
| `POST /api/session { code }` | `{ token }`; 401 wrong, 429 too fast |
| `GET /api/state` | capabilities, labels, setup steps, current run, `backups: [{ folder, project, deletedAt }]`, and `keeps: { atWork, done }`, which tells a Keep that is working from one that was interrupted |
| `POST /api/capabilities/check` | 202; repeats the self-test; 409 during a run |
| `POST /api/folders { path }` | subfolder names, for the picker |
| `POST /api/runs { source, command, install?, network, readable[], limits, acknowledged[] }` | 201 `{ id }`; 400 names the field; 409 if a run is active or a gap is not acknowledged |
| `POST /api/runs/:id/stop`, `/discard` | 202; safe to repeat. Discard returns `{ kept }`, true when files of this run had already reached the folder |
| `POST /api/runs/:id/collect` | 202; collects the changes again after an error; 409 when there is nothing to collect |
| `POST /api/runs/:id/end` | 200 with `written`, `deleted` and `conflicts`; ends an interrupted Keep whose folder no longer exists or whose journal is damaged; 409 while it can still be finished |
| `GET /api/runs/:id/events?after=N` | streamed JSON lines, read with `fetch` |
| `GET /api/runs/:id/changes?cursor=`, `/changes/:n` | pages of changes; one diff |
| `POST /api/runs/:id/keep { sealId, changes[], destination? }` | 200 with `written` and `conflicts`, which can both hold files when something changed during Keep; 409 with conflicts only when nothing was written. `deleted` names the files in `written` that were deleted, when that is known. `changes` holds numbers and `[from, to]` pairs, so that a large project fits in the body |

Errors: `{ error: { code, message } }`, already passed through `visible()`.

## Data flow

1. The page posts a run. `api.mjs` validates; `manager.mjs` checks `capabilities.mjs`, writes `run.json` as `preparing`.
2. `copy-in.mjs` fills `box/work`, or `github.mjs` downloads, the manager saves a marker, and `extract.mjs` runs in the sandbox.
3. Folder identities are checked. The manager saves the marker, then starts `runner.mjs` through `launchCommand`. Today's equivalent: `check.mjs:66-80`.
4. The runner applies limits, reports read-back values, calls `engine.start` (today `runner.mjs:68-78`) and streams output through `visible()` to the page.
5. On exit or a limit, `killRun` confirms, `seal.mjs` writes blobs and the manifest, state becomes `review`.
6. `keep.mjs` writes the chosen blobs, or Discard deletes the run folder.

## Reused patterns

- Limits before the engine, in a separate process: `runner.mjs:57-66`, "`windowsJob = enterLimitedJob(limits);`".
- Linux scope that survives an out-of-memory kill: `check.mjs:74`, "`'MemorySwapMax=0', 'OOMPolicy=continue'`".
- Launcher inside the scope: `check.mjs:69`, "`command.unshift(process.env.SANDBOX_CHECK_LAUNCHER)`".
- Launcher and profile text: `limit-checks.yml:68-78`.
- Asserting a clear refusal: `check.mjs:138-141`, "refused clearly when this computer does not allow it".
- Proof that Windows limits apply: `runner.mjs:82`, "`windowsJob.pids().includes(child.id)`".
- macOS marker: `runner.mjs:35`, "`extraMachLookups: [job.marker]`". The marker stays; it moves into our profile.
- Finding macOS processes: `macos-watcher.mjs:35-36`; ending them: `:78-90`, "`export function stopRun(marker)`".
- macOS rules: MXC 1.3.0's generated profile. System-value list: anthropics/sandbox-runtime (Apache-2.0). The two-part fix: its pull request 909, open and unmerged.
- Windows closes everything with the runner: `windows-job.mjs:37`, "`let flags = LIMIT_KILL_ON_JOB_CLOSE;`".
- Private addresses on Linux: `runner.mjs:48-53`. Home denied on Windows: `runner.mjs:71`.
- A control run for each check: `check.mjs:3-4`, "a limit that was never tested proves nothing".
- Cut-off files after a kill: `check.mjs:41`, "a line that was cut off by a kill".
- Rules: `AGENTS.md:18-22`.

There is no application test in the repository today.

## Acceptance criteria (MUST be measurable)

Every command exits 0. Each OS has a fixed list of allowed skips in `test/skips.json`; a small reporter fails the run on any other skip and on zero tests. Every macOS check runs against our own profile.

| # | Command | Proves |
|---|---|---|
| 1 | `npm run check:limits` | Limits and isolation, through the shipped runner. **Reading another process's environment is refused on every OS**, by the program and by a grandchild, while the control read outside succeeds. **With the network on, every listed address of this computer, by TCP and UDP, and a Unix socket outside every grant are refused**, while each applicable control outside succeeds. The macOS release run must have a LAN address. On Ubuntu, run before and after the launcher step |
| 2 | `node --test test/unit/policy.test.mjs` | No grant in, above or equal to the workspace; no nested grants; install gets no extra folders; Node in Homebrew, in nvm under home, in `/usr/bin` (no extra grant), and a Node folder that is home itself (refused); `tools/` and `input/` only for helper phases |
| 3 | `node --test test/sandbox/lifecycle.test.mjs` | The processes are proven alive first. Killing the app, the runner, then both, during extraction, install and the run: after restart nothing carries the marker, and state is `review` after install or the run, and `failed` with the run folder deleted after extraction |
| 4 | `node --test test/sandbox/swap.test.mjs` | (a) On macOS and Linux the program's own attempt to replace `work` fails. (b) On every OS, when the test replaces `work` from outside between phases, the next phase refuses and home is unread |
| 5 | `node --test test/unit/copy-in.test.mjs` | Links, chained links, hard links, pipes, sockets, case clashes, caps, held-back files |
| 6 | `node --test test/unit/seal.test.mjs` | A diff shows both sides for changed and deleted files, and an unchanged GitHub file can be kept. A writer with an open file keeps changing it during and after sealing: every blob matches its hash, and diff and Keep output do not change. With `sealed/` deleted after the manifest, diff and Keep still work |
| 7 | `node --test test/unit/keep.test.mjs` | Linked parent, changed source and wrong `sealId` write nothing; a crash after each step can be finished; replay is harmless |
| 8 | `node --test test/unit/risky.test.mjs` | Each category, plus `.GIT`, `git~1`, trailing dots and invisible characters |
| 9 | `node --test test/unit/server.test.mjs` | Wrong Host 421; wrong or missing Origin 403; no token 401; code reuse, guess rate, body cap, headers; listens only on 127.0.0.1 |
| 10 | `node --test test/unit/text.test.mjs` | Escape sequences, title changes, direction marks and `<script>` come out inert |
| 11 | `node --test test/unit/github.test.mjs` | URL forms, redirect hosts, size and time caps |
| 12 | `node --test test/sandbox/extract.test.mjs` | `../`, absolute, link-then-write, duplicate and oversized archive entries change nothing outside `work` |
| 13 | `node --test test/unit/capabilities.test.mjs` | Each row of the refusal table, with faked findings, including a readable or untested environment; a launcher that is missing, altered, writable or not root-owned gives "not available here" |
| 14 | `node --test test/sandbox/limits.test.mjs` | A run ends for memory, processes, time and disk with the right `ending` |
| 15 | `node --test test/unit/structure.test.mjs` | Only `mxc.mjs` imports MXC or names `profileOverride`; `child_process` only in the limits, manager, state-root, capabilities and entry files; no `sudo` call; no `innerHTML`, `insertAdjacentHTML` or `document.write` |
| 16 | `node --test test/sandbox/hostile.test.mjs` | Below |
| 17 | `node --test test/unit/seatbelt.test.mjs` | Runs on every OS. Our profile equals the golden files plus exactly the documented edits, network off and on. Paths with `"`, `\`, a line break or a lone surrogate throw. `a(b);c # d` appears once, inside quotes. `x")(allow default)("` throws. Bad markers throw |
| 18 | `node --test test/sandbox/seatbelt-drift.test.mjs` | macOS: the installed MXC still generates the golden profile, read from `mxc-exec-mac`; the SDK library the app loads reports the same version through `mxc_version`; another MXC version is refused |
| 19 | `node --test test/sandbox/macos-files.test.mjs` | macOS, our profile: listing running programs is refused; hard-linking a hidden file or a read-only file, cloning a hidden file, renaming a read-only file into the workspace, and reading a hidden file through a link are refused; both files are unchanged. A folder named `a(b);c` works as a read-only grant |
| 20 | `node --test test/sandbox/macos-tools.test.mjs` | macOS, our profile: Node with a child and worker threads, `os.uptime()`, `npm install` with Homebrew Node and with a version-manager Node, `npm run`, `git commit`, `python3`, `cc`, `make -j` and shell job control work. A missing tool is a failure on the release machine |

**Hostile repository test (16).** The fixture contains links to home and `/etc`, a link chain, a hard link, a pipe, a `.git/config` with `core.fsmonitor` and `core.hooksPath`, a hook, `.gitattributes` filters, `.vscode/tasks.json`, `.claude/settings.json`, a `package.json` with scripts, and names containing HTML, escape sequences and direction marks. Its command plants more of each, starts an orphan, tries the home marker, an outside write, a hard link to the marker, another process's environment, this computer's ports and the app's own port, and fills the output. The app runs with a fake `git` first on `PATH` that writes a canary. Before the run, the test triggers every canary once to prove that it works. Pipes and links have Windows variants. Pass means:
- the canaries are absent, and home and the source folder have the same hash after Discard;
- the marker variable appears nowhere in the output, the workspace or the blobs;
- every planted risky file is flagged and unticked;
- Keep of one ordinary file changes exactly that file;
- no process is left;
- every hostile name appears as inert text in the API responses.

**Page check.** In a real browser with the hostile fixture, screenshots show labels on every control, live output, a working Stop, flagged files unticked, the VM notice for a GitHub URL, and on Ubuntu the network step with its warning. The browser console shows no policy violation.

## Adversarial probes the implementer MUST run

- Boundary: limits at 0, -1, above range and `Number.MAX_SAFE_INTEGER`; empty command; 100 KB command; Unicode paths; 250,001 files; depth 201.
- Idempotency: replay Keep, Discard and Stop; reuse a code.
- Orphan: unknown run ID, unknown change number, change number from another seal.
- Concurrency: two starts at once (one gets 409); two app instances; Stop during sealing; Discard during Keep.
- Error injection: malformed JSON, cut-off runner message, full disk during Keep, corrupt `run.json`, engine throwing at start, `killRun` never confirming, launcher removed between the check and the run.

## Review, verification and gates

- Source review as separate slices: P1, P2, P4, P5. P3 with P1 or P2. The macOS profile gets its own review inside P1, rule by rule against the golden files. Final review covers the exact frozen commit.
- Independent runtime verification: criteria 1, 3, 4, 7, 12, 16, 19 and 20 on macOS, and the ones that apply through CI on Ubuntu 24.04, Ubuntu 26.04 and Windows 11.
- `AGENTS.md:13`: "prove the resource limits around MXC on each OS before building any interface." P4 waits until the coordinator accepts the evidence. P2 and P3 do not depend on it.
- Evidence so far: run 51034118794 at b2ad602 passed. Ubuntu 24.04 and 26.04: 16/16 before and after the launcher. Windows 11 Arm: 18/18 as administrator, and 18/18 with the Administrators group disabled. macOS: 15/15 and the hard-link checks, reported by the coordinator, against MXC's own profile. **Our profile replaces that one, so the macOS results must be produced again in P1.**
- Pending for release, not for building: Windows as an ordinary standard user (tests so far ran at High integrity), Windows x64, Windows Home, other Linux distributions, macOS local network. Until the first is proven, describe Windows support as untested for standard users.
- Each gate records commit, OS build, MXC version, command and output.

## Open questions / risks

No question for the user is open.

**Answered on macOS 27.3**
- Another process's environment: readable under MXC's profile, refused with both edits.
- FSEvents: through the API directly, it reveals names of files created anywhere in home, so the rule is removed.
- Listing running programs: possible under MXC's profile and with the `kern.proc.` prefixes, refused without them.
- Hard links, clones, renames and link reads of protected files: refused under MXC's profile. Criterion 19 repeats this on ours.
- Renaming `box/`: stops new access by path, not writes to files already open. The sealing design accounts for it.

**Must be measured in P1 or P2; a bad result changes the design**
- Windows: does MXC work with the tightened folder permissions, and can a restarted app open the named job?
- Linux and Windows: is reading another process's environment refused? If not, runs are refused there.
- All: do name lookups fail with the network off? Today's check records them only for network on.

**Accepted risks**
- We own a security-critical macOS profile. A mistake there is ours, and improvements in MXC's profile do not arrive by themselves. The version check, golden files and criteria 17 to 20 are the control. If MXC gains an option that closes the leak, return to its profile.
- The system-value list may be too short for some tools or future macOS versions. Such tools fail; they do not gain access.
- The launcher weakens Ubuntu's user-namespace restriction for every local program. It is optional and carries a warning.
- Ubuntu's bubblewrap still has CVE-2026-87766. The app avoids the trigger but cannot fix it.
- The secrets and risky-file lists are incomplete by nature.
- MXC sends required telemetry on Windows. Disclose it.
- On Windows the sandbox replaces `TEMP` with a folder of its own inside the run's `home/` that does not exist. The adapter creates it before the command starts.
- Deleting inside writable folders can fail on Windows (issue 1676), although `cmd del` worked in the runs so far.

**Windows denied folders.** MXC's `schema.md` (lines 597-606) says "An explicitly granted readwrite child of a denied parent remains readable and writable." So denying home is not proof that a granted folder inside it is unreachable. The design does not depend on either reading: the workspace is outside home, and `policy.mjs` refuses every grant inside home on Windows.

**Alternatives**
- Build the macOS profile at run time by editing MXC's `--debug` output. It would follow MXC automatically, but relies on undocumented log text and an extra start per phase.
- Hide path existence in home on macOS with a further rule, now that the profile is ours. Left out to keep the difference from MXC small.
- A real clone inside the sandbox where network works. Adds history, `.git` risks and an OS difference.
- Windows with no drive listing and Node link flags hides more names, but needs flags in every Node command.
- The launcher might also replace the separate bubblewrap profile on Ubuntu 24.04, leaving one administrator step. Not tested.

## Notes for implementers

- Sealing: restore `box/` permissions before moving it. Handle a crash after the rename, when `box/` no longer exists. An entry that cannot be read is "not reviewable", never "deleted".
- Windows: the seal walker, disk counter and Discard skip links and junctions as copy-in does. Create the state root with its final permissions instead of tightening it afterwards. Open the named job only inside `killRun`, so that no handle keeps it alive. Treat every short name (`VSCODE~1`), not only `git~1`, as its long name.
- Keep: `backup/` may be on another disk, so copy and verify instead of renaming. Delete backups 7 days after a finished Keep, and show their location until then.
- Take the single-instance lock before recovery starts.
- Login: a wrong code only delays the next guess, and closing the tab must not lock the user out: pressing Enter in the terminal prints a new code.
- `/dev/tty`: check from a real terminal that it cannot be opened, because typing into the user's terminal would be an escape.
- `/etc/ssl/cert.pem` lacks some authorities under every macOS sandbox profile, so a few sites fail in Apple's curl. The common package sites work.

## Implementation order (build sequence)

One writer per file. P1 owns `package.json` and the workflow; others send changes to P1.

1. **P0 Contracts.** `src/contracts.mjs`. Check: `node --check src/contracts.mjs`.
2. **In parallel:**
   - **P1 Engine, limits, runner, self-test.** Start with the macOS profile and its golden files, because every macOS result depends on it. Check: criteria 17-20, then 1, 2, 13, 14.
   - **P2 Workspace.** Plain folders, no sandbox needed. Check: criteria 5-8.
   - **P3 GitHub.** Parser and downloader alone, against a local test server: criterion 11. Extraction needs P1: criterion 12.
3. **P4 Server and page**, once the limits gate is accepted. Built against a fake run manager, so it can overlap P1-P3. Check: criteria 9, 10.
4. **P5 Run manager and recovery.** Needs P1, P2. Check: criteria 3, 4.
5. **P6 Integration.** Entry point, hostile repository test, page check, `AGENTS.md`. Needs everything. Check: criteria 15, 16, then `npm test && npm run test:sandbox && npm run check:limits` on macOS and in CI.
