// A test reporter that fails the run when a test was skipped that test/skips.json does not
// allow on this system, and when a file or the whole run had no tests. Without it, a run that
// tested nothing would look like a success.
//
//   node --test --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./test/skip-reporter.mjs --test-reporter-destination=stderr <files>

import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');

/** @returns {Promise<string[]>} what is wrong with the run */
export async function problemsIn(events, allowed) {
  const problems = [];
  const testsIn = new Map(); // file -> number of tests
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const file = data.file ? path.relative(root, data.file).replaceAll('\\', '/') : '(no file)';
    // Node reports a file without tests as one test with the name of the file.
    const isFile = data.nesting === 0 && data.file && path.resolve(root, data.name) === path.resolve(data.file);
    const isTest = !isFile && (data.details?.type !== 'suite' || data.skip !== undefined);
    testsIn.set(file, (testsIn.get(file) ?? 0) + (isTest ? 1 : 0));
    if (data.skip !== undefined && data.skip !== false && !allowed[file]?.includes(data.name)) problems.push(`skipped without permission: ${file}: ${data.name}`);
    if (data.todo !== undefined && data.todo !== false) problems.push(`marked as "todo", so its failure would not count: ${file}: ${data.name}`);
  }
  if (testsIn.size === 0) problems.push('no tests were run');
  for (const [file, count] of testsIn) if (count === 0) problems.push(`no tests in ${file}`);
  return problems;
}

export default async function* report(events) {
  const allowed = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'skips.json'), 'utf8'))[process.platform] ?? {};
  const problems = await problemsIn(events, allowed);
  if (problems.length === 0) return;
  process.exitCode = 1;
  yield `\nThe run does not count:\n${problems.map((problem) => `  ${problem}\n`).join('')}`;
}
