import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { CONTROLS, ENDINGS, LABELS, RUN_STATES } from '../../src/contracts.mjs';
import { createOutputWindow, groupOf, labelWords, size, startsTicked, tooManyToSend, toRanges } from '../../src/server/page/app.mjs';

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
  const inScript = [...script.matchAll(/\$\('([^']+)'\)/g)].map(([, id]) => id).filter((id) => id !== 'memoryMb');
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
  const add = createOutputWindow({ head: 10, tail: 20 });
  const shown = new Set();
  let dropped;
  for (let n = 0; n < 20; n += 1) {
    const item = { n, length: 5 };
    shown.add(item);
    const result = add(item);
    result.remove.forEach((old) => shown.delete(old));
    dropped = result.dropped;
  }
  assert.deepEqual([...shown].map(({ n }) => n), [0, 1, 16, 17, 18, 19]);
  assert.equal(dropped, 70);
  const huge = { length: 100 };
  assert.equal(createOutputWindow({ head: 10, tail: 20 })(huge).remove.length, 0, 'the newest piece is always shown');
  assert.deepEqual([999, 1500, 3400000].map(size), ['999 bytes', '1.5 KB', '3.4 MB']);
});
