// Just enough of a browser to run the page's own script in Node: elements, events, forms, focus
// and dialogs, but no layout. `openTab` runs the real app.mjs against a real server.

import fs from 'node:fs';
import { openPage } from '../../src/server/page/app.mjs';

const HTML = fs.readFileSync(new URL('../../src/server/page/index.html', import.meta.url), 'utf8');
const VOID = new Set(['meta', 'link', 'input', 'br']);
const REFLECTED = { id: 'id', className: 'class', type: 'type', name: 'name', htmlFor: 'for' };

class Node {
  parent = null;

  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }

  before(...nodes) {
    const { parent } = this;
    for (const node of nodes) {
      node.remove();
      parent.children.splice(parent.children.indexOf(this), 0, node);
      node.parent = parent;
    }
  }

  get isConnected() {
    let node = this;
    while (node.parent) node = node.parent;
    return node.isDocument === true;
  }
}

class Text extends Node {
  constructor(text) {
    super();
    this.textContent = text;
  }
}

class Element extends Node {
  children = []; // text included, unlike in a browser
  attributes = new Map();
  value = '';
  tabIndex = 0;
  hidden = false;
  disabled = false;
  open = false;
  min = '';
  max = '';
  step = '';
  inputMode = '';
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  listeners = {};
  #checked = false;

  constructor(tag, page) {
    super();
    this.tag = tag;
    this.page = page;
    this.dataset = new Proxy({}, {
      get: (_, key) => this.attributes.get(`data-${key}`),
      set: (_, key, value) => { this.attributes.set(`data-${key}`, String(value)); return true; },
    });
  }

  static {
    for (const [property, attribute] of Object.entries(REFLECTED)) {
      Object.defineProperty(this.prototype, property, {
        get() { return this.attributes.get(attribute) ?? ''; },
        set(value) { this.attributes.set(attribute, String(value)); },
      });
    }
  }

  get checked() { return this.#checked; }

  set checked(value) {
    if (value && this.type === 'radio') for (const other of this.page.document?.getElementsByName(this.name) ?? []) other.#checked = false;
    this.#checked = value;
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }

  removeAttribute(name) { this.attributes.delete(name); }

  getAttribute(name) { return this.attributes.get(name) ?? null; }

  get firstChild() { return this.children[0] ?? null; }

  get lastChild() { return this.children.at(-1) ?? null; }

  get textContent() { return this.children.map((child) => child.textContent).join(''); }

  set textContent(text) { this.replaceChildren(...(text === '' ? [] : [text])); }

  append(...nodes) {
    for (const node of nodes) {
      if (node instanceof Element && node.tag === '#fragment') {
        this.append(...node.children.slice());
        continue;
      }
      const child = node instanceof Node ? node : new Text(String(node));
      child.remove();
      child.parent = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children.slice()) child.remove();
    this.append(...nodes);
  }

  * descendants() {
    for (const child of this.children) {
      if (!(child instanceof Element)) continue;
      yield child;
      yield* child.descendants();
    }
  }

  contains(node) {
    for (let at = node; at; at = at.parent) if (at === this) return true;
    return false;
  }

  matches(selector) { return selector.split(',').some((one) => matchesPath(this, one.trim().split(/\s+/))); }

  querySelectorAll(selector) { return [...this.descendants()].filter((element) => element.matches(selector)); }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  closest(selector) {
    for (let at = this; at instanceof Element && !at.isDocument; at = at.parent) if (at.matches(selector)) return at;
    return null;
  }

  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }

  /** Runs the handlers from here up to the document, and tells whether the default may happen. */
  fire(type, details = {}) {
    let allowed = true;
    const event = { type, target: this, preventDefault: () => { allowed = false; }, ...details };
    for (let at = this; at; at = at.parent) {
      at[`on${type}`]?.(event);
      for (const listener of at.listeners[type] ?? []) listener(event);
    }
    return allowed;
  }

  focus() { this.page.focused = this; }

  click() {
    if (this.disabled) return;
    if (this.tag === 'input' && ['checkbox', 'radio'].includes(this.type)) {
      this.checked = this.type === 'radio' ? true : !this.checked;
      this.fire('click');
      this.fire('change');
      return;
    }
    if (!this.fire('click')) return;
    if (this.tag === 'button' && this.type !== 'button') this.closest('form')?.fire('submit');
  }

  /** Presses Enter. As in a browser, an input then sends its form unless that is prevented. */
  pressEnter() {
    this.focus();
    if (!this.fire('keydown', { key: 'Enter' })) return;
    if (this.tag === 'button') this.click();
    else this.closest('form')?.querySelectorAll('button').find((button) => button.type !== 'button')?.click();
  }

  showModal() { this.open = true; }

  close() { this.open = false; }
}

function matchesOne(element, selector) {
  const tag = /^[\w-]+/.exec(selector)?.[0];
  if (tag && element.tag !== tag) return false;
  for (const [, id, name, attribute, value, checked] of selector.slice(tag?.length ?? 0)
    .matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]|:(checked)/g)) {
    if (id && element.id !== id) return false;
    if (name && !element.className.split(' ').includes(name)) return false;
    if (attribute === 'hidden' ? !element.hidden : attribute && !element.attributes.has(attribute)) return false;
    if (value !== undefined && element.attributes.get(attribute) !== value) return false;
    if (checked && !element.checked) return false;
  }
  return true;
}

function matchesPath(element, path) {
  if (!matchesOne(element, path.at(-1))) return false;
  let rest = path.slice(0, -1);
  if (rest.at(-1) === '>') {
    return element.parent instanceof Element && matchesPath(element.parent, rest.slice(0, -1));
  }
  for (let at = element.parent; rest.length > 0; at = at.parent) {
    if (!at) return false;
    if (matchesPath(at, rest)) rest = [];
  }
  return true;
}

function parse(html, page) {
  const root = new Element('#document', page);
  root.isDocument = true;
  let at = root;
  for (const [, comment, closing, tag, attributes, text] of html.matchAll(/(<!--.*?-->|<!doctype[^>]*>)|<\/(\w+)>|<([\w-]+)([^>]*)>|([^<]+)/gs)) {
    if (comment) continue;
    if (text) at.append(text);
    else if (closing) at = at.parent;
    else {
      const element = new Element(tag, page);
      for (const [, name, value = ''] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        if (['hidden', 'disabled', 'checked'].includes(name)) element[name] = true;
        else element.setAttribute(name, value);
        if (name === 'value') element.value = value;
      }
      at.append(element);
      if (!VOID.has(tag)) at = element;
    }
  }
  return root;
}

/**
 * Opens the page in a tab of its own.
 * @param {{ url: string }} server
 * @param {{ token?: string, speed?: number }} [options] `speed` divides every waiting time
 */
export function openTab(server, { token, speed = 100 } = {}) {
  const origin = server.url.slice(0, -1);
  const storage = new Map(token ? [['token', token]] : []);
  const page = { offline: false, closed: false, sent: [] };
  const timers = new Set();
  const document = parse(HTML, page);
  page.document = document;
  Object.assign(document, {
    hidden: false,
    getElementById: (id) => [...document.descendants()].find((element) => element.id === id) ?? null,
    getElementsByName: (name) => [...document.descendants()].filter((element) => element.name === name && element.tag === 'input'),
    createElement: (tag) => new Element(tag, page),
    createDocumentFragment: () => new Element('#fragment', page),
  });
  const $ = (id) => {
    const element = document.getElementById(id);
    if (!element) throw new Error(`there is no #${id}`);
    return element;
  };
  openPage({
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); }, removeItem: (key) => { storage.delete(key); },
    },
    scrollTo: () => {},
    setTimeout: (run, ms) => { if (!page.closed) timers.add(setTimeout(run, ms / speed)); },
    setInterval: (run, ms) => { timers.add(setInterval(run, ms)); },
    async fetch(address, options) {
      page.sent.push({ address, method: options.method, body: options.body && JSON.parse(options.body) });
      if (page.offline) throw new TypeError('Failed to fetch');
      // The browser adds the Origin by itself.
      return fetch(origin + address, { ...options, headers: { ...options.headers, ...(options.method === 'POST' && { Origin: origin }) } });
    },
  });

  return Object.assign(page, {
    $,
    text: (id) => $(id).textContent.trim(),
    /** The name of the section that is on the page. */
    view: () => document.querySelectorAll('main > section').find((section) => !section.hidden)?.id.slice(5),
    /** False when the element, or anything around it, is hidden. */
    shows: (id) => { for (let at = $(id); at; at = at.parent) if (at.hidden && at !== document) return false; return true; },
    token: () => storage.get('token'),
    async until(condition, what = String(condition)) {
      for (let i = 0; i < 600; i += 1) {
        if (condition()) return;
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
      throw new Error(`this never happened: ${what}`);
    },
    close() {
      page.closed = true;
      for (const timer of timers) clearTimeout(timer);
    },
  });
}
