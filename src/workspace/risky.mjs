// Names and contents that could make a kept file run later on the user's computer.
// The list is incomplete by nature, and the page says so. When in doubt it flags.

const GIT = 'Git can run commands from this file.';
const EDITOR = 'A code editor can run commands from this file.';
const ASSISTANT = 'A coding assistant can follow instructions or run commands from this file.';
const SHELL = 'Your shell or package manager can read settings from this file.';
const BUILD = 'Build, test or install tools can run code from this file.';
const DEPENDENCY = 'It belongs to installed packages, which run as part of your project.';
const WORKFLOW = 'GitHub or GitLab can run this file after you push it.';
const SHORTCUT = 'Opening this file can start a program.';
const SHORT_NAME = 'Windows can treat this short name as another file, such as .git.';
const EXECUTABLE = 'It is marked as a program.';
const REPOSITORY = 'Git can treat the folder that holds this file as a repository, and run commands from its settings.';

/** Any part of the path. */
const PARTS = new Map(Object.entries({
  '.git': GIT, '.husky': GIT, '.githooks': GIT,
  '.vscode': EDITOR, '.idea': EDITOR, '.devcontainer': EDITOR,
  '.claude': ASSISTANT, '.codex': ASSISTANT, '.cursor': ASSISTANT, '.gemini': ASSISTANT,
  node_modules: DEPENDENCY, venv: DEPENDENCY, '.venv': DEPENDENCY, virtualenv: DEPENDENCY, 'site-packages': DEPENDENCY,
  '.gradle': BUILD,
}));

/** The last part of the path. */
const NAMES = [
  [/^\.git(attributes|modules)$/, GIT],
  [/^head$/, REPOSITORY], // a repository needs no .git folder, but always a HEAD
  [/^\.pre-commit-config\.ya?ml$/, GIT],
  [/\.code-workspace$|^\.devcontainer\.json$/, EDITOR],
  [/^\.mcp\.json$|^(agents|claude|gemini)(\.[^.]+)?\.md$|^\.cursorrules$/, ASSISTANT],
  [/^\.envrc$|^\.npmrc$|^\.yarnrc|^\.pnpmfile\.cjs$/, SHELL],
  [/^package\.json$|^(gnu)?makefile$|\.mk$|^pyproject\.toml$|^setup\.(py|cfg)$|^conftest\.py$|\.pth$|^build\.rs$/, BUILD],
  [/\.lock$|[-.]lock\.(json|ya?ml)$|^bun\.lockb$|^npm-shrinkwrap\.json$|^go\.sum$/, BUILD],
  [/\.gradle(\.kts)?$|^gradlew$|^gradle(-wrapper)?\.(properties|jar)$/, BUILD],
  [/\.config\.[cm]?[jt]sx?$|^\.eslintrc/, BUILD],
  [/^rakefile$|^cmakelists\.txt$/, BUILD],
  [/^\.gitlab-ci\.ya?ml$/, WORKFLOW],
  [/^pyvenv\.cfg$/, DEPENDENCY],
  [/\.(lnk|url|bat|cmd|ps1|command)$/, SHORTCUT],
];

/**
 * The name as the most forgiving file system would read it: case, Unicode form, invisible
 * characters, Windows stream suffixes, and dots and spaces at the end do not count.
 */
export function foldName(name) {
  return name
    .normalize('NFKC')
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}]/gu, '')
    .toUpperCase()
    .toLowerCase()
    .replace(/(?<=.):.*$/su, '')
    .replace(/[.\s]+$/u, '');
}

/** What the first bytes of a file say it is, or null for data. */
export function programKind(start) {
  if (start.length < 2) return null;
  if (start[0] === 0x23 && start[1] === 0x21) return 'script';
  if (start[0] === 0x4d && start[1] === 0x5a) return 'windows';
  if (start.length < 4) return null;
  const magic = start.readUInt32BE(0);
  if (magic === 0x7f454c46) return 'linux';
  const macos = [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca];
  return macos.includes(magic) ? 'macos' : null;
}

const PROGRAMS = {
  script: 'It starts with "#!", so it can run as a script.',
  windows: 'It is a Windows program.',
  linux: 'It is a Linux program.',
  macos: 'It is a macOS or Java program.',
};

/** Files that decide what Git runs, when they lie in a folder that has a `HEAD`. */
export function repositoryRisk(relative, foldersWithHead) {
  const parts = relative.split('/');
  const last = foldName(parts.at(-1));
  const folder = ['config', 'config.worktree', 'commondir'].includes(last) ? parts.slice(0, -1) : foldName(parts.at(-2) ?? '') === 'hooks' ? parts.slice(0, -2) : null;
  return folder !== null && foldersWithHead.has(folder.map(foldName).join('/')) ? [REPOSITORY] : [];
}

/** The folder of a `HEAD` file, spelled for `repositoryRisk`, or null for any other path. */
export function folderOfHead(relative) {
  const parts = relative.split('/').map(foldName);
  return parts.pop() === 'head' ? parts.join('/') : null;
}

const SOURCE = /\.([cm]?[jt]sx?|vue|svelte|astro|html?|svg|py|pyw|ipynb|rb|pl|pm|php|sh|bash|zsh|fish|c|h|cc|cpp|cxx|hh|hpp|m|mm|swift|go|rs|java|kts?|scala|groovy|cs|csx|fs|fsx|vb|vbs|lua|r|jl|exs?|erl|hs|mli?|clj|dart|sql|nix|tf|cmake|s|asm|psm1)$|^(dockerfile|containerfile|jenkinsfile|makefile|rakefile|gemfile|justfile|vagrantfile)(\.|$)/;

/** Whether a name looks like source code or a script, which someone would run or build. */
export const looksLikeSource = (relative) => SOURCE.test(foldName(relative.split('/').at(-1)));

export const TURNED_BINARY = 'It was text and is now binary, so the change cannot be shown.';
export const NOT_SHOWN = 'It looks like source code, but it may not be shown in full. What you do not see could be harmful.';

/**
 * Why this file could run later on the user's computer. Empty when no rule matches.
 * @param {string} relative
 * @param {{ executable?: boolean, program?: string | null }} [content]
 * @returns {string[]}
 */
export function risksOf(relative, { executable = false, program = null } = {}) {
  const parts = relative.split('/').map(foldName);
  const last = parts.at(-1);
  const risks = new Set();
  for (const [i, part] of parts.entries()) {
    if (PARTS.has(part)) risks.add(PARTS.get(part));
    if (/^[^.]{0,7}~\d{1,6}(\.[^.]{1,3})?$/u.test(part)) risks.add(SHORT_NAME);
    if (part === '.github' && ['workflows', 'actions'].includes(parts[i + 1])) risks.add(WORKFLOW);
    if (part === '.cargo' && parts[i + 1]?.startsWith('config')) risks.add(BUILD);
  }
  for (const [pattern, reason] of NAMES) if (pattern.test(last)) risks.add(reason);
  if (executable) risks.add(EXECUTABLE);
  if (program !== null) risks.add(PROGRAMS[program]);
  return [...risks];
}
