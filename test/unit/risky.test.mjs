// Files that could run later are flagged, however their names are disguised.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldName, folderOfHead, looksLikeSource, programKind, repositoryRisk, risksOf } from '../../src/workspace/risky.mjs';

const CATEGORIES = {
  Git: ['.git/config', 'sub/.git/hooks/pre-commit', '.git', '.husky/pre-push', '.githooks/x', '.gitattributes', 'a/.gitmodules'],
  editors: ['.vscode/tasks.json', '.idea/x.xml', 'my.code-workspace', '.devcontainer/devcontainer.json'],
  assistants: ['.claude/settings.json', '.codex/config.toml', '.cursor/rules', '.gemini/x', '.mcp.json', 'AGENTS.md', 'docs/CLAUDE.md'],
  shell: ['.envrc', '.npmrc', '.yarnrc', '.yarnrc.yml'],
  build: ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', 'poetry.lock', 'bun.lockb', 'Makefile', 'pyproject.toml', 'setup.py', 'conftest.py', 'a/evil.pth', 'build.rs', '.cargo/config', '.cargo/config.toml', 'build.gradle', 'app/build.gradle.kts', 'gradlew', 'gradle/wrapper/gradle-wrapper.properties'],
  configs: ['vite.config.js', 'x.config.cjs', 'x.config.mjs', 'x.config.ts'],
  'more tools': ['.eslintrc', '.eslintrc.js', 'a/.eslintrc.json', '.pnpmfile.cjs', '.pre-commit-config.yaml', 'Rakefile', 'sub/CMakeLists.txt'],
  repositories: ['HEAD', 'docs/HEAD', 'docs/head', 'docs/HEAD.', 'docs/HE\u200BAD'],
  workflows: ['.github/workflows/ci.yml', '.github/actions/x/action.yml', '.gitlab-ci.yml'],
  dependencies: ['node_modules/a/index.js', 'x/node_modules/.bin/a', '.venv/bin/x', 'venv/lib/x.py', 'lib/python3/site-packages/a.py'],
  shortcuts: ['a.lnk', 'a.url', 'a.bat', 'a.cmd', 'a.ps1', 'a.command'],
};

for (const [category, paths] of Object.entries(CATEGORIES)) {
  test(`flags ${category}`, () => {
    for (const name of paths) assert.notEqual(risksOf(name).length, 0, name);
  });
}

test('flags disguised names', () => {
  for (const name of [
    '.GIT/config', '.Git/config', 'git~1/config', 'GIT~1/config', '.git./config', '.git. . /config', '.git /config', '.gi\u200Dt/config', '.g\u00ADit/config',
    '\uFEFF.git/config', '.git\u202E/config', '.git::$INDEX_ALLOCATION/config', '.git:stream', '\uFF0Egit/config', '.g\u0131t/config', '.vscode\u2060/tasks.json',
    'VSCODE~1/tasks.json', 'CLAUDE~1/settings.json', 'PACKAG~1.JSO', 'GI7EBA~1', 'GITATT~1', 'pac\u212Aage.json', 'PACKAGE.JSON', 'package.json.', 'package.json ',
    'A.BAT', 'a.bat. ', 'a.bat::$DATA', '.GITHUB/Workflows/x.yml', '.Cargo/CONFIG.toml', 'node_modules./x', 'agents.MD',
  ]) assert.notEqual(risksOf(name).length, 0, JSON.stringify(name));
});

test('flags programs by the program bit and by their first bytes', () => {
  assert.equal(risksOf('notes', { executable: true }).length, 1);
  const hex = (text) => Buffer.from(text, 'hex');
  for (const [start, kind] of [
    [Buffer.from('#!/bin/sh'), 'script'], [Buffer.from('#!'), 'script'], [hex('7f454c460201'), 'linux'], [Buffer.from('MZ\x90'), 'windows'],
    [hex('cffaedfe'), 'macos'], [hex('feedface'), 'macos'], [hex('cafebabe'), 'macos'], [hex('bebafeca'), 'macos'],
    [Buffer.from(' #!'), null], [Buffer.from('#'), null], [Buffer.from('text'), null], [Buffer.alloc(0), null],
  ]) {
    assert.equal(programKind(start), kind, start.toString('hex'));
    if (kind) assert.equal(risksOf('notes', { program: kind }).length, 1);
  }
});

test('flags what Git would run in a folder that has a HEAD', () => {
  const heads = new Set([folderOfHead('docs/HEAD'), folderOfHead('Head')]);
  for (const name of ['docs/config', 'DOCS/Config', 'docs/config.worktree', 'docs/hooks/post-checkout', 'config', 'hooks/x']) assert.equal(repositoryRisk(name, heads).length, 1, name);
  for (const name of ['docs/readme', 'other/config', 'docs/deeper/config', 'docs/hooks/deeper/x', 'readme']) assert.deepEqual(repositoryRisk(name, heads), [], name);
  assert.equal(folderOfHead('docs/header'), null);
});

test('knows source code by its name', () => {
  for (const name of ['a.js', 'x/a.MJS', 'a.d.ts', 'a.py', 'a.sh', 'a.rs', 'a.html', 'a.js ']) assert.ok(looksLikeSource(name), name);
  for (const name of ['a.txt', 'a.png', 'js', 'a.json', 'a.csv', 'a.js/readme']) assert.ok(!looksLikeSource(name), name);
});

test('several reasons are all given', () => {
  assert.equal(risksOf('.git/hooks/x.bat', { executable: true, program: 'script' }).length, 4);
  assert.equal(risksOf('node_modules/a/package.json').length, 2);
});

test('leaves ordinary files alone', () => {
  for (const name of ['README.md', 'src/index.js', 'docs/git.md', '.gitignore', 'legit/a', '.github/CODEOWNERS', 'a.png', 'config.json', 'my-package.json.txt', 'notes~', 'clock.txt', 'block.md', 'src/environment.py', 'workflows/x.yml', 'a:b.txt']) {
    assert.deepEqual(risksOf(name), [], name);
  }
});

test('folding never fails and does not depend on how often it is done', () => {
  for (const name of ['', '.', '...', ' ', ':', '::', '\uD800', 'a:b', 'Straße', 'e\u0301']) assert.equal(foldName(foldName(name)), foldName(name), JSON.stringify(name));
  assert.equal(foldName('e\u0301'), foldName('\u00E9'));
});
