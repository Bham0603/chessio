// =============================================================================
// tests/neural-runtime/test_m1135_provenance_and_integration.js — M11.3.5 Suite
// =============================================================================
// Exhaustively verifies M11.3.5 requirements A through G:
//   A. Source-of-Truth Provenance Contract (Stockfish, Neural, Human, Unknown)
//   B. Cache Isolation (evalCache vs neuralEvalCache, keys, TTL, LRU, invalidation)
//   C. Evaluation Graph & ACPL Safety (Stockfish ACPL immunity, Neural series)
//   D. Move Review, Bounded Sequential Neural Scan, Cancellation & Empty PGN
//   E. Suggestion Mode Integration across Engine, Neural & Human Modes
//   F. AI Coach Neural Explanations, Source Attribution & Cache Separation
//   G. Game Library Multi-Source Coexistence, Legacy v1 Migration & Restore
// =============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { webcrypto } = require('crypto');
const { performance } = require('perf_hooks');
const { Worker: NodeWorker, isMainThread, parentPort, workerData } = require('worker_threads');

const ROOT = path.resolve(__dirname, '..', '..');

// -----------------------------------------------------------------------------
// Real Dedicated Worker host when spawned via worker_threads
// -----------------------------------------------------------------------------
if (!isMainThread) {
  const { scriptPath, workerUrl } = workerData;
  const g = globalThis;
  g.self = g;
  if (typeof g.window === 'undefined') g.window = undefined;
  if (!g.performance) Object.defineProperty(g, 'performance', { value: performance, configurable: true });
  if (!g.location) Object.defineProperty(g, 'location', { value: new URL(workerUrl), configurable: true });
  if (!g.crypto) Object.defineProperty(g, 'crypto', { value: webcrypto, configurable: true });
  g.addEventListener = () => {};
  g.postMessage = (msg) => parentPort.postMessage(msg);
  g.importScripts = (...relPaths) => {
    const baseDir = path.dirname(scriptPath);
    for (const rel of relPaths) {
      const target = path.resolve(baseDir, rel);
      vm.runInThisContext(fs.readFileSync(target, 'utf8'), { filename: target });
    }
  };
  vm.runInThisContext(fs.readFileSync(scriptPath, 'utf8'), { filename: scriptPath });
  parentPort.on('message', (data) => {
    if (typeof g.onmessage === 'function') g.onmessage({ data });
  });
  return;
}

const APPROVED_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';
const EXT_ID = 'chessiom1135testextensionid000000';
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const AFTER_E4_E5_FEN = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const SAMPLE_PGN = '[Event "Test Match"]\n[White "Alice"]\n[Black "Bob"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 *';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadOrderedModules(extraWin = {}) {
  const localStorageMap = new Map();
  const win = {
    location: new URL('https://lichess.org/analysis'),
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    URL,
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => localStorageMap.set(k, String(v)),
      removeItem: (k) => localStorageMap.delete(k),
    },
    ...extraWin,
  };
  win.window = win;
  win.globalThis = win;
  win.self = win;
  const ctx = vm.createContext(win);

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  for (const rel of manifest.content_scripts[0].js) {
    if (rel === 'content.js' && !extraWin._includeContentScript) continue;
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
  }
  return { ctx, win, localStorageMap };
}

// -----------------------------------------------------------------------------
// DOM Mock + Dual-Engine (Mock Stockfish + Real CHNN Worker) Integration Bus
// -----------------------------------------------------------------------------
function createDomEnvironment(initialUrl = 'https://lichess.org/analysis') {
  function splitSelectors(sel) {
    return sel.split(',').map((s) => s.trim()).filter(Boolean);
  }
  function matchSimpleToken(el, token) {
    if (!el || el.nodeType !== 1) return false;
    let rem = token;
    const tagMatch = rem.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch && !rem.startsWith('.') && !rem.startsWith('#') && !rem.startsWith('[')) {
      if ((el.tagName || '').toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      rem = rem.slice(tagMatch[0].length);
    }
    while (rem.length > 0) {
      if (rem[0] === '#') {
        const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '.') {
        const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '[') {
        const m = rem.match(/^\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/);
        if (!m) return false;
        const attrVal = el.getAttribute(m[1]);
        if (m[2] !== undefined) {
          if (attrVal !== m[2]) return false;
        } else if (attrVal === null) {
          return false;
        }
        rem = rem.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }
  function matchesSelector(el, selector) {
    for (const part of splitSelectors(selector)) {
      const tokens = part.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      if (!matchSimpleToken(el, tokens[tokens.length - 1])) continue;
      let cur = el.parentNode;
      let ok = true;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !matchSimpleToken(cur, tokens[i])) cur = cur.parentNode;
        if (!cur) { ok = false; break; }
        cur = cur.parentNode;
      }
      if (ok) return true;
    }
    return false;
  }

  class FakeClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    _syncFromString(str) { this._set = new Set(String(str || '').split(/\s+/).filter(Boolean)); }
    _syncToAttr() { this._el._attrs.class = Array.from(this._set).join(' '); }
    add(...names) { for (const n of names) for (const p of String(n || '').split(/\s+/).filter(Boolean)) this._set.add(p); this._syncToAttr(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._syncToAttr(); }
    contains(n) { return this._set.has(n); }
    toggle(n, force) {
      if (force === undefined) {
        if (this._set.has(n)) { this._set.delete(n); this._syncToAttr(); return false; }
        this._set.add(n); this._syncToAttr(); return true;
      }
      if (force) { this._set.add(n); this._syncToAttr(); return true; }
      this._set.delete(n); this._syncToAttr(); return false;
    }
  }

  class FakeElement {
    constructor(tagName, ownerDocument) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
      this._attrs = {};
      this.classList = new FakeClassList(this);
      this._listeners = new Map();
      this._styleMap = new Map();
      this._value = '';
      this._text = '';
      this.disabled = false;
      this.selected = false;
      this.title = '';
      this.type = '';
      this.placeholder = '';
      this.shadowRoot = null;
      this.isConnected = true;

      const el = this;
      this.style = new Proxy({}, {
        get(_, prop) {
          if (prop === 'setProperty') return (k, v) => el._styleMap.set(k, String(v));
          if (prop === 'getPropertyValue') return (k) => el._styleMap.get(k) || '';
          if (prop === 'removeProperty') return (k) => el._styleMap.delete(k);
          return el._styleMap.get(prop) || '';
        },
        set(_, prop, val) { el._styleMap.set(prop, String(val)); return true; },
      });
      this.dataset = new Proxy({}, {
        get(_, prop) { return el._attrs['data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())]; },
        set(_, prop, val) { el._attrs['data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())] = String(val); return true; },
        deleteProperty(_, prop) { delete el._attrs['data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())]; return true; },
      });
    }
    get id() { return this._attrs.id || ''; }
    set id(v) { this._attrs.id = String(v); }
    get className() { return this._attrs.class || ''; }
    set className(v) { this.classList._syncFromString(v); this._attrs.class = String(v); }
    get value() {
      if (this.tagName === 'SELECT') {
        if (this._value) return this._value;
        const opt = this.childNodes.find((c) => c.selected) || this.childNodes[0];
        return opt ? opt.value : '';
      }
      return this._value;
    }
    set value(v) { this._value = String(v); }
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((c) => c.textContent || '').join('');
    }
    set textContent(v) { this.childNodes = []; this._text = v == null ? '' : String(v); }
    get children() { return this.childNodes; }
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      if (child.tagName === 'LINK' && typeof child.onload === 'function') {
        setTimeout(() => child.onload && child.onload(), 4);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) { this.childNodes.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceChildren(...nodes) { this.childNodes = []; for (const n of nodes) this.appendChild(n); }
    setAttribute(k, v) { if (k === 'class') this.className = v; else this._attrs[k] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); }
    attachShadow() {
      this.shadowRoot = new FakeElement('#shadow-root', this.ownerDocument);
      this.shadowRoot.getElementById = (id) => this.shadowRoot.querySelector(`#${id}`);
      return this.shadowRoot;
    }
    addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, new Set()); this._listeners.get(type).add(fn); }
    removeEventListener(type, fn) { const set = this._listeners.get(type); if (set) set.delete(fn); }
    dispatchEvent(ev) {
      ev = ev || {};
      ev.target = ev.target || this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        const set = cur._listeners && cur._listeners.get(ev.type);
        if (set) for (const fn of Array.from(set)) fn.call(cur, ev);
        cur = cur.parentNode;
      }
    }
    click() { this.dispatchEvent({ type: 'click', target: this }); }
    focus() { this.ownerDocument.activeElement = this; }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => { for (const ch of node.childNodes) { if (matchesSelector(ch, selector)) out.push(ch); walk(ch); } };
      walk(this);
      return out;
    }
    querySelector(selector) {
      const walk = (node) => {
        for (const ch of node.childNodes) {
          if (matchesSelector(ch, selector)) return ch;
          const nested = walk(ch);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this);
    }
    getElementById(id) { return this.querySelector(`#${id}`); }
    getBoundingClientRect() { return { left: 20, top: 20, width: 336, height: 500, right: 356, bottom: 520 }; }
  }

  const doc = {
    readyState: 'complete',
    documentElement: null,
    head: null,
    body: null,
    activeElement: null,
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(_ns, tag) { return new FakeElement(tag, doc); },
    getElementById(id) { return this.documentElement.getElementById(id); },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.head = new FakeElement('head', doc);
  doc.body = new FakeElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const cgWrap = doc.createElement('div');
  cgWrap.className = 'cg-wrap orientation-white';
  const cgBoard = doc.createElement('cg-board');
  cgBoard.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400 });
  cgWrap.appendChild(cgBoard);
  doc.body.appendChild(cgWrap);

  function setLichessBoardFen(fen) {
    cgBoard.childNodes = [];
    const ranks = fen.trim().split(/\s+/)[0].split('/');
    const pieceMap = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
    for (let r = 0; r < 8; r++) {
      let f = 0;
      for (const ch of ranks[r]) {
        if (/\d/.test(ch)) f += parseInt(ch, 10);
        else {
          const isW = ch === ch.toUpperCase();
          const piece = doc.createElement('piece');
          piece.className = `${isW ? 'white' : 'black'} ${pieceMap[ch.toLowerCase()]}`;
          piece.style.transform = `translate(${f * 50}px, ${r * 50}px)`;
          cgBoard.appendChild(piece);
          f++;
        }
      }
    }
  }

  return { doc, cgWrap, cgBoard, setLichessBoardFen, url: new URL(initialUrl) };
}

function createDualEngineBus() {
  const storageData = {};
  const storageListeners = new Set();
  const bgRuntimeListeners = [];
  const tabListeners = new Map();
  const stockfishRequests = [];
  const neuralRequests = [];
  const { win: rulesWin } = loadOrderedModules();
  const chess = rulesWin.__chessio.chess;

  const neuralOffscreenCtx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, performance, crypto: webcrypto,
    URL, TextDecoder, TextEncoder, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
    Float32Array, DataView, ArrayBuffer, Map, Set, Promise, Error, Number, String, Boolean, Array, Object, Math, JSON,
    location: { href: `chrome-extension://${EXT_ID}/offscreen.html`, origin: `chrome-extension://${EXT_ID}` },
    fetch: async (url) => {
      const fullPath = path.join(ROOT, new URL(String(url)).pathname.replace(/^\/+/, ''));
      if (!fs.existsSync(fullPath)) return { ok: false, status: 404, statusText: 'Not Found', arrayBuffer: async () => new ArrayBuffer(0) };
      const buf = fs.readFileSync(fullPath);
      return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    },
    Worker: class ThreadWorkerAdapter {
      constructor(workerUrl) {
        const scriptPath = path.join(ROOT, new URL(String(workerUrl)).pathname.replace(/^\/+/, ''));
        this.onmessage = null;
        this._inner = new NodeWorker(__filename, { workerData: { scriptPath, workerUrl: String(workerUrl) } });
        this._inner.on('message', (data) => { if (typeof this.onmessage === 'function') this.onmessage({ data }); });
      }
      postMessage(msg, transferList) { this._inner.postMessage(msg, transferList); }
      terminate() { return this._inner.terminate(); }
    },
    chrome: {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
        onMessage: { addListener: () => {}, removeListener: () => {} },
        sendMessage: (msg, cb) => {
          const sender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` };
          for (const l of bgRuntimeListeners) l(msg, sender, () => {});
          if (typeof cb === 'function') cb({ ok: true });
        },
      },
    },
  });
  neuralOffscreenCtx.globalThis = neuralOffscreenCtx;
  neuralOffscreenCtx.self = neuralOffscreenCtx;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'offscreen-neural.js'), 'utf8'), neuralOffscreenCtx);
  const neuralOffscreenCtrl = neuralOffscreenCtx.__chessio.neuralOffscreen.createNeuralOffscreenController({
    expectedSenderId: EXT_ID,
    expectedBackgroundUrl: `chrome-extension://${EXT_ID}/background.js`,
  });

  // Mock deterministic Stockfish offscreen responder returning distinct Stockfish scores (e.g. +85cp / +70cp)
  function handleMockStockfish(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (!['PING_ENGINE', 'ANALYZE_FEN', 'STOP_ENGINE', 'RESTART_ENGINE'].includes(msg.type)) return false;
    stockfishRequests.push(msg);

    if (msg.type === 'PING_ENGINE') {
      setTimeout(() => {
        for (const l of bgRuntimeListeners) l({ type: 'ENGINE_READY', tabId: msg.tabId }, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }, () => {});
      }, 5);
      return true;
    }
    if (msg.type === 'ANALYZE_FEN') {
      setTimeout(() => {
        const legal = chess.generateLegalMoves(msg.fen);
        const top1 = legal[0]?.uci || '(none)';
        const top2 = legal[1]?.uci || top1;
        const payload = top1 === '(none)'
          ? { bestMove: '(none)', fen: msg.fen, depth: 0, lines: [{ rank: 1, depth: 0, score: { type: 'mate', value: 0 }, pv: [] }], requestId: msg.requestId }
          : {
              bestMove: top1,
              fen: msg.fen,
              depth: msg.depth || 18,
              lines: [
                { rank: 1, depth: msg.depth || 18, score: { type: 'cp', value: 85 }, pv: [top1] },
                { rank: 2, depth: msg.depth || 18, score: { type: 'cp', value: 25 }, pv: [top2] },
              ],
              requestId: msg.requestId,
            };
        for (const l of bgRuntimeListeners) {
          l({ type: 'ENGINE_RESULT', tabId: msg.tabId, data: payload }, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }, () => {});
        }
      }, 8);
      return true;
    }
    return true;
  }

  const bgCtx = vm.createContext({
    console, setTimeout, clearTimeout, URL, Promise, Map, Set, Array, Object, String, Number, Boolean, JSON, Math,
    chrome: {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        onMessage: { addListener: (fn) => bgRuntimeListeners.push(fn) },
        sendMessage: (msg, cb) => {
          const sender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` };
          neuralOffscreenCtrl.handleRuntimeMessage(msg, sender, () => {});
          handleMockStockfish(msg);
          if (typeof cb === 'function') cb({ ok: true });
        },
      },
      offscreen: { Reason: { WORKERS: 'WORKERS' }, createDocument: async () => {} },
      tabs: {
        query: (_q, cb) => cb([]),
        onRemoved: { addListener: () => {} },
        sendMessage: (tabId, env, cb) => {
          const set = tabListeners.get(tabId);
          const sender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` };
          if (set) for (const fn of set) fn(JSON.parse(JSON.stringify(env)), sender, () => {});
          if (typeof cb === 'function') cb();
        },
      },
      action: { onClicked: { addListener: () => {} } },
      scripting: { executeScript: async () => {} },
    },
  });
  bgCtx.globalThis = bgCtx;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), bgCtx);

  const chromeStorage = {
    local: {
      get: (keys, cb) => {
        const keyList = Array.isArray(keys) ? keys : (keys ? [keys] : Object.keys(storageData));
        const res = {};
        for (const k of keyList) if (Object.prototype.hasOwnProperty.call(storageData, k)) res[k] = JSON.parse(JSON.stringify(storageData[k]));
        if (typeof cb === 'function') { cb(res); return undefined; }
        return Promise.resolve(res);
      },
      set: (obj, cb) => {
        const changes = {};
        for (const [k, v] of Object.entries(obj)) {
          const oldValue = storageData[k];
          storageData[k] = JSON.parse(JSON.stringify(v));
          changes[k] = { oldValue, newValue: storageData[k] };
        }
        for (const fn of storageListeners) fn(changes, 'local');
        if (typeof cb === 'function') { cb(); return undefined; }
        return Promise.resolve();
      },
    },
    onChanged: { addListener: (fn) => storageListeners.add(fn), removeListener: (fn) => storageListeners.delete(fn) },
  };

  function createTabRuntime(tabId) {
    const listeners = new Set();
    tabListeners.set(tabId, listeners);
    return {
      id: EXT_ID,
      lastError: null,
      getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
      onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      sendMessage: (msg, cb) => {
        if (msg && /NEURAL/.test(msg.type)) neuralRequests.push({ tabId, msg });
        const sender = { id: EXT_ID, tab: { id: tabId }, url: 'https://lichess.org/analysis' };
        let asyncRet = false;
        let replied = false;
        const reply = (r) => { if (!replied) { replied = true; if (typeof cb === 'function') cb(r); } };
        for (const fn of bgRuntimeListeners) if (fn(msg, sender, reply) === true) asyncRet = true;
        if (!asyncRet && !replied) reply(undefined);
        return Promise.resolve();
      },
    };
  }

  return {
    createTabRuntime,
    chromeStorage,
    storageData,
    stockfishRequests,
    neuralRequests,
    shutdown: async () => { neuralOffscreenCtrl.destroy(); },
  };
}

function mountTabUI(bus, tabId, fen = START_FEN) {
  const dom = createDomEnvironment('https://lichess.org/analysis');
  dom.setLichessBoardFen(fen);
  const activeTimers = new Set();
  const activeIntervals = new Set();
  const sharedLs = bus._sharedLs || (bus._sharedLs = new Map());

  const { ctx, win } = loadOrderedModules({
    _includeContentScript: true,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: {
      getItem: (k) => (sharedLs.has(k) ? sharedLs.get(k) : null),
      setItem: (k, v) => sharedLs.set(k, String(v)),
      removeItem: (k) => sharedLs.delete(k),
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    addEventListener: () => {},
    removeEventListener: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: { runtime: bus.createTabRuntime(tabId), storage: bus.chromeStorage },
    document: dom.doc,
    location: dom.url,
    setTimeout: (fn, ms, ...a) => {
      const id = setTimeout(() => { activeTimers.delete(id); fn(...a); }, ms);
      activeTimers.add(id);
      return id;
    },
    clearTimeout: (id) => { activeTimers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms, ...a) => {
      const id = setInterval(fn, ms, ...a);
      activeIntervals.add(id);
      return id;
    },
    clearInterval: (id) => { activeIntervals.delete(id); clearInterval(id); },
  });

  function cleanup() {
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
    for (const id of activeIntervals) clearInterval(id);
    activeIntervals.clear();
    if (win.__chessio && win.__chessio.neural) win.__chessio.neural.dispose();
  }

  return { ctx, dom, win, cleanup };
}

async function runTests() {
  console.log('=== Chessio 2.0 M11.3.5 — Provenance, Cache Isolation, Graph, Coach & Library Suite ===\n');

  // ---------------------------------------------------------------------------
  // A. Provenance Tests
  // ---------------------------------------------------------------------------
  {
    const { win } = loadOrderedModules();
    const { analysis, human } = win.__chessio;

    const sfProv = analysis.createProvenance({
      engineSource: 'stockfish',
      fen: START_FEN,
      depth: 18,
      lines: [{ rank: 1, depth: 18, score: { type: 'cp', value: 35 }, pv: ['e2e4'] }],
      requestId: 'sf-1',
    });
    assert.strictEqual(sfProv.engineSource, 'stockfish');
    assert.strictEqual(sfProv.engineLabel, 'Stockfish');
    assert.strictEqual(sfProv.modelHash, null);
    assert.strictEqual(sfProv.scorePerspective, 'white');
    assert.strictEqual(sfProv.evaluationWhiteCp, 35);

    const nProv = analysis.createProvenance({
      engineSource: 'chessio-neural',
      modelVersion: 'CHNN-v1-L256-H32x32-i8',
      modelHash: APPROVED_HASH,
      fen: AFTER_E4_FEN,
      evaluationWhiteCp: -24,
      evaluationStmCp: 24,
      wdl: { win: 0.55, draw: 0.30, loss: 0.15 },
      wdlWhite: { win: 0.15, draw: 0.30, loss: 0.55 },
      searchDepth: 1,
      quiescenceDepth: 2,
      requestId: 'nn-1',
    });
    assert.strictEqual(nProv.engineSource, 'chessio-neural');
    assert.strictEqual(nProv.modelVersion, 'CHNN-v1-L256-H32x32-i8');
    assert.strictEqual(nProv.modelHash, APPROVED_HASH);
    assert.strictEqual(nProv.evaluationWhiteCp, -24);
    assert.strictEqual(nProv.evaluationStmCp, 24);
    assert.strictEqual(nProv.searchDepth, 1);
    assert.strictEqual(nProv.quiescenceDepth, 2);

    const hDecision = human.selectHumanMove(START_FEN, [
      { rank: 1, depth: 12, score: { type: 'cp', value: 30 }, pv: ['e2e4'] },
      { rank: 2, depth: 12, score: { type: 'cp', value: 25 }, pv: ['d2d4'] },
    ], { skill: 'intermediate', style: 'balanced' });
    assert.strictEqual(hDecision.meta.engineSource, 'human');
    assert.strictEqual(hDecision.meta.engineLabel, 'Human Mode');

    const unkProv = analysis.normalizeProvenance({ bestMove: 'e2e4' });
    assert.strictEqual(unkProv.engineSource, 'unknown', 'Missing provenance MUST resolve to unknown, never neural or stockfish');

    console.log('  [PASS] A. Provenance tests (Stockfish, Neural, Human, Unknown)');
  }

  // ---------------------------------------------------------------------------
  // B. Cache Isolation Tests (LRU, TTL, Key Collision Guards, Invalidation)
  // ---------------------------------------------------------------------------
  {
    const { win } = loadOrderedModules();
    const { analysis } = win.__chessio;
    let fakeNow = 100000;
    const sfCache = analysis.createEvalCache(4);
    const nCache = analysis.createNeuralEvalCache({ maxEntries: 3, ttlMs: 5000, now: () => fakeNow });

    // Cross-write rejection
    assert.strictEqual(sfCache.set(START_FEN, { elo: 3600, depth: 18 }, {
      source: 'chessio-neural',
      engineSource: 'chessio-neural',
      lines: [{ rank: 1, pv: ['e2e4'], score: { type: 'cp', value: 20 } }],
    }), false, 'Stockfish evalCache MUST reject Neural payloads');
    assert.strictEqual(sfCache.size(), 0);

    assert.strictEqual(nCache.set(START_FEN, { modelHash: APPROVED_HASH }, {
      engineSource: 'stockfish',
      lines: [{ rank: 1, pv: ['e2e4'], score: { type: 'cp', value: 20 } }],
    }), false, 'Neural cache MUST reject Stockfish payloads');
    assert.strictEqual(nCache.set(START_FEN, {}, {
      engineSource: 'chessio-neural',
      lines: [{ rank: 1, pv: ['e2e4'], score: { type: 'cp', value: 20 } }],
    }), false, 'Neural cache MUST reject entries missing modelHash');

    // Coexistence on same FEN with distinct results
    sfCache.set(START_FEN, { elo: 3600, depth: 18, multiPV: 3 }, {
      engineSource: 'stockfish',
      bestMove: 'e2e4',
      lines: [{ rank: 1, depth: 18, score: { type: 'cp', value: 35 }, pv: ['e2e4'] }],
    });
    nCache.set(START_FEN, { modelHash: APPROVED_HASH, modelVersion: 'CHNN-v1-L256-H32x32-i8', searchDepth: 1, quiescenceDepth: 2, multiPV: 3 }, {
      engineSource: 'chessio-neural',
      modelHash: APPROVED_HASH,
      modelVersion: 'CHNN-v1-L256-H32x32-i8',
      searchDepth: 1,
      quiescenceDepth: 2,
      evaluationWhiteCp: 12,
      evaluationStmCp: 12,
      wdlStm: { win: 0.4, draw: 0.4, loss: 0.2 },
      wdlWhite: { win: 0.4, draw: 0.4, loss: 0.2 },
      bestMove: 'd2d4',
      rankedMoves: [{ uci: 'd2d4', san: 'd4', evalWhiteCp: 12, evalStmCp: 12, wdlStm: { win: 0.4, draw: 0.4, loss: 0.2 }, wdlWhite: { win: 0.4, draw: 0.4, loss: 0.2 }, pv: ['d2d4'] }],
      lines: [{ rank: 1, depth: 1, quiescenceDepth: 2, score: { type: 'cp', value: 12 }, pv: ['d2d4'], source: 'chessio-neural' }],
    });

    assert.strictEqual(sfCache.getByFenAny(START_FEN).result.bestMove, 'e2e4');
    assert.strictEqual(nCache.getByFenAny(START_FEN, { modelHash: APPROVED_HASH }).result.bestMove, 'd2d4');

    // Different search config / different model hash do not collide
    assert.strictEqual(nCache.lookup(START_FEN, { modelHash: 'f'.repeat(64), modelVersion: 'CHNN-v2', searchDepth: 1, quiescenceDepth: 2, multiPV: 3 }), null);
    assert.strictEqual(nCache.lookup(START_FEN, { modelHash: APPROVED_HASH, searchDepth: 2, quiescenceDepth: 2, multiPV: 3 }), null);

    // LRU cap + TTL expiration + invalidation
    nCache.set(AFTER_E4_FEN, { modelHash: 'b'.repeat(64), searchDepth: 1, quiescenceDepth: 2, multiPV: 1 }, {
      engineSource: 'chessio-neural', modelHash: 'b'.repeat(64), modelVersion: 'CHNN-alt', evaluationWhiteCp: 5, evaluationStmCp: -5, lines: [{ rank: 1, pv: ['e7e5'], score: { type: 'cp', value: 5 } }],
    });
    assert.strictEqual(nCache.size(), 2);
    assert.strictEqual(nCache.invalidateModel('b'.repeat(64)), 1);
    assert.strictEqual(nCache.size(), 1);
    fakeNow += 6000;
    assert.strictEqual(nCache.getByFenAny(START_FEN, { modelHash: APPROVED_HASH }), null, 'TTL expiration must evict stale Neural entry');

    console.log('  [PASS] B. Cache isolation, cross-write guards, config keys, model invalidation & TTL');
  }

  // ---------------------------------------------------------------------------
  // C. Evaluation Graph & ACPL Source-Safety Tests
  // ---------------------------------------------------------------------------
  {
    const { win } = loadOrderedModules();
    const { chess, analysis } = win.__chessio;
    const pgn = chess.parsePGN(SAMPLE_PGN);
    const nCache = analysis.createNeuralEvalCache({ maxEntries: 32 });
    const sfCache = analysis.createEvalCache(32);
    const partial = analysis.computeGameSummary(pgn.startFen, pgn.moves, (fen) =>
      fen === pgn.moves[1].fenAfter ? null :
        { engineSource: 'stockfish', lines: [{ score: { type: 'cp', value: 20 } }] });
    assert.strictEqual(partial.scoredPlies, 2);
    assert.strictEqual(partial.whiteAccuracy, null);
    assert.strictEqual(partial.blackAccuracy, null);
    const mate = analysis.computeGameSummary(pgn.startFen, pgn.moves, (fen) => ({
      engineSource: 'stockfish',
      lines: [{ score: pgn.moves.slice(2).some(m => m.fenAfter === fen)
        ? { type: 'mate', value: -1 } : { type: 'cp', value: 0 } }],
    }));
    assert.ok(mate.whiteAccuracy >= 50 && mate.whiteAccuracy < 60);
    assert.strictEqual(mate.blackAccuracy, 100);
    const shortReview = analysis.reviewGame(pgn.startFen, mate);
    assert.strictEqual(shortReview.rows.length, 11);
    assert.strictEqual(shortReview.white, null);
    assert.strictEqual(shortReview.byPly.get(1).key, 'book');
    const annotated = analysis.reviewGame('custom', { analyzedMoves: [
      { ...mate.analyzedMoves[0], scoreBefore:{type:'cp', value:350}, scoreAfter:{type:'cp', value:0} },
      { ...mate.analyzedMoves[1], scoreBefore:{type:'cp', value:-350}, scoreAfter:{type:'cp', value:0} },
    ] });
    assert.strictEqual(annotated.byPly.get(1).key, 'miss');
    assert.strictEqual(annotated.byPly.get(2).key, 'miss');

    // Populate ONLY Neural cache with simulated blunder (-300cp)
    for (const fen of [pgn.startFen, ...pgn.moves.map((m) => m.fenAfter)]) {
      nCache.set(fen, { modelHash: APPROVED_HASH, searchDepth: 1, quiescenceDepth: 2, multiPV: 1 }, {
        engineSource: 'chessio-neural',
        modelHash: APPROVED_HASH,
        modelVersion: 'CHNN-v1-L256-H32x32-i8',
        evaluationWhiteCp: fen === pgn.moves[0].fenAfter ? -300 : 10,
        evaluationStmCp: fen === pgn.moves[0].fenAfter ? 300 : 10,
        wdlStm: { win: 0.4, draw: 0.4, loss: 0.2 },
        wdlWhite: { win: 0.4, draw: 0.4, loss: 0.2 },
        bestMove: 'e2e4',
        lines: [{ rank: 1, depth: 1, quiescenceDepth: 2, score: { type: 'cp', value: fen === pgn.moves[0].fenAfter ? -300 : 10 }, pv: ['e2e4'], source: 'chessio-neural' }],
      });
    }

    // Attempt to pass Neural lookup directly into Stockfish computeGameSummary -> MUST refuse & yield 0 evaluatedPlies / null ACPL!
    const contaminatedSf = analysis.computeGameSummary(pgn.startFen, pgn.moves, (f) => nCache.getByFenAny(f)?.result || null, { requireExplicitSource: true });
    assert.strictEqual(contaminatedSf.evaluatedPlies, 0, 'Stockfish summary MUST reject Neural records');
    assert.strictEqual(contaminatedSf.whiteACPL, null, 'Stockfish ACPL MUST stay null when only Neural data exists');

    // Separate Neural summary computes neuralWhiteAvgLossCp cleanly without calling anything Stockfish ACPL
    const neuralSum = analysis.computeNeuralGameSummary(pgn.startFen, pgn.moves, (f) => nCache.getByFenAny(f)?.result || null);
    assert.strictEqual(neuralSum.engineSource, 'chessio-neural');
    assert.ok(neuralSum.evaluatedPlies >= 4);
    assert.ok(neuralSum.neuralWhiteAvgLossCp > 0);
    assert.strictEqual(neuralSum.whiteACPL, undefined, 'Neural summary must never expose a property named whiteACPL');
    void sfCache;

    console.log('  [PASS] C. Evaluation graph series separation & Stockfish ACPL immunity verified');
  }

  // ---------------------------------------------------------------------------
  // F. AI Coach Unit Provenance & Cache Separation Tests
  // ---------------------------------------------------------------------------
  {
    const { win } = loadOrderedModules();
    const { coach } = win.__chessio;
    const cCache = coach.createExplanationCache(32);

    const sfLines = [{ rank: 1, depth: 18, score: { type: 'cp', value: 40 }, pv: ['e2e4', 'e7e5'] }];
    const nLines = [{ rank: 1, depth: 1, quiescenceDepth: 2, score: { type: 'cp', value: 40 }, pv: ['e2e4', 'e7e5'], source: 'chessio-neural' }];

    const posSf = coach.explainPosition({
      fen: START_FEN,
      engineSource: 'stockfish',
      engineLines: sfLines,
      learningLevel: 'intermediate',
    });
    const posNeural = coach.explainPosition({
      fen: START_FEN,
      engineSource: 'chessio-neural',
      modelVersion: 'CHNN-v1-L256-H32x32-i8',
      modelHash: APPROVED_HASH,
      neuralContext: { wdlWhite: { win: 0.44, draw: 0.36, loss: 0.2 }, wdlStm: { win: 0.44, draw: 0.36, loss: 0.2 }, searchDepth: 1, quiescenceDepth: 2 },
      engineLines: nLines,
      learningLevel: 'intermediate',
    });
    const posUnknown = coach.explainPosition({
      fen: START_FEN,
      engineLines: [{ rank: 1, depth: 12, score: { type: 'cp', value: 40 }, pv: ['e2e4'] }],
    });

    assert.strictEqual(posSf.engineSource, 'stockfish');
    assert.ok(posSf.shortSummary.includes('Stockfish'));

    assert.strictEqual(posNeural.engineSource, 'chessio-neural');
    assert.ok(posNeural.shortSummary.includes('Chessio Neural'));
    assert.ok(!posNeural.shortSummary.includes('Stockfish'), 'Neural Coach explanation must never mention Stockfish');
    assert.ok(posNeural.shortSummary.includes('W 44%'), 'Neural Coach explanation must include WDL probabilities');

    assert.strictEqual(posUnknown.engineSource, 'unknown');
    assert.ok(!posUnknown.shortSummary.includes('Chessio Neural'));
    assert.ok(!posUnknown.shortSummary.includes('Stockfish'));

    // Explanation cache must NOT mix Stockfish & Neural on identical FEN/move/score!
    cCache.set({ kind: 'pos', engineSource: 'stockfish', fen: START_FEN, evalSig: '1:e2e4:18:40' }, posSf);
    assert.strictEqual(cCache.get({ kind: 'pos', engineSource: 'chessio-neural', modelHash: APPROVED_HASH, fen: START_FEN, evalSig: '1:e2e4:18:40' }), null);

    // Neural Game Review uses neuralWhiteAvgLossCp, never Stockfish ACPL
    const revNeural = coach.buildGameReviewPlan({
      engineSource: 'chessio-neural',
      startFen: START_FEN,
      moves: [{ ply: 1, fullmove: 1, color: 'white', san: 'e4', uci: 'e2e4', fenBefore: START_FEN, fenAfter: AFTER_E4_FEN }],
      evalLookupFn: (f) => ({
        engineSource: 'chessio-neural',
        modelVersion: 'CHNN-v1-L256-H32x32-i8',
        modelHash: APPROVED_HASH,
        whiteScore: { type: 'cp', value: 20 },
        bestMove: 'e2e4',
        lines: nLines,
        fen: f,
      }),
    });
    assert.strictEqual(revNeural.engineSource, 'chessio-neural');
    assert.ok(revNeural.badges.accuracyEstimate.includes('non-ACPL'));
    assert.ok(!revNeural.badges.engineEval.includes('Stockfish'));

    console.log('  [PASS] F. AI Coach Neural vs Stockfish vs Unknown attribution & cache isolation');
  }

  // ---------------------------------------------------------------------------
  // G. Game Library Coexistence, Legacy Migration & Multi-Source Restore Tests
  // ---------------------------------------------------------------------------
  {
    const { win } = loadOrderedModules();
    const { library, chess } = win.__chessio;
    await library.clearAll();
    const parsed = chess.parsePGN(SAMPLE_PGN);

    // 1. Save Stockfish game record
    const sfSave = await library.saveGame({
      engineSource: 'stockfish',
      startFen: parsed.startFen,
      moves: parsed.moves,
      headers: parsed.headers,
      pgn: SAMPLE_PGN,
      result: '*',
      evaluatedPlies: 2,
      whiteAccuracy: 95,
      blackAccuracy: 91,
      evalSnapshots: {
        [parsed.startFen]: {
          engineSource: 'stockfish',
          depth: 18,
          bestMove: 'e2e4',
          lines: [{ rank: 1, depth: 18, score: { type: 'cp', value: 35 }, pv: ['e2e4'] }],
        },
      },
    });
    assert.strictEqual(sfSave.ok, true);
    assert.deepStrictEqual(sfSave.game.engineSources, ['stockfish']);

    // 2. Save SAME game analyzed by Chessio Neural -> must coexist in analysisBySource without overwriting Stockfish!
    const nSave = await library.saveGame({
      engineSource: 'chessio-neural',
      modelVersion: 'CHNN-v1-L256-H32x32-i8',
      modelHash: APPROVED_HASH,
      startFen: parsed.startFen,
      moves: parsed.moves,
      headers: parsed.headers,
      pgn: SAMPLE_PGN,
      result: '*',
      neuralEvaluatedPlies: 2,
      neuralWhiteAvgLossCp: 14,
      neuralBlackAvgLossCp: 19,
      neuralSnapshots: {
        [parsed.startFen]: {
          fen: parsed.startFen,
          engineSource: 'chessio-neural',
          modelVersion: 'CHNN-v1-L256-H32x32-i8',
          modelHash: APPROVED_HASH,
          evaluationWhiteCp: 18,
          evaluationStmCp: 18,
          wdl: { win: 0.42, draw: 0.36, loss: 0.22 },
          wdlWhite: { win: 0.42, draw: 0.36, loss: 0.22 },
          searchDepth: 1,
          quiescenceDepth: 2,
          bestMove: 'd2d4',
          lines: [{ rank: 1, depth: 1, quiescenceDepth: 2, score: { type: 'cp', value: 18 }, pv: ['d2d4'], source: 'chessio-neural' }],
        },
      },
    });
    assert.strictEqual(nSave.duplicate, true);
    assert.strictEqual(nSave.updated, true);
    assert.ok(nSave.game.engineSources.includes('stockfish'));
    assert.ok(nSave.game.engineSources.includes('chessio-neural'));
    assert.strictEqual(nSave.game.whiteAccuracy, 95, 'Stockfish accuracy must survive coexisting Neural save');
    assert.strictEqual(nSave.game.neuralWhiteAvgLossCp, 14);
    const sfSnaps = library.getSnapshotsForSource(nSave.game, 'stockfish');
    const nSnaps = library.getSnapshotsForSource(nSave.game, 'chessio-neural');
    assert.strictEqual(Object.values(sfSnaps)[0].bestMove, 'e2e4');
    assert.strictEqual(Object.values(nSnaps)[0].bestMove, 'd2d4');
    assert.strictEqual(Object.values(nSnaps)[0].modelHash, APPROVED_HASH);

    // 3. Legacy unattributed v1 record migration (idempotent + stays 'unknown')
    const legacyRaw = {
      id: 'legacy_v1_rec',
      fingerprint: 'fp_legacy_test',
      white: 'LegacyW',
      black: 'LegacyB',
      pgn: '1. d4 d5 *',
      totalPlies: 2,
      evaluatedPlies: 1,
      evalSnapshots: {
        'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR|b|KQkq|-': {
          bestMove: 'd7d5',
          lines: [{ rank: 1, depth: 14, score: { type: 'cp', value: 25 }, pv: ['d7d5'] }],
        },
      },
      savedAt: 1700000000000,
    };
    const m1 = library.migrateLegacyRecord(legacyRaw);
    const m2 = library.migrateLegacyRecord(m1);
    assert.deepStrictEqual(m1, m2, 'Legacy migration MUST be idempotent');
    assert.strictEqual(m1.primaryEngineSource, 'unknown');
    assert.deepStrictEqual(m1.engineSources, ['unknown']);
    assert.strictEqual(m1.legacySource, true);
    assert.strictEqual(m1.pgn, '1. d4 d5 *');

    console.log('  [PASS] G. Game Library multi-source coexistence & idempotent legacy migration');
  }

  // ---------------------------------------------------------------------------
  // D, E & Full Shadow DOM Integration with Real CHNN Worker + Mock Stockfish
  // ---------------------------------------------------------------------------
  const bus = createDualEngineBus();
  let tab = null;
  try {
    tab = mountTabUI(bus, 301, START_FEN);
    for (let i = 0; i < 120 && !tab.ctx.__chessAssistantUI; i++) await sleep(20);
    assert.ok(tab.ctx.__chessAssistantUI);
    const sr = tab.ctx.__chessAssistantUI.shadowRoot;
    const ui = tab.ctx.__chessAssistantUI;
    const more = sr.querySelector('.ca-window-more');
    more.click();
    assert.ok(sr.querySelector('.ca-header-controls').classList.contains('ca-expanded'));
    more.click();
    assert.ok(!sr.querySelector('.ca-header-controls').classList.contains('ca-expanded'));
    const drawer = sr.getElementById('ca-settings-drawer');
    const activePane = () => sr.querySelector('.ca-drawer-pane.ca-active').dataset.drawerPane;
    sr.getElementById('ca-settings-btn').click();
    assert.strictEqual(activePane(), 'engine');
    sr.getElementById('ca-ws-analysis-btn').click();
    assert.strictEqual(activePane(), 'analysis');
    sr.getElementById('ca-ws-history-btn').click();
    assert.strictEqual(activePane(), 'history');
    const autoSave = sr.getElementById('ca-history-autosave');
    const initial = autoSave.textContent;
    autoSave.click();
    assert.notStrictEqual(autoSave.textContent, initial);
    assert.strictEqual(autoSave.textContent, sr.getElementById('ca-an-autosave-toggle').textContent);
    autoSave.click();
    sr.querySelector('[data-history-order="oldest"]').click();
    await sleep(50);
    assert.ok(sr.querySelector('[data-lib-sort="oldest"]').classList.contains('ca-active'));
    sr.querySelector('[data-history-order="newest"]').click();
    sr.getElementById('ca-settings-done').click();
    assert.ok(!drawer.classList.contains('ca-open'));
    sr.getElementById('ca-ws-live-btn').click();
    const draft = sr.getElementById('ca-quick-draft');
    draft.value = 'bad input';
    sr.getElementById('ca-quick-submit').click();
    assert.ok(sr.querySelector('.ca-quick-error').textContent);
    assert.strictEqual(draft.value, 'bad input');
    ui.updateEval({ type: 'cp', value: 100 });
    for (const bottom of ['black', 'white']) {
      ui.updateBoard(START_FEN, bottom);
      assert.strictEqual(sr.getElementById('ca-eval-bar').classList.contains('ca-black-bottom'), bottom === 'black');
      assert.strictEqual(sr.getElementById('ca-eval-label').textContent, '+1.0');
    }

    // 1. Open Analysis Workspace, enable Suggestion Mode, import 4-ply PGN
    sr.getElementById('ca-practice-launch').click();
    assert.strictEqual(sr.getElementById('ca-local-play').textContent, 'Stop Auto Play');
    await sleep(1450);
    assert.match(sr.getElementById('ca-an-pos-label').textContent, /^Var: /);
    sr.getElementById('ca-ws-live-btn').click();
    sr.getElementById('ca-ws-analysis-btn').click();
    assert.ok(!sr.getElementById('ca-local-play'));
    sr.getElementById('ca-new-practice').click();
    sr.getElementById('ca-local-play').click();
    await sleep(1500);
    const practiceLine = () => sr.getElementById('ca-an-pos-label').textContent;
    assert.match(practiceLine(), /^Var: /);
    sr.getElementById('ca-local-play').click();
    const stoppedLine = practiceLine();
    await sleep(1300);
    assert.strictEqual(practiceLine(), stoppedLine);
    sr.getElementById('ca-an-io-btn').click();
    sr.getElementById('ca-analysis-io-input').value = SAMPLE_PGN;
    sr.getElementById('ca-an-load-pgn').click();
    await sleep(60);

    // Run Stockfish Scan in Engine Mode
    assert.ok(sr.getElementById('ca-match-accuracy'));
    assert.ok(!sr.getElementById('ca-accuracy-white'));
    sr.getElementById('ca-accuracy-scan').click();
    for (let i = 0; i < 120; i++) {
      if (sr.getElementById('ca-sf-accuracy-metrics')) break;
      await sleep(25);
    }
    assert.ok(sr.getElementById('ca-sf-accuracy-metrics'), 'Stockfish Scan must populate Stockfish ACPL metrics');
    for (const side of ['white', 'black']) {
      assert.match(sr.getElementById('ca-accuracy-' + side).textContent, /^\d+%$/);
    }
    assert.ok(sr.getElementById('ca-eval-graph-legend').textContent.includes('Stockfish'));

    // Switch to Neural Mode inside Analysis Workspace & verify Deep D22 button disabled
    sr.querySelector('[data-setting-engine-mode="neural"]').click();
    for (let i = 0; i < 200; i++) {
      const nBest = sr.getElementById('ca-best-label').textContent;
      const nMove = sr.getElementById('ca-best-move-value').textContent;
      if (nBest === 'Neural Best' && !/Loading|Thinking|Paused/i.test(nMove) && sr.getElementById('ca-neural-wdl-readout')) break;
      await sleep(30);
    }
    assert.strictEqual(sr.getElementById('ca-an-deep-btn').disabled, true, 'Stockfish Deep button must be disabled in Neural Mode');

    // Run bounded sequential Neural Scan -> populates Neural graph series & Neural Avg delta (non-ACPL)
    sr.getElementById('ca-an-scan-btn').click();
    for (let i = 0; i < 250; i++) {
      if (sr.getElementById('ca-neural-loss-metrics')) break;
      await sleep(30);
    }
    assert.ok(sr.getElementById('ca-neural-loss-metrics'), 'Neural scan must display separated Neural Avg delta metrics');
    assert.ok(sr.getElementById('ca-neural-loss-metrics').textContent.includes('non-ACPL'));

    // Switch graph source pill to 'Both' -> BOTH Stockfish & Neural SVG series + legend coexist!
    sr.querySelector('[data-an-graph-source="both"]').click();
    const graphEl = sr.getElementById('ca-analysis-graph');
    assert.ok(graphEl.querySelector('[data-series="stockfish"]'), 'Stockfish graph series must remain intact');
    assert.ok(graphEl.querySelector('[data-series="chessio-neural-v2c"]') || graphEl.querySelector('[data-series="chessio-neural"]'), 'Neural graph series must render independently');
    const legendTxt = sr.getElementById('ca-eval-graph-legend').textContent;
    assert.ok(legendTxt.includes('Stockfish') && legendTxt.includes('Chessio Neural'));

    // Suggestion Mode on Neural candidates + Quiz Check + Coach Neural Verification
    sr.getElementById('ca-suggest-toggle-btn').click();
    await sleep(40);
    const sugText = sr.getElementById('ca-suggest-panel')?.textContent || '';
    assert.ok(sugText.includes('Chessio Neural') && !sugText.includes('Stockfish'), 'Suggestion Mode must attribute Neural candidates truthfully');

    // Verify Coach displays Neural source pill & no Stockfish claim
    assert.strictEqual(sr.getElementById('ca-coach-source-pill').textContent, 'Chessio Neural V2-C');
    assert.ok(!sr.getElementById('ca-coach-card').textContent.includes('Stockfish'), 'Neural Coach card must not claim Stockfish');

    // Save dual-analyzed game to Game Library, verify both source pills in History workspace, then reopen!
    sr.getElementById('ca-an-save-btn').click();
    await sleep(80);
    sr.getElementById('ca-ws-history-btn').click();
    await sleep(80);
    const histTxt = sr.getElementById('ca-history-panel').textContent;
    assert.ok(histTxt.includes('Stockfish') && histTxt.includes('Chessio Neural'), 'History Library card must show both sources');

    // Reopen saved game -> switches back into Analysis with both sources intact!
    sr.querySelector('[data-lib-open]').click();
    await sleep(100);
    assert.ok(sr.getElementById('ca-analysis-graph').querySelector('[data-series="stockfish"]'));
    assert.ok(sr.getElementById('ca-analysis-graph').querySelector('[data-series="chessio-neural-v2c"]') || sr.getElementById('ca-analysis-graph').querySelector('[data-series="chessio-neural"]'));

    // A long review must survive more than the former 128 cached positions.
    // Request Stockfish accuracy while the active engine is still Neural.
    const { chess } = tab.ctx.__chessio;
    const sans = [];
    let state = chess.parseFEN(START_FEN);
    let seed = 1;
    for (let i = 0; i < 142; i++) {
      const legal = chess.generateLegalMoves(state);
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const move = legal[seed % legal.length];
      sans.push(chess.moveToSAN(state, move.uci));
      state = chess.makeMove(state, move.uci).state;
    }
    if (!sr.getElementById('ca-analysis-io-input')) sr.getElementById('ca-an-io-btn').click();
    sr.getElementById('ca-analysis-io-input').value = sans.join(' ') + ' 0-1';
    sr.getElementById('ca-an-load-pgn').click();
    await sleep(100);
    sr.getElementById('ca-accuracy-scan').click();
    for (let i = 0; i < 600 && !sr.getElementById('ca-accuracy-white'); i++) await sleep(25);
    assert.match(sr.getElementById('ca-match-accuracy').textContent, /142\/142/);
    assert.ok(sr.getElementById('ca-accuracy-black'));
    assert.strictEqual(sr.querySelectorAll('.ca-review-category').length, 11);
    assert.ok(sr.querySelector('.ca-review-rating').textContent.includes('~'));
    const categories = Array.from(sr.querySelectorAll('.ca-review-count'));
    assert.strictEqual(categories.reduce((n,el) => n + Number(el.textContent), 0), 142);
    categories.find(el => el.dataset.reviewSteps).click();
    await sleep(80);
    assert.ok(sr.querySelector('.ca-review-strip'));
    sr.getElementById('ca-review-back').click();
    assert.ok(sr.getElementById('ca-match-accuracy'));
    sr.getElementById('ca-ws-live-btn').click();
    draft.value = '1. f3 e5 2. g4 Qh4# 0-1';
    sr.getElementById('ca-quick-submit').click();
    await sleep(80);
    assert.strictEqual(draft.value, '');
    assert.match(sr.getElementById('ca-match-accuracy').textContent, /\/4 plies/);
    console.log('  [PASS] D & E & Full UI E2E (Dual Graph, Neural Scan, Suggestion, Coach & Game Library Coexistence)');
  } finally {
    if (tab) tab.cleanup();
    await bus.shutdown();
  }

  console.log('\nPASS: All Milestone 11.3.5 tests succeeded (A through G + UI E2E).');
}

runTests().catch((err) => {
  console.error('\nFAIL:', err);
  process.exitCode = 1;
});
