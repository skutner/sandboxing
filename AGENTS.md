# AGENTS.md

This file provides guidance to Claude Code (claude.ai/code) and other coding agents when working with code in this repository.

## Project

Isolation tooling: running code, agents or services in isolated environments. The stack is Node.js.

## Current state

As of 2026-12-22 this repository holds only these instructions. There is no source code, `package.json` or test setup yet, and these choices are still open:

- the isolation mechanism (for example containers, VMs or OS-level sandboxing) and the host platforms to support
- JavaScript or TypeScript, the package manager and the test runner

Ask before settling one of these on the user's behalf, and record the decision here.

## Keeping this file current

When the first code lands, replace "Current state" with:

- the real build, lint and test commands, including how to run a single test, taken from `package.json`
- the architecture that takes several files to understand, above all where the isolation boundary sits and what is trusted on each side of it
