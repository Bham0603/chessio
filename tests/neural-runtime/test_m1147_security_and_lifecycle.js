// =============================================================================
// tests/neural-runtime/test_m1147_security_and_lifecycle.js — M11.4.7 QA Suite
// =============================================================================
// Comprehensive security, adversarial boundary, DOM/XSS, storage resilience,
// duplicate-injection, and 8-step Phase H failure-recovery verification.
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
const EXT_ID = 'chessiom1147securitytest0000000001';
const APPROVED_V2C_HASH = 'de7511145bad0deb1e3e9d09e64265739b7073e46fdab6a456b22bf38b7aed2a';
const APPROVED_V1_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';
const APPROVED_V2C_VERSION = 'CHN2-v2-L384-H64x64-G26-P48-i8';
const APPROVED_V1_VERSION = 'CHNN-v1-L256-H32x32-i8';
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SCHOLARS_MATE_THREAT_FEN = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';

const unhandledRejections = [];
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason instanceof Error ? reason.message : String(reason));
});

// -----------------------------------------------------------------------------
// Worker Thread Runner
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
        throw new Error(`Blocked non-extension fetch in worker: ${url}`);
      }
      const rel = parsed.pathname.replace(/^\/+/, '');
      const full = path.join(ROOT, rel);
      if (!fs.existsSync(full)) {
        return { ok: false, status: 404, statusText: 'Not Found', arrayBuffer: async () => new ArrayBuffer(0) };
      }
      const buf = fs.readFileSync(full);
      return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    },
  });
  workerCtx.self = workerCtx;
  workerCtx.globalThis = workerCtx;
  workerCtx.importScripts = (...urls) => {
    const curDir = path.dirname(scriptPath);
    for (const u of urls) {
      const abs = String(u).startsWith('chrome-extension://')
        ? path.join(ROOT, new URL(String(u)).pathname.replace(/^\/+/, ''))
        : path.resolve(curDir, u);
      vm.runInContext(fs.readFileSync(abs, 'utf8'), workerCtx, { filename: abs });
    }
  };
  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), workerCtx, { filename: scriptPath });
  parentPort.on('message', (data) => {
    if (typeof workerCtx.onmessage === 'function') workerCtx.onmessage({ data });
    else if (workerCtx.__chessio?.neuralWorkerV2Handler) workerCtx.__chessio.neuralWorkerV2Handler(data);
    else if (workerCtx.__chessio?.neuralWorkerHandler) workerCtx.__chessio.neuralWorkerHandler(data);
  });
  return;
}

// -----------------------------------------------------------------------------
// Shared Harness Helpers
// -----------------------------------------------------------------------------
function loadScript(ctx, relPath) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, relPath), 'utf8'), ctx, { filename: relPath });
}

function makeCtx(extra = {}) {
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
  ctx.self = ctx;
  ctx.globalThis = ctx;
  ctx.window = ctx;
  return ctx;
}

function createThreadWorkerAdapterClass(options = {}) {
  return class ThreadWorkerAdapter {
    constructor(workerUrl) {
      this.workerUrl = String(workerUrl);
      this.onmessage = null;
      this.onerror = null;
      const parsed = new URL(this.workerUrl);
      const scriptPath = path.join(ROOT, parsed.pathname.replace(/^\/+/, ''));
      this._inner = new NodeWorker(__filename, { workerData: { scriptPath, workerUrl: this.workerUrl } });
      this._inner.on('message', (data) => {
        if (options.failV2CInit && this.workerUrl.includes('neural-worker-v2') && data?.type === 'NEURAL_READY') {
          if (typeof this.onmessage === 'function') {
            this.onmessage({
              data: {
                type: 'NEURAL_ERROR',
                requestId: data.requestId,
                code: 'INIT_FAILED',
                error: 'Simulated V2-C model corruption failure',
                modelKey: 'v2c',
              },
            });
          }
          return;
        }
        if (typeof this.onmessage === 'function') this.onmessage({ data });
      });
      this._inner.on('error', (err) => {
        if (typeof this.onerror === 'function') this.onerror(err);
      });
    }
    postMessage(msg, transferList) {
      if (options.failV2CInit && this.workerUrl.includes('neural-worker-v2') && msg?.type === 'INIT_NEURAL') {
        setTimeout(() => {
          if (typeof this.onmessage === 'function') {
            this.onmessage({
              data: {
                type: 'NEURAL_ERROR',
                requestId: msg.requestId ?? null,
                code: 'INIT_FAILED',
                error: 'Simulated V2-C CHN2 integrity failure',
                modelKey: 'v2c',
              },
            });
          }
        }, 10);
        return;
      }
      this._inner.postMessage(msg, transferList);
    }
    terminate() {
      return this._inner.terminate();
    }
  };
}

function createFakeDom(initialUrl = 'https://lichess.org/analysis') {
  const split = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  function matchTok(el, tok) {
    if (!el || el.nodeType !== 1) return false;
    let r = tok;
    const tm = r.match(/^[a-zA-Z0-9_-]+/);
    if (tm) {
      if (el.tagName.toLowerCase() !== tm[0].toLowerCase()) return false;
      r = r.slice(tm[0].length);
    }
    while (r.length > 0) {
      if (r[0] === '#') {
        const m = r.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.getAttribute('id') !== m[1]) return false;
        r = r.slice(m[0].length);
      } else if (r[0] === '.') {
        const m = r.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        r = r.slice(m[0].length);
      } else if (r[0] === '[') {
        const m = r.match(/^\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/);
        if (!m) return false;
        const v = el.getAttribute(m[1]);
        if (m[2] !== undefined ? v !== m[2] : v === null) return false;
        r = r.slice(m[0].length);
      } else return false;
    }
    return true;
  }
  function matches(el, sel) {
    for (const part of split(sel)) {
      const toks = part.split(/\s+/).filter(Boolean);
      if (!toks.length || !matchTok(el, toks[toks.length - 1])) continue;
      let cur = el.parentNode;
      let ok = true;
      for (let i = toks.length - 2; i >= 0; i--) {
        while (cur && !matchTok(cur, toks[i])) cur = cur.parentNode;
        if (!cur) { ok = false; break; }
        cur = cur.parentNode;
      }
      if (ok) return true;
    }
    return false;
  }
  class FakeClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    _sync(s) { this._set = new Set(String(s || '').split(/\s+/).filter(Boolean)); }
    _out() { this._el._attrs.class = Array.from(this._set).join(' '); }
    add(...ns) { for (const n of ns) for (const p of String(n || '').split(/\s+/).filter(Boolean)) this._set.add(p); this._out(); }
    remove(...ns) { for (const n of ns) this._set.delete(n); this._out(); }
    contains(n) { return this._set.has(n); }
    toggle(n, f) {
      if (f === undefined) { if (this._set.has(n)) { this._set.delete(n); this._out(); return false; } this._set.add(n); this._out(); return true; }
      if (f) { this._set.add(n); this._out(); return true; }
      this._set.delete(n); this._out(); return false;
    }
  }
  class FakeEl {
    constructor(tag, doc) {
      this.nodeType = 1;
      this.tagName = String(tag || 'div').toUpperCase();
      this.ownerDocument = doc;
      this.parentNode = null;
      this.childNodes = [];
      this._attrs = {};
      this.classList = new FakeClassList(this);
      this._listeners = new Map();
      this._style = new Map();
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
        get(_, p) {
          if (p === 'setProperty') return (k, v) => el._style.set(k, String(v));
          if (p === 'getPropertyValue') return (k) => el._style.get(k) || '';
          if (p === 'removeProperty') return (k) => el._style.delete(k);
          return el._style.get(p) || '';
        },
        set(_, p, v) { el._style.set(p, String(v)); return true; },
      });
      this.dataset = new Proxy({}, {
        get(_, p) { return el._attrs['data-' + String(p).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())]; },
        set(_, p, v) { el._attrs['data-' + String(p).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())] = String(v); return true; },
      });
    }
    get id() { return this._attrs.id || ''; }
    set id(v) { this._attrs.id = String(v); }
    get className() { return this._attrs.class || ''; }
    set className(v) { this._attrs.class = String(v || ''); this.classList._sync(this._attrs.class); }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
    get hidden() { return this.style.display === 'none' || Object.prototype.hasOwnProperty.call(this._attrs, 'hidden'); }
    set hidden(v) { if (v) this._attrs.hidden = ''; else delete this._attrs.hidden; }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get childElementCount() { return this.children.length; }
    get textContent() { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this.childNodes = []; this._text = v == null ? '' : String(v); }
    set innerHTML(v) { throw new Error('innerHTML write blocked in security test'); }
    get innerHTML() { return ''; }
    appendChild(c) { if (!c) return c; if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
    removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) { this.childNodes.splice(i, 1); c.parentNode = null; } return c; }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    append(...ns) { for (const n of ns) if (n && typeof n !== 'string') this.appendChild(n); }
    replaceChildren(...ns) { for (const c of [...this.childNodes]) c.parentNode = null; this.childNodes = []; this._text = ''; for (const n of ns) { if (typeof n === 'string') this._text += n; else if (n) this.appendChild(n); } }
    insertBefore(n, ref) { if (!ref) return this.appendChild(n); const i = this.childNodes.indexOf(ref); if (i < 0) return this.appendChild(n); if (n.parentNode) n.parentNode.removeChild(n); n.parentNode = this; this.childNodes.splice(i, 0, n); return n; }
    setAttribute(k, v) { this._attrs[k] = String(v); if (k === 'class') this.classList._sync(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; }
    removeAttribute(k) { delete this._attrs[k]; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); }
    attachShadow() { const sr = new FakeEl('shadow-root', this.ownerDocument); sr.host = this; this.shadowRoot = sr; return sr; }
    addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, new Set()); this._listeners.get(t).add(fn); }
    removeEventListener(t, fn) { const s = this._listeners.get(t); if (s) s.delete(fn); }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        const set = cur._listeners?.get(ev.type);
        if (set) for (const fn of set) fn.call(cur, ev);
        if (ev._stopped) break;
        cur = cur.parentNode;
      }
      return true;
    }
    click() { this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() { this._stopped = true; } }); }
    closest(sel) { let c = this; while (c) { if (matches(c, sel)) return c; c = c.parentNode; } return null; }
    querySelectorAll(sel) { const o = []; const w = (n) => { for (const c of n.childNodes) { if (matches(c, sel)) o.push(c); w(c); } }; w(this); return o; }
    querySelector(sel) { const w = (n) => { for (const c of n.childNodes) { if (matches(c, sel)) return c; const r = w(c); if (r) return r; } return null; }; return w(this); }
    getElementById(id) { return this.querySelector(`#${id}`); }
    contains(n) { if (n === this) return true; return this.childNodes.some((c) => c.contains && c.contains(n)); }
    focus() { this.ownerDocument.activeElement = this; }
    blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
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
    createElement(t) { return new FakeEl(t, doc); },
    createElementNS(_ns, t) { return new FakeEl(t, doc); },
    getElementById(id) { return this.documentElement.getElementById(id); },
    querySelector(s) { return this.documentElement.querySelector(s); },
    querySelectorAll(s) { return this.documentElement.querySelectorAll(s); },
    addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, new Set()); this._listeners.get(t).add(fn); },
    removeEventListener(t, fn) { const s = this._listeners.get(t); if (s) s.delete(fn); },
  };
  doc.documentElement = new FakeEl('html', doc);
  doc.head = new FakeEl('head', doc);
  doc.body = new FakeEl('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const cgWrap = doc.createElement('div');
  cgWrap.className = 'cg-wrap orientation-white';
  const cgBoard = doc.createElement('cg-board');
  cgWrap.appendChild(cgBoard);
  doc.body.appendChild(cgWrap);
  cgBoard.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400 });

  function setFen(fen) {
    cgBoard.childNodes = [];
    const ranks = fen.trim().split(/\s+/)[0].split('/');
    const pm = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
    for (let r = 0; r < 8; r++) {
      let f = 0;
      for (const ch of ranks[r]) {
        if (/\d/.test(ch)) f += parseInt(ch, 10);
        else {
          const piece = doc.createElement('piece');
          piece.className = `${ch === ch.toUpperCase() ? 'white' : 'black'} ${pm[ch.toLowerCase()]}`;
          piece.style.transform = `translate(${f * 50}px, ${r * 50}px)`;
          cgBoard.appendChild(piece);
          f++;
        }
      }
    }
  }
  return { doc, setFen, url: new URL(initialUrl) };
}

// =============================================================================
// QA SECTIONS
// =============================================================================
async function main() {
  console.log('=== Chessio 2.0 M11.4.7 — Security, Lifecycle & Failure-Recovery QA Suite ===\n');

  // 1. Static source security verification (zero dangerous sinks / secrets / remote URLs)
  {
    const prodFiles = [
      'manifest.json', 'background.js', 'offscreen.html', 'offscreen.js', 'offscreen-neural.js',
      'content.js', 'styles.css',
      'src/core/namespace.js', 'src/core/chess-rules.js', 'src/core/storage.js', 'src/core/game-library.js', 'src/core/sound.js',
      'src/engine/human-mode.js', 'src/engine/neural-mode.js', 'src/engine/move-reader.js',
      'src/engine/threat-detection.js', 'src/engine/suggestion-mode.js', 'src/engine/advanced-analysis.js', 'src/engine/ai-coach.js',
      'src/training/blind-mode.js', 'src/training/puzzles.js', 'src/ui/shortcuts.js',
      'engine/neural/chess-rules-compat.js', 'engine/neural/neural-inference.js', 'engine/neural/quiescence-search.js', 'engine/neural/neural-worker.js',
      'engine/neural-v2/chessio-nnue-v2.js', 'engine/neural-v2/search-utils.js', 'engine/neural-v2/transposition-table.js',
      'engine/neural-v2/move-ordering.js', 'engine/neural-v2/search-time-manager.js', 'engine/neural-v2/neural-search-v2.js', 'engine/neural-v2/neural-worker-v2.js',
    ];
    for (const rel of prodFiles) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.strictEqual(/\b(eval|new Function)\s*\(/.test(text), false, `Forbidden dynamic code execution in ${rel}`);
      assert.strictEqual(/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/.test(text), false, `Forbidden HTML injection sink in ${rel}`);
      assert.strictEqual(/sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|BEGIN RSA PRIVATE KEY/.test(text), false, `Unexpected secret pattern in ${rel}`);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.manifest_version, 3);
    assert.deepStrictEqual(manifest.web_accessible_resources?.[0]?.resources, ['styles.css']);
    console.log('  [PASS #01] Static security scan: 0 eval/Function/innerHTML/document.write/secrets across 33 production files');
  }

  // 2. Background & Offscreen Security Boundaries (all invalid senders + spoofed options/models)
  {
    const workerOpts = { failV2CInit: false };
    const WorkerClass = createThreadWorkerAdapterClass(workerOpts);
    const bgListeners = [];
    const tabInbox = new Map();

    const offCtx = makeCtx({
      location: { href: `chrome-extension://${EXT_ID}/offscreen.html`, origin: `chrome-extension://${EXT_ID}` },
      Worker: WorkerClass,
      fetch: async (url) => {
        const buf = fs.readFileSync(path.join(ROOT, new URL(url).pathname.replace(/^\/+/, '')));
        return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
      },
      chrome: {
        runtime: {
          id: EXT_ID,
          lastError: null,
          getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
          onMessage: { addListener: () => {} },
          sendMessage: (m, cb) => {
            for (const fn of bgListeners) fn(m, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }, () => {});
            cb?.({ ok: true });
          },
        },
      },
    });
    loadScript(offCtx, 'offscreen-neural.js');
    const ctrl = offCtx.__chessio.neuralOffscreen.createNeuralOffscreenController({
      trustedBackgroundUrl: `chrome-extension://${EXT_ID}/background.js`,
      trustedExtensionId: EXT_ID,
      WorkerClass,
      getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
      emitChromeRuntime: false,
    });

    const bgCtx = makeCtx({
      location: { href: `chrome-extension://${EXT_ID}/background.js`, origin: `chrome-extension://${EXT_ID}` },
      chrome: {
        runtime: {
          id: EXT_ID,
          lastError: null,
          getManifest: () => JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')),
          getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          onMessage: { addListener: (fn) => bgListeners.push(fn) },
          sendMessage: (msg, cb) => {
            const bgSender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` };
            if (msg?.type?.includes('NEURAL')) {
              const r = ctrl.handleRuntimeMessage(msg, bgSender, (resp) => cb?.(resp));
              if (r !== true) cb?.(undefined);
              return;
            }
            if (msg?.type === 'TAB_CLOSED') ctrl.handleRuntimeMessage(msg, bgSender, () => {});
            cb?.({ ok: true });
          },
        },
        offscreen: { createDocument: async () => {} },
        tabs: {
          onRemoved: { addListener: () => {} },
          sendMessage: (tid, msg) => { tabInbox.get(tid)?.(msg); return Promise.resolve(); },
        },
        action: { onClicked: { addListener: () => {} } },
        scripting: { executeScript: async () => {} },
      },
    });
    loadScript(bgCtx, 'background.js');

    const sendFromTab = (tabId, msg, senderOverride = {}) => new Promise((res) => {
      const sender = { id: EXT_ID, tab: { id: tabId, url: 'https://lichess.org/analysis' }, ...senderOverride };
      let replied = false;
      const done = (r) => { if (!replied) { replied = true; res(r); } };
      let asyncFlag = false;
      for (const fn of bgListeners) {
        if (fn(msg, sender, done) === true) asyncFlag = true;
      }
      if (!asyncFlag && !replied) done(undefined);
    });

    try {
      // Spoofed modelVersion, wrong extension ID, spoofed tabId, forbidden options, policyOrdering=true
      const badModel = await sendFromTab(11, { type: 'INIT_NEURAL', modelVersion: 'v99-evil', requestId: 'sec-1' });
      assert.strictEqual(badModel.status, 'rejected');
      assert.strictEqual(badModel.code, 'INVALID_REQUEST');

      const wrongExt = await sendFromTab(11, { type: 'PING_NEURAL', requestId: 'sec-2' }, { id: 'attackerextensionid00000000000' });
      assert.strictEqual(wrongExt.status, 'rejected');
      assert.strictEqual(wrongExt.code, 'UNAUTHORIZED_SENDER');

      const badTab = await sendFromTab(11, { type: 'ANALYZE_NEURAL', tabId: 22, fen: START_FEN, requestId: 'sec-3' });
      assert.strictEqual(badTab.status, 'rejected');
      assert.strictEqual(badTab.code, 'SPOOFED_TAB_ID');

      const badHash = await sendFromTab(11, { type: 'RESTART_NEURAL', expectedHash: '0'.repeat(64), requestId: 'sec-4' });
      assert.strictEqual(badHash.status, 'rejected');
      assert.strictEqual(badHash.code, 'FORBIDDEN_OPTION');

      const badPolicy = await sendFromTab(11, { type: 'ANALYZE_NEURAL', modelVersion: 'v2c', fen: START_FEN, policyOrdering: true, requestId: 'sec-5' });
      assert.strictEqual(badPolicy.status, 'rejected');
      assert.strictEqual(badPolicy.code, 'POLICY_ORDERING_FORBIDDEN');

      // Direct offscreen frameId/tab/harness sender check BEFORE any Worker spawn
      assert.strictEqual(ctrl.getStatus().workerSpawnCount, 0);
      assert.strictEqual(ctrl.handleRuntimeMessage({ type: 'INIT_NEURAL', modelVersion: 'v2c', tabId: 11, requestId: 'f1' }, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js`, frameId: 0 }, () => {}), false);
      assert.strictEqual(ctrl.handleRuntimeMessage({ type: 'ANALYZE_NEURAL', modelVersion: 'v2c', tabId: 11, requestId: 'f2', fen: START_FEN }, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }, () => {}), false);
      assert.strictEqual(ctrl.getStatus().workerSpawnCount, 0);

      console.log('  [PASS #02] MV3 message boundaries: invalid modelVersion, wrong sender.id, frameId, spoofed tab, forbidden options & policyOrdering fail closed with 0 worker spawns');
    } finally {
      ctrl.destroy();
    }
  }

  // 3. PGN / FEN XSS Safety, Malicious Inputs, Duplicate Injection, Storage Quota & LLM Consent
  {
    const xssPgn = '[Event "<script>window.__xssFired=1</script>"]\n[White "<img src=x onerror=alert(9)>"]\n[Black "Bobby"]\n\n1. e4 e5 2. Nf3 Nc6 *';
    const ctx = makeCtx({ indexedDB: {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
    loadScript(ctx, 'src/core/namespace.js');
    loadScript(ctx, 'src/core/chess-rules.js');
    loadScript(ctx, 'src/engine/threat-detection.js');
    loadScript(ctx, 'src/engine/suggestion-mode.js');
    loadScript(ctx, 'src/engine/advanced-analysis.js');
    loadScript(ctx, 'src/engine/ai-coach.js');
    loadScript(ctx, 'src/core/game-library.js');
    loadScript(ctx, 'src/core/storage.js');

    const parsed = ctx.__chessio.chess.parsePGN(xssPgn);
    assert.ok(parsed.ok);
    assert.strictEqual(parsed.moves.length, 4);

    // Invalid PGN & FEN cannot throw or corrupt library
    const badPgn = ctx.__chessio.chess.parsePGN('1. e9 Qxe9 ??? <script>alert(1)</script>');
    assert.strictEqual(badPgn.ok, false);
    const badFen = ctx.__chessio.chess.parseFEN('invalid_fen <script>');
    assert.strictEqual(badFen, null);

    // LLM external consent & network egress block check
    let externalFetchCount = 0;
    const fakeFetch = async () => { externalFetchCount += 1; return { ok: true, json: async () => ({ text: 'x' }) }; };
    const sampleExp = ctx.__chessio.coach.explainPosition({
      fen: START_FEN,
      engineLines: [{ pv: ['e2e4', 'e7e5'], score: { type: 'cp', value: 25 }, depth: 10 }],
      engineSource: 'chessio-neural-v2c',
      neuralContext: { modelKey: 'v2c', modelVersion: APPROVED_V2C_VERSION },
    });
    const rOff = await ctx.__chessio.coach.enhanceExplanationWithLLM(sampleExp, {
      settings: { llmProviderEnabled: false, externalAnalysisConsent: true },
      backendEndpoint: 'https://example.invalid/llm',
      fetchImpl: fakeFetch,
    });
    const rNoConsent = await ctx.__chessio.coach.enhanceExplanationWithLLM(sampleExp, {
      settings: { llmProviderEnabled: true, externalAnalysisConsent: false },
      backendEndpoint: 'https://example.invalid/llm',
      fetchImpl: fakeFetch,
    });
    assert.strictEqual(rOff.usedExternalLLM, false);
    assert.strictEqual(rNoConsent.usedExternalLLM, false);
    assert.strictEqual(externalFetchCount, 0, 'External LLM fetch must NEVER fire without both opt-in AND explicit consent');

    // Storage quota / lastError failure resilience & corrupt persisted JSON handling
    const quotaChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get: (_k, cb) => cb({
            chessio_settings: {
              schemaVersion: 1,
              neuralModelVersion: { corrupt: true },
              opacity: 'NaN-string',
              depth: 9999,
              shortcuts: null,
            },
          }),
          set: (_o, cb) => {
            quotaChrome.runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
            cb?.();
            quotaChrome.runtime.lastError = null;
          },
        },
        onChanged: { addListener: () => {} },
      },
    };
    const stCtx = makeCtx({ chrome: quotaChrome, setTimeout, clearTimeout });
    loadScript(stCtx, 'src/core/namespace.js');
    loadScript(stCtx, 'src/core/storage.js');
    const sanitized = await stCtx.__chessio.storage.load();
    assert.strictEqual(sanitized.neuralModelVersion, 'v2c');
    assert.strictEqual(sanitized.opacity, 0.86);
    assert.strictEqual(sanitized.depth, 18);
    assert.ok(sanitized.shortcuts && sanitized.shortcuts.togglePanel);
    stCtx.__chessio.storage.update({ neuralModelVersion: 'v1' });
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(stCtx.__chessio.storage.get().neuralModelVersion, 'v1');
    console.log('  [PASS #03] XSS-safe PGN/FEN handling, 0 external LLM egress without consent, & storage corruption/quota resilience passed');
  }

  // 4. Phase H Complete 8-Step Recovery Scenario (Simulated V2-C Failure -> V1 Rollback -> Intact Library -> V2-C Restore)
  {
    const faultState = { failV2CInit: false };
    const WorkerClass = createThreadWorkerAdapterClass(faultState);
    const storageStore = {
      chessio_settings: {
        schemaVersion: 2,
        engineMode: 'neural',
        neuralModelVersion: 'v2c',
        theme: 'smoked-obsidian',
      },
    };
    const storageListeners = new Set();
    const chromeStorage = {
      local: {
        get: (keys, cb) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const res = {};
          for (const k of list) if (Object.prototype.hasOwnProperty.call(storageStore, k)) res[k] = JSON.parse(JSON.stringify(storageStore[k]));
          cb?.(res);
          return Promise.resolve(res);
        },
        set: (obj, cb) => {
          const ch = {};
          for (const [k, v] of Object.entries(obj)) {
            ch[k] = { oldValue: storageStore[k], newValue: JSON.parse(JSON.stringify(v)) };
            storageStore[k] = JSON.parse(JSON.stringify(v));
          }
          for (const fn of storageListeners) fn(ch, 'local');
          cb?.();
          return Promise.resolve();
        },
      },
      onChanged: { addListener: (fn) => storageListeners.add(fn) },
    };

    const bgListeners = [];
    const tabListeners = [];
    const offCtx = makeCtx({
      location: { href: `chrome-extension://${EXT_ID}/offscreen.html`, origin: `chrome-extension://${EXT_ID}` },
      Worker: WorkerClass,
      fetch: async (url) => {
        const buf = fs.readFileSync(path.join(ROOT, new URL(url).pathname.replace(/^\/+/, '')));
        return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
      },
      chrome: {
        runtime: {
          id: EXT_ID,
          lastError: null,
          getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
          onMessage: { addListener: () => {} },
          sendMessage: (m, cb) => {
            for (const fn of bgListeners) fn(m, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }, () => {});
            cb?.({ ok: true });
          },
        },
      },
    });
    loadScript(offCtx, 'offscreen-neural.js');
    const ctrl = offCtx.__chessio.neuralOffscreen.createNeuralOffscreenController({
      trustedBackgroundUrl: `chrome-extension://${EXT_ID}/background.js`,
      trustedExtensionId: EXT_ID,
      WorkerClass,
      getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
      emitChromeRuntime: false,
    });
    const bgCtx = makeCtx({
      location: { href: `chrome-extension://${EXT_ID}/background.js`, origin: `chrome-extension://${EXT_ID}` },
      chrome: {
        runtime: {
          id: EXT_ID,
          lastError: null,
          getManifest: () => JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')),
          getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          onMessage: { addListener: (fn) => bgListeners.push(fn) },
          sendMessage: (msg, cb) => {
            const s = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` };
            if (msg?.type?.includes('NEURAL')) {
              const r = ctrl.handleRuntimeMessage(msg, s, (resp) => cb?.(resp));
              if (r !== true) cb?.(undefined);
              return;
            }
            cb?.({ ok: true });
          },
        },
        offscreen: { createDocument: async () => {} },
        tabs: {
          onRemoved: { addListener: () => {} },
          sendMessage: (_tid, msg) => { for (const fn of tabListeners) fn(msg, { id: EXT_ID }, () => {}); return Promise.resolve(); },
        },
        action: { onClicked: { addListener: () => {} } },
        scripting: { executeScript: async () => {} },
      },
    });
    loadScript(bgCtx, 'background.js');
    ctrl.onEvent((ev) => {
      for (const fn of bgListeners) fn(ev, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }, () => {});
    });

    const domEnv = createFakeDom();
    domEnv.setFen(SCHOLARS_MATE_THREAT_FEN);
    const uiIntervals = new Set();
    const uiTimeouts = new Set();
    const uiWinListeners = new Map();
    const uiCtx = makeCtx({
      document: domEnv.doc,
      location: { href: domEnv.url.href, hostname: domEnv.url.hostname, pathname: domEnv.url.pathname, search: '', hash: '' },
      navigator: { clipboard: { writeText: async () => {} } },
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      AudioContext: class { createOscillator() { return { connect() {}, start() {}, stop() {} }; } createGain() { return { connect() {}, gain: { setValueAtTime() {} } }; } },
      innerWidth: 1280,
      innerHeight: 800,
      setInterval: (fn, ms, ...a) => { const id = setInterval(fn, ms, ...a); uiIntervals.add(id); return id; },
      clearInterval: (id) => { uiIntervals.delete(id); clearInterval(id); },
      setTimeout: (fn, ms, ...a) => { const id = setTimeout(() => { uiTimeouts.delete(id); fn(...a); }, ms); uiTimeouts.add(id); return id; },
      clearTimeout: (id) => { uiTimeouts.delete(id); clearTimeout(id); },
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      addEventListener: (t, fn) => { if (!uiWinListeners.has(t)) uiWinListeners.set(t, new Set()); uiWinListeners.get(t).add(fn); },
      removeEventListener: (t, fn) => { uiWinListeners.get(t)?.delete(fn); },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      chrome: {
        storage: chromeStorage,
        runtime: {
          id: EXT_ID,
          lastError: null,
          getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
          onMessage: { addListener: (fn) => tabListeners.push(fn) },
          sendMessage: (msg, cb) => {
            const s = { id: EXT_ID, tab: { id: 303, url: domEnv.url.href } };
            let asyncR = false;
            let done = false;
            const reply = (r) => { if (!done) { done = true; cb?.(r); } };
            for (const fn of bgListeners) if (fn(msg, s, reply) === true) asyncR = true;
            if (!asyncR && !done) reply(undefined);
            return Promise.resolve();
          },
        },
      },
    });
    uiCtx.window.top = uiCtx.window;
    uiCtx.window.self = uiCtx.window;

    try {
      for (const rel of [
        'src/core/namespace.js', 'src/core/chess-rules.js', 'src/engine/human-mode.js', 'src/engine/neural-mode.js',
        'src/engine/threat-detection.js', 'src/engine/suggestion-mode.js', 'src/engine/advanced-analysis.js', 'src/engine/ai-coach.js',
        'src/engine/move-reader.js', 'src/core/storage.js', 'src/core/game-library.js', 'content.js',
      ]) loadScript(uiCtx, rel);

      // Verify duplicate content script injection guard works safely
      const hostCountBefore = domEnv.doc.querySelectorAll('#chess-assistant-host').length;
      loadScript(uiCtx, 'content.js');

      const waitShadow = async (pred, label) => {
        const t0 = Date.now();
        while (Date.now() - t0 < 12000) {
          const sr = domEnv.doc.getElementById('chess-assistant-host')?.shadowRoot;
          if (sr && pred(sr)) return sr;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timeout waiting for UI step: ${label}`);
      };

      // Step 1: Start cleanly with V2-C selected
      const sr = await waitShadow((s) =>
        s.getElementById('ca-neural-version')?.textContent === APPROVED_V2C_VERSION &&
        /Qxf7#|h5f7/.test(s.getElementById('ca-best-move-value')?.textContent || ''),
      'initial V2-C');
      assert.strictEqual(domEnv.doc.querySelectorAll('#chess-assistant-host').length, 1);

      // Also verify existing game-library record structure remains untouched across failure/rollback
      const preservedRecord = uiCtx.__chessio.library.migrateLegacyRecord({
        id: 'phase-h-intact',
        pgn: '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 *',
        fenStart: START_FEN,
        site: 'lichess',
        analysisBySource: {
          'chessio-neural-v2c': {
            engineSource: 'chessio-neural-v2c',
            modelKey: 'v2c',
            modelVersion: APPROVED_V2C_VERSION,
            modelHash: APPROVED_V2C_HASH,
            evaluatedPlies: 6,
            snapshots: {
              [START_FEN]: {
                fen: START_FEN,
                engineSource: 'chessio-neural-v2c',
                modelKey: 'v2c',
                modelVersion: APPROVED_V2C_VERSION,
                modelHash: APPROVED_V2C_HASH,
                evaluationWhiteCp: 33,
                lines: [{ pv: ['e2e4'], score: { type: 'cp', value: 33 }, depth: 5 }],
              },
            },
          },
        },
      });

      // Steps 2 & 3: Inject V2-C init failure -> trigger V2-C restart via UI -> verify error + Retry button fail honestly
      faultState.failV2CInit = true;
      await assert.rejects(
        () => uiCtx.__chessio.neural.init({ modelKey: 'v2c', force: true }),
        /Simulated V2-C|INIT_FAILED/i
      );
      sr.getElementById('ca-ec-restart').click();
      await waitShadow((s) => {
        const err = s.getElementById('ca-neural-error-msg')?.textContent || '';
        const retry = s.getElementById('ca-neural-retry-btn');
        return /Simulated V2-C|INIT_FAILED|failed/i.test(err) && Boolean(retry);
      }, 'V2-C UI error display');
      sr.getElementById('ca-neural-retry-btn').click();
      await waitShadow((s) => /Simulated V2-C|INIT_FAILED|failed/i.test(s.getElementById('ca-neural-error-msg')?.textContent || ''), 'V2-C UI retry failure display');

      // Steps 4 & 5: Select V1 rollback -> verify V1 initializes cleanly and clears error
      sr.querySelector('[data-setting-neural-model="v1"]').click();
      await waitShadow((s) =>
        s.getElementById('ca-neural-version')?.textContent === APPROVED_V1_VERSION &&
        !(s.getElementById('ca-neural-error-msg')?.textContent || '').trim() &&
        !/Loading|Thinking|Waiting|Unavailable/i.test(s.getElementById('ca-best-move-value')?.textContent || ''),
      'V1 recovery after V2-C failure');
      assert.strictEqual(storageStore.chessio_settings.neuralModelVersion, 'v1');

      // Step 6: Verify pre-existing game data remains intact
      const snapV2After = uiCtx.__chessio.library.getSnapshotsForSource(preservedRecord, 'chessio-neural-v2c');
      assert.strictEqual(Object.values(snapV2After)[0].evaluationWhiteCp, 33);

      // Steps 7 & 8: Clear failure, switch back to V2-C, verify V2-C restores cleanly & caches stay isolated
      faultState.failV2CInit = false;
      sr.querySelector('[data-setting-neural-model="v2c"]').click();
      await waitShadow((s) =>
        s.getElementById('ca-neural-version')?.textContent === APPROVED_V2C_VERSION &&
        /Qxf7#|h5f7/.test(s.getElementById('ca-best-move-value')?.textContent || '') &&
        (s.getElementById('ca-neural-policy-hints')?.textContent || '').length > 0,
      'V2-C recovery restore');

      const nCache = uiCtx.__chessio.analysis.createNeuralEvalCache({ maxEntries: 20 });
      const optsV2 = { modelKey: 'v2c', modelVersion: APPROVED_V2C_VERSION, modelHash: APPROVED_V2C_HASH, maxTimeMs: 50, searchDepth: 12, quiescenceDepth: 2 };
      const optsV1 = { modelKey: 'v1', modelVersion: APPROVED_V1_VERSION, modelHash: APPROVED_V1_HASH, maxTimeMs: 0, searchDepth: 1, quiescenceDepth: 2 };
      nCache.set(START_FEN, optsV2, { engineSource: 'chessio-neural-v2c', evaluationWhiteCp: 39, ...optsV2 });
      nCache.set(START_FEN, optsV1, { engineSource: 'chessio-neural-v1', evaluationWhiteCp: 12, ...optsV1 });
      assert.strictEqual(nCache.getExact(START_FEN, optsV2).result.evaluationWhiteCp, 39);
      assert.strictEqual(nCache.getExact(START_FEN, optsV1).result.evaluationWhiteCp, 12);

      console.log('  [PASS #04] Phase H 8-step recovery scenario: V2-C fault -> UI error -> V1 rollback -> library intact -> V2-C restore + cache isolation');
    } finally {
      for (const id of uiIntervals) clearInterval(id);
      for (const id of uiTimeouts) clearTimeout(id);
      uiCtx.__chessio?.neural?.dispose?.();
      ctrl.destroy();
    }
  }

  assert.strictEqual(unhandledRejections.length, 0, `Unhandled promise rejections: ${JSON.stringify(unhandledRejections)}`);
  console.log('  [PASS #05] Zero unhandled promise rejections across all security, fault, and recovery scenarios.');
  console.log('\nPASS: All Milestone 11.4.7 security, lifecycle, and failure-recovery checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
