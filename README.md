# Sandboxing

Run a project in a light sandbox, see what it changed, and keep only the changes you want.

You choose a folder or a public GitHub project, a command, and what it may use: the network, extra folders, CPU, memory, processes, time and disk. The app copies the project, runs the command on the copy, and lists every change. Nothing reaches your own folder until you press Keep.

It uses what your operating system already has, so there is no virtual machine or container image: Seatbelt on macOS, bubblewrap on Linux and ProcessContainer on Windows 11, through [Microsoft MXC](https://github.com/microsoft/mxc).

> **The sandbox limits damage. It does not make unknown code safe.** It shares your computer's kernel, the core of the operating system, so a flaw there could let a program out. Run code that you do not trust in a virtual machine.

This is a first version. It has not been tested by independent security specialists.

## Start

You need Node.js 24 or later.

```
npm ci
npm start
```

The app tests what your computer can enforce, opens a page in your browser, and prints a code to sign in. If a layer of protection is missing, it says why and does not run anything.

| System | Needs |
|---|---|
| macOS on Apple silicon | Nothing else |
| Windows 11 | The updates of August 2026 or later, and Node installed for all users |
| Linux | `bubblewrap` 0.5 or later and a systemd user session. For network access also `slirp4netns`, `iptables`, `iproute2` and `util-linux`. Ubuntu needs a step by an administrator, which the page shows |

## What is protected

- Your home folder is hidden, and nothing outside the copy can be changed.
- The network is off, unless you turn it on. The install command always has it. Even then the program cannot reach services on your own computer.
- Environment variables of the app and of your other programs stay hidden.
- Git history and files that usually hold secrets, such as `.env`, are left out of the copy.
- Files that could run later on your computer, such as Git hooks and editor tasks, are pointed out and not ticked. The app does not know all such files.

Each setting says how firmly it holds: **enforced** by the operating system, **watched** by the app, so that use can go over before the run is stopped, or **not available here**.

## Limits of this version

- **macOS:** memory, CPU, processes, time and disk use are watched, not enforced. Programs that open a port or watch files for changes do not work. If the app and its helper are both killed, a program can go on until you start the app again.
- **Linux and Windows:** disk use is watched. The other limits are enforced.
- **Windows:** tested on Arm only, and not yet with an ordinary account without administrator rights. The sandbox engine sends required usage data to Microsoft, which cannot be turned off. Names of files outside your home folder can be listed. Programs cannot make hard links, so tools that need them may not work.
- **GitHub projects:** only public ones, only the default branch, and without Git history.
- Empty folders are not kept, and a replaced file loses extra details such as Finder tags.

The app keeps its data in `~/.sandboxing`, on Windows in a private folder on the drive of your home folder. Originals that you replaced or deleted stay there for 7 days.

## More

[docs/SPEC.md](docs/SPEC.md) explains the design, and [AGENTS.md](AGENTS.md) the commands and the architecture for developers. Code from other projects is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
