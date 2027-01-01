'use strict';

// A small DOM, enough to run the whole dashboard (ui/*.js) in Node with no packages: it
// parses the markup the pages write, finds elements by the selectors they use, and sends
// events up the tree. It has no layout or styles: every connected element that is not
// `hidden` counts as visible. tests/support/dashboard.cjs builds a page on it.

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const decode = (text) => text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec, hex, name) => {
  if (dec) return String.fromCodePoint(Number(dec));
  if (hex) return String.fromCodePoint(parseInt(hex, 16));
  return ENTITIES[name] ?? all;
});
const encodeText = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const encodeAttr = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

// ---------------------------------------------------------------- selectors

const selectors = new Map();
function parseSelector(source) {
  source = String(source); // as a browser does, so `querySelector(undefined)` finds nothing
  if (selectors.has(source)) return selectors.get(source);
  let at = 0;
  const fail = () => { throw new Error(`The test DOM does not know the selector ${source}`); };
  const name = () => {
    let out = '';
    while (at < source.length) {
      if (source[at] === '\\') { out += source[at + 1]; at += 2; } else if (/[\w-]/.test(source[at]) || source.charCodeAt(at) > 127) out += source[at++];
      else break;
    }
    return out || fail();
  };
  function compound() {
    const tests = [];
    while (at < source.length && !/[\s,>)]/.test(source[at])) {
      const c = source[at];
      if (c === '#') { at++; const id = name(); tests.push((el) => el.id === id); }
      else if (c === '.') { at++; const cls = name(); tests.push((el) => el.classList.contains(cls)); }
      else if (c === '*') { at++; tests.push(() => true); }
      else if (c === '[') {
        at++;
        const attr = name();
        let op = '', value = '';
        if (source[at] !== ']') {
          op = source[at] === '=' ? '=' : source.slice(at, at + 2);
          at += op.length;
          const quote = source[at];
          if (quote !== '"' && quote !== "'") value = name();
          else {
            at++;
            while (at < source.length && source[at] !== quote) { if (source[at] === '\\') at++; value += source[at++]; }
            at++;
          }
        }
        if (source[at++] !== ']') fail();
        const check = { '': () => true, '=': (v) => v === value, '^=': (v) => v.startsWith(value), '$=': (v) => v.endsWith(value), '*=': (v) => v.includes(value) }[op] || fail();
        tests.push((el) => el.hasAttribute(attr) && check(el.getAttribute(attr)));
      } else if (source.startsWith(':not(', at)) {
        at += 5;
        const inner = compound();
        if (source[at++] !== ')') fail();
        tests.push((el) => !inner(el));
      } else { const tag = name().toLowerCase(); tests.push((el) => el.localName === tag); }
    }
    if (!tests.length) fail();
    return (el) => tests.every((t) => t(el));
  }
  const list = [];
  while (at < source.length) {
    const steps = [];
    let child = false;
    while (at < source.length && source[at] !== ',') {
      if (/\s/.test(source[at])) { at++; continue; }
      if (source[at] === '>') { child = true; at++; continue; }
      steps.push({ test: compound(), child });
      child = false;
    }
    at++;
    if (!steps.length) fail();
    list.push(steps);
  }
  const fits = (el, steps, i = steps.length - 1) => {
    if (!steps[i].test(el)) return false;
    if (i === 0) return true;
    for (let up = el.parentElement; up; up = up.parentElement) {
      if (fits(up, steps, i - 1)) return true;
      if (steps[i].child) return false;
    }
    return false;
  };
  const match = (el) => list.some((steps) => fits(el, steps));
  selectors.set(source, match);
  return match;
}

// ---------------------------------------------------------------- events

class TestEvent {
  constructor(type, init = {}) {
    Object.assign(this, { bubbles: true, cancelable: true, defaultPrevented: false, target: null, currentTarget: null, stopped: false, stoppedNow: false }, init, { type });
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
  stopImmediatePropagation() { this.stopped = this.stoppedNow = true; }
}

class Target {
  constructor() { this.listeners = []; }
  addEventListener(type, fn, options) {
    const capture = options === true || !!options?.capture;
    if (!this.listeners.some((l) => l.type === type && l.fn === fn && l.capture === capture)) this.listeners.push({ type, fn, capture, once: !!options?.once });
  }
  removeEventListener(type, fn, options) {
    const capture = options === true || !!options?.capture;
    this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn || l.capture !== capture);
  }
  // Runs this target's own listeners.
  hear(event, capture) {
    event.currentTarget = this;
    for (const l of [...this.listeners]) {
      if (l.type !== event.type || (capture != null && l.capture !== capture)) continue;
      if (l.once) this.removeEventListener(l.type, l.fn, l.capture);
      l.fn.call(this, event);
      if (event.stoppedNow) return;
    }
  }
  dispatchEvent(event) {
    event.target ||= this;
    const path = [];
    for (let el = this.parentNode; el; el = el.parentNode) path.push(el);
    if (path.at(-1)?.defaultView) path.push(path.at(-1).defaultView);
    for (const el of [...path].reverse()) { if (event.stopped) return !event.defaultPrevented; el.hear(event, true); }
    if (!event.stopped) this.hear(event);
    if (event.bubbles) for (const el of path) { if (event.stopped) break; el.hear(event, false); }
    return !event.defaultPrevented;
  }
}

// ---------------------------------------------------------------- nodes

class Text {
  constructor(data) { this.data = data; this.parentNode = null; this.nodeType = 3; }
  get nodeValue() { return this.data; }
  set nodeValue(text) { this.data = text; }
  get parentElement() { return this.parentNode; }
  get textContent() { return this.data; }
  get outerHTML() { return RAW.has(this.parentNode?.localName) && this.parentNode.localName !== 'textarea' ? this.data : encodeText(this.data); }
}

class Element extends Target {
  constructor(document, tag) {
    super();
    this.ownerDocument = document;
    this.localName = tag;
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.nodeType = 1;
    this.scrollTop = 0;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.validationMessage = '';
    this.scrolled = 0; // how often scrollIntoView was called
    if (tag === 'template') this.content = new Element(document, '#fragment');
  }

  // attributes
  hasAttribute(name) { return this.attributes.has(name); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); this.ownerDocument?.changed?.({ type: 'attributes', target: this, attributeName: name }); }
  removeAttribute(name) { this.attributes.delete(name); }
  toggleAttribute(name, on = !this.hasAttribute(name)) { if (on) this.setAttribute(name, ''); else this.removeAttribute(name); return on; }
  get dataset() {
    return new Proxy(this, {
      get: (el, key) => (typeof key === 'string' && el.hasAttribute(`data-${kebab(key)}`) ? el.getAttribute(`data-${kebab(key)}`) : undefined),
      set: (el, key, value) => { el.setAttribute(`data-${kebab(key)}`, value); return true; },
      has: (el, key) => el.hasAttribute(`data-${kebab(key)}`),
      deleteProperty: (el, key) => { el.removeAttribute(`data-${kebab(key)}`); return true; },
      ownKeys: (el) => [...el.attributes.keys()].filter((k) => k.startsWith('data-')).map((k) => camel(k.slice(5))),
      getOwnPropertyDescriptor: (el, key) => ({ value: el.getAttribute(`data-${kebab(key)}`), enumerable: true, configurable: true, writable: true }),
    });
  }
  get classList() {
    const list = () => (this.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    const put = (items) => this.setAttribute('class', items.join(' '));
    return {
      contains: (c) => list().includes(c),
      add: (...cs) => put([...new Set([...list(), ...cs])]),
      remove: (...cs) => put(list().filter((c) => !cs.includes(c))),
      toggle: (c, on = !list().includes(c)) => { put(on ? [...new Set([...list(), c])] : list().filter((x) => x !== c)); return on; },
    };
  }
  get style() {
    this.styles ||= Object.defineProperties({}, {
      setProperty: { value(name, value) { this[name] = value; } },
      getPropertyValue: { value(name) { return this[name] || ''; } },
      removeProperty: { value(name) { delete this[name]; } },
    });
    return this.styles;
  }

  // tree
  get children() { return this.childNodes.filter((n) => n instanceof Element); }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children.at(-1) || null; }
  get parentElement() { return this.parentNode instanceof Element && this.parentNode.localName !== '#fragment' ? this.parentNode : null; }
  get isConnected() { return this.ownerDocument.contains(this); }
  contains(other) { for (let n = other; n; n = n.parentNode) if (n === this) return true; return false; }
  *walk() { for (const el of this.children) { yield el; yield* el.walk(); } }
  adopt(nodes) {
    return nodes.flatMap((n) => (n?.localName === '#fragment' ? [...n.childNodes] : [n])).map((n) => {
      const node = n instanceof Element || n instanceof Text ? n : new Text(String(n));
      if (node.parentNode) node.parentNode.childNodes = node.parentNode.childNodes.filter((x) => x !== node);
      node.parentNode = this;
      this.ownerDocument.changed?.({ type: 'childList', target: this, addedNodes: [node] });
      return node;
    });
  }
  append(...nodes) { this.childNodes.push(...this.adopt(nodes)); }
  prepend(...nodes) { this.childNodes.unshift(...this.adopt(nodes)); }
  appendChild(node) { this.append(node); return node; }
  replaceWith(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    const added = parent.adopt(nodes);
    parent.childNodes.splice(parent.childNodes.indexOf(this), 1, ...added);
    this.parentNode = null;
  }
  before(...nodes) { const parent = this.parentNode, added = parent.adopt(nodes); parent.childNodes.splice(parent.childNodes.indexOf(this), 0, ...added); }
  after(...nodes) { const parent = this.parentNode, added = parent.adopt(nodes); parent.childNodes.splice(parent.childNodes.indexOf(this) + 1, 0, ...added); }
  remove() { this.replaceWith(); }
  insertAdjacentHTML(where, html) {
    const nodes = parseHTML(this.ownerDocument, html);
    ({ beforebegin: () => this.before(...nodes), afterbegin: () => this.prepend(...nodes), beforeend: () => this.append(...nodes), afterend: () => this.after(...nodes) })[where]();
  }

  // markup
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(text) { for (const n of this.childNodes) n.parentNode = null; this.childNodes = []; if (text !== '' && text != null) this.append(new Text(String(text))); this.typed = undefined; }
  get innerHTML() { return this.childNodes.map((n) => n.outerHTML).join(''); }
  set innerHTML(html) {
    if (this.content) { this.content.innerHTML = html; return; }
    for (const n of this.childNodes) n.parentNode = null;
    this.childNodes = [];
    this.append(...parseHTML(this.ownerDocument, String(html)));
  }
  get outerHTML() {
    const attrs = [...this.attributes].map(([k, v]) => ` ${k}="${encodeAttr(v)}"`).join('');
    return `<${this.localName}${attrs}>${VOID.has(this.localName) ? '' : `${this.innerHTML}</${this.localName}>`}`;
  }
  set outerHTML(html) { this.replaceWith(...parseHTML(this.ownerDocument, html)); }

  // finding
  matches(selector) { return parseSelector(selector)(this); }
  closest(selector) { for (let el = this; el; el = el.parentElement) if (el.matches(selector)) return el; return null; }
  querySelectorAll(selector) { const fits = parseSelector(selector); return [...this.walk()].filter(fits); }
  querySelector(selector) { const fits = parseSelector(selector); for (const el of this.walk()) if (fits(el)) return el; return null; }

  // properties that mirror attributes
  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get type() { return this.getAttribute('type') || (this.localName === 'button' ? 'submit' : this.localName === 'input' ? 'text' : ''); }
  set type(v) { this.setAttribute('type', v); }
  get form() { return this.closest('form'); }

  // form controls
  get value() {
    if (this.localName === 'select') return this.selected?.value ?? '';
    if (this.typed !== undefined) return this.typed;
    if (this.localName === 'textarea') return this.textContent.replace(/^\n/, '');
    if (this.localName === 'option') return this.getAttribute('value') ?? this.textContent;
    return this.getAttribute('value') ?? '';
  }
  set value(v) {
    if (this.localName === 'select') { this.chosen = this.options.find((o) => o.value === String(v)) || null; return; }
    this.typed = String(v ?? '');
  }
  get options() { return this.querySelectorAll('option'); }
  get selected() { return this.chosen !== undefined && (!this.chosen || this.contains(this.chosen)) ? this.chosen : this.options.find((o) => o.hasAttribute('selected')) || this.options[0]; }
  get checked() { return this.ticked ?? this.hasAttribute('checked'); }
  set checked(v) { this.ticked = !!v; }
  get elements() {
    const controls = this.querySelectorAll('input, select, textarea, button');
    for (const el of controls) { const name = el.getAttribute('name') || el.id; if (name && !(name in controls)) controls[name] = el; }
    return controls;
  }
  setCustomValidity(message) { this.validationMessage = message; }
  checkValidity() { return !this.validationMessage; }
  reportValidity() { return this.checkValidity(); }
  setRangeText(text, start = this.selectionStart, end = this.selectionEnd) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
  requestSubmit() { this.dispatchEvent(new TestEvent('submit')); }
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }

  // focus, layout, dialogs
  focus() { if (!this.disabled) this.ownerDocument.focused = this; }
  blur() { if (this.ownerDocument.focused === this) this.ownerDocument.focused = null; }
  scrollIntoView() { this.scrolled++; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, x: 0, y: 0 }; }
  get offsetParent() { return this.isConnected && !this.closest('[hidden]') ? this.ownerDocument.body : null; }
  get offsetWidth() { return 100; }
  get clientWidth() { return 100; }
  get clientHeight() { return 40; }
  get scrollWidth() { return 100; }
  get scrollHeight() { return 40; }
  showModal() { this.open = true; }
  show() { this.open = true; }
  close() { if (this.open) { this.open = false; this.dispatchEvent(new TestEvent('close', { bubbles: false })); } }
  // A click, and what the browser does after it: a submit button submits its form.
  click() {
    if (this.disabled) return;
    if (!this.dispatchEvent(new TestEvent('click', { clientX: 1, clientY: 1 }))) return;
    const button = this.closest('button');
    if (button?.type === 'submit' && button.form) button.form.requestSubmit();
    // A summary opens and closes its details, which says so with `toggle` (it doesn't bubble).
    const summary = button ? null : this.closest('summary');
    const details = summary?.parentNode;
    if (details?.localName === 'details') { details.open = !details.open; details.dispatchEvent(new TestEvent('toggle', { bubbles: false })); }
  }
}
for (const name of ['disabled', 'hidden', 'open', 'required']) {
  Object.defineProperty(Element.prototype, name, { get() { return this.hasAttribute(name); }, set(v) { this.toggleAttribute(name, !!v); } });
}
for (const [name, attr] of [['name', 'name'], ['href', 'href'], ['title', 'title'], ['placeholder', 'placeholder'], ['htmlFor', 'for'], ['src', 'src'], ['download', 'download'], ['rel', 'rel']]) {
  Object.defineProperty(Element.prototype, name, { get() { return this.getAttribute(attr) || ''; }, set(v) { this.setAttribute(attr, v); } });
}

// ---------------------------------------------------------------- parser

const TAG = /^<([a-zA-Z][\w:-]*)((?:\s+[^\s=>"'/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*(\/?)>/;
const ATTR = /([^\s=>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

// Markup that browsers repair silently (a tag closed twice, or never) is noted on the
// document, so a test can ask that a page writes none.
function parseHTML(document, html) {
  const root = new Element(document, '#fragment');
  let open = root;
  const note = (what, at) => document.markupErrors.push(`${what} near ${JSON.stringify(html.slice(Math.max(0, at - 60), at + 40))}`);
  let at = 0;
  while (at < html.length) {
    const lt = html.indexOf('<', at);
    if (lt !== at) {
      const text = html.slice(at, lt < 0 ? html.length : lt);
      if (text) open.append(new Text(decode(text)));
      if (lt < 0) break;
      at = lt;
    }
    if (html.startsWith('<!--', at)) { const end = html.indexOf('-->', at); at = end < 0 ? html.length : end + 3; continue; }
    if (/^<!/.test(html.slice(at, at + 2))) { at = html.indexOf('>', at) + 1; continue; }
    const close = /^<\/([a-zA-Z][\w:-]*)\s*>/.exec(html.slice(at, at + 80));
    if (close) {
      const tag = close[1].toLowerCase();
      // An <option> needs no end tag (HTML): the next one, or the end of its list, ends it.
      if (open.localName === 'option' && tag !== 'option') open = open.parentNode;
      if (open.localName === tag) open = open.parentNode;
      else {
        note(`</${tag}> closes <${open.localName}>`, at);
        let up = open;
        while (up && up !== root && up.localName !== tag) up = up.parentNode;
        if (up && up !== root) open = up.parentNode;
      }
      at += close[0].length;
      continue;
    }
    const start = TAG.exec(html.slice(at));
    if (!start) { note('Unreadable tag', at); open.append(new Text('<')); at++; continue; }
    const el = new Element(document, start[1].toLowerCase());
    for (const [, name, double, single, bare] of start[2].matchAll(ATTR)) {
      if (el.hasAttribute(name.toLowerCase())) note(`${name} is given twice`, at);
      else el.setAttribute(name.toLowerCase(), decode(double ?? single ?? bare ?? ''));
    }
    if (el.localName === 'option' && open.localName === 'option') open = open.parentNode;
    open.append(el);
    at += start[0].length;
    if (start[3] || VOID.has(el.localName)) continue;
    if (RAW.has(el.localName)) {
      const end = html.toLowerCase().indexOf(`</${el.localName}`, at);
      const text = html.slice(at, end < 0 ? html.length : end);
      if (text) el.append(new Text(el.localName === 'textarea' || el.localName === 'title' ? decode(text) : text));
      at = end < 0 ? html.length : html.indexOf('>', end) + 1;
    } else open = el.content || el;
  }
  if (open !== root) note(`<${open.localName}> is never closed`, html.length);
  const nodes = root.childNodes;
  for (const n of nodes) n.parentNode = null;
  root.childNodes = [];
  return nodes;
}

function createDocument(html) {
  const document = new Element(null, '#document');
  document.ownerDocument = document;
  document.markupErrors = [];
  document.focused = null;
  document.hidden = false;
  document.visibilityState = 'visible';
  document.readyState = 'complete';
  Object.assign(document, {
    createElement: (tag) => new Element(document, tag.toLowerCase()),
    createTextNode: (text) => new Text(text),
    createTreeWalker,
    getElementById: (id) => { for (const el of document.walk()) if (el.id === id) return el; return null; },
    execCommand: () => true,
  });
  Object.defineProperty(document, 'activeElement', { get: () => (document.focused && document.contains(document.focused) ? document.focused : document.body) });
  // The document is no element: closest() stops below it.
  document.append(...parseHTML(document, html));
  document.documentElement = document.querySelector('html');
  document.head = document.querySelector('head');
  document.body = document.querySelector('body');
  return document;
}

// The nodes under `root` in reading order, and one watcher for a document: what a layer
// that rewrites pages as they appear needs (ui/i18n.js).
function createTreeWalker(root, what, filter) {
  const list = [];
  const visit = (el) => { for (const n of el.childNodes) if (filter.acceptNode(n) === 1) { list.push(n); if (n.childNodes) visit(n); } };
  visit(root);
  return { nextNode: () => list.shift() || null };
}
class TestMutationObserver {
  constructor(tell) { this.tell = tell; this.records = []; }
  observe(root, { attributeFilter }) {
    root.ownerDocument.changed = (record) => {
      if (record.type === 'attributes' && !attributeFilter.includes(record.attributeName)) return;
      if (this.records.push(record) === 1) queueMicrotask(() => this.tell(this.records.splice(0).filter((r) => root.contains(r.target))));
    };
  }
}

// A form's named values, as `new FormData(form)` gives them.
class TestFormData {
  constructor(form) {
    this.list = form ? [...form.elements].filter((el) => el.name && !el.disabled && el.localName !== 'button' && (!['checkbox', 'radio'].includes(el.type) || el.checked)).map((el) => [el.name, el.value]) : [];
  }
  get(name) { return this.list.find(([k]) => k === name)?.[1] ?? null; }
  has(name) { return this.list.some(([k]) => k === name); }
  entries() { return this.list[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
}

module.exports = { createTreeWalker, TestMutationObserver, createDocument, parseHTML, Element, Target, TestEvent, TestFormData };
