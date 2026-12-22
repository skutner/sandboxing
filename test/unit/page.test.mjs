import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ACTIVE_STATES, AppError, CONTROLS, ENDINGS, LABELS, RUN_STATES } from '../../src/contracts.mjs';
import { startServer } from '../../src/server/http.mjs';
import { ACTIVE, createOutputWindow, cut, groupOf, labelWords, processLimitText, size, startsTicked, tooManyToSend, toRanges } from '../../src/server/page/app.mjs';
import { createFakeManager } from '../fixtures/fake-manager.mjs';
import { openTab } from '../fixtures/page-stand-in.mjs';

const read = (name) => fs.readFileSync(new URL(`../../src/server/page/${name}`, import.meta.url), 'utf8');
const html = read('index.html');
const script = read('app.mjs');
const style = read('style.css');

test('the script has no way to turn text into markup or code', () => {
  for (const name of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser', 'createContextualFragment',
    'setHTML', 'srcdoc', 'eval', 'new Function', 'trustedTypes', 'createPolicy', 'execCommand', 'javascript:', 'import(']) {
    assert.equal(script.includes(name), false, name);
  }
  assert.doesNotMatch(script, /set(?:Timeout|Interval)\(\s*['"`]/, 'timers never take text');
});

test('content never becomes a link, an image or an address to load', () => {
  assert.doesNotMatch(script, /el\('(?:a|img|script|iframe|object|embed|link|style|svg|video|audio|form)'/);
  assert.doesNotMatch(script, /\.(?:href|src|action)\b|location\s*=|window\.open/);
});

test('the page loads nothing from outside, and has no inline script or style', () => {
  const loaded = [...html.matchAll(/\s(?:src|href)="([^"]*)"/g)].map(([, address]) => address);
  assert.deepEqual(loaded.sort(), ['/app.mjs', '/style.css']);
  assert.doesNotMatch(html, /\son[a-z]+=|\sstyle=|<style|<iframe|<img|<script(?![^>]*src=)/);
  assert.doesNotMatch(style, /@import|url\(/);
  assert.doesNotMatch(script, /\bfrom\s+['"]|setAttribute\('style'|https?:\/\//);
  const addresses = [...script.matchAll(/(?:request|get|post)\((?:'GET', )?['"`]([^'"`]*)/g)].map(([, address]) => address)
    .filter((address) => !['GET', 'POST'].includes(address)); // the helpers themselves
  assert.ok(addresses.length >= 8);
  assert.deepEqual(addresses.filter((address) => !address.startsWith('/api/')), []);
});

test('every control of this computer has a place on the page for its words', () => {
  const inPage = [...`${html}`.matchAll(/data-control="(\w+)"/g)].map(([, id]) => id);
  const limits = [...script.matchAll(/control: '(\w+)'/g)].map(([, id]) => id);
  assert.deepEqual([...new Set([...inPage, ...limits])].sort(), [...CONTROLS].sort());
  assert.deepEqual(LABELS.map(labelWords), ['enforced', 'watched', 'not available here']);
  assert.equal(labelWords('something new'), 'not available here', 'an unknown label is never shown as protection');
  for (const words of LABELS.map(labelWords)) assert.ok(html.includes(`<dt>${words}</dt>`), `the key explains “${words}”`);
});

test('every state and every ending has words', () => {
  const block = (name) => new RegExp(`const ${name} = \\{([^;]*)\\};`).exec(script)[1];
  for (const ending of ENDINGS) assert.match(block('ENDING_WORDS'), new RegExp(`['\\s]${ending}'?:`), ending);
  for (const state of RUN_STATES) assert.ok(script.includes(`${state}:`) || script.includes(`'${state}'`) || state === 'done', state);
});

test('the page knows exactly the active states of the manager', () => {
  assert.deepEqual([...ACTIVE], [...ACTIVE_STATES]);
  assert.equal(script.split("'installing', 'running'").length, 2, 'and it lists them once');
});

test('every input has a label, and every id that is referred to exists once', () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const [tag] of html.matchAll(/<input[^>]*>/g)) {
    const id = /\sid="([^"]+)"/.exec(tag)?.[1];
    const wrapped = new RegExp(`<label>${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(html);
    assert.ok(wrapped || html.includes(`<label for="${id}"`), tag);
  }
  const used = [...html.matchAll(/\s(?:for|aria-labelledby|aria-describedby|data-browse)="([^"]+)"/g)].flatMap(([, list]) => list.split(' '));
  assert.deepEqual(used.filter((id) => !ids.includes(id)), []);
  const inScript = [...script.matchAll(/\$\('([^']+)'\)/g)].map(([, id]) => id).filter((id) => !['memoryMb', 'process-limit'].includes(id)); // made by the script
  assert.deepEqual(inScript.filter((id) => !ids.includes(id)), []);
});

test('every button does something', () => {
  const buttons = [...html.matchAll(/<button([^>]*)>/g)].map(([, attributes]) => attributes);
  const idle = buttons.filter((attributes) => {
    const id = /\sid="([^"]+)"/.exec(attributes)?.[1];
    const submits = !attributes.includes('type="button"');
    return !submits && !/data-(?:browse|check)/.test(attributes) && !script.includes(`$('${id}').onclick = `);
  });
  assert.deepEqual(idle, []);
});

test('the required sentences are on the page', () => {
  const text = html.replace(/<[^>]+>/g, '').replaceAll('’', "'");
  assert.ok(text.includes("Code you do not know belongs in a virtual machine. This sandbox shares your computer's kernel."));
  assert.ok(text.includes('does not make unknown code safe'));
  assert.ok(text.includes('a snapshot without Git history'));
});

const change = (extra) => ({ n: 1, path: 'a', kind: 'changed', risks: [], keepable: true, ...extra });

test('only an ordinary file of a run that ended by itself starts ticked', () => {
  assert.equal(startsTicked(change(), 'exited'), true);
  assert.equal(startsTicked(change({ risks: ['It is a program.'] }), 'exited'), false);
  assert.equal(startsTicked(change({ keepable: false }), 'exited'), false);
  for (const ending of [...ENDINGS.filter((name) => name !== 'exited'), undefined]) assert.equal(startsTicked(change(), ending), false, ending);
  assert.deepEqual([change(), change({ risks: ['x'] }), change({ risks: ['x'], keepable: false })].map(groupOf), ['plain', 'risky', 'fixed']);
});

test('a choice that the server would refuse as too large is noticed first', () => {
  const body = (count) => ({ sealId: 'a'.repeat(64), changes: Array.from({ length: count }, (_, n) => n) });
  assert.equal(tooManyToSend(body(10000)), false);
  assert.equal(tooManyToSend(body(20000)), true);
});

test('neighbours are sent as pairs, so 250,000 changes fit in one request', () => {
  assert.deepEqual(toRanges(new Set([9, 1, 2, 3, 5, 6, 20, 10, 11])), [[1, 3], 5, 6, [9, 11], 20]);
  assert.deepEqual(toRanges([]), []);
  const all = Array.from({ length: 250000 }, (_, i) => i + 1);
  assert.equal(tooManyToSend({ sealId: 'a'.repeat(64), changes: toRanges(all.filter((n) => n % 100)) }), false);
  assert.equal(tooManyToSend({ sealId: 'a'.repeat(64), changes: toRanges(all.filter((n) => n % 2)) }), true, 'every other one still does not fit');
});

test('long output keeps its start and its end', () => {
  const output = createOutputWindow({ head: 10, tail: 20 });
  const shown = new Set();
  let dropped;
  for (let n = 0; n < 20; n += 1) {
    const item = { n, length: 5 };
    shown.add(item);
    const result = output.add(item);
    result.remove.forEach((old) => shown.delete(old));
    dropped = result.dropped;
  }
  assert.deepEqual([...shown].map(({ n }) => n), [0, 1, 16, 17, 18, 19]);
  assert.equal(dropped, 70);
  assert.equal(createOutputWindow({ head: 10, tail: 20 }).add({ length: 100 }).remove.length, 0, 'the newest piece is always shown');
  assert.deepEqual([999, 1500, 3400000].map(size), ['999 bytes', '1.5 KB', '3.4 MB']);
});

test('text that is added to a piece counts too', () => {
  const output = createOutputWindow({ head: 10, tail: 20 });
  const [first, second, third] = [{ length: 11 }, { length: 5 }, { length: 1 }];
  output.add(first);
  output.add(second);
  assert.deepEqual(output.grow(5), { remove: [first], dropped: 11 });
  output.add(third);
  assert.deepEqual(output.grow(15), { remove: [second], dropped: 21 });
});

test('text is cut into pieces, never inside a character', () => {
  assert.deepEqual(cut('abcdefgh', 3, 4), ['abc', 'defg', 'h']);
  assert.deepEqual(cut('ab😀cd', 3, 3), ['ab', '😀c', 'd']);
  assert.deepEqual(cut('', 3, 3), []);
  const text = '😀'.repeat(50);
  assert.ok(cut(text, 1, 7).every((piece) => piece.isWellFormed()) && cut(text, 1, 7).join('') === text);
});

// ---------------------------------------------------------------------------
// The page's own script, run against the real server with a stand-in for the browser

/** Opens the page and signs in. `change` may replace methods of the fake manager. */
async function open(t, { change, speed, ...options } = {}) {
  const manager = createFakeManager(options);
  change?.(manager);
  const printed = [];
  const server = await startServer({ manager, print: (line) => printed.push(line) });
  const tabs = [];
  t.after(async () => {
    tabs.forEach((tab) => tab.close());
    await server.close();
    const { run } = manager.state();
    if (run?.state === 'running') await manager.stop(run.id); // the fake run would go on
  });
  const another = (token) => {
    const tab = openTab(server, { token, speed });
    tabs.push(tab);
    return tab;
  };
  const page = another();
  page.$('code').value = server.newCode();
  page.$('code').pressEnter();
  await page.until(() => page.view() !== 'signin', 'signed in');
  return { manager, printed, page, another };
}

const boxes = (page) => page.document.querySelectorAll('[data-n]');
const ticked = (page) => boxes(page).filter((box) => box.checked).map((box) => Number(box.dataset.n));
const rows = (page, id) => page.$(id).querySelectorAll('.path').map((path) => path.textContent);
/** The result lists as { heading: [items] }. */
const lists = (page) => {
  const headings = page.$('result-lists').querySelectorAll('h2').map((heading) => heading.textContent);
  const items = page.$('result-lists').querySelectorAll('ul').map((list) => list.querySelectorAll('li').map((item) => item.textContent));
  return Object.fromEntries(headings.map((heading, i) => [heading, items[i]]));
};

function fill(page, command = 'npm test') {
  page.$('source-path').value = '/';
  page.$('command').value = command;
}

async function runToReview(page, command, github = false) {
  if (page.view() !== 'setup') throw new Error(`the page shows ${page.view()}`);
  fill(page, command);
  if (github) {
    page.document.querySelector('[value="github"]').click();
    page.$('source-url').value = 'https://github.com/owner/project';
  }
  page.$('start').click();
  await page.until(() => page.view() === 'review' && boxes(page).length > 0 && page.$('more').disabled === false, 'the review');
}

/** Waits until the page asks for nothing more. */
async function quiet(page) {
  for (let asked = 0; asked !== page.sent.length;) {
    asked = page.sent.length;
    await sleep(80);
  }
}

/** Opens the same run in a second tab, and waits until that tab has asked for all it needs. */
async function secondReview(page, another) {
  const second = another(page.token());
  await second.until(() => second.view() === 'review' && boxes(second).length > 0);
  await quiet(second);
  return second;
}

async function discard(page) {
  page.$('discard').click();
  assert.equal(page.$('confirm').open, true);
  page.$('confirm-discard').click();
  await page.until(() => page.view() === 'result');
}

test('review: ordinary files start ticked; files to look at first and files that cannot be kept do not', async (t) => {
  const { page } = await open(t);
  await runToReview(page);
  assert.deepEqual(ticked(page), [1, 2, 3, 4, 9]);
  assert.deepEqual(rows(page, 'risky-files'), ['notes.txt', 'invoice\\u{202E}fdp.exe', 'READ\\u{200B}ME.md', 'safe.txt\\u{A}deleted: nothing.txt', 'package.json', '.vscode/tasks.json', 'bin/tool']);
  assert.deepEqual(rows(page, 'fixed-files'), ['current']);
  assert.equal(page.shows('review-cut'), false);
  assert.equal(page.text('keep-count'), '5 files are ticked.');
});

test('review: after a run that was cut off, the page says so and nothing is ticked', async (t) => {
  const { page } = await open(t);
  await runToReview(page, 'memory');
  assert.deepEqual(ticked(page), []);
  assert.ok(boxes(page).length > 5);
  assert.equal(page.shows('review-cut'), true);
  assert.match(page.text('review-cut'), /cut off/);
});

/** Gives the changes a new seal, as when the manager had to collect them again. */
function reseal(manager) {
  const { state, changes } = manager;
  const sealId = 'b'.repeat(64);
  manager.state = () => { const now = state(); return { ...now, run: { ...now.run, sealId } }; };
  manager.changes = (...args) => ({ ...changes(...args), sealId });
}

test('review: a changed seal is explained, and nothing is ticked', async (t) => {
  const { page, manager } = await open(t);
  await runToReview(page);
  assert.equal(page.shows('review-changed'), false);
  reseal(manager);
  page.$('keep').click();
  await page.until(() => page.shows('review-changed') && boxes(page).length > 0);
  assert.match(page.text('review-changed'), /changed since you looked at them/);
  assert.deepEqual(ticked(page), []);
  assert.equal(page.focused.id, 'review-title', 'a screen reader is taken to it');
  assert.equal(manager.calls.filter(([name]) => name === 'keep').length, 0);
});

test('review: a seal that changed before more files are loaded is noticed', async (t) => {
  const { page, manager } = await open(t);
  await runToReview(page, 'huge');
  await quiet(page); // so that only the button can notice it
  assert.equal(page.shows('more-block'), true);
  reseal(manager);
  page.$('more').click();
  await page.until(() => page.shows('review-changed') && boxes(page).length > 1000);
  assert.deepEqual(ticked(page), []);
});

test('setup: a limit that is not available here is named, and accepted by ticking it', async (t) => {
  const { page, manager } = await open(t, { scenario: 'gap' });
  assert.equal(page.$('maxProcesses').disabled, true);
  assert.equal(page.text('maxProcesses-gap'), 'Run without a limit on processes');
  assert.deepEqual(['memoryMb', 'cpuPercent', 'timeSeconds', 'diskMb'].filter((name) => page.shows(`${name}-gap`)), []);
  fill(page);
  page.$('start').click();
  await page.until(() => page.text('form-error') !== '');
  assert.equal(page.focused.id, 'maxProcesses-accept');
  page.$('maxProcesses-accept').click();
  page.$('start').click();
  await page.until(() => page.view() === 'review');
  assert.deepEqual(manager.calls.filter(([name]) => name === 'start').map(([, request]) => request.acknowledged), [[], ['processes']]);
});

test('setup: without a network, neither the network nor an install command can be chosen', async (t) => {
  const { page, manager } = await open(t, { scenario: 'no-network' });
  const [off, on] = page.document.getElementsByName('network');
  assert.deepEqual([off.checked, on.checked, on.disabled, page.$('install').disabled], [true, false, true, true]);
  on.click();
  page.$('install').value = 'npm install';
  fill(page);
  page.$('start').click();
  await page.until(() => page.view() === 'review');
  const [, request] = manager.calls.find(([name]) => name === 'start');
  assert.deepEqual([request.network, request.install], [false, undefined]);
});

test('setup: with a network, both can be chosen', async (t) => {
  const { page, manager } = await open(t);
  page.document.getElementsByName('network')[1].click();
  page.$('install').value = 'npm install';
  fill(page);
  page.$('start').click();
  await page.until(() => page.view() === 'review');
  const [, request] = manager.calls.find(([name]) => name === 'start');
  assert.deepEqual([request.network, request.install], [true, 'npm install']);
});

test('setup: the page says what happens at the limit for processes', async (t) => {
  const mac = await open(t);
  assert.equal(mac.page.text('process-limit'), 'The run stops at the limit.');
  const linux = await open(t, { scenario: 'linux' });
  assert.equal(linux.page.text('process-limit'), 'At the limit no more can start, but the run goes on.');
  assert.equal(processLimitText('unavailable'), '');
  assert.match(html, /environment variables of your other running programs/);
  assert.doesNotMatch(html, /Settings and passwords held/);
});

test('Enter on a tick box or a choice sends nothing; Enter on the button does', async (t) => {
  const { page, manager } = await open(t);
  fill(page);
  page.document.getElementsByName('network')[0].pressEnter();
  await sleep(30);
  assert.deepEqual(manager.calls, []);
  await runToReview(page);
  boxes(page)[0].pressEnter();
  await sleep(30);
  assert.equal(manager.calls.filter(([name]) => name === 'keep').length, 0);
  assert.equal(page.view(), 'review');
  page.$('keep').pressEnter();
  await page.until(() => page.view() === 'result');
  assert.equal(manager.calls.filter(([name]) => name === 'keep').length, 1);
});

test('Keep: written and deleted files are listed apart, with the place of the originals', async (t) => {
  const { page } = await open(t);
  await runToReview(page);
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  assert.equal(page.text('result-title'), 'The changes are in your folder');
  assert.equal(page.text('result-text'), '4 files written and 1 file deleted in your folder.');
  const shown = lists(page);
  assert.deepEqual(shown['Deleted from your folder (1)'], ['docs/old.md']);
  assert.equal(shown['Written to your folder (4)'].includes('docs/old.md'), false);
  assert.equal(page.shows('result-backup'), true);
  assert.match(page.text('result-backup'), /^The originals that the app saved before it changed files stay here for 7 days: .*backup$/);
});

test('Keep: the page says how many changes are not ticked and that they are deleted, before and after', async (t) => {
  const { page } = await open(t);
  await runToReview(page);
  assert.equal(page.text('keep-rest'), '8 changes are not ticked. They are deleted with the copy once the ticked files are kept.');
  assert.ok(page.$('keep').getAttribute('aria-describedby').includes('keep-rest'), 'it belongs to the button');
  boxes(page).find((box) => !box.checked).click();
  assert.match(page.text('keep-rest'), /^7 changes are not ticked/);
  page.$('tick-none').click();
  boxes(page).find((box) => box.checked).click();
  assert.equal(page.shows('keep-rest'), false, 'without a tick nothing can be kept, so nothing is deleted');
  boxes(page).find((box) => box.dataset.n === '1').click();
  assert.match(page.text('keep-rest'), /^12 changes are not ticked/);
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  assert.equal(page.text('result-rest'), '12 changes were not ticked. They are deleted with the copy.');
});

test('Keep: files that could not be reviewed are named as deleted too, before and after', async (t) => {
  const { page } = await open(t, { change: (fake) => {
    const { state } = fake;
    fake.state = () => { const now = state(); if (now.run?.sealId) now.run.notReviewed = 1; return now; };
  } });
  await runToReview(page);
  assert.match(page.text('keep-rest'), /1 file could not be reviewed\. It is deleted with the copy too\.$/);
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  assert.match(page.text('result-rest'), /1 file could not be reviewed\. It is deleted with the copy too\.$/);
});

test('Keep: changes that this page has not loaded count as not ticked too', async (t) => {
  const { page } = await open(t);
  await runToReview(page, 'huge');
  const all = 250000;
  const loaded = boxes(page).length + page.document.querySelectorAll('#fixed-files .file').length;
  assert.ok(loaded < all);
  assert.ok(page.text('keep-rest').startsWith(`${(all - ticked(page).length).toLocaleString('en')} changes are not ticked`), page.text('keep-rest'));
});

test('Keep: after a conflict the copy stays, and the page names it instead of saying that it is deleted', async (t) => {
  const { page } = await open(t, { change: (fake) => {
    const { keep } = fake;
    fake.keep = async (...args) => { const result = await keep(...args); fake.state().run.copyFolder = '/runs/x/sealed/work'; return result; };
  } });
  await runToReview(page, 'partial');
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  assert.equal(page.text('result-rest'), '8 changes were not ticked, so they were not kept.');
  assert.equal(page.text('result-copy'), 'The copy of the project stays here for 7 days, with the files as the run left them: /runs/x/sealed/work');
});

test('Keep: a GitHub project has files, not changes', async (t) => {
  const { page } = await open(t);
  await runToReview(page, 'npm test', true);
  assert.match(page.text('keep-rest'), /^9 files are not ticked\. They are deleted with the copy/);
});

test('Keep: when nothing was replaced, no place for originals is named', async (t) => {
  const { page } = await open(t);
  await runToReview(page);
  page.$('tick-none').click();
  boxes(page).find((box) => box.dataset.n === '2').click();
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  assert.deepEqual(lists(page), { 'Written to your folder (1)': ['src/new file with spaces.js'] });
  assert.equal(page.shows('result-backup'), false);
});

test('Keep: a partly completed one names what reached the folder and what did not', async (t) => {
  const { page } = await open(t);
  await runToReview(page, 'partial');
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  assert.equal(page.text('result-title'), 'Only some of the changes are in your folder');
  const shown = lists(page);
  assert.deepEqual(Object.keys(shown), ['Not kept (1)', 'Written to your folder (3)', 'Deleted from your folder (1)']);
  assert.deepEqual(shown['Not kept (1)'], ['src/index.js – This file changed in your folder after the run started.']);
  assert.doesNotMatch(page.$('view-result').textContent, /Nothing was written/);
});

test('Keep: a conflict with nothing written stays in the review and lists the files', async (t) => {
  const { page } = await open(t);
  await runToReview(page, 'npm test', true);
  page.$('destination').value = '/taken';
  page.$('keep').click();
  await page.until(() => page.text('keep-error') !== '');
  assert.match(page.text('keep-error'), /^Nothing was written.*invoice/);
  assert.equal(page.view(), 'review');
  assert.equal(ticked(page).length, 5, 'the ticks stay');
});

test('two tabs: Discard after a Keep in the other tab does not say that the folder is as it was', async (t) => {
  const { page, another } = await open(t);
  await runToReview(page);
  const second = await secondReview(page, another);
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  await discard(second);
  assert.equal(second.text('result-title'), 'The copy is deleted');
  assert.match(second.text('result-text'), /kept files stay in your folder/);
  assert.doesNotMatch(second.text('result-text'), /as it was/);
  assert.equal(second.shows('result-backup'), true);
});

test('two tabs: coming back to the review of a run that is over shows how it ended', async (t) => {
  for (const [end, words] of [['keep', /were kept before/], ['discard', /was discarded before/]]) {
    const { page, another } = await open(t);
    await runToReview(page);
    const second = await secondReview(page, another);
    if (end === 'keep') page.$('keep').click();
    else await discard(page);
    await page.until(() => page.view() === 'result');
    second.document.fire('visibilitychange');
    await second.until(() => second.view() === 'result');
    assert.match(second.text('result-text'), words);
  }
});

test('Discard without a Keep says that the folder is as it was, and the page can start again', async (t) => {
  const { page } = await open(t);
  await runToReview(page);
  await discard(page);
  assert.match(page.text('result-text'), /Your own folder is as it was/);
  page.$('again').click();
  await page.until(() => page.view() === 'setup');
});

test('Keep that fails halfway shows Finish and the reason, and Finish works', async (t) => {
  const { page, manager } = await open(t, { change: (fake) => {
    const { keep, state } = fake;
    let half = false;
    fake.state = () => { const now = state(); return half ? { ...now, run: { ...now.run, state: 'keeping' } } : now; };
    fake.keep = async (id, choice) => {
      if (choice.changes.length > 0) {
        half = true;
        throw new AppError('failed', 'There is no space left on the disk.');
      }
      half = false;
      return keep(id, { ...choice, changes: [1, 3] });
    };
  } });
  await runToReview(page);
  page.$('keep').click();
  await page.until(() => page.text('result-error') !== '');
  assert.equal(page.text('result-title'), 'Keeping files was interrupted');
  const { length } = page.sent;
  page.$('connection-retry').click(); // looks at the state once more
  await page.until(() => page.sent.length > length);
  await sleep(30);
  assert.equal(page.text('result-error'), 'There is no space left on the disk.');
  assert.equal(page.text('again'), 'Finish');
  page.$('again').click();
  await page.until(() => page.text('result-title') === 'The changes are in your folder');
  assert.deepEqual(lists(page), { 'Written to your folder (1)': ['src/index.js'], 'Deleted from your folder (1)': ['docs/old.md'] });
  assert.equal(manager.state().run.state, 'done');
});

test('a second tab says that Keep is at work, not that it was interrupted, and then how it ended', async (t) => {
  let release;
  const { page, another } = await open(t, { change: (fake) => {
    const { keep, state } = fake;
    let working = false;
    fake.state = () => { const now = state(); return working ? { ...now, run: { ...now.run, state: 'keeping' } } : now; };
    fake.keep = async (...args) => {
      working = true;
      await new Promise((resolve) => { release = resolve; });
      working = false;
      return keep(...args);
    };
  } });
  await runToReview(page);
  page.$('keep').click();
  await page.until(() => release !== undefined);
  const second = another(page.token());
  await second.until(() => second.view() === 'result');
  assert.equal(second.text('result-title'), 'Keeping the files');
  assert.notEqual(second.text('again'), 'Finish');
  release();
  await second.until(() => second.text('result-title') === 'This run is finished');
  assert.match(second.text('result-text'), /stay in your folder/);
});

test('a refresh during this tab’s own Keep does not take its result away', async (t) => {
  const { page, manager } = await open(t, { change: (fake) => {
    const { keep } = fake;
    fake.keep = async (...args) => { const result = await keep(...args); await sleep(60); return result; };
  } });
  await runToReview(page);
  page.$('keep').click();
  for (const state of ['keeping', 'done']) {
    await page.until(() => manager.state().run.state === state);
    page.document.fire('visibilitychange');
    await sleep(20);
    assert.equal(page.view(), 'review', `while the state is ${state}`);
  }
  await page.until(() => page.view() === 'result');
  assert.equal(page.text('result-title'), 'The changes are in your folder');
});

test('after a restart, an interrupted Keep offers Finish', async (t) => {
  const { page } = await open(t, { run: { state: 'keeping', sealId: 'a' } });
  assert.deepEqual([page.text('result-title'), page.text('again')], ['Keeping files was interrupted', 'Finish']);
});

test('when the folder of an interrupted Keep is gone, the run can be closed, and the page says what that means first', async (t) => {
  const gone = { state: 'keeping', sealId: 'a', destinationGone: '/gone/project', backupFolder: '/runs/x/backup' };
  const { page, manager, another } = await open(t, { run: gone });
  assert.match(page.text('result-text'), /not there: \/gone\/project\. Put the folder back, or connect its disk/);
  assert.equal(page.text('again'), 'Finish', 'Finish stays, because the folder can come back');
  assert.equal(page.shows('end-keep'), true);
  assert.equal(page.shows('result-backup'), false);
  page.$('end-keep').click();
  await page.until(() => page.$('confirm-end').open);
  assert.equal(manager.calls.length, 0, 'nothing happens before the user confirms');
  assert.match(page.text('confirm-end'), /gone for good.*can no longer be kept.*7 more days in: \/runs\/x\/backup/s);
  page.$('confirm-end-cancel').click();
  assert.deepEqual([page.$('confirm-end').open, manager.calls.length], [false, 0]);
  page.$('end-keep').click();
  await page.until(() => page.$('confirm-end').open);
  page.$('confirm-end-go').click();
  await page.until(() => page.text('result-title') === 'The run is closed');
  assert.deepEqual(lists(page), { 'Not completed (1)': ['invoice\\u{202E}fdp.exe – It was not written.'], 'Completed before the interruption (1)': ['src/index.js'] });
  assert.equal(page.shows('result-backup'), true);
  assert.equal(page.shows('end-keep'), false);
  assert.deepEqual(manager.calls.map(([name]) => name), ['endKeep']);
  const second = another(page.token());
  await second.until(() => second.view() === 'result');
  assert.equal(second.text('result-text'), 'It was closed because the folder was gone: /gone/project. Chosen files that were not in it yet were not kept.');
  assert.doesNotMatch(second.text('result-text'), /stay in your folder/);
});

test('an interrupted Keep whose journal is damaged can only be closed, and the page says what the app does not know', async (t) => {
  for (const backupFolder of ['/runs/x/backup', undefined]) {
    const { page, manager, another } = await open(t, { run: { state: 'keeping', sealId: 'a', journal: 'damaged', problem: 'The notes are damaged.', ...(backupFolder && { backupFolder }) }, change: (fake) => {
      fake.endKeep = async (id) => {
        fake.calls.push(['endKeep', id]);
        fake.state().run.state = 'done';
        return { written: [], conflicts: [{ path: '…', reason: 'Nobody knows.' }] };
      };
    } });
    assert.equal(page.text('result-text'), 'The notes are damaged. You can only close this run. That changes nothing in your folder, but nothing more can be kept from the run.');
    assert.deepEqual([page.text('again'), page.shows('end-keep')], ['Close this run', false]);
    page.$('again').click();
    await page.until(() => page.text('result-title') === 'The run is closed');
    assert.deepEqual(manager.calls.map(([name]) => name), ['endKeep'], 'never Finish');
    assert.match(page.text('result-text'), /^The app does not know which of the chosen files are in your folder\./);
    assert.deepEqual(lists(page), {});
    assert.equal(page.shows('result-backup'), backupFolder !== undefined);
    assert.equal(page.$('again').disabled, false);
    if (!backupFolder) continue; // a new tab then shows the start
    const second = another(page.token());
    await second.until(() => second.view() === 'result');
    assert.match(second.text('result-text'), /^It was closed without finishing\. The app does not know/);
    assert.doesNotMatch(second.text('result-text'), /Nothing from it was kept|stay in your folder/);
  }
});

test('closing a run with a damaged journal that fails says why, and can be tried again', async (t) => {
  let full = true;
  const { page } = await open(t, { run: { state: 'keeping', sealId: 'a', journal: 'damaged', problem: 'The notes are damaged.' }, change: (fake) => {
    fake.endKeep = async () => {
      if (full) throw new AppError('failed', 'The disk is full.');
      fake.state().run.state = 'done';
      return { written: [], conflicts: [{ path: '…', reason: 'Nobody knows.' }] };
    };
  } });
  page.$('again').click();
  await page.until(() => page.text('result-error') === 'The disk is full.');
  assert.deepEqual([page.text('again'), page.$('again').disabled], ['Close this run', false]);
  full = false;
  page.$('again').click();
  await page.until(() => page.text('result-title') === 'The run is closed');
});

test('an interrupted Keep whose journal cannot be read offers another try, not Finish and not closing', async (t) => {
  const { page, manager } = await open(t, { run: { state: 'keeping', sealId: '1000'.padStart(64, '0'), journal: 'unreadable', problem: 'The notes cannot be read.' }, change: (fake) => {
    fake.keep = async (id, choice) => { fake.calls.push(['keep', id, choice]); throw new AppError('failed', 'Your computer reported a file error (EACCES).'); };
  } });
  assert.deepEqual([page.text('result-text'), page.text('again'), page.shows('end-keep')], ['The notes cannot be read.', 'Try again', false]);
  page.$('again').click();
  await page.until(() => /EACCES/.test(page.text('result-error')));
  assert.deepEqual(manager.calls.map(([name, , choice]) => [name, choice.changes]), [['keep', []]]);
  assert.equal(page.text('again'), 'Try again');
  await page.until(() => !page.$('again').disabled, 'the button can be pressed again');
  // Meanwhile another tab found it damaged and closed the run.
  manager.keep = async () => { Object.assign(manager.state().run, { state: 'done', journal: 'damaged' }); return { written: [], conflicts: [{ path: '…', reason: 'Nobody knows.' }] }; };
  page.$('again').click();
  await page.until(() => page.text('result-title') === 'This run is finished');
  assert.match(page.text('result-text'), /^It was closed without finishing\. The app does not know/);
});

test('closing is not offered while the folder is there, also when it came back after the page was loaded', async (t) => {
  const there = await open(t, { run: { state: 'keeping', sealId: 'a' } });
  assert.equal(there.page.shows('end-keep'), false);
  const { page, manager } = await open(t, { run: { state: 'keeping', sealId: 'a', destinationGone: '/gone' } });
  delete manager.state().run.destinationGone;
  page.$('end-keep').click();
  await page.until(() => !page.shows('end-keep'));
  await sleep(30);
  assert.deepEqual([page.$('confirm-end').open, manager.calls.length], [false, 0]);
  assert.match(page.text('result-text'), /can finish the rest/);
});

test('a Finish that wrote nothing leads back to the review, with the files that were in the way', async (t) => {
  const { page } = await open(t, { change: (fake) => {
    const { state } = fake;
    let interrupted = true;
    fake.state = () => { const now = state(); return now.run && interrupted ? { ...now, run: { ...now.run, state: 'keeping' } } : now; };
    fake.keep = async () => { interrupted = false; return { written: [], conflicts: [{ path: 'mine.txt', reason: 'It changed.' }] }; };
  }, run: { state: 'review', sealId: '1000'.padStart(64, '0'), ending: 'exited', counts: { added: 5 } } });
  assert.equal(page.text('again'), 'Finish');
  page.$('again').click();
  await page.until(() => page.view() === 'review' && boxes(page).length > 0);
  await quiet(page);
  assert.match(page.text('keep-error'), /^Nothing was written.*mine\.txt – It changed\./);
});

test('a Finish that wrote nothing, but had changed files before, says so and names the originals', async (t) => {
  const { page } = await open(t, { run: { state: 'keeping', sealId: 'a' }, change: (fake) => {
    fake.keep = async () => {
      Object.assign(fake.state().run, { state: 'done', backupFolder: '/runs/x/backup' });
      return { written: [], conflicts: [{ path: 'mine.txt', reason: 'It changed.' }] };
    };
  } });
  page.$('again').click();
  await page.until(() => page.text('result-title') === 'The changes could not be completed');
  assert.match(page.text('result-text'), /had begun to change your folder/);
  assert.deepEqual(lists(page), { 'Not kept (1)': ['mine.txt – It changed.'] });
  assert.match(page.text('result-backup'), /\/runs\/x\/backup$/);
});

test('review: changes that could not be collected can be collected again, without a restart', async (t) => {
  const { page, manager, another } = await open(t);
  fill(page, 'full');
  page.$('start').click();
  await page.until(() => page.view() === 'review');
  const second = another(page.token());
  await second.until(() => second.view() === 'review');
  assert.match(page.text('review-problem'), /too little free disk space: 200 MB\.$/);
  assert.deepEqual([page.shows('collect'), page.shows('keep')], [true, false]);
  page.$('collect').click();
  await page.until(() => page.view() === 'review' && boxes(page).length > 0 && page.$('more').disabled === false, 'the review');
  assert.deepEqual([page.shows('collect-block'), page.shows('review-problem'), page.shows('review-changed')], [false, false, false]);
  assert.deepEqual(ticked(page), [1, 2, 3, 4, 9], 'this list is the first one, so nothing "changed since you looked"');
  assert.equal(manager.calls.filter(([name]) => name === 'collect').length, 1);
  second.document.fire('visibilitychange'); // the other tab only looks again
  await second.until(() => boxes(second).length > 0);
  assert.deepEqual([second.shows('review-changed'), ticked(second)], [false, [1, 2, 3, 4, 9]]);
});

test('review: a second try that fails shows its own reason', async (t) => {
  const { page } = await open(t, { change: (fake) => {
    let tries = 0;
    fake.collect = async () => { tries += 1; fake.state().run.problem = `Try ${tries} failed.`; };
  } });
  fill(page, 'full');
  page.$('start').click();
  await page.until(() => page.view() === 'review');
  for (const n of [1, 2]) {
    page.$('collect').click();
    await page.until(() => page.text('review-problem') === `Try ${n} failed.` && page.text('collect-error') !== '');
    assert.equal(page.$('collect').disabled, false);
  }
});

test('review: only a run that is too large for good says that it can only be discarded', async (t) => {
  const { page } = await open(t);
  fill(page, 'large');
  page.$('start').click();
  await page.until(() => page.view() === 'review');
  assert.match(page.text('review-problem'), /You can only discard this run\.$/);
  assert.equal(page.shows('collect-block'), false);
});

test('review: without a known ending nothing is ticked, and the page does not say that the program ended by itself', async (t) => {
  const { page } = await open(t, { run: { state: 'review', sealId: '1000'.padStart(64, '0'), counts: { added: 5 }, problem: 'No network. The main command did not run.' } });
  await page.until(() => boxes(page).length > 0);
  assert.deepEqual(ticked(page), []);
  assert.equal(page.text('review-ending'), 'The run has ended.');
  assert.equal(page.text('review-problem'), 'No network. The main command did not run.');
  assert.match(page.text('review-cut'), /did not go as planned.*Nothing is ticked/);
});

test('the page says that a run did not start only when it did not', async (t) => {
  for (const [failure, title] of [
    ['start', 'The run did not start'], ['review', 'The changes cannot be reviewed'], ['discard', 'The copy could not be deleted completely'], [undefined, 'There is nothing to review'],
  ]) {
    const { page } = await open(t, { run: { state: 'failed', failure, problem: 'This is why.' } });
    assert.deepEqual([page.text('result-title'), page.text('result-text')], [title, 'This is why.']);
  }
});

test('a running program: no limit is shown that is not applied, and no number that was not measured', async (t) => {
  const { page } = await open(t, { scenario: 'gap', change: (fake) => {
    const { capabilities } = fake.state();
    capabilities.controls = { ...capabilities.controls, memory: { label: 'unavailable' } };
    const { events } = fake;
    // Null is what JSON makes of a number that could not be read.
    fake.events = async function* changed(...args) {
      for await (const event of events(...args)) yield event.type === 'usage' ? { ...event, memoryMb: null, processes: undefined } : event;
    };
  } });
  fill(page, 'forever');
  for (const name of ['memoryMb', 'maxProcesses']) page.$(`${name}-accept`).click();
  page.$('start').click();
  const shown = () => Object.fromEntries(page.$('usage').querySelectorAll('div').map((item) => [item.querySelector('dt').textContent, item.querySelector('dd').textContent.trim()]));
  await page.until(() => /^\d+ of 2,048 MB$/.test(shown()['New data on disk']), 'the numbers');
  assert.deepEqual([shown().Memory, shown().Processes], ['– MB', '–']);
});

test('a stuck run is asked to stop again only when that can help', async (t) => {
  const { page } = await open(t, { run: { ...running, state: 'stuck', problem: 'It goes on.', canRetry: true } });
  assert.match(page.text('run-problem'), /^It goes on\. .*Try to stop it again/);
  assert.equal(page.text('stop'), 'Try to stop again');
  const damaged = await open(t, { run: { ...running, state: 'stuck', problem: 'Save this first.', canRetry: false } });
  assert.equal(damaged.page.text('run-problem'), 'Save this first.');
  assert.equal(damaged.page.text('stop'), 'Look again');
});

test('setup: the originals of earlier runs are listed with project, folder and the date they are deleted', async (t) => {
  const backup = (n) => ({ folder: `/runs/${n}/backup`, project: `/projects/${n}`, deletedAt: new Date(2026, 11, n, 10, 5).getTime() });
  const list = (page) => page.document.querySelectorAll('[data-backups]').find((box) => box.closest(`#view-${page.view()}`));
  const none = await open(t);
  assert.equal(list(none.page).hidden, true);
  for (const scenario of ['ready', 'blocked']) {
    const { page } = await open(t, { scenario, backups: [5, 4, 3, 2, 1].map(backup) });
    const box = list(page);
    assert.equal(box.hidden, false, scenario);
    assert.deepEqual(box.querySelectorAll('.path').map((path) => path.textContent), [5, 4, 3, 2, 1].flatMap((n) => [`/projects/${n}`, `/runs/${n}/backup`]));
    assert.match(box.textContent, /deletes them on December 5, 2026 at 10:05\sAM/);
    assert.equal(box.querySelector('summary').textContent, 'Show 2 more');
  }
  const { page } = await open(t);
  await runToReview(page);
  page.$('keep').click();
  await page.until(() => page.view() === 'result');
  page.$('again').click();
  await page.until(() => page.view() === 'setup');
  assert.equal(list(page).hidden, false, 'after a Keep, on the way to the next run');
});

const running = { state: 'running', request: { source: { kind: 'folder', path: '/' }, command: 'x', network: false, limits: {} } };

test('output without line breaks is trimmed like any other', async (t) => {
  const { page } = await open(t, { run: running, change: (fake) => {
    fake.events = async function* events(id, after, signal) {
      for (let n = after + 1; n <= 160 && !signal.aborted; n += 1) {
        yield { n, at: 0, type: 'output', phase: 'run', stream: 'stdout', text: 'x'.repeat(50000) };
        if (n % 20 === 0) await sleep(60);
      }
      await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
    };
  } });
  await page.until(() => /is not shown here/.test(page.text('output')), 'something was left out');
  await sleep(300);
  const { length } = page.text('output');
  assert.ok(length > 4e6 && length < 5.3e6, `${length} of 8,000,000 characters are on the page`);
  assert.match(page.text('output'), /About 3\.\d MB from the middle/);
});

test('a line that arrives in parts stays one line', async (t) => {
  const { page } = await open(t, { run: running, change: (fake) => {
    fake.events = async function* events(id, after, signal) {
      for (const [i, text] of ['one ', 'line\n', 'next'].entries()) {
        yield { n: i + 1, at: 0, type: 'output', phase: 'run', stream: 'stdout', text };
        await sleep(80);
      }
      await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
    };
  } });
  await page.until(() => page.text('output').endsWith('next'));
  assert.deepEqual(page.$('output').children.map((block) => block.textContent), ['one line\n', 'next']);
});

test('a stream that keeps failing is tried again with growing pauses, then given up; the user can try again', async (t) => {
  const opened = [];
  let works = false;
  const { page, printed } = await open(t, { run: running, speed: 50, change: (fake) => {
    fake.events = async function* events(id, after, signal) {
      opened.push(performance.now());
      yield { n: 1, at: 0, type: 'output', phase: 'run', stream: 'stdout', text: 'x' };
      if (!works) throw new Error('broken log');
      await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
    };
  } });
  await page.until(() => /has stopped trying/.test(page.text('connection-text')));
  assert.match(page.text('connection-text'), /The connection was cut off/);
  const { length } = opened;
  assert.ok(length === 6 || length === 7, `opened ${length} times`);
  const pauses = opened.slice(1).map((time, i) => time - opened[i]);
  assert.ok(pauses.at(-1) > pauses.at(-3) * 2, `pauses in ms: ${pauses.map(Math.round)}`);
  await sleep(400);
  assert.equal(opened.length, length, 'nothing more is tried');
  assert.equal(printed.filter((line) => line === 'Unexpected error: broken log').length, length, 'the terminal names each failure');
  works = true;
  page.$('connection-retry').click();
  await page.until(() => opened.length === length + 1 && !page.shows('connection'));
});

test('a diff that could not be loaded can be asked for again', async (t) => {
  let fail = true;
  const { page } = await open(t, { change: (fake) => {
    const { change } = fake;
    fake.change = async (...args) => {
      if (fail) throw new AppError('failed', 'It could not be read.');
      return change(...args);
    };
  } });
  await runToReview(page);
  const [button] = page.$('plain-files').querySelectorAll('button');
  const row = button.closest('li');
  button.click();
  await page.until(() => row.querySelector('.diff .error') !== null);
  assert.match(button.textContent, /^Try again/);
  fail = false;
  button.click();
  await page.until(() => row.querySelector('.diff .added') !== null);
  assert.equal(row.querySelector('.diff .error'), null);
  assert.deepEqual([button.getAttribute('aria-expanded'), row.querySelectorAll('.diff').length], ['true', 1]);
  button.click();
  await page.until(() => row.querySelector('.diff').hidden);
});

test('a page that cannot load keeps the user signed in and can try again', async (t) => {
  let fail = false;
  const { page, another } = await open(t, { change: (fake) => {
    const { state } = fake;
    fake.state = () => { if (fail) throw new AppError('failed', 'Busy for a moment.'); return state(); };
  } });
  fail = true;
  const second = another(page.token());
  await second.until(() => second.view() === 'result');
  assert.equal(second.text('result-title'), 'This page could not load');
  assert.equal(second.token(), page.token());
  fail = false;
  second.$('again').click();
  await second.until(() => second.view() === 'setup');
  const expired = another('A'.repeat(43));
  await expired.until(() => expired.view() === 'signin');
  assert.equal(expired.token(), undefined, 'a token that is refused is forgotten');
});
