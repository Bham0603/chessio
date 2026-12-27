// =============================================================================
// tests/neural-runtime/test_stockfish_sender_auth.js — M11.3.3.2 Test Suite
// =============================================================================
// Verifies strict MV3 background-sender authentication in `offscreen.js`
// (Stockfish WASM controller), state protection against untrusted direct
// senders, and coexistence/independence alongside `offscreen-neural.js` and
// `background.js`.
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
      const code = fs.readFileSync(target, 'utf8');
      vm.runInThisContext(code, { filename: target });
    }
  };
  const workerCode = fs.readFileSync(scriptPath, 'utf8');
  vm.runInThisContext(workerCode, { filename: scriptPath });
  parentPort.on('message', (data) => {
    if (typeof g.onmessage === 'function') g.onmessage({ data });
  });
  return;
}

const EXT_ID = 'chessiom11332stockfishtestid00000';
const BG_URL = `chrome-extension://${EXT_ID}/background.js`;
const VALID_BG_SENDER = { id: EXT_ID, url: BG_URL };
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const KIWIPETE_FEN = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';
const SICILIAN_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';

const BG_CODE = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const OFFSCREEN_SF_CODE = fs.readFileSync(path.join(ROOT, 'offscreen.js'), 'utf8');
const OFFSCREEN_NEURAL_CODE = fs.readFileSync(path.join(ROOT, 'offscreen-neural.js'), 'utf8');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitFor(predicate, timeoutMs = 10000, label = 'condition') {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function tick() {
      try {
        const val = predicate();
        if (val) return resolve(val);
      } catch (e) {
        return reject(e);
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`));
      }
      setTimeout(tick, 10);
    }
    tick();
  });
}

class MockStockfishWorker {
  constructor(url, tracker) {
    this.url = url;
    this.onmessage = null;
    this.onerror = null;
    this.terminated = false;
    this._commands = [];
    this._searchTimer = null;
    this._currentSearch = null;
    this._tracker = tracker;
    tracker.workers.push(this);
  }

  postMessage(cmd) {
    if (this.terminated) return;
    this._commands.push(cmd);
    const trimmed = String(cmd).trim();
    if (trimmed === 'uci') {
      setTimeout(() => {
        if (!this.terminated && this.onmessage) this.onmessage({ data: 'uciok' });
      }, 2);
      return;
    }
    if (trimmed === 'isready') {
      setTimeout(() => {
        if (!this.terminated && this.onmessage) this.onmessage({ data: 'readyok' });
      }, 2);
      return;
    }
    if (trimmed.startsWith('position fen ')) {
      this._lastFen = trimmed.slice('position fen '.length);
      return;
    }
    if (trimmed.startsWith('go ')) {
      clearTimeout(this._searchTimer);
      const delayMs = this._lastFen && this._lastFen.includes('3PN3') ? 160 : 25;
      this._currentSearch = { fen: this._lastFen };
      setTimeout(() => {
        if (this.terminated || !this.onmessage || !this._currentSearch) return;
        this.onmessage({ data: 'info depth 14 seldepth 18 multipv 1 score cp 40 nodes 1000 time 10 pv e2e4 e7e5' });
      }, 8);
      this._searchTimer = setTimeout(() => {
        if (this.terminated || !this.onmessage || !this._currentSearch) return;
        this._currentSearch = null;
        this.onmessage({ data: 'bestmove e2e4 ponder e7e5' });
      }, delayMs);
      return;
    }
    if (trimmed === 'stop') {
      clearTimeout(this._searchTimer);
      this._currentSearch = null;
      setTimeout(() => {
        if (!this.terminated && this.onmessage) this.onmessage({ data: 'bestmove (none)' });
      }, 5);
    }
  }

  terminate() {
    this.terminated = true;
    clearTimeout(this._searchTimer);
    this._currentSearch = null;
  }
}

function createIsolatedOffscreenSfHost(opts = {}) {
  const sfTracker = { workers: [], emitted: [] };
  const listeners = [];
  const heldBootTimers = [];

  const mockChrome = opts.omitChrome ? undefined : {
    runtime: {
      id: opts.runtimeId !== undefined ? opts.runtimeId : EXT_ID,
      lastError: null,
      getURL: opts.getURL || ((p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`),
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: (msg, cb) => {
        sfTracker.emitted.push(JSON.parse(JSON.stringify(msg)));
        if (typeof cb === 'function') cb();
      },
    },
  };

  function customSetTimeout(fn, ms, ...args) {
    // Capture the 100ms auto-init timer if holdBootInit is true so pre-init auth tests are exact
    if (opts.holdBootInit && ms === 100 && sfTracker.workers.length === 0 && heldBootTimers.length === 0) {
      const entry = { fn: () => fn(...args), ms };
      heldBootTimers.push(entry);
      return 999999;
    }
    return setTimeout(fn, ms, ...args);
  }

  const ctxObj = {
    chrome: mockChrome,
    Worker: function (url) { return new MockStockfishWorker(url, sfTracker); },
    document: { getElementById: () => null },
    URL,
    Set,
    Map,
    Promise,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: customSetTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  ctxObj.window = ctxObj;
  ctxObj.self = ctxObj;
  ctxObj.globalThis = ctxObj;

  const ctx = vm.createContext(ctxObj);
  vm.runInContext(OFFSCREEN_SF_CODE, ctx, { filename: 'offscreen.js' });

  function dispatch(msg, sender) {
    const responses = [];
    let asyncKept = false;
    for (const fn of listeners) {
      const ret = fn(msg, sender, (r) => responses.push(r));
      if (ret === true) asyncKept = true;
    }
    return { asyncKept, responses, returnedFalse: !asyncKept };
  }

  function destroy() {
    for (const w of sfTracker.workers) {
      try { w.terminate(); } catch (_) {}
    }
  }

  return { ctx, sfTracker, dispatch, listeners, heldBootTimers, destroy };
}

function createCoexistenceMV3Host() {
  const sfTracker = { workers: [], emitted: [] };
  const neuralWorkers = [];
  const offscreenListeners = [];
  const bgListeners = [];
  const tabRemovedListeners = [];
  const tabMessages = new Map([[101, []], [202, []]]);
  const openTabs = new Map([[101, { id: 101, url: 'https://www.chess.com/play' }], [202, { id: 202, url: 'https://lichess.org/game' }]]);
  let offscreenAlive = false;
  let offscreenContext = null;

  function extUrl(rel) {
    return `chrome-extension://${EXT_ID}/${String(rel).replace(/^\/+/, '')}`;
  }

  function createOffscreenContext() {
    if (offscreenContext) return;
    offscreenAlive = true;

    const offChrome = {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getURL: (p) => extUrl(p),
        onMessage: { addListener: (fn) => offscreenListeners.push(fn) },
        sendMessage: (msg, cb) => {
          setImmediate(() => {
            const sender = { id: EXT_ID, url: extUrl('offscreen.html') };
            let done = false;
            const respond = (r) => {
              if (!done && typeof cb === 'function') { done = true; cb(r); }
            };
            for (const fn of bgListeners) {
              try { fn(msg, sender, respond); } catch (_) {}
            }
            if (!done && typeof cb === 'function') cb();
          });
        },
      },
    };

    class CoWorker {
      constructor(rawUrl) {
        const s = String(rawUrl);
        const parsed = new URL(s);
        if (parsed.pathname.includes('stockfish')) {
          return new MockStockfishWorker(s, sfTracker);
        }
        const absScript = path.resolve(ROOT, parsed.pathname.replace(/^\/+/, ''));
        const nw = new NodeWorker(__filename, { workerData: { scriptPath: absScript, workerUrl: s } });
        const wrap = {
          url: s,
          terminated: false,
          onmessage: null,
          onerror: null,
          postMessage: (m, tr) => {
            if (wrap.terminated) return;
            if (Array.isArray(tr) && tr.length) nw.postMessage(m, tr);
            else nw.postMessage(m);
          },
          terminate: () => {
            wrap.terminated = true;
            try { nw.terminate(); } catch (_) {}
          },
        };
        nw.on('message', (data) => { if (!wrap.terminated && wrap.onmessage) wrap.onmessage({ data }); });
        nw.on('error', (err) => { if (!wrap.terminated && wrap.onerror) wrap.onerror({ message: err.message }); });
        neuralWorkers.push(wrap);
        return wrap;
      }
    }

    const offFetch = async (url) => {
      const rel = new URL(String(url)).pathname.replace(/^\/+/, '');
      const abs = path.resolve(ROOT, rel);
      const buf = fs.readFileSync(abs);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      };
    };

    const win = {
      location: new URL(extUrl('offscreen.html')),
      crypto: webcrypto,
      performance,
      chrome: offChrome,
      Worker: CoWorker,
      fetch: offFetch,
      URL, Set, Map, Promise, DataView, ArrayBuffer,
      Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array,
      TextDecoder, TextEncoder,
      document: { getElementById: () => null },
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout, clearTimeout, setInterval, clearInterval,
    };
    win.window = win;
    win.self = win;
    win.globalThis = win;
    offscreenContext = vm.createContext(win);
    vm.runInContext(OFFSCREEN_SF_CODE, offscreenContext, { filename: 'offscreen.js' });
    vm.runInContext(OFFSCREEN_NEURAL_CODE, offscreenContext, { filename: 'offscreen-neural.js' });
  }

  const bgChrome = {
    runtime: {
      id: EXT_ID,
      lastError: null,
      getURL: (p) => extUrl(p),
      getContexts: async () => offscreenAlive ? [{ contextType: 'OFFSCREEN_DOCUMENT', documentUrl: extUrl('offscreen.html') }] : [],
      onMessage: { addListener: (fn) => bgListeners.push(fn) },
      sendMessage: (msg, cb) => {
        setImmediate(() => {
          const sender = { id: EXT_ID, url: extUrl('background.js') };
          let done = false;
          const respond = (r) => {
            if (!done && typeof cb === 'function') { done = true; cb(r); }
          };
          for (const fn of offscreenListeners) {
            try { fn(msg, sender, respond); } catch (_) {}
          }
          if (!done && typeof cb === 'function') cb();
        });
      },
    },
    offscreen: {
      createDocument: async () => { createOffscreenContext(); },
    },
    tabs: {
      onRemoved: { addListener: (fn) => tabRemovedListeners.push(fn) },
      query: (_q, cb) => { if (typeof cb === 'function') cb(Array.from(openTabs.values())); },
      sendMessage: (tabId, msg, cb) => {
        if (!openTabs.has(tabId)) {
          bgChrome.runtime.lastError = { message: `No tab ${tabId}` };
          if (typeof cb === 'function') cb();
          bgChrome.runtime.lastError = null;
          return;
        }
        tabMessages.get(tabId).push(JSON.parse(JSON.stringify(msg)));
        bgChrome.runtime.lastError = null;
        if (typeof cb === 'function') cb({ ok: true });
      },
    },
    action: { onClicked: { addListener: () => {} } },
    scripting: { executeScript: async () => {} },
  };

  const bgEnv = { chrome: bgChrome, URL, Set, Map, Promise, console: { log: () => {}, warn: () => {}, error: () => {} }, setTimeout, clearTimeout, setInterval, clearInterval };
  bgEnv.globalThis = bgEnv;
  bgEnv.self = bgEnv;
  vm.runInContext(BG_CODE, vm.createContext(bgEnv), { filename: 'background.js' });

  function sendFromTab(tabId, message) {
    return new Promise((resolve) => {
      const sender = { id: EXT_ID, tab: { id: tabId }, url: openTabs.get(tabId)?.url || 'https://www.chess.com/' };
      let settled = false;
      const sendResp = (r) => { if (!settled) { settled = true; resolve(r); } };
      let kept = false;
      for (const fn of bgListeners) {
        if (fn(message, sender, sendResp) === true) kept = true;
      }
      if (!kept && !settled) { settled = true; resolve(undefined); }
    });
  }

  function sendDirectOffscreen(message, sender) {
    const responses = [];
    let asyncKept = false;
    for (const fn of offscreenListeners) {
      if (fn(message, sender, (r) => responses.push(r)) === true) asyncKept = true;
    }
    return { asyncKept, responses };
  }

  function closeTab(tabId) {
    openTabs.delete(tabId);
    for (const fn of tabRemovedListeners) fn(tabId, {});
  }

  function waitTabMsg(tabId, pred, ms = 10000, label = 'msg') {
    return waitFor(() => (tabMessages.get(tabId) || []).find(pred), ms, label);
  }

  function destroy() {
    try { offscreenContext?.__chessio?.neuralController?.destroy(); } catch (_) {}
    neuralWorkers.forEach((w) => { try { w.terminate(); } catch (_) {} });
    sfTracker.workers.forEach((w) => { try { w.terminate(); } catch (_) {} });
    offscreenAlive = false;
  }

  return {
    sfTracker,
    neuralWorkers,
    tabMessages,
    offscreenContext: () => offscreenContext,
    sendFromTab,
    sendDirectOffscreen,
    closeTab,
    waitTabMsg,
    destroy,
  };
}

async function runAll() {
  let passed = 0;
  let failed = 0;
  let total = 0;

  async function check(id, name, fn) {
    total += 1;
    try {
      await fn();
      passed += 1;
      console.log(`  [PASS #${String(id).padStart(2, '0')}] ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`  [FAIL #${String(id).padStart(2, '0')}] ${name}\n    ${err.stack || err}`);
    }
  }

  console.log('=== Chessio 2.0 M11.3.3.2 — Stockfish Offscreen Sender Authentication Suite ===\n');

  // ---------------------------------------------------------------------------
  // Group 1: Sender validation + pre-boot state protection (Checks #1-#13)
  // ---------------------------------------------------------------------------
  const sfPre = createIsolatedOffscreenSfHost({ holdBootInit: true });
  try {
    // Unauthorized PING_ENGINE does not initialize Stockfish
    await check(1, 'Unauthorized PING_ENGINE (all invalid senders) rejected & does not initialize Stockfish', async () => {
      const invalidSenders = [
        // Direct content-script sender (with and without spoofed URL)
        { id: EXT_ID, url: 'https://www.chess.com/play', tab: { id: 101 } },
        { id: EXT_ID, url: BG_URL, tab: { id: 101 } },
        // Extension harness / offscreen / popup page senders
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/tests/neural-runtime/harness.html` },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html` },
        // Wrong extension ID
        { id: 'wrongextensionid000000000000000', url: BG_URL },
        // Wrong background URLs
        { id: EXT_ID, url: `${BG_URL}?spoof=1` },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.html` },
        { id: EXT_ID, url: 'https://evil.invalid/background.js' },
        { id: EXT_ID, url: '' },
        // Missing & malformed senders
        undefined,
        null,
        {},
        [],
        'background.js',
        123,
        { id: EXT_ID },
        { url: BG_URL },
        { id: EXT_ID, url: BG_URL, tab: null },
        { id: EXT_ID, url: BG_URL, frameId: 0 },
      ];

      for (const bad of invalidSenders) {
        const res = sfPre.dispatch({ type: 'PING_ENGINE', tabId: 101 }, bad);
        assert.strictEqual(res.returnedFalse, true);
        assert.strictEqual(res.responses.length, 0);
      }

      assert.strictEqual(sfPre.sfTracker.workers.length, 0, 'Unauthorized PING_ENGINE spawned Stockfish worker');
      assert.strictEqual(sfPre.sfTracker.emitted.length, 0, 'Unauthorized PING_ENGINE emitted messages');
    });

    await check(2, 'Unauthorized ANALYZE_FEN rejected & does not spawn worker or enqueue search', async () => {
      for (const bad of [
        { id: EXT_ID, url: 'https://lichess.org/game', tab: { id: 101 } },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/tests/neural-runtime/harness.html` },
        { id: 'otherext0000', url: BG_URL },
        {},
        undefined,
      ]) {
        const res = sfPre.dispatch({ type: 'ANALYZE_FEN', fen: START_FEN, tabId: 101, requestId: 1 }, bad);
        assert.strictEqual(res.returnedFalse, true);
        assert.strictEqual(res.responses.length, 0);
      }
      assert.strictEqual(sfPre.sfTracker.workers.length, 0);
      const qLen = vm.runInContext('searchQueue.length', sfPre.ctx);
      assert.strictEqual(qLen, 0);
    });

    await check(3, 'Fail-closed when runtime metadata missing or malformed', async () => {
      const noUrlHost = createIsolatedOffscreenSfHost({ getURL: () => 'https://not-extension.invalid/background.js' });
      try {
        const r = noUrlHost.dispatch({ type: 'PING_ENGINE', tabId: 1 }, VALID_BG_SENDER);
        assert.strictEqual(r.returnedFalse, true);
        assert.strictEqual(r.responses.length, 0);
      } finally {
        noUrlHost.destroy();
      }
    });

    // Now trigger valid authenticated background PING_ENGINE and verify Stockfish initializes & works
    await check(4, 'Realistic verified background service-worker sender accepted & initializes Stockfish', async () => {
      const r = sfPre.dispatch({ type: 'PING_ENGINE', tabId: 101 }, VALID_BG_SENDER);
      assert.strictEqual(r.asyncKept, true);
      assert.strictEqual(r.responses.length, 1);
      assert.strictEqual(sfPre.sfTracker.workers.length, 1);
      await waitFor(() => vm.runInContext('isEngineReady === true', sfPre.ctx), 3000, 'Stockfish readyok');
    });

    await check(5, 'Unauthorized STOP_ENGINE, RESTART_ENGINE, TAB_CLOSED rejected during active + queued searches', async () => {
      // Tab 101 starts active Kiwipete search (160ms), Tab 202 queues Sicilian
      sfPre.dispatch({ type: 'ANALYZE_FEN', fen: KIWIPETE_FEN, depth: 16, tabId: 101, requestId: 501 }, VALID_BG_SENDER);
      sfPre.dispatch({ type: 'ANALYZE_FEN', fen: SICILIAN_FEN, depth: 14, tabId: 202, requestId: 502 }, VALID_BG_SENDER);

      assert.strictEqual(vm.runInContext('isSearching && activeSearch && activeSearch.tabId === 101', sfPre.ctx), true);
      assert.strictEqual(vm.runInContext('searchQueue.some(i => i.tabId === 202)', sfPre.ctx), true);

      const badStop = sfPre.dispatch({ type: 'STOP_ENGINE', tabId: null, requestId: 999 }, { id: EXT_ID, url: 'https://www.chess.com/', tab: { id: 999 } });
      const badRst = sfPre.dispatch({ type: 'RESTART_ENGINE', tabId: 101 }, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/harness.html` });
      const badClose = sfPre.dispatch({ type: 'TAB_CLOSED', tabId: 202 }, {});

      assert.strictEqual(badStop.returnedFalse, true);
      assert.strictEqual(badStop.responses.length, 0);
      assert.strictEqual(badRst.returnedFalse, true);
      assert.strictEqual(badRst.responses.length, 0);
      assert.strictEqual(badClose.returnedFalse, true);
      assert.strictEqual(badClose.responses.length, 0);

      // Verify state intact: 1 worker only, Tab 101 still active, Tab 202 still queued, no 'stop' sent
      assert.strictEqual(sfPre.sfTracker.workers.length, 1);
      assert.strictEqual(sfPre.sfTracker.workers[0].terminated, false);
      assert.strictEqual(sfPre.sfTracker.workers[0]._commands.includes('stop'), false);
      assert.strictEqual(vm.runInContext('searchQueue.some(i => i.tabId === 202)', sfPre.ctx), true);

      // Both legitimate searches complete cleanly
      await waitFor(
        () => sfPre.sfTracker.emitted.some((m) => m.type === 'ENGINE_RESULT' && m.tabId === 101 && m.data.requestId === 501) &&
              sfPre.sfTracker.emitted.some((m) => m.type === 'ENGINE_RESULT' && m.tabId === 202 && m.data.requestId === 502),
        5000,
        'both Stockfish searches finishing'
      );
    });

    await check(6, 'Trusted background STOP_ENGINE, RESTART_ENGINE, TAB_CLOSED work normally', async () => {
      // Valid STOP_ENGINE on active search
      sfPre.dispatch({ type: 'ANALYZE_FEN', fen: KIWIPETE_FEN, depth: 18, tabId: 101, requestId: 601 }, VALID_BG_SENDER);
      assert.strictEqual(vm.runInContext('isSearching', sfPre.ctx), true);
      const stopRes = sfPre.dispatch({ type: 'STOP_ENGINE', tabId: 101, requestId: 601 }, VALID_BG_SENDER);
      assert.strictEqual(stopRes.asyncKept, true);
      assert.strictEqual(stopRes.responses[0].status, 'stopped');
      assert.strictEqual(sfPre.sfTracker.workers[0]._commands.includes('stop'), true);
      await waitFor(() => vm.runInContext('!isSearching', sfPre.ctx), 2000, 'stop settle');

      // Valid TAB_CLOSED removes queued tab and returns false
      sfPre.dispatch({ type: 'ANALYZE_FEN', fen: KIWIPETE_FEN, depth: 18, tabId: 101, requestId: 602 }, VALID_BG_SENDER);
      sfPre.dispatch({ type: 'ANALYZE_FEN', fen: SICILIAN_FEN, depth: 14, tabId: 202, requestId: 603 }, VALID_BG_SENDER);
      const closeRes = sfPre.dispatch({ type: 'TAB_CLOSED', tabId: 202 }, VALID_BG_SENDER);
      assert.strictEqual(closeRes.returnedFalse, true);
      assert.strictEqual(vm.runInContext('searchQueue.some(i => i.tabId === 202)', sfPre.ctx), false);
      await waitFor(() => sfPre.sfTracker.emitted.some((m) => m.type === 'ENGINE_RESULT' && m.data.requestId === 602), 3000, '602 finish');

      // Valid RESTART_ENGINE spawns replacement Stockfish worker cleanly
      const prevLen = sfPre.sfTracker.workers.length;
      const rstRes = sfPre.dispatch({ type: 'RESTART_ENGINE', tabId: 101 }, VALID_BG_SENDER);
      assert.strictEqual(rstRes.asyncKept, true);
      assert.strictEqual(rstRes.responses[0].status, 'restarting');
      assert.strictEqual(sfPre.sfTracker.workers.length, prevLen + 1);
      await waitFor(() => vm.runInContext('isEngineReady === true', sfPre.ctx), 3000, 'restarted ready');
    });
  } finally {
    sfPre.destroy();
  }

  // ---------------------------------------------------------------------------
  // Group 2: Coexistence & Independence with Background + Real Neural Worker (#7-#10)
  // ---------------------------------------------------------------------------
  const co = createCoexistenceMV3Host();
  try {
    await waitFor(() => co.sfTracker.workers.length >= 1, 5000, 'coexistence stockfish boot');
    await sleep(50);

    await check(7, 'Independence: Neural continues while invalid Stockfish requests are rejected', async () => {
      await co.sendFromTab(101, { type: 'PING_NEURAL', requestId: 'co-ping-101' });
      await co.waitTabMsg(101, (m) => m.type === 'NEURAL_READY' && m.requestId === 'co-ping-101', 15000, 'co neural ready');

      await co.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'co-neural-keep',
        fen: KIWIPETE_FEN,
        searchDepth: 2,
        quiescenceDepth: 2,
        nodeLimit: 60000,
      });

      // Fire direct invalid Stockfish commands into shared offscreen listeners
      const directBadSf = [
        { type: 'PING_ENGINE', tabId: 101 },
        { type: 'ANALYZE_FEN', fen: START_FEN, tabId: 202 },
        { type: 'STOP_ENGINE', tabId: null },
        { type: 'RESTART_ENGINE' },
        { type: 'TAB_CLOSED', tabId: 101 },
      ];
      for (const msg of directBadSf) {
        const res = co.sendDirectOffscreen(msg, { id: EXT_ID, url: 'https://www.chess.com/play', tab: { id: 999 } });
        assert.strictEqual(res.asyncKept, false);
        assert.strictEqual(res.responses.length, 0);
      }

      const nRes = await co.waitTabMsg(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'co-neural-keep', 15000);
      assert.strictEqual(nRes.data.aborted, false);
      assert.ok(nRes.data.bestMove);
    });

    await check(8, 'Independence: valid Stockfish analysis succeeds after rejected requests', async () => {
      await co.sendFromTab(202, { type: 'ANALYZE_FEN', fen: START_FEN, depth: 14, requestId: 801 });
      const sfRes = await co.waitTabMsg(202, (m) => m.type === 'ENGINE_RESULT' && m.data.requestId === 801, 5000);
      assert.strictEqual(sfRes.data.bestMove, 'e2e4');
    });

    await check(9, 'Independence: trusted STOP_ENGINE & RESTART_ENGINE never cancel/restart Neural Worker', async () => {
      const spawnsBefore = co.neuralWorkers.length;
      await co.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'co-neural-iso',
        fen: KIWIPETE_FEN,
        searchDepth: 2,
        quiescenceDepth: 2,
        nodeLimit: 50000,
      });
      await co.sendFromTab(202, { type: 'STOP_ENGINE', requestId: 901 });
      await co.sendFromTab(202, { type: 'RESTART_ENGINE' });

      const nRes = await co.waitTabMsg(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'co-neural-iso', 15000);
      assert.strictEqual(nRes.data.aborted, false);
      assert.strictEqual(co.neuralWorkers.length, spawnsBefore);
    });

    await check(10, 'Coexistence: trusted TAB_CLOSED cleans up BOTH Stockfish and Neural independently', async () => {
      await waitFor(() => vm.runInContext('isEngineReady === true', co.offscreenContext()), 3000, 'sf ready after restart');

      await co.sendFromTab(101, { type: 'ANALYZE_FEN', fen: KIWIPETE_FEN, depth: 18, requestId: 1001 });
      await co.sendFromTab(202, { type: 'ANALYZE_FEN', fen: START_FEN, depth: 14, requestId: 1002 });
      await co.sendFromTab(101, { type: 'ANALYZE_NEURAL', fen: KIWIPETE_FEN, searchDepth: 3, quiescenceDepth: 2, nodeLimit: 60000, requestId: 'n-close-101' });
      await co.sendFromTab(202, { type: 'ANALYZE_NEURAL', fen: START_FEN, searchDepth: 1, quiescenceDepth: 2, requestId: 'n-keep-202' });

      await waitFor(() => {
        const sfActive = vm.runInContext('activeSearch?.tabId === 101 && searchQueue.some(i => i.tabId === 202)', co.offscreenContext());
        const nSt = co.offscreenContext().__chessio.neuralController.getStatus();
        return sfActive && nSt.activeRequest?.tabId === 101 && nSt.queuedTabs.some((q) => q.tabId === 202);
      }, 3000, 'both engines busy on 101 and queued on 202');

      co.closeTab(101);

      const [sf202, n202] = await Promise.all([
        co.waitTabMsg(202, (m) => m.type === 'ENGINE_RESULT' && m.data.requestId === 1002, 5000, 'sf survivor 202'),
        co.waitTabMsg(202, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'n-keep-202', 15000, 'neural survivor 202'),
      ]);
      assert.strictEqual(sf202.data.bestMove, 'e2e4');
      assert.strictEqual(n202.data.aborted, false);
      assert.ok(n202.data.bestMove);
    });
  } finally {
    co.destroy();
  }

  console.log(`\nSummary: ${passed}/${total} checks passed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

runAll().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
