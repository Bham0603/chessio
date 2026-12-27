// =============================================================================
// tests/neural-runtime/test_m1146_v2c_integration.js — M11.4.6 Comprehensive Suite
// =============================================================================
// Verifies Neural V2-C production integration end-to-end in Node + worker_threads:
//   A. Immutable Artifact & Hash Verification (V2-C, V1 rollback, frozen search)
//   B. CHN2 Binary Parsing & Corruption / Truncation / Magic / CRC32 / Hash Guards
//   C. Full 2,513-Position Model Parity + 400 Sparse Search & Edge-FEN Sanity
//   D. Strict `policyOrdering = false` Enforcement & Static Policy Hint Isolation
//   E. Storage Schema v1 -> v2 Migration, Defaults & Rollback Persistence
//   F. Dual-Model Offscreen Controller, Model Switching & Security Boundaries
//   G. Provenance, Dual Cache Isolation, Suggestion Mode, Coach & Game Library
//   H. Live Shadow DOM UI End-to-End (V2-C -> V1 Rollback -> V2-C Restore)
// =============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('assert');
const { webcrypto } = crypto;
const { Worker: NodeWorker, isMainThread, parentPort, workerData } = require('worker_threads');

const ROOT = path.resolve(__dirname, '..', '..');
const BENCH_ROOT = 'C:\\Users\\bham0\\Downloads\\chessio-strength-bench';
const V2_LAB_ROOT = 'C:\\Users\\bham0\\Downloads\\chessio-neural-v2-lab';
const EXT_ID = 'chessiom1146testext000000000000001';

const APPROVED_V2C_HASH = 'de7511145bad0deb1e3e9d09e64265739b7073e46fdab6a456b22bf38b7aed2a';
const APPROVED_V1_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';
const APPROVED_V2C_VERSION = 'CHN2-v2-L384-H64x64-G26-P48-i8';
const APPROVED_V1_VERSION = 'CHNN-v1-L256-H32x32-i8';

const PARITY_FIXTURES_PATH = path.join(
  V2_LAB_ROOT,
  'models',
  'v2-candidates',
  'v2_c_l384_h64x64_eval_wdl_policy.parity_fixtures.json'
);
const SPARSE_FIXTURES_PATH = path.join(
  V2_LAB_ROOT,
  'models',
  'v2-candidates',
  'v2_c_l384_h64x64_eval_wdl_policy.sparse_search_fixtures.json'
);

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SICILIAN_BLACK_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 2 3';
const KIWIPETE_FEN = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';
const ENDGAME_FEN = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
const SCHOLARS_MATE_THREAT_FEN = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
const CHECKMATE_FEN = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
const STALEMATE_FEN = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
const INSUFFICIENT_FEN = '4k3/8/8/8/8/8/8/4K1N1 w - - 0 1';
const FIFTY_MOVE_FEN = '4k3/8/8/8/8/8/4P3/4K3 w - - 100 60';

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// -----------------------------------------------------------------------------
// Worker Thread Bootstrap (hosts dedicated browser-style neural workers)
// -----------------------------------------------------------------------------
if (!isMainThread) {
  const { scriptPath, workerUrl } = workerData;
  const parsedWorkerUrl = new URL(String(workerUrl));
  const workerCtx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
    performance,
    crypto: webcrypto,
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    Float32Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    JSON,
    MessageChannel,
    location: { href: workerUrl, origin: `${parsedWorkerUrl.protocol}//${parsedWorkerUrl.host}` },
    postMessage: (msg) => parentPort.postMessage(msg),
    fetch: async (url) => {
      const parsed = new URL(String(url), workerUrl);
      if (parsed.protocol !== 'chrome-extension:' || parsed.host !== EXT_ID) {
        throw new Error(`Blocked remote fetch in worker: ${url}`);
      }
      const rel = parsed.pathname.replace(/^\/+/, '');
      const full = path.join(ROOT, rel);
      if (!fs.existsSync(full)) {
        return { ok: false, status: 404, statusText: 'Not Found', arrayBuffer: async () => new ArrayBuffer(0) };
      }
      const buf = fs.readFileSync(full);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => ab };
    },
  });
  workerCtx.self = workerCtx;
  workerCtx.globalThis = workerCtx;
  const workerListeners = new Set();
  workerCtx.addEventListener = (type, fn) => { if (type === 'message' && typeof fn === 'function') workerListeners.add(fn); };
  workerCtx.removeEventListener = (type, fn) => { if (type === 'message') workerListeners.delete(fn); };
  const curDir = path.dirname(scriptPath);
  workerCtx.importScripts = (...urls) => {
    for (const u of urls) {
      let abs;
      if (String(u).startsWith('chrome-extension://')) {
        const parsed = new URL(String(u));
        abs = path.join(ROOT, parsed.pathname.replace(/^\/+/, ''));
      } else {
        abs = path.resolve(curDir, u);
      }
      vm.runInContext(fs.readFileSync(abs, 'utf8'), workerCtx, { filename: abs });
    }
  };

  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), workerCtx, { filename: scriptPath });
  parentPort.on('message', (data) => {
    if (typeof workerCtx.onmessage === 'function') {
      workerCtx.onmessage({ data });
    } else if (workerListeners.size > 0) {
      for (const fn of workerListeners) fn({ data });
    } else if (workerCtx.__chessio && typeof workerCtx.__chessio.neuralWorkerV2Handler === 'function') {
      workerCtx.__chessio.neuralWorkerV2Handler(data);
    } else if (workerCtx.__chessio && typeof workerCtx.__chessio.neuralWorkerHandler === 'function') {
      workerCtx.__chessio.neuralWorkerHandler(data);
    }
  });
  return;
}

// -----------------------------------------------------------------------------
// Helpers: Browser VM loader, Worker client, & Shadow DOM harness
// -----------------------------------------------------------------------------
function loadBrowserScript(ctx, relPath) {
  const full = path.join(ROOT, relPath);
  vm.runInContext(fs.readFileSync(full, 'utf8'), ctx, { filename: relPath });
}

function createBaseVmContext(extra = {}) {
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance,
    crypto: webcrypto,
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    Float32Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    JSON,
    Intl,
    ...extra,
  });
  ctx.globalThis = ctx;
  ctx.self = ctx;
  ctx.window = ctx;
  return ctx;
}

function createChromeStorageMock(initial = {}) {
  const store = JSON.parse(JSON.stringify(initial));
  const listeners = new Set();
  const chromeStorage = {
    local: {
      get: (keys, cb) => {
        const keyList = Array.isArray(keys) ? keys : (keys ? [keys] : Object.keys(store));
        const res = {};
        for (const k of keyList) {
          if (Object.prototype.hasOwnProperty.call(store, k)) {
            res[k] = JSON.parse(JSON.stringify(store[k]));
          }
        }
        if (typeof cb === 'function') { cb(res); return undefined; }
        return Promise.resolve(res);
      },
      set: (obj, cb) => {
        const changes = {};
        for (const [k, v] of Object.entries(obj)) {
          const oldValue = store[k];
          store[k] = JSON.parse(JSON.stringify(v));
          changes[k] = { oldValue, newValue: store[k] };
        }
        for (const fn of listeners) fn(changes, 'local');
        if (typeof cb === 'function') { cb(); return undefined; }
        return Promise.resolve();
      },
    },
    onChanged: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
  };
  return { store, chromeStorage };
}

function createThreadWorkerAdapterClass() {
  return class ThreadWorkerAdapter {
    constructor(workerUrl) {
      const parsed = new URL(String(workerUrl));
      const scriptPath = path.join(ROOT, parsed.pathname.replace(/^\/+/, ''));
      this.onmessage = null;
      this.onerror = null;
      this._inner = new NodeWorker(__filename, {
        workerData: { scriptPath, workerUrl: String(workerUrl) },
      });
      this._inner.on('message', (data) => {
        if (typeof this.onmessage === 'function') this.onmessage({ data });
      });
      this._inner.on('error', (err) => {
        if (typeof this.onerror === 'function') this.onerror(err);
        else console.error('[ThreadWorkerAdapter error]', err);
      });
    }
    postMessage(msg, transferList) {
      this._inner.postMessage(msg, transferList);
    }
    terminate() {
      return this._inner.terminate();
    }
  };
}

function waitForWorkerMsg(worker, pred, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const prev = worker.onmessage;
    const msgs = [];
    const timer = setTimeout(() => {
      worker.onmessage = prev;
      reject(new Error(`Timeout waiting for worker message (saw ${msgs.map((m) => m.type).join(', ')})`));
    }, timeoutMs);
    worker.onmessage = (ev) => {
      const msg = ev.data;
      msgs.push(msg);
      if (pred(msg)) {
        clearTimeout(timer);
        worker.onmessage = prev;
        resolve(msg);
      }
    };
  });
}

// -----------------------------------------------------------------------------
// Lightweight Fake DOM for Shadow DOM UI Rollback Test
// -----------------------------------------------------------------------------
function createLichessFakeDocument(initialUrl = 'https://lichess.org/analysis') {
  function splitSelectors(sel) {
    return String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
  }
  function matchSimpleToken(el, token) {
    if (!el || el.nodeType !== 1) return false;
    let rem = token;
    const tagMatch = rem.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rem = rem.slice(tagMatch[0].length);
    }
    while (rem.length > 0) {
      if (rem[0] === '#') {
        const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.getAttribute('id') !== m[1]) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '.') {
        const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '[') {
        const m = rem.match(/^\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/);
        if (!m) return false;
        const val = el.getAttribute(m[1]);
        if (m[2] !== undefined ? val !== m[2] : val === null) return false;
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
      if (tokens.length === 0 || !matchSimpleToken(el, tokens[tokens.length - 1])) continue;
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
    _syncFromString(s) { this._set = new Set(String(s || '').split(/\s+/).filter(Boolean)); }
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
      this.min = '';
      this.max = '';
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
      });
    }
    get id() { return this._attrs.id || ''; }
    set id(v) { this._attrs.id = String(v); }
    get className() { return this._attrs.class || ''; }
    set className(v) { this._attrs.class = String(v || ''); this.classList._syncFromString(this._attrs.class); }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
    get hidden() { return this.style.display === 'none' || Object.prototype.hasOwnProperty.call(this._attrs, 'hidden'); }
    set hidden(v) { if (v) this._attrs.hidden = ''; else delete this._attrs.hidden; }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get childElementCount() { return this.children.length; }
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) { this.childNodes = []; this._text = v == null ? '' : String(v); }
    get innerHTML() { return this._innerHtmlRaw || ''; }
    set innerHTML(v) { this._innerHtmlRaw = String(v || ''); this.childNodes = []; }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) { this.childNodes.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    append(...nodes) { for (const n of nodes) if (n && typeof n !== 'string') this.appendChild(n); }
    replaceChildren(...nodes) {
      for (const ch of [...this.childNodes]) ch.parentNode = null;
      this.childNodes = [];
      this._text = '';
      for (const n of nodes) {
        if (typeof n === 'string') this._text += n;
        else if (n) this.appendChild(n);
      }
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.childNodes.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      newNode.parentNode = this;
      this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }
    contains(node) {
      if (node === this) return true;
      for (const c of this.childNodes) if (c.contains && c.contains(node)) return true;
      return false;
    }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
    setAttribute(k, v) { this._attrs[k] = String(v); if (k === 'class') this.classList._syncFromString(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; }
    removeAttribute(k) { delete this._attrs[k]; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); }
    attachShadow() {
      const sr = new FakeElement('shadow-root', this.ownerDocument);
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      const s = this._listeners.get(type);
      if (s) s.delete(fn);
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        const set = cur._listeners && cur._listeners.get(ev.type);
        if (set) for (const fn of set) fn.call(cur, ev);
        if (ev._stopped) break;
        cur = cur.parentNode;
      }
      return true;
    }
    click() {
      this.dispatchEvent({
        type: 'click',
        preventDefault() {},
        stopPropagation() { this._stopped = true; },
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const c of n.childNodes) { if (matchesSelector(c, sel)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    querySelector(sel) {
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (matchesSelector(c, sel)) return c;
          const nested = walk(c);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this);
    }
    getElementById(id) { return this.querySelector(`#${id}`); }
    getBoundingClientRect() { return { left: 20, top: 20, width: 336, height: 500, right: 356, bottom: 520 }; }
    scrollIntoView() {}
  }

  const doc = {
    readyState: 'complete',
    documentElement: null,
    head: null,
    body: null,
    activeElement: null,
    _listeners: new Map(),
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(_ns, tag) { return new FakeElement(tag, doc); },
    getElementById(id) { return this.documentElement.getElementById(id); },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, new Set()); this._listeners.get(type).add(fn); },
    removeEventListener(type, fn) { const s = this._listeners.get(type); if (s) s.delete(fn); },
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.head = new FakeElement('head', doc);
  doc.body = new FakeElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const cgWrap = doc.createElement('div');
  cgWrap.className = 'cg-wrap orientation-white';
  const cgBoard = doc.createElement('cg-board');
  cgWrap.appendChild(cgBoard);
  doc.body.appendChild(cgWrap);
  cgBoard.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400 });

  function setLichessBoardFen(fen) {
    cgBoard.childNodes = [];
    const parts = fen.trim().split(/\s+/);
    const ranks = parts[0].split('/');
    const pieceMap = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
    for (let r = 0; r < 8; r++) {
      let f = 0;
      for (const ch of ranks[r]) {
        if (/\d/.test(ch)) {
          f += parseInt(ch, 10);
        } else {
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

  return { doc, setLichessBoardFen, url: new URL(initialUrl) };
}

function createIntegratedBus(initialStorage = {}) {
  const { store: storageData, chromeStorage } = createChromeStorageMock(initialStorage);
  const tabListeners = new Map();
  const bgRuntimeListeners = [];
  const offscreenNeuralListeners = [];
  const stockfishCalls = [];
  const ThreadWorkerAdapter = createThreadWorkerAdapterClass();

  const neuralOffscreenCtx = createBaseVmContext({
    location: { href: `chrome-extension://${EXT_ID}/offscreen.html`, origin: `chrome-extension://${EXT_ID}` },
    Worker: ThreadWorkerAdapter,
    fetch: async (url) => {
      const parsed = new URL(String(url));
      const fullPath = path.join(ROOT, parsed.pathname.replace(/^\/+/, ''));
      if (!fs.existsSync(fullPath)) {
        return { ok: false, status: 404, statusText: 'Not Found', arrayBuffer: async () => new ArrayBuffer(0) };
      }
      const buf = fs.readFileSync(fullPath);
      return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    },
    chrome: {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
        onMessage: { addListener: (fn) => offscreenNeuralListeners.push(fn) },
        sendMessage: (msg, cb) => {
          const sender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` };
          for (const l of bgRuntimeListeners) l(msg, sender, () => {});
          if (typeof cb === 'function') cb({ ok: true });
        },
      },
    },
  });
  loadBrowserScript(neuralOffscreenCtx, 'offscreen-neural.js');
  const neuralOffscreenCtrl = neuralOffscreenCtx.__chessio.neuralOffscreen.createNeuralOffscreenController({
    trustedBackgroundUrl: `chrome-extension://${EXT_ID}/background.js`,
    trustedExtensionId: EXT_ID,
    WorkerClass: ThreadWorkerAdapter,
    getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
    emitChromeRuntime: false,
  });

  const bgCtx = createBaseVmContext({
    location: { href: `chrome-extension://${EXT_ID}/background.js`, origin: `chrome-extension://${EXT_ID}` },
    fetch: async (url) => ({ ok: true, text: async () => fs.readFileSync(path.join(ROOT, new URL(url).pathname.replace(/^\/+/, '')), 'utf8') }),
    chrome: {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getManifest: () => JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')),
        getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        onMessage: { addListener: (fn) => bgRuntimeListeners.push(fn) },
        sendMessage: (msg, cb) => {
          const bgSender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` };
          if (neuralOffscreenCtrl && typeof msg?.type === 'string' && msg.type.includes('NEURAL')) {
            const ret = neuralOffscreenCtrl.handleRuntimeMessage(msg, bgSender, (resp) => {
              if (typeof cb === 'function') cb(resp);
            });
            if (ret !== true && typeof cb === 'function') cb(undefined);
            return;
          }
          if (msg?.type === 'TAB_CLOSED' && neuralOffscreenCtrl) {
            neuralOffscreenCtrl.handleRuntimeMessage(msg, bgSender, () => {});
          }
          stockfishCalls.push(msg);
          if (msg?.type === 'PING_ENGINE') {
            if (typeof cb === 'function') cb({ ready: true });
            return;
          }
          if (msg?.type === 'ANALYZE_FEN') {
            const tid = msg.tabId;
            setTimeout(() => {
              const fn = tabListeners.get(tid);
              if (fn) {
                fn({
                  type: 'ENGINE_RESULT',
                  tabId: tid,
                  requestId: msg.requestId,
                  source: 'stockfish',
                  engineSource: 'stockfish',
                  fen: msg.fen,
                  lines: [{ pv: ['e2e4', 'e7e5'], score: { type: 'cp', value: 28 }, depth: 12 }],
                });
              }
            }, 15);
            if (typeof cb === 'function') cb({ queued: true });
            return;
          }
          if (typeof cb === 'function') cb({ ok: true });
        },
      },
      offscreen: { createDocument: async () => {} },
      tabs: {
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
        sendMessage: (tid, msg) => {
          const fn = tabListeners.get(tid);
          if (fn) fn(msg, { id: EXT_ID }, () => {});
          return Promise.resolve();
        },
      },
      action: { onClicked: { addListener: () => {} } },
      scripting: { executeScript: async () => {} },
    },
  });
  loadBrowserScript(bgCtx, 'background.js');
  neuralOffscreenCtrl.onEvent((ev) => {
    const bgFn = bgRuntimeListeners.find((f) => typeof f === 'function');
    const offSender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` };
    for (const l of bgRuntimeListeners) l(ev, offSender, () => {});
  });

  function createTabRuntime(tabId) {
    const onMessageListeners = [];
    tabListeners.set(tabId, (msg, sender, cb) => {
      for (const fn of onMessageListeners) fn(msg, sender, cb);
    });
    return {
      id: EXT_ID,
      lastError: null,
      getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
      sendMessage: (msg, cb) => {
        const sender = { id: EXT_ID, tab: { id: tabId, url: 'https://lichess.org/analysis' } };
        let asyncRet = false;
        let replied = false;
        const safeReply = (r) => { if (!replied) { replied = true; if (typeof cb === 'function') cb(r); } };
        for (const fn of bgRuntimeListeners) {
          if (fn(msg, sender, safeReply) === true) asyncRet = true;
        }
        if (!asyncRet && !replied && typeof cb === 'function') safeReply(undefined);
        return Promise.resolve();
      },
    };
  }

  return {
    bgCtx,
    neuralOffscreenCtrl,
    chromeStorage,
    storageData,
    stockfishCalls,
    createTabRuntime,
    shutdown: () => neuralOffscreenCtrl.destroy(),
  };
}

// =============================================================================
// TEST SECTIONS A THROUGH H
// =============================================================================
async function main() {
  console.log('=== Chessio 2.0 M11.4.6 — Neural V2-C Integration & Parity Suite ===\n');

  // ---------------------------------------------------------------------------
  // A. Immutable Artifact & Hash Verification
  // ---------------------------------------------------------------------------
  {
    const v2ModelPath = path.join(ROOT, 'engine/neural-v2/v2_c_l384_h64x64_eval_wdl_policy.chn2.bin');
    const v1ModelPath = path.join(ROOT, 'engine/neural/chessio_nnue_256_qat_i8.bin');
    assert.strictEqual(fs.statSync(v2ModelPath).size, 8007280);
    assert.strictEqual(sha256File(v2ModelPath), APPROVED_V2C_HASH);
    assert.strictEqual(fs.statSync(v1ModelPath).size, 5303244);
    assert.strictEqual(sha256File(v1ModelPath), APPROVED_V1_HASH);

    const benchV2CModel = path.join(BENCH_ROOT, 'M11.4.5/models/v2_c_l384_h64x64_eval_wdl_policy.chn2.bin');
    assert.strictEqual(sha256File(v2ModelPath), sha256File(benchV2CModel));

    const frozenMappings = [
      ['engine/neural-v2/chessio-nnue-v2.js', path.join(BENCH_ROOT, 'M11.4.5/scripts/vendor/chessio-nnue-v2.js')],
      ['engine/neural-v2/search-utils.js', path.join(BENCH_ROOT, 'engines/neural-v2-search/search-utils.js')],
      ['engine/neural-v2/transposition-table.js', path.join(BENCH_ROOT, 'engines/neural-v2-search/transposition-table.js')],
      ['engine/neural-v2/move-ordering.js', path.join(BENCH_ROOT, 'engines/neural-v2-search/move-ordering.js')],
      ['engine/neural-v2/search-time-manager.js', path.join(BENCH_ROOT, 'engines/neural-v2-search/search-time-manager.js')],
      ['engine/neural-v2/neural-search-v2.js', path.join(BENCH_ROOT, 'engines/neural-v2-search/neural-search-v2.js')],
    ];
    for (const [prodRel, benchAbs] of frozenMappings) {
      assert.strictEqual(
        sha256File(path.join(ROOT, prodRel)),
        sha256File(benchAbs),
        `Frozen artifact hash mismatch for ${prodRel}`
      );
    }
    console.log('  [PASS] A. V2-C model (8,007,280 B), V1 rollback (5,303,244 B) & 6 frozen search/inference SHA-256 verified');
  }

  // ---------------------------------------------------------------------------
  // B. CHN2 Binary Parsing & Corruption / Magic / CRC32 / SHA-256 Guards
  // ---------------------------------------------------------------------------
  const v2ModelBuf = fs.readFileSync(path.join(ROOT, 'engine/neural-v2/v2_c_l384_h64x64_eval_wdl_policy.chn2.bin'));
  const v1ModelBuf = fs.readFileSync(path.join(ROOT, 'engine/neural/chessio_nnue_256_qat_i8.bin'));
  const infCtx = createBaseVmContext();
  loadBrowserScript(infCtx, 'engine/neural/chess-rules-compat.js');
  loadBrowserScript(infCtx, 'engine/neural-v2/chessio-nnue-v2.js');
  loadBrowserScript(infCtx, 'engine/neural-v2/search-utils.js');
  loadBrowserScript(infCtx, 'engine/neural-v2/transposition-table.js');
  loadBrowserScript(infCtx, 'engine/neural-v2/move-ordering.js');
  loadBrowserScript(infCtx, 'engine/neural-v2/search-time-manager.js');
  loadBrowserScript(infCtx, 'engine/neural-v2/neural-search-v2.js');

  const nnueV2 = infCtx.__chessio.neuralInferenceV2;
  const searchV2 = infCtx.__chessio.neuralSearchV2;
  const compatChess = infCtx.__chessio.chess;

  const weights = nnueV2.loadModelV2FromBuffer(v2ModelBuf, { expectedHash: APPROVED_V2C_HASH });
  assert.strictEqual(weights.header.magic, 'CHN2');
  assert.strictEqual(weights.header.version, 2);
  assert.strictEqual(weights.header.modelVersion, APPROVED_V2C_VERSION);
  assert.strictEqual(weights.header.sha256, APPROVED_V2C_HASH);
  assert.strictEqual(weights.header.l1, 384);
  assert.strictEqual(weights.header.h1, 64);
  assert.strictEqual(weights.header.h2, 64);
  assert.strictEqual(weights.header.globalDim, 26);
  assert.strictEqual(weights.header.policyDim, 48);

  assert.throws(() => nnueV2.loadModelV2FromBuffer(new Uint8Array(16)), /too small|invalid/i);
  assert.throws(() => nnueV2.loadModelV2FromBuffer(v1ModelBuf), /Format mismatch|CHNN|magic|CHN2/i);
  const corrupt = new Uint8Array(v2ModelBuf);
  corrupt[512] ^= 0x55;
  assert.throws(() => nnueV2.loadModelV2FromBuffer(corrupt), /CRC32|checksum/i);
  assert.throws(() => nnueV2.loadModelV2FromBuffer(v2ModelBuf.subarray(0, v2ModelBuf.length - 64)), /CRC32|size|truncat/i);
  assert.throws(() => nnueV2.loadModelV2FromBuffer(v2ModelBuf, { expectedHash: '0'.repeat(64) }), /SHA-256 mismatch/i);

  const evaluator = nnueV2.createEvaluatorV2(weights);
  console.log('  [PASS] B. CHN2 binary validation (header, CHNN reject, CRC32 corrupt, truncation, hash guard)');

  // ---------------------------------------------------------------------------
  // C. Full 2,513-Position Model Parity + Sparse Search & Edge-FEN Sanity
  // ---------------------------------------------------------------------------
  {
    const parity = JSON.parse(fs.readFileSync(PARITY_FIXTURES_PATH, 'utf8'));
    assert.strictEqual(parity.count, 2513);
    assert.strictEqual(parity.items.length, 2513);

    let maxEvalCpDiff = 0;
    let maxRawZDiff = 0;
    let maxWdlLogitDiff = 0;
    for (let i = 0; i < parity.items.length; i++) {
      const item = parity.items[i];
      const st = compatChess.parseFEN(item.fen);
      assert.ok(st, `Failed to parse parity FEN #${i}: ${item.fen}`);
      const out = evaluator.evaluateState(st, { includePolicy: false });
      assert.ok(Number.isFinite(out.evalCp) && Number.isFinite(out.rawZ));
      assert.ok(Math.abs(out.wdl.win + out.wdl.draw + out.wdl.loss - 1) < 1e-6);
      maxEvalCpDiff = Math.max(maxEvalCpDiff, Math.abs(out.evalCp - item.evalCp));
      maxRawZDiff = Math.max(maxRawZDiff, Math.abs(out.rawZ - item.rawZ));
      for (let k = 0; k < 3; k++) {
        maxWdlLogitDiff = Math.max(maxWdlLogitDiff, Math.abs(out.wdlLogits[k] - item.wdlLogits[k]));
      }
    }
    assert.ok(maxEvalCpDiff === 0, `Unexpected evalCp parity diff: ${maxEvalCpDiff}`);
    assert.ok(maxRawZDiff < 1e-5, `Unexpected rawZ parity diff: ${maxRawZDiff}`);
    assert.ok(maxWdlLogitDiff < 1e-5, `Unexpected wdlLogit parity diff: ${maxWdlLogitDiff}`);

    const edgeFens = [
      START_FEN,
      KIWIPETE_FEN,
      ENDGAME_FEN,
      SICILIAN_BLACK_FEN,
      SCHOLARS_MATE_THREAT_FEN,
      CHECKMATE_FEN,
      STALEMATE_FEN,
      INSUFFICIENT_FEN,
      FIFTY_MOVE_FEN,
    ];
    for (const fen of edgeFens) {
      const st = compatChess.parseFEN(fen);
      assert.ok(st, `Failed to parse edge FEN: ${fen}`);
      const out = evaluator.evaluateState(st, { includePolicy: true });
      assert.ok(Number.isFinite(out.evalCp) && Number.isFinite(out.evaluationCpWhite));
      assert.ok(Math.abs(out.wdl.win + out.wdl.draw + out.wdl.loss - 1) < 1e-6);
      assert.ok(out.winProbability >= 0 && out.winProbability <= 1);
      if (fen === SICILIAN_BLACK_FEN) {
        assert.strictEqual(out.evaluationCpWhite, -out.evalCp);
      }
    }

    const sparse = JSON.parse(fs.readFileSync(SPARSE_FIXTURES_PATH, 'utf8'));
    const ctx = searchV2.createPersistentSearchContext({ ttSize: 65536, modelHash: APPROVED_V2C_HASH });
    for (let i = 0; i < 40; i++) {
      const res = searchV2.analyzePositionV2(evaluator, sparse.items[i].fen, {
        searchContext: ctx,
        maxTimeMs: 25,
        maxDepth: 10,
        quiescenceDepth: 2,
        nodeLimit: 100000,
        useTT: true,
        useAlphaBeta: true,
        useMoveOrdering: true,
        useCheckExtensions: true,
        quietChecksInQ: 1,
        maxCheckExtensions: 2,
      });
      assert.ok(Number.isFinite(res.evaluationCp));
      assert.ok(res.terminal || typeof res.bestMove === 'string');
    }
    console.log(
      `  [PASS] C. 2,513-pos parity verified (maxEvalCpDiff=${maxEvalCpDiff}, maxRawZDiff=${maxRawZDiff.toExponential(2)}, maxWdlLogitDiff=${maxWdlLogitDiff.toExponential(2)}) + 40 sparse search & edge FENs`
    );
  }

  // ---------------------------------------------------------------------------
  // D. Worker V2-C Protocol, Strict policyOrdering = false & Policy Hints Safety
  // ---------------------------------------------------------------------------
  {
    const WorkerClass = createThreadWorkerAdapterClass();
    const w = new WorkerClass(`chrome-extension://${EXT_ID}/engine/neural-v2/neural-worker-v2.js`);
    try {
      w.postMessage({
        type: 'INIT_NEURAL',
        requestId: 'w-init',
        modelUrl: `chrome-extension://${EXT_ID}/engine/neural-v2/v2_c_l384_h64x64_eval_wdl_policy.chn2.bin`,
        expectedHash: APPROVED_V2C_HASH,
      });
      const ready = await waitForWorkerMsg(w, (m) => m.requestId === 'w-init');
      assert.strictEqual(ready.type, 'NEURAL_READY');
      assert.strictEqual(ready.modelKey, 'v2c');
      assert.strictEqual(ready.policyOrdering, false);
      assert.strictEqual(ready.modelVersion, APPROVED_V2C_VERSION);
      assert.strictEqual(ready.modelHash, APPROVED_V2C_HASH);
      assert.deepStrictEqual(ready.headInfo, { eval: true, wdl: true, policy: true, policyOrderingInLiveSearch: false });

      w.postMessage({ type: 'ANALYZE_NEURAL', requestId: 'po-1', fen: START_FEN, policyOrdering: true });
      const err1 = await waitForWorkerMsg(w, (m) => m.requestId === 'po-1');
      assert.strictEqual(err1.type, 'NEURAL_ERROR');
      assert.strictEqual(err1.code, 'POLICY_ORDERING_FORBIDDEN');

      w.postMessage({ type: 'ANALYZE_NEURAL', requestId: 'po-2', fen: START_FEN, searchEngine: 'v2c-policy' });
      const err2 = await waitForWorkerMsg(w, (m) => m.requestId === 'po-2');
      assert.strictEqual(err2.type, 'NEURAL_ERROR');
      assert.strictEqual(err2.code, 'POLICY_ORDERING_FORBIDDEN');

      // Scholar mate tactical test + policy hints legality & non-interference
      w.postMessage({
        type: 'ANALYZE_NEURAL',
        requestId: 'an-mate',
        fen: SCHOLARS_MATE_THREAT_FEN,
        maxTimeMs: 50,
        policyTopK: 5,
      });
      const resMate = await waitForWorkerMsg(w, (m) => m.requestId === 'an-mate');
      assert.strictEqual(resMate.type, 'NEURAL_RESULT');
      assert.strictEqual(resMate.bestMove, 'h5f7');
      assert.strictEqual(resMate.policyOrdering, false);
      const legalSet = new Set(compatChess.generateLegalMoves(compatChess.parseFEN(SCHOLARS_MATE_THREAT_FEN)).map((m) => m.uci));
      assert.ok(Array.isArray(resMate.policyHints) && resMate.policyHints.length > 0 && resMate.policyHints.length <= 5);
      for (const h of resMate.policyHints) {
        assert.ok(legalSet.has(h.uci), `Illegal policy hint: ${h.uci}`);
        assert.ok(h.san && h.prob >= 0 && h.prob <= 1 && Number.isFinite(h.logit));
      }

      // Black-to-move Kiwipete check + STOP_NEURAL + NEW_GAME_NEURAL + RESTART_NEURAL
      w.postMessage({ type: 'ANALYZE_NEURAL', requestId: 'an-black', fen: SICILIAN_BLACK_FEN, maxTimeMs: 50 });
      const resBlack = await waitForWorkerMsg(w, (m) => m.requestId === 'an-black');
      assert.strictEqual(resBlack.type, 'NEURAL_RESULT');
      assert.strictEqual(resBlack.engineSource, 'chessio-neural-v2c');
      assert.ok(resBlack.policyHints.length > 0);
      assert.ok(resBlack.searchConfig.maxTimeMs === 50 && resBlack.searchConfig.policyOrdering === false);

      w.postMessage({ type: 'NEW_GAME_NEURAL', requestId: 'ng-1' });
      const ngRes = await waitForWorkerMsg(w, (m) => m.requestId === 'ng-1');
      assert.strictEqual(ngRes.newGameCleared, true);

      w.postMessage({ type: 'ANALYZE_NEURAL', requestId: 'an-stop', fen: KIWIPETE_FEN, maxTimeMs: 250 });
      w.postMessage({ type: 'STOP_NEURAL', requestId: 'st-1', targetRequestId: 'an-stop' });
      const stopped = await waitForWorkerMsg(w, (m) => m.requestId === 'an-stop');
      assert.strictEqual(stopped.aborted, true);
      assert.deepStrictEqual(stopped.policyHints, []);

      w.postMessage({ type: 'RESTART_NEURAL', requestId: 'rs-1' });
      const restarted = await waitForWorkerMsg(w, (m) => m.requestId === 'rs-1');
      assert.strictEqual(restarted.restarted, true);
      console.log('  [PASS] D. Worker V2-C enforces policyOrdering=false, emits legal policyHints, supports NEW_GAME/STOP/RESTART');
    } finally {
      await w.terminate();
    }
  }

  // ---------------------------------------------------------------------------
  // E. Storage Schema v1 -> v2 Migration, Defaults & Rollback Persistence
  // ---------------------------------------------------------------------------
  {
    const { store, chromeStorage } = createChromeStorageMock({
      chessio_settings: {
        schemaVersion: 1,
        engineMode: 'neural',
        multiPV: 4,
        theme: 'midnight-slate',
        opacity: 0.78,
        playerColor: 'black',
      },
    });
    const ctx = createBaseVmContext({ chrome: { storage: chromeStorage } });
    loadBrowserScript(ctx, 'src/core/namespace.js');
    loadBrowserScript(ctx, 'src/core/storage.js');
    const storage = ctx.__chessio.storage;
    const loaded = await storage.load();
    assert.strictEqual(loaded.schemaVersion, 2);
    assert.strictEqual(loaded.neuralModelVersion, 'v2c');
    assert.strictEqual(loaded.engineMode, 'neural');
    assert.strictEqual(loaded.multiPV, 4);
    assert.strictEqual(loaded.opacity, 0.78);
    assert.strictEqual(loaded.playerColor, 'black');

    const rolled = storage.update({ neuralModelVersion: 'v1' });
    assert.strictEqual(rolled.neuralModelVersion, 'v1');
    await new Promise((r) => setTimeout(r, 250));
    assert.strictEqual(store.chessio_settings.neuralModelVersion, 'v1');

    const badFallback = storage.update({ neuralModelVersion: 'v99-invalid' });
    assert.strictEqual(badFallback.neuralModelVersion, 'v2c');
    await new Promise((r) => setTimeout(r, 250));
    assert.strictEqual(store.chessio_settings.neuralModelVersion, 'v2c');

    assert.strictEqual(storage.DEFAULTS.neuralModelVersion, 'v2c');
    console.log('  [PASS] E. Storage schema v1->v2 migration preserves all user settings, defaults to v2c, supports v1 rollback');
  }

  // ---------------------------------------------------------------------------
  // F. Background + Offscreen Dual-Model Lifecycle, Switching & Security Guards
  // ---------------------------------------------------------------------------
  {
    const bus = createIntegratedBus();
    try {
      const tab1Runtime = bus.createTabRuntime(101);
      const sendTab1 = (msg) => new Promise((resolve) => tab1Runtime.sendMessage(msg, resolve));

      // Background rejects policyOrdering=true, searchEngine='v2c-policy', forbidden options, spoofed tab
      const rPolicy = await sendTab1({ type: 'ANALYZE_NEURAL', modelVersion: 'v2c', fen: START_FEN, policyOrdering: true });
      assert.strictEqual(rPolicy.status, 'rejected');
      assert.strictEqual(rPolicy.code, 'POLICY_ORDERING_FORBIDDEN');
      const rPolicyEng = await sendTab1({ type: 'ANALYZE_NEURAL', modelVersion: 'v2c', fen: START_FEN, searchEngine: 'v2c-policy' });
      assert.strictEqual(rPolicyEng.status, 'rejected');
      assert.strictEqual(rPolicyEng.code, 'POLICY_ORDERING_FORBIDDEN');
      const rForbidden = await sendTab1({ type: 'INIT_NEURAL', modelVersion: 'v2c', modelUrl: 'https://evil.example/m.bin' });
      assert.strictEqual(rForbidden.status, 'rejected');
      assert.strictEqual(rForbidden.code, 'FORBIDDEN_OPTION');
      const rSpoof = await sendTab1({ type: 'PING_NEURAL', tabId: 999 });
      assert.strictEqual(rSpoof.status, 'rejected');
      assert.strictEqual(rSpoof.code, 'SPOOFED_TAB_ID');

      // Direct offscreen checks: policyOrdering=true rejected, corrupted buffer rejected, V2-C <-> V1 switching works cleanly
      await assert.rejects(
        () => bus.neuralOffscreenCtrl.analyze({ tabId: 101, modelVersion: 'v2c', fen: START_FEN, policyOrdering: true }),
        /POLICY_ORDERING_FORBIDDEN|policyOrdering = false/i
      );
      await assert.rejects(
        () => bus.neuralOffscreenCtrl.init({
          tabId: 101,
          modelVersion: 'v2c',
          modelBuffer: Uint8Array.from([1, 2, 3, 4]).buffer,
        }),
        /SHA-256 mismatch|too small|INIT_FAILED|Invalid/i
      );

      const v2Init = await bus.neuralOffscreenCtrl.init({ tabId: 101, requestId: 'o-v2', modelVersion: 'v2c' });
      assert.strictEqual(v2Init.modelKey, 'v2c');
      assert.strictEqual(v2Init.modelHash, APPROVED_V2C_HASH);
      assert.strictEqual(bus.neuralOffscreenCtrl.getStatus().workerSpawnCount, 1);

      const v2An = await bus.neuralOffscreenCtrl.analyze({ tabId: 101, requestId: 'o-an2', modelVersion: 'v2c', fen: START_FEN });
      assert.strictEqual(v2An.engineSource, 'chessio-neural-v2c');
      assert.strictEqual(v2An.policyOrdering, false);

      // Switch to V1 cleanly (terminates previous worker & swaps cleanly)
      const v1Init = await bus.neuralOffscreenCtrl.init({ tabId: 101, requestId: 'o-v1', modelVersion: 'v1' });
      assert.strictEqual(v1Init.modelKey, 'v1');
      assert.strictEqual(v1Init.modelHash, APPROVED_V1_HASH);
      assert.strictEqual(bus.neuralOffscreenCtrl.getStatus().workerSpawnCount, 2);

      // Backward compat: omitted modelVersion defaults to v1 on raw offscreen API
      const v1Implicit = await bus.neuralOffscreenCtrl.analyze({ tabId: 101, requestId: 'o-an1', fen: START_FEN, searchDepth: 1, quiescenceDepth: 1 });
      assert.strictEqual(v1Implicit.engineSource, 'chessio-neural-v1');

      // Switch back to V2-C
      const v2Back = await bus.neuralOffscreenCtrl.init({ tabId: 101, requestId: 'o-v2-back', modelVersion: 'v2c' });
      assert.strictEqual(v2Back.modelKey, 'v2c');
      assert.strictEqual(bus.neuralOffscreenCtrl.getStatus().workerSpawnCount, 3);
      console.log('  [PASS] F. Background/Offscreen dual-model lifecycle, security guards & V2-C <-> V1 switching verified');
    } finally {
      await bus.shutdown();
    }
  }

  // ---------------------------------------------------------------------------
  // G. Provenance, Cache Isolation, Suggestion Mode, Coach & Game Library
  // ---------------------------------------------------------------------------
  {
    const ctx = createBaseVmContext({ indexedDB: {} });
    loadBrowserScript(ctx, 'src/core/namespace.js');
    loadBrowserScript(ctx, 'src/core/chess-rules.js');
    loadBrowserScript(ctx, 'src/engine/threat-detection.js');
    loadBrowserScript(ctx, 'src/engine/suggestion-mode.js');
    loadBrowserScript(ctx, 'src/engine/advanced-analysis.js');
    loadBrowserScript(ctx, 'src/engine/ai-coach.js');
    loadBrowserScript(ctx, 'src/core/game-library.js');

    const aa = ctx.__chessio.analysis;
    const sm = ctx.__chessio.suggestions;
    const coach = ctx.__chessio.coach;
    const lib = ctx.__chessio.library;

    assert.strictEqual(aa.ENGINE_SOURCES.NEURAL_V2C, 'chessio-neural-v2c');
    assert.strictEqual(aa.ENGINE_SOURCES.NEURAL_V1, 'chessio-neural-v1');
    assert.strictEqual(aa.isNeuralSource('chessio-neural-v2c'), true);
    assert.strictEqual(aa.isNeuralSource('chessio-neural-v1'), true);
    assert.strictEqual(aa.isNeuralSource('chessio-neural'), true);
    assert.strictEqual(aa.isNeuralSource('stockfish'), false);

    // Dual cache key isolation: V2-C vs V1 vs maxTimeMs vs policyOrdering + cross-write guards
    const optsV2 = { modelKey: 'v2c', modelVersion: APPROVED_V2C_VERSION, modelHash: APPROVED_V2C_HASH, maxTimeMs: 50, searchDepth: 12, quiescenceDepth: 2 };
    const optsV1 = { modelKey: 'v1', modelVersion: APPROVED_V1_VERSION, modelHash: APPROVED_V1_HASH, maxTimeMs: 0, searchDepth: 1, quiescenceDepth: 2 };
    const kV2C = aa.normalizeNeuralCacheKey(START_FEN, optsV2);
    const kV1 = aa.normalizeNeuralCacheKey(START_FEN, optsV1);
    assert.notStrictEqual(kV2C, kV1);
    const nCache = aa.createNeuralEvalCache({ maxEntries: 50 });
    const sfCache = aa.createEvalCache(50);

    assert.strictEqual(nCache.set(START_FEN, optsV2, { evaluationWhiteCp: 42, engineSource: 'chessio-neural-v2c', ...optsV2 }), true);
    assert.strictEqual(nCache.set(START_FEN, optsV1, { evaluationWhiteCp: 15, engineSource: 'chessio-neural-v1', ...optsV1 }), true);
    assert.strictEqual(nCache.set(START_FEN, {}, { engineSource: 'stockfish', lines: [] }), false, 'Stockfish result must not enter neural cache');
    assert.strictEqual(sfCache.set(START_FEN, { depth: 12, multiPV: 1 }, { engineSource: 'stockfish', depth: 12, lines: [{ score: { type: 'cp', value: 28 }, pv: ['e2e4'] }] }), true);
    assert.strictEqual(sfCache.set(START_FEN, { depth: 12, multiPV: 1 }, { engineSource: 'chessio-neural-v2c', lines: [] }), false, 'Neural result must not enter Stockfish cache');

    assert.strictEqual(nCache.getExact(START_FEN, optsV2).result.evaluationWhiteCp, 42);
    assert.strictEqual(nCache.lookup(START_FEN, { ...optsV2, maxTimeMs: 500 }), null);
    assert.strictEqual(nCache.getByFenAny(START_FEN, { minTimeMs: 500 }), null);
    assert.strictEqual(nCache.getByFenAny(START_FEN, { minTimeMs: 50 }).maxTimeMs, 50);
    assert.strictEqual(nCache.getExact(START_FEN, optsV1).result.evaluationWhiteCp, 15);
    assert.strictEqual(sfCache.getExact(START_FEN, 12, 1)?.result?.lines?.[0]?.score?.value ?? sfCache.getExact(START_FEN, { depth: 12, multiPV: 1 })?.result?.lines?.[0]?.score?.value, 28);

    // Suggestion mode carries static policyHints cleanly without altering ranked order
    const sug = sm.buildSuggestions(START_FEN, [
      { pv: ['e2e4', 'e7e5'], score: { type: 'cp', value: 35 }, depth: 6 },
      { pv: ['d2d4', 'd7d5'], score: { type: 'cp', value: 25 }, depth: 6 },
    ], {
      engineSource: 'chessio-neural-v2c',
      modelVersion: APPROVED_V2C_VERSION,
      modelHash: APPROVED_V2C_HASH,
      policyHints: [{ rank: 1, uci: 'd2d4', san: 'd4', prob: 0.44, probPct: 44.0 }],
    });
    assert.strictEqual(sug.candidates[0].uci, 'e2e4');
    assert.strictEqual(sug.policyHints[0].uci, 'd2d4');
    assert.strictEqual(sug.engineSource, 'chessio-neural-v2c');

    // AI Coach explicit V2-C vs V1 vs Stockfish explanation + cache isolation
    const cCache = coach.createExplanationCache(20);
    const expV2C = coach.explainPosition({
      fen: START_FEN,
      engineLines: [{ pv: ['e2e4', 'e7e5'], score: { type: 'cp', value: 35 }, depth: 6 }],
      engineSource: 'chessio-neural-v2c',
      neuralContext: { modelKey: 'v2c', modelVersion: APPROVED_V2C_VERSION, policyOrdering: false, policyHints: [{ rank: 1, uci: 'e2e4', san: 'e4', prob: 0.41, probPct: 41.0 }] },
      learningLevel: 'intermediate',
    });
    const expV1 = coach.explainPosition({
      fen: START_FEN,
      engineLines: [{ pv: ['e2e4', 'e7e5'], score: { type: 'cp', value: 18 }, depth: 1 }],
      engineSource: 'chessio-neural-v1',
      neuralContext: { modelKey: 'v1', modelVersion: APPROVED_V1_VERSION },
      learningLevel: 'intermediate',
    });
    assert.strictEqual(expV2C.ok, true);
    assert.strictEqual(expV1.ok, true);
    assert.strictEqual(expV2C.engineSource, 'chessio-neural-v2c');
    assert.strictEqual(expV1.engineSource, 'chessio-neural-v1');
    assert.match(JSON.stringify(expV2C), /Neural V2-C|chessio-neural-v2c/i);
    assert.match(JSON.stringify(expV2C), /policy|e4 41%/i);
    assert.notStrictEqual(
      cCache.buildKey({ kind: 'position', fen: START_FEN, engineSource: 'chessio-neural-v2c' }),
      cCache.buildKey({ kind: 'position', fen: START_FEN, engineSource: 'chessio-neural-v1' })
    );

    // Game Library multi-source coexistence + snapshot extraction
    const startPipeKey = START_FEN.split(/\s+/).slice(0, 4).join('|');
    const recMulti = lib.migrateLegacyRecord({
      id: 'g-m1146',
      pgn: '1. e4 e5 2. Nf3 Nc6 *',
      fenStart: START_FEN,
      site: 'lichess',
      analysisBySource: {
        stockfish: {
          engineSource: 'stockfish',
          whiteAccuracy: 94,
          evaluatedPlies: 4,
          snapshots: {
            [START_FEN]: {
              fen: START_FEN,
              engineSource: 'stockfish',
              evaluationWhiteCp: 28,
              depth: 12,
              lines: [{ pv: ['e2e4'], score: { type: 'cp', value: 28 }, depth: 12 }],
            },
          },
        },
        'chessio-neural-v1': {
          engineSource: 'chessio-neural-v1',
          modelKey: 'v1',
          modelVersion: APPROVED_V1_VERSION,
          modelHash: APPROVED_V1_HASH,
          evaluatedPlies: 4,
          snapshots: {
            [START_FEN]: {
              fen: START_FEN,
              engineSource: 'chessio-neural-v1',
              modelKey: 'v1',
              modelVersion: APPROVED_V1_VERSION,
              modelHash: APPROVED_V1_HASH,
              evaluationWhiteCp: 15,
              depth: 1,
              lines: [{ pv: ['e2e4'], score: { type: 'cp', value: 15 }, depth: 1 }],
            },
          },
        },
        'chessio-neural-v2c': {
          engineSource: 'chessio-neural-v2c',
          modelKey: 'v2c',
          modelVersion: APPROVED_V2C_VERSION,
          modelHash: APPROVED_V2C_HASH,
          evaluatedPlies: 4,
          snapshots: {
            [START_FEN]: {
              fen: START_FEN,
              engineSource: 'chessio-neural-v2c',
              modelKey: 'v2c',
              modelVersion: APPROVED_V2C_VERSION,
              modelHash: APPROVED_V2C_HASH,
              evaluationWhiteCp: 42,
              depth: 6,
              lines: [{ pv: ['e2e4'], score: { type: 'cp', value: 42 }, depth: 6 }],
            },
          },
        },
      },
    });
    assert.ok(recMulti.analysisBySource['chessio-neural-v2c']);
    assert.ok(recMulti.analysisBySource['chessio-neural-v1']);
    assert.ok(recMulti.analysisBySource['stockfish']);
    assert.strictEqual(lib.getSnapshotsForSource(recMulti, 'chessio-neural-v2c')[`${startPipeKey}::${APPROVED_V2C_HASH}::d1q2`].evaluationWhiteCp, 42);
    assert.strictEqual(lib.getSnapshotsForSource(recMulti, 'chessio-neural-v1')[`${startPipeKey}::${APPROVED_V1_HASH}::d1q2`].evaluationWhiteCp, 15);
    assert.strictEqual(lib.getSnapshotsForSource(recMulti, 'stockfish')[startPipeKey].evaluationWhiteCp, 28);
    console.log('  [PASS] G. Provenance, cache isolation, Coach attribution, Suggestion policyHints & Game Library coexistence');
  }

  // ---------------------------------------------------------------------------
  // H. Live Shadow DOM UI Rollback Flow (V2-C -> V1 Rollback -> V2-C Restore)
  // ---------------------------------------------------------------------------
  {
    const bus = createIntegratedBus({
      chessio_settings: {
        schemaVersion: 2,
        engineMode: 'neural',
        neuralModelVersion: 'v2c',
        theme: 'smoked-obsidian',
        opacity: 0.88,
      },
    });
    const domEnv = createLichessFakeDocument();
    domEnv.setLichessBoardFen(SCHOLARS_MATE_THREAT_FEN);

    const uiWinListeners = new Map();
    const uiIntervals = new Set();
    const uiTimeouts = new Set();
    const uiCtx = createBaseVmContext({
      document: domEnv.doc,
      location: {
        href: domEnv.url.href,
        hostname: domEnv.url.hostname,
        pathname: domEnv.url.pathname,
        search: domEnv.url.search,
        hash: '',
      },
      navigator: { clipboard: { writeText: async () => {} } },
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      AudioContext: class { createOscillator() { return { connect() {}, start() {}, stop() {} }; } createGain() { return { connect() {}, gain: { setValueAtTime() {} } }; } },
      innerWidth: 1280,
      innerHeight: 800,
      setInterval: (fn, ms, ...args) => {
        const id = setInterval(fn, ms, ...args);
        uiIntervals.add(id);
        return id;
      },
      clearInterval: (id) => { uiIntervals.delete(id); clearInterval(id); },
      setTimeout: (fn, ms, ...args) => {
        const id = setTimeout(() => { uiTimeouts.delete(id); fn(...args); }, ms);
        uiTimeouts.add(id);
        return id;
      },
      clearTimeout: (id) => { uiTimeouts.delete(id); clearTimeout(id); },
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      addEventListener: (type, fn) => {
        if (!uiWinListeners.has(type)) uiWinListeners.set(type, new Set());
        uiWinListeners.get(type).add(fn);
      },
      removeEventListener: (type, fn) => {
        const s = uiWinListeners.get(type);
        if (s) s.delete(fn);
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      chrome: {
        runtime: bus.createTabRuntime(202),
        storage: bus.chromeStorage,
      },
    });
    uiCtx.window = uiCtx;
    uiCtx.window.top = uiCtx;
    uiCtx.window.self = uiCtx;

    try {
      for (const scriptRel of [
        'src/core/namespace.js',
        'src/core/chess-rules.js',
        'src/engine/human-mode.js',
        'src/engine/neural-mode.js',
        'src/engine/threat-detection.js',
        'src/engine/suggestion-mode.js',
        'src/engine/advanced-analysis.js',
        'src/engine/ai-coach.js',
        'src/engine/move-reader.js',
        'src/core/storage.js',
        'src/core/game-library.js',
        'content.js',
      ]) {
        loadBrowserScript(uiCtx, scriptRel);
      }

      const waitForShadow = async (pred, label, ms = 12000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          const host = domEnv.doc.getElementById('chess-assistant-host');
          const sr = host && host.shadowRoot;
          if (sr && pred(sr)) return sr;
          await new Promise((r) => setTimeout(r, 30));
        }
        const host = domEnv.doc.getElementById('chess-assistant-host');
        const sr = host && host.shadowRoot;
        const dbg = sr ? {
          badge: sr.getElementById('ca-neural-model-badge')?.textContent,
          ver: sr.getElementById('ca-neural-version')?.textContent,
          best: sr.getElementById('ca-best-move-value')?.textContent,
          err: sr.getElementById('ca-neural-error-msg')?.textContent,
        } : 'no shadowRoot';
        throw new Error(`Timed out waiting for UI (${label}): ${JSON.stringify(dbg)}`);
      };

      // A legacy Neural preference must not override the new page's Engine mode.
      const startup = await waitForShadow(s => s.querySelector('[data-setting-engine-mode="engine"]')?.classList.contains('ca-active'), 'Engine startup');
      startup.querySelector('[data-setting-engine-mode="neural"]').click();
      const sr = await waitForShadow((s) =>
        s.getElementById('ca-neural-version')?.textContent === APPROVED_V2C_VERSION &&
        /Qxf7#|h5f7/.test(s.getElementById('ca-best-move-value')?.textContent || '') &&
        s.getElementById('ca-neural-policy-hints')?.textContent?.length > 0,
      'V2-C initial UI render');

      assert.match(sr.getElementById('ca-neural-model-badge')?.textContent || '', /V2-C/);
      assert.match(sr.getElementById('ca-neural-config-pill')?.textContent || '', /500ms.*PO:OFF/i);
      sr.querySelector('[data-neural-time="50"]').click();
      await waitForShadow(s => /50ms.*PO:OFF/i.test(s.getElementById('ca-neural-config-pill')?.textContent || ''), '50ms selection');
      assert.strictEqual(bus.storageData.chessio_settings.neuralTimeMs, 50);
      assert.strictEqual(sr.querySelector('[data-setting-neural-model="v2c"]').classList.contains('ca-active'), true);
      const sfAnalyzeCalls = bus.stockfishCalls.filter((c) => c && c.type === 'ANALYZE_FEN');
      assert.strictEqual(sfAnalyzeCalls.length, 0, `Stockfish ANALYZE_FEN must remain idle in Neural V2-C mode (saw: ${JSON.stringify(bus.stockfishCalls.map((c) => c.type))})`);

      // 2. Click Rollback -> V1 button inside live Shadow DOM
      sr.querySelector('[data-setting-neural-model="v1"]').click();
      await waitForShadow((s) =>
        s.getElementById('ca-neural-version')?.textContent === APPROVED_V1_VERSION &&
        /V1/.test(s.getElementById('ca-neural-model-badge')?.textContent || '') &&
        !/Loading|Thinking|Waiting/i.test(s.getElementById('ca-best-move-value')?.textContent || ''),
      'V1 rollback render');
      assert.strictEqual(bus.storageData.chessio_settings.neuralModelVersion, 'v1');
      assert.strictEqual(bus.storageData.chessio_settings.theme, 'smoked-obsidian');
      assert.strictEqual(sr.querySelector('[data-setting-neural-model="v1"]').classList.contains('ca-active'), true);

      // 3. Click Restore -> V2-C button inside live Shadow DOM
      sr.querySelector('[data-setting-neural-model="v2c"]').click();
      await waitForShadow((s) =>
        s.getElementById('ca-neural-version')?.textContent === APPROVED_V2C_VERSION &&
        /V2-C/.test(s.getElementById('ca-neural-model-badge')?.textContent || '') &&
        s.getElementById('ca-neural-policy-hints')?.textContent?.length > 0,
      'V2-C restore render');
      assert.strictEqual(bus.storageData.chessio_settings.neuralModelVersion, 'v2c');

      console.log('  [PASS] H. Live Shadow DOM UI verified V2-C -> V1 rollback -> V2-C restore with zero Stockfish leak');
    } finally {
      for (const id of uiIntervals) clearInterval(id);
      for (const id of uiTimeouts) clearTimeout(id);
      if (uiCtx.__chessio?.neural?.dispose) uiCtx.__chessio.neural.dispose();
      await bus.shutdown();
    }
  }

  console.log('\nPASS: All Milestone 11.4.6 integration, parity, security, and UI rollback checks passed (Sections A-H).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
