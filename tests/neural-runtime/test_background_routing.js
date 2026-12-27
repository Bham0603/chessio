// =============================================================================
// tests/neural-runtime/test_background_routing.js — M11.3.3 Verification Suite
// =============================================================================
// Exercises production `background.js` paired with production `offscreen.js`
// (coexisting Stockfish controller) and production `offscreen-neural.js` +
// real Dedicated Web Worker (`worker_threads`) + approved `CHNN v1` binary.
//
// Covers all 20 required tests (Section 11), multi-tab scenarios A-E (Section 8),
// and Stockfish/Neural independence invariants (Section 10).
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
// Real Node worker_threads host for unmodified `engine/neural/neural-worker.js`
// -----------------------------------------------------------------------------
if (!isMainThread) {
  const { scriptPath, workerUrl } = workerData;
  const g = globalThis;
  g.self = g;
  if (typeof g.window === 'undefined') g.window = undefined;
  if (!g.performance) {
    Object.defineProperty(g, 'performance', { value: performance, configurable: true });
  }
  if (!g.location) {
    Object.defineProperty(g, 'location', { value: new URL(workerUrl), configurable: true });
  }
  if (!g.crypto) {
    Object.defineProperty(g, 'crypto', { value: webcrypto, configurable: true });
  }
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
    if (typeof g.onmessage === 'function') {
      g.onmessage({ data });
    }
  });
  return;
}

const APPROVED_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';
const EXT_ID = 'chessiom1133testextensionid000000';
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SICILIAN_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
const KIWIPETE_FEN = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';
const BLACK_DOWN_QUEEN_FEN = '4k3/8/8/8/8/8/3Q4/4K3 b - - 0 1';

const BG_CODE = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const OFFSCREEN_SF_CODE = fs.readFileSync(path.join(ROOT, 'offscreen.js'), 'utf8');
const OFFSCREEN_NEURAL_CODE = fs.readFileSync(path.join(ROOT, 'offscreen-neural.js'), 'utf8');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

// -----------------------------------------------------------------------------
// Mock Stockfish Worker for testing real offscreen.js coexistence
// -----------------------------------------------------------------------------
class MockStockfishWorker {
  constructor(url, registry) {
    this.url = url;
    this.onmessage = null;
    this.onerror = null;
    this.terminated = false;
    this._searchTimer = null;
    this._currentSearch = null;
    this._commands = [];
    this._registry = registry;
    registry.stockfishWorkers.push(this);
  }

  postMessage(cmd) {
    if (this.terminated) return;
    this._commands.push(cmd);
    const trimmed = String(cmd).trim();

    if (trimmed === 'uci') {
      setTimeout(() => {
        if (this.terminated) return;
        if (this._registry.stockfishFailInit && this.onerror) {
          this.onerror({ message: 'Simulated Stockfish WASM failure' });
        } else if (this.onmessage) {
          this.onmessage({ data: 'uciok' });
        }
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
        this.onmessage({
          data: 'info depth 14 seldepth 18 multipv 1 score cp 42 nodes 1200 time 12 pv e2e4 e7e5',
        });
      }, Math.min(10, Math.floor(delayMs / 2)));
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
        if (!this.terminated && this.onmessage) {
          this.onmessage({ data: 'bestmove (none)' });
        }
      }, 5);
    }
  }

  terminate() {
    this.terminated = true;
    clearTimeout(this._searchTimer);
    this._currentSearch = null;
  }
}

// -----------------------------------------------------------------------------
// MV3 Chrome Extension Harness (isolated Background SW + shared Offscreen page)
// -----------------------------------------------------------------------------
function createMV3Harness(opts = {}) {
  const registry = {
    createDocumentCalls: [],
    getContextsCalls: 0,
    offscreenDestroyed: false,
    offscreenAlive: false,
    failCreateError: opts.failCreateError || null,
    failRuntimeSend: Boolean(opts.failRuntimeSend),
    missingModelOverride: Boolean(opts.missingModelOverride),
    stockfishFailInit: Boolean(opts.stockfishFailInit),
    stockfishWorkers: [],
    neuralWorkers: [],
    modelFetches: [],
    backgroundToOffscreenMsgs: [],
    tabMessages: new Map(),
    allDeliveredTabMsgs: [],
    tabs: new Map(),
    bgListeners: [],
    offscreenListeners: [],
    tabRemovedListeners: [],
    actionListeners: [],
    bgContext: null,
    offscreenContext: null,
    lastSendErrorForBg: null,
  };

  for (const [tabId, url] of Object.entries(opts.initialTabs || { 101: 'https://www.chess.com/play', 202: 'https://lichess.org/game' })) {
    registry.tabs.set(Number(tabId), { id: Number(tabId), url });
    registry.tabMessages.set(Number(tabId), []);
  }

  function makeUrlFromExt(rel) {
    return `chrome-extension://${EXT_ID}/${String(rel).replace(/^\/+/, '')}`;
  }

  function createOffscreenDocumentContext() {
    if (registry.offscreenContext) return;
    registry.offscreenAlive = true;

    const offscreenChrome = {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getURL: (p) => makeUrlFromExt(p),
        onMessage: {
          addListener: (fn) => registry.offscreenListeners.push(fn),
        },
        sendMessage: (msg, cb) => {
          // Offscreen -> Background service worker
          setImmediate(() => {
            const sender = { id: EXT_ID, url: makeUrlFromExt('offscreen.html') };
            let responded = false;
            const sendResp = (resp) => {
              if (responded) return;
              responded = true;
              if (typeof cb === 'function') cb(resp);
            };
            for (const fn of registry.bgListeners) {
              try { fn(msg, sender, sendResp); } catch (_) {}
            }
            if (!responded && typeof cb === 'function') cb();
          });
        },
      },
    };

    class HarnessWorker {
      constructor(rawUrl) {
        const urlStr = String(rawUrl);
        if (urlStr.includes('stockfish')) {
          return new MockStockfishWorker(urlStr, registry);
        }
        const parsed = new URL(urlStr);
        const relPath = parsed.pathname.replace(/^\/+/, '');
        const absScript = path.resolve(ROOT, relPath);
        const nw = new NodeWorker(__filename, {
          workerData: { scriptPath: absScript, workerUrl: urlStr },
        });
        const wrapper = {
          url: urlStr,
          terminated: false,
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage: (msg, transferList) => {
            if (wrapper.terminated) return;
            if (Array.isArray(transferList) && transferList.length > 0) {
              nw.postMessage(msg, transferList);
            } else {
              nw.postMessage(msg);
            }
          },
          terminate: () => {
            wrapper.terminated = true;
            try { nw.terminate(); } catch (_) {}
          },
        };
        nw.on('message', (data) => {
          if (!wrapper.terminated && typeof wrapper.onmessage === 'function') {
            wrapper.onmessage({ data });
          }
        });
        nw.on('error', (err) => {
          if (!wrapper.terminated && typeof wrapper.onerror === 'function') {
            wrapper.onerror({ message: err.message });
          }
        });
        registry.neuralWorkers.push(wrapper);
        return wrapper;
      }
    }

    const mockFetch = async (url) => {
      registry.modelFetches.push(String(url));
      if (registry.missingModelOverride && String(url).endsWith('.bin')) {
        return { ok: false, status: 404, statusText: 'Not Found' };
      }
      const parsed = new URL(String(url));
      const rel = parsed.pathname.replace(/^\/+/, '');
      const abs = path.resolve(ROOT, rel);
      if (!fs.existsSync(abs)) {
        return { ok: false, status: 404, statusText: 'Not Found' };
      }
      const buf = fs.readFileSync(abs);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      };
    };

    const offscreenWindow = {
      location: new URL(makeUrlFromExt('offscreen.html')),
      crypto: webcrypto,
      performance,
      chrome: offscreenChrome,
      Worker: HarnessWorker,
      fetch: mockFetch,
      URL,
      Set,
      Map,
      Promise,
      DataView,
      ArrayBuffer,
      Uint8Array,
      Uint16Array,
      Uint32Array,
      Int8Array,
      Int16Array,
      Int32Array,
      Float32Array,
      TextDecoder,
      TextEncoder,
      document: {
        getElementById: () => null,
      },
      console: opts.quiet ? { log: () => {}, warn: () => {}, error: () => {} } : console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    offscreenWindow.window = offscreenWindow;
    offscreenWindow.self = offscreenWindow;
    offscreenWindow.globalThis = offscreenWindow;

    registry.offscreenContext = vm.createContext(offscreenWindow);
    vm.runInContext(OFFSCREEN_SF_CODE, registry.offscreenContext, { filename: 'offscreen.js' });
    vm.runInContext(OFFSCREEN_NEURAL_CODE, registry.offscreenContext, { filename: 'offscreen-neural.js' });
  }

  function createBackgroundContext() {
    const bgChrome = {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getURL: (p) => makeUrlFromExt(p),
        getContexts: async ({ contextTypes }) => {
          registry.getContextsCalls += 1;
          if (Array.isArray(contextTypes) && contextTypes.includes('OFFSCREEN_DOCUMENT') && registry.offscreenAlive) {
            return [{ contextType: 'OFFSCREEN_DOCUMENT', documentUrl: makeUrlFromExt('offscreen.html') }];
          }
          return [];
        },
        onMessage: {
          addListener: (fn) => registry.bgListeners.push(fn),
        },
        sendMessage: (msg, cb) => {
          registry.backgroundToOffscreenMsgs.push(JSON.parse(JSON.stringify(msg)));
          setImmediate(() => {
            if (!registry.offscreenAlive || registry.failRuntimeSend) {
              bgChrome.runtime.lastError = { message: 'Could not establish connection. Receiving end does not exist.' };
              if (typeof cb === 'function') cb();
              bgChrome.runtime.lastError = null;
              return;
            }
            const sender = { id: EXT_ID, url: makeUrlFromExt('background.js') };
            let responded = false;
            const sendResp = (resp) => {
              if (responded) return;
              responded = true;
              bgChrome.runtime.lastError = null;
              if (typeof cb === 'function') cb(resp);
            };
            for (const fn of registry.offscreenListeners) {
              try { fn(msg, sender, sendResp); } catch (_) {}
            }
            if (!responded) {
              bgChrome.runtime.lastError = null;
              if (typeof cb === 'function') cb();
            }
          });
        },
      },
      offscreen: {
        createDocument: async (spec) => {
          registry.createDocumentCalls.push(spec);
          if (registry.failCreateError) {
            throw new Error(registry.failCreateError);
          }
          if (registry.offscreenAlive) {
            throw new Error('Only a single offscreen document may be created.');
          }
          createOffscreenDocumentContext();
        },
      },
      tabs: {
        onRemoved: {
          addListener: (fn) => registry.tabRemovedListeners.push(fn),
        },
        query: (queryInfo, cb) => {
          const matches = Array.from(registry.tabs.values()).filter((t) =>
            String(t.url).includes('chess.com') || String(t.url).includes('lichess.org')
          );
          if (typeof cb === 'function') cb(matches);
        },
        sendMessage: (tabId, msg, cb) => {
          if (!registry.tabs.has(tabId)) {
            bgChrome.runtime.lastError = { message: `No tab with id: ${tabId}` };
            if (typeof cb === 'function') cb();
            bgChrome.runtime.lastError = null;
            return;
          }
          const clone = JSON.parse(JSON.stringify(msg));
          if (!registry.tabMessages.has(tabId)) registry.tabMessages.set(tabId, []);
          registry.tabMessages.get(tabId).push(clone);
          registry.allDeliveredTabMsgs.push({ deliveredTabId: tabId, msg: clone });
          bgChrome.runtime.lastError = null;
          if (typeof cb === 'function') cb({ received: true });
        },
      },
      action: {
        onClicked: {
          addListener: (fn) => registry.actionListeners.push(fn),
        },
      },
      scripting: {
        executeScript: async () => {},
      },
    };

    const bgEnv = {
      chrome: bgChrome,
      URL,
      Set,
      Map,
      Promise,
      console: opts.quiet ? { log: () => {}, warn: () => {}, error: () => {} } : console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    bgEnv.globalThis = bgEnv;
    bgEnv.self = bgEnv;

    registry.bgContext = vm.createContext(bgEnv);
    vm.runInContext(BG_CODE, registry.bgContext, { filename: 'background.js' });
  }

  createBackgroundContext();

  function sendFromTab(tabId, message, senderOverride = null) {
    return new Promise((resolve) => {
      const sender = senderOverride || {
        id: EXT_ID,
        tab: { id: tabId },
        url: registry.tabs.get(tabId)?.url || 'https://www.chess.com/play',
      };
      let settled = false;
      const sendResp = (resp) => {
        if (settled) return;
        settled = true;
        resolve(resp);
      };
      let keptAsync = false;
      for (const fn of registry.bgListeners) {
        const ret = fn(message, sender, sendResp);
        if (ret === true) keptAsync = true;
      }
      if (!keptAsync && !settled) {
        settled = true;
        resolve(undefined);
      }
    });
  }

  function sendRawToBackground(message, sender = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const sendResp = (resp) => {
        if (settled) return;
        settled = true;
        resolve({ handled: true, response: resp });
      };
      let keptAsync = false;
      for (const fn of registry.bgListeners) {
        const ret = fn(message, sender, sendResp);
        if (ret === true) keptAsync = true;
      }
      if (!keptAsync && !settled) {
        settled = true;
        resolve({ handled: false, response: undefined });
      }
    });
  }

  function injectFromOffscreen(message, senderOverride = null) {
    const sender = senderOverride || { id: EXT_ID, url: makeUrlFromExt('offscreen.html') };
    for (const fn of registry.bgListeners) {
      fn(message, sender, () => {});
    }
  }

  function openTab(tabId, url = 'https://www.chess.com/game') {
    registry.tabs.set(tabId, { id: tabId, url });
    if (!registry.tabMessages.has(tabId)) registry.tabMessages.set(tabId, []);
  }

  function closeTab(tabId) {
    registry.tabs.delete(tabId);
    for (const fn of registry.tabRemovedListeners) {
      fn(tabId, { windowId: 1, isWindowClosing: false });
    }
  }

  function getTabMessages(tabId, type = null) {
    const list = registry.tabMessages.get(tabId) || [];
    return type ? list.filter((m) => m.type === type) : list;
  }

  function waitForTabMessage(tabId, predicate, timeoutMs = 10000, label = 'tab message') {
    return waitFor(() => getTabMessages(tabId).find(predicate), timeoutMs, label);
  }

  function getNeuralControllerStatus() {
    if (!registry.offscreenContext || !registry.offscreenContext.__chessio?.neuralController) return null;
    return registry.offscreenContext.__chessio.neuralController.getStatus();
  }

  async function waitForStockfishReady() {
    await waitFor(
      () => registry.offscreenAlive && registry.stockfishWorkers.length >= 1,
      5000,
      'stockfish worker'
    );
  }

  function sendDirectToOffscreen(message, sender) {
    let handledAsync = false;
    const responses = [];
    for (const fn of registry.offscreenListeners) {
      const ret = fn(message, sender, (resp) => responses.push(resp));
      if (ret === true) handledAsync = true;
    }
    return { handledAsync, responses };
  }

  function simulateServiceWorkerRestart() {
    registry.bgListeners.length = 0;
    registry.tabRemovedListeners.length = 0;
    registry.actionListeners.length = 0;
    registry.backgroundToOffscreenMsgs.length = 0;
    createBackgroundContext();
  }

  function destroy() {
    try {
      if (registry.offscreenContext?.__chessio?.neuralController) {
        registry.offscreenContext.__chessio.neuralController.destroy();
      }
    } catch (_) {}
    for (const w of registry.neuralWorkers) {
      try { w.terminate(); } catch (_) {}
    }
    for (const w of registry.stockfishWorkers) {
      try { w.terminate(); } catch (_) {}
    }
    registry.offscreenAlive = false;
  }

  return {
    registry,
    sendFromTab,
    sendRawToBackground,
    sendDirectToOffscreen,
    injectFromOffscreen,
    openTab,
    closeTab,
    getTabMessages,
    waitForTabMessage,
    getNeuralControllerStatus,
    waitForStockfishReady,
    simulateServiceWorkerRestart,
    destroy,
  };
}

// -----------------------------------------------------------------------------
// Individual Tests (20 Required + Scenarios A-E + Independence Matrix)
// -----------------------------------------------------------------------------
async function runAllTests() {
  const results = [];
  let passed = 0;
  let failed = 0;

  async function runCase(num, name, fn) {
    try {
      await fn();
      passed += 1;
      results.push({ num, name, status: 'PASS' });
      console.log(`  [PASS #${String(num).padStart(2, '0')}] ${name}`);
    } catch (err) {
      failed += 1;
      results.push({ num, name, status: 'FAIL', error: err.stack || String(err) });
      console.error(`  [FAIL #${String(num).padStart(2, '0')}] ${name}\n    ${err.stack || err}`);
    }
  }

  console.log('=== Chessio 2.0 M11.3.3 — Background Routing & Multi-Tab Neural Suite ===\n');

  // Shared live harness for tests 1-14, 15, 19, 20
  let h = createMV3Harness({ quiet: true });
  try {
    await h.waitForStockfishReady();
    // Wait briefly so initial Stockfish handshake finishes before Neural tests start
    await sleep(50);

    // #1 Neural PING routing (lazy init + single offscreen document reuse + NEURAL_READY envelope)
    await runCase(1, 'Neural PING routing', async () => {
      assert.strictEqual(h.registry.neuralWorkers.length, 0, 'Neural Worker must remain lazy before PING_NEURAL');
      const docCountBefore = h.registry.createDocumentCalls.length;
      const ack = await h.sendFromTab(101, { type: 'PING_NEURAL', requestId: 'ping-1' });
      assert.strictEqual(ack.status, 'neural_ping_forwarded');
      assert.strictEqual(ack.tabId, 101);
      assert.strictEqual(ack.requestId, 'ping-1');
      assert.strictEqual(ack.source, 'chessio-neural');

      const readyMsg = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_READY' && m.requestId === 'ping-1',
        15000,
        'NEURAL_READY for ping-1'
      );
      assert.strictEqual(readyMsg.tabId, 101);
      assert.strictEqual(readyMsg.source, 'chessio-neural');
      assert.strictEqual(readyMsg.data.modelHash, APPROVED_HASH);
      assert.strictEqual(readyMsg.data.ready, true);
      assert.strictEqual(h.registry.createDocumentCalls.length, docCountBefore, 'Must reuse single offscreen document');
      assert.strictEqual(h.getTabMessages(202, 'NEURAL_READY').length, 0, 'Tab 202 must not receive Tab 101 NEURAL_READY');
    });

    // #2 Neural INIT routing (warm INIT_NEURAL + force boolean forwarded)
    await runCase(2, 'Neural INIT routing', async () => {
      const ack = await h.sendFromTab(202, { type: 'INIT_NEURAL', requestId: 'init-202', force: false });
      assert.strictEqual(ack.status, 'neural_initializing');
      assert.strictEqual(ack.tabId, 202);
      assert.strictEqual(ack.requestId, 'init-202');

      const ready = await h.waitForTabMessage(
        202,
        (m) => m.type === 'NEURAL_READY' && m.requestId === 'init-202',
        5000,
        'NEURAL_READY for init-202'
      );
      assert.strictEqual(ready.tabId, 202);
      assert.strictEqual(ready.source, 'chessio-neural');
      assert.strictEqual(ready.data.cachedReady, true);
      assert.strictEqual(h.registry.neuralWorkers.length, 1, 'Warm init must keep 1 Neural Worker');
    });

    // #3 Neural ANALYZE routing + exact response contract + STM centipawn preservation
    await runCase(3, 'Neural ANALYZE routing & STM score preservation', async () => {
      const ack = await h.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'an-stm-check',
        fen: BLACK_DOWN_QUEEN_FEN,
        searchDepth: 1,
        quiescenceDepth: 2,
        multiPV: 3,
      });
      assert.strictEqual(ack.status, 'neural_analysis_started');
      const res = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'an-stm-check',
        10000,
        'NEURAL_RESULT an-stm-check'
      );
      assert.strictEqual(res.type, 'NEURAL_RESULT');
      assert.strictEqual(res.tabId, 101);
      assert.strictEqual(res.requestId, 'an-stm-check');
      assert.strictEqual(res.source, 'chessio-neural');

      const d = res.data;
      for (const field of [
        'modelVersion', 'modelHash', 'fen', 'bestMove', 'rankedMoves',
        'evaluationCp', 'wdl', 'winProbability', 'principalVariation',
        'nodes', 'elapsedMs', 'searchDepth', 'quiescenceDepth',
        'terminal', 'terminalReason', 'aborted', 'queueWaitMs',
      ]) {
        assert.ok(field in d, `Missing required field data.${field}`);
      }
      assert.strictEqual(d.modelHash, APPROVED_HASH);
      assert.ok(d.evaluationCp < -400, `Expected negative STM-positive evaluationCp, got ${d.evaluationCp}`);
      assert.strictEqual(d.aborted, false);
      assert.strictEqual(d.terminal, false);
    });

    // #4 Neural STOP routing (both explicit targetRequestId and tab-scoped stop)
    await runCase(4, 'Neural STOP routing', async () => {
      const startAck = await h.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'stop-me-4',
        fen: KIWIPETE_FEN,
        searchDepth: 2,
        quiescenceDepth: 2,
        nodeLimit: 80000,
      });
      assert.strictEqual(startAck.status, 'neural_analysis_started');
      const stopAck = await h.sendFromTab(101, {
        type: 'STOP_NEURAL',
        requestId: 'stop-cmd-4',
        targetRequestId: 'stop-me-4',
      });
      assert.strictEqual(stopAck.status, 'neural_stopped');

      const abortedMsg = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'stop-me-4',
        5000,
        'aborted NEURAL_RESULT'
      );
      assert.strictEqual(abortedMsg.data.aborted, true);
      assert.strictEqual(abortedMsg.tabId, 101);
    });

    // #5 Neural RESTART routing
    await runCase(5, 'Neural RESTART routing', async () => {
      const beforeSpawns = h.registry.neuralWorkers.length;
      const ack = await h.sendFromTab(101, { type: 'RESTART_NEURAL', requestId: 'rst-5', hard: true });
      assert.strictEqual(ack.status, 'neural_restarting');

      const readyMsg = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_READY' && m.requestId === 'rst-5',
        15000,
        'NEURAL_READY after restart'
      );
      assert.strictEqual(readyMsg.data.ready, true);
      assert.strictEqual(h.registry.neuralWorkers.length, beforeSpawns + 1);

      const postAck = await h.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'post-rst-5',
        fen: START_FEN,
      });
      assert.strictEqual(postAck.status, 'neural_analysis_started');
      const postRes = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'post-rst-5',
        5000,
        'post-restart analysis'
      );
      assert.ok(postRes.data.bestMove && !postRes.data.aborted);
    });

    // #6 Correct originating tab identity (matching payload tabId passes; omitted payload tabId resolves from sender.tab.id)
    await runCase(6, 'Correct originating tab identity', async () => {
      const ackMatch = await h.sendFromTab(202, {
        type: 'ANALYZE_NEURAL',
        tabId: 202,
        requestId: 'id-match-202',
        fen: START_FEN,
      });
      assert.strictEqual(ackMatch.status, 'neural_analysis_started');
      assert.strictEqual(ackMatch.tabId, 202);
      const resMatch = await h.waitForTabMessage(
        202,
        (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'id-match-202',
        5000,
        'matching tabId result'
      );
      assert.strictEqual(resMatch.tabId, 202);
    });

    // #7 Spoofed tabId rejection + internal URL leak protection + untrusted origin rejection
    await runCase(7, 'Spoofed tabId rejection & internal URL secrecy', async () => {
      const offCountBefore = h.registry.backgroundToOffscreenMsgs.length;
      const tab202Before = h.getTabMessages(202).length;

      // Tab 101 tries to impersonate Tab 202
      const spoofAck = await h.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        tabId: 202,
        requestId: 'spoof-attempt-7',
        fen: START_FEN,
      });
      assert.strictEqual(spoofAck.status, 'rejected');
      assert.strictEqual(spoofAck.code, 'SPOOFED_TAB_ID');
      assert.strictEqual(spoofAck.tabId, 101);
      assert.strictEqual(spoofAck.requestId, 'spoof-attempt-7');

      await sleep(30);
      assert.strictEqual(h.registry.backgroundToOffscreenMsgs.length, offCountBefore, 'Spoofed message must NOT reach offscreen');
      assert.strictEqual(h.getTabMessages(202).length, tab202Before, 'Target tab 202 must NOT receive anything');
      const tab101Err = h.getTabMessages(101, 'NEURAL_ERROR').find((m) => m.requestId === 'spoof-attempt-7');
      assert.ok(tab101Err && tab101Err.data.code === 'SPOOFED_TAB_ID');

      // Content script tries to inject workerUrl / modelUrl
      const urlInjectAck = await h.sendFromTab(101, {
        type: 'INIT_NEURAL',
        requestId: 'inject-url-7',
        modelUrl: 'https://evil.invalid/model.bin',
        workerUrl: 'chrome-extension://other/worker.js',
      });
      assert.strictEqual(urlInjectAck.status, 'rejected');
      assert.strictEqual(urlInjectAck.code, 'FORBIDDEN_OPTION');
      assert.strictEqual(h.registry.backgroundToOffscreenMsgs.length, offCountBefore, 'Forbidden URL options must NOT reach offscreen');

      // Outbound error containing chrome-extension:// or /engine/neural/ path is sanitized before hitting web tab
      h.injectFromOffscreen({
        type: 'NEURAL_ERROR',
        tabId: 101,
        requestId: 'leak-check-7',
        source: 'chessio-neural',
        data: {
          requestId: 'leak-check-7',
          tabId: 101,
          code: 'MODEL_FETCH_FAILED',
          error: `Failed to load chrome-extension://${EXT_ID}/engine/neural/chessio_nnue_256_qat_i8.bin`,
          message: `Worker URL chrome-extension://${EXT_ID}/engine/neural/neural-worker.js failed`,
          workerUrl: `chrome-extension://${EXT_ID}/engine/neural/neural-worker.js`,
          modelUrl: `chrome-extension://${EXT_ID}/engine/neural/chessio_nnue_256_qat_i8.bin`,
        },
      });
      const sanitizedErr = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_ERROR' && m.requestId === 'leak-check-7',
        2000,
        'sanitized NEURAL_ERROR'
      );
      const serialized = JSON.stringify(sanitizedErr);
      assert.ok(!serialized.includes('chrome-extension://'), 'Must never expose chrome-extension:// URL to tab');
      assert.ok(!serialized.includes('neural-worker.js'), 'Must never expose worker URL to tab');
      assert.ok(!serialized.includes('chessio_nnue_256_qat_i8.bin'), 'Must never expose model URL to tab');
      assert.strictEqual(sanitizedErr.data.workerUrl, undefined);
      assert.strictEqual(sanitizedErr.data.modelUrl, undefined);
    });

    // #8 Correct requestId & search config preservation
    await runCase(8, 'Correct requestId and search config preservation', async () => {
      const historyKeys = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -'];
      const ack = await h.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 8008,
        fen: SICILIAN_FEN,
        searchDepth: 1,
        quiescenceDepth: 1,
        multiPV: 2,
        nodeLimit: 5000,
        exactRootRanking: true,
        useAlphaBeta: true,
        historyKeys,
      });
      assert.strictEqual(ack.requestId, 8008);

      const forwarded = h.registry.backgroundToOffscreenMsgs
        .slice()
        .reverse()
        .find((m) => m.type === 'ANALYZE_NEURAL' && m.requestId === 8008);
      assert.ok(forwarded, 'Forwarded payload with numeric requestId=8008 missing');
      assert.strictEqual(forwarded.fen, SICILIAN_FEN);
      assert.strictEqual(forwarded.searchDepth, 1);
      assert.strictEqual(forwarded.quiescenceDepth, 1);
      assert.strictEqual(forwarded.multiPV, 2);
      assert.strictEqual(forwarded.nodeLimit, 5000);
      assert.strictEqual(forwarded.exactRootRanking, true);
      assert.strictEqual(forwarded.useAlphaBeta, true);
      assert.deepStrictEqual(forwarded.historyKeys, historyKeys);

      const res = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_RESULT' && m.requestId === 8008,
        5000,
        'numeric requestId result'
      );
      assert.strictEqual(res.requestId, 8008);
      assert.strictEqual(res.data.rankedMoves.length, 2);
    });

    // #9 Correct response correlation (drops mismatched tabId/requestId & never broadcasts NEURAL_RESULT)
    await runCase(9, 'Correct response correlation & no global broadcast', async () => {
      const before101 = h.getTabMessages(101).length;
      const before202 = h.getTabMessages(202).length;

      // Result with null tabId MUST NOT broadcast to chess tabs
      h.injectFromOffscreen({
        type: 'NEURAL_RESULT',
        tabId: null,
        requestId: 'orphan-9',
        source: 'chessio-neural',
        data: { requestId: 'orphan-9', tabId: null, bestMove: 'e2e4', evaluationCp: 20 },
      });
      // Result with mismatched top-level tabId vs data.tabId MUST drop
      h.injectFromOffscreen({
        type: 'NEURAL_RESULT',
        tabId: 101,
        requestId: 'mismatch-tab-9',
        source: 'chessio-neural',
        data: { requestId: 'mismatch-tab-9', tabId: 202, bestMove: 'e2e4', evaluationCp: 20 },
      });
      // Result with mismatched top-level requestId vs data.requestId MUST drop
      h.injectFromOffscreen({
        type: 'NEURAL_RESULT',
        tabId: 101,
        requestId: 'req-A-9',
        source: 'chessio-neural',
        data: { requestId: 'req-B-9', tabId: 101, bestMove: 'e2e4', evaluationCp: 20 },
      });
      // Untrusted non-extension sender injecting NEURAL_RESULT MUST drop
      h.injectFromOffscreen(
        {
          type: 'NEURAL_RESULT',
          tabId: 101,
          requestId: 'evil-9',
          source: 'chessio-neural',
          data: { requestId: 'evil-9', tabId: 101, bestMove: 'e2e4', evaluationCp: 20 },
        },
        { id: 'other-extension-id', url: 'https://chess.com/' }
      );

      await sleep(30);
      assert.strictEqual(h.getTabMessages(101).length, before101);
      assert.strictEqual(h.getTabMessages(202).length, before202);
    });

    // #10 Scenario A — Multiple tabs with simultaneous requests
    await runCase(10, 'Scenario A: Multiple tabs simultaneous requests & strict isolation', async () => {
      const [ackA, ackB] = await Promise.all([
        h.sendFromTab(101, {
          type: 'ANALYZE_NEURAL',
          requestId: 'sim-A-101',
          fen: KIWIPETE_FEN,
          searchDepth: 1,
          quiescenceDepth: 2,
        }),
        h.sendFromTab(202, {
          type: 'ANALYZE_NEURAL',
          requestId: 'sim-B-202',
          fen: SICILIAN_FEN,
          searchDepth: 1,
          quiescenceDepth: 2,
        }),
      ]);
      assert.strictEqual(ackA.status, 'neural_analysis_started');
      assert.strictEqual(ackB.status, 'neural_analysis_started');

      const [resA, resB] = await Promise.all([
        h.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'sim-A-101', 10000, 'sim-A-101'),
        h.waitForTabMessage(202, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'sim-B-202', 10000, 'sim-B-202'),
      ]);
      assert.strictEqual(resA.tabId, 101);
      assert.strictEqual(resA.data.fen, KIWIPETE_FEN);
      assert.strictEqual(resB.tabId, 202);
      assert.strictEqual(resB.data.fen, SICILIAN_FEN);
      assert.strictEqual(
        h.getTabMessages(101).some((m) => m.requestId === 'sim-B-202'),
        false,
        'Tab 101 must never receive Tab 202 response'
      );
      assert.strictEqual(
        h.getTabMessages(202).some((m) => m.requestId === 'sim-A-101'),
        false,
        'Tab 202 must never receive Tab 101 response'
      );
    });

    // #11 Scenario B — Same-tab replacement behavior while Tab B active
    await runCase(11, 'Scenario B: Same-tab replacement leaves Tab B unaffected', async () => {
      // Tab 202 occupies worker briefly; Tab 101 queues req1 then supersedes with req2
      await Promise.all([
        h.sendFromTab(202, {
          type: 'ANALYZE_NEURAL',
          requestId: 'scB-202-active',
          fen: KIWIPETE_FEN,
          searchDepth: 2,
          quiescenceDepth: 2,
          nodeLimit: 30000,
        }),
        h.sendFromTab(101, {
          type: 'ANALYZE_NEURAL',
          requestId: 'scB-101-old',
          fen: START_FEN,
          searchDepth: 1,
          quiescenceDepth: 2,
        }),
        h.sendFromTab(101, {
          type: 'ANALYZE_NEURAL',
          requestId: 'scB-101-new',
          fen: SICILIAN_FEN,
          searchDepth: 1,
          quiescenceDepth: 2,
        }),
      ]);

      const [res202, resOld, resNew] = await Promise.all([
        h.waitForTabMessage(202, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'scB-202-active', 15000, 'scB-202'),
        h.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'scB-101-old', 15000, 'scB-101-old'),
        h.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'scB-101-new', 15000, 'scB-101-new'),
      ]);
      assert.strictEqual(res202.data.aborted, false);
      assert.ok(res202.data.bestMove);
      assert.strictEqual(resOld.data.aborted, true);
      assert.strictEqual(resNew.data.aborted, false);
      assert.strictEqual(resNew.data.fen, SICILIAN_FEN);
      assert.ok(resNew.data.queueWaitMs >= 0);
    });

    // #12 Scenario C — Scoped STOP_NEURAL cancels Tab A, preserves Tab B
    await runCase(12, 'Scenario C: Scoped STOP_NEURAL cancels Tab A without disturbing Tab B', async () => {
      await Promise.all([
        h.sendFromTab(101, {
          type: 'ANALYZE_NEURAL',
          requestId: 'scC-101-stop',
          fen: KIWIPETE_FEN,
          searchDepth: 2,
          quiescenceDepth: 2,
          nodeLimit: 80000,
        }),
        h.sendFromTab(202, {
          type: 'ANALYZE_NEURAL',
          requestId: 'scC-202-keep',
          fen: SICILIAN_FEN,
          searchDepth: 1,
          quiescenceDepth: 2,
        }),
      ]);
      await h.sendFromTab(101, { type: 'STOP_NEURAL', requestId: 'scC-stop-cmd' });

      const [resA, resB] = await Promise.all([
        h.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'scC-101-stop', 10000, 'scC-101'),
        h.waitForTabMessage(202, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'scC-202-keep', 10000, 'scC-202'),
      ]);
      assert.strictEqual(resA.data.aborted, true);
      assert.strictEqual(resB.data.aborted, false);
      assert.ok(resB.data.bestMove);
    });

    // #13 Scenario D — TAB_CLOSED cleanup (Stockfish + Neural + no stale post-close delivery + no offscreen creation)
    await runCase(13, 'Scenario D: TAB_CLOSED cleans Neural & Stockfish and blocks stale delivery', async () => {
      h.openTab(303, 'https://www.chess.com/live');
      const count303Before = h.getTabMessages(303).length;

      // Start both Stockfish and Neural work on tab 303, and Neural work on tab 202
      await h.sendFromTab(303, {
        type: 'ANALYZE_FEN',
        requestId: 3031,
        fen: KIWIPETE_FEN,
        depth: 18,
      });
      await h.sendFromTab(303, {
        type: 'ANALYZE_NEURAL',
        requestId: 'scD-303-close',
        fen: KIWIPETE_FEN,
        searchDepth: 2,
        quiescenceDepth: 2,
        nodeLimit: 80000,
      });
      await h.sendFromTab(202, {
        type: 'ANALYZE_NEURAL',
        requestId: 'scD-202-survive',
        fen: START_FEN,
        searchDepth: 1,
        quiescenceDepth: 2,
      });

      const docCreatesBeforeClose = h.registry.createDocumentCalls.length;
      h.closeTab(303);

      // Even if a late in-flight result for closed tab 303 reaches background, chrome.tabs.sendMessage must not be called for 303
      h.injectFromOffscreen({
        type: 'NEURAL_RESULT',
        tabId: 303,
        requestId: 'scD-303-stale',
        source: 'chessio-neural',
        data: { requestId: 'scD-303-stale', tabId: 303, bestMove: 'e2e4', evaluationCp: 10 },
      });

      const survivorRes = await h.waitForTabMessage(
        202,
        (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'scD-202-survive',
        10000,
        'scD-202-survive'
      );
      assert.strictEqual(survivorRes.data.aborted, false);
      assert.ok(survivorRes.data.bestMove);

      await sleep(80);
      assert.strictEqual(h.registry.createDocumentCalls.length, docCreatesBeforeClose, 'TAB_CLOSED must not create offscreen doc');
      assert.strictEqual(
        h.registry.allDeliveredTabMsgs.some((entry) => entry.deliveredTabId === 303 && entry.msg.source === 'chessio-neural'),
        false,
        'Closed tab 303 must receive zero Neural deliveries after closing'
      );
      assert.strictEqual(h.getTabMessages(303).length, count303Before);

      const st = h.getNeuralControllerStatus();
      assert.strictEqual(st.queuedTabs.some((q) => q.tabId === 303), false, 'Closed tab removed from neural waitingQueue');
      assert.ok(
        h.registry.stockfishWorkers[0]._commands.includes('stop'),
        'TAB_CLOSED must also reach offscreen.js Stockfish controller'
      );
    });

    // #14 Scenario E + #15 Stockfish regression & strict pipeline isolation
    await runCase(14, 'Scenario E: Neural restart isolation preserves Stockfish search', async () => {
      const sfBeforeCount = h.registry.stockfishWorkers.length;

      // Start a 160ms Stockfish search for tab 202
      await h.sendFromTab(202, {
        type: 'ANALYZE_FEN',
        requestId: 901,
        fen: KIWIPETE_FEN,
        depth: 18,
      });

      // Restart Neural concurrently on tab 101
      const rstAck = await h.sendFromTab(101, {
        type: 'RESTART_NEURAL',
        requestId: 'scE-rst-14',
        hard: true,
      });
      assert.strictEqual(rstAck.status, 'neural_restarting');

      const [sfRes, neuralReady] = await Promise.all([
        h.waitForTabMessage(202, (m) => m.type === 'ENGINE_RESULT' && m.data?.requestId === 901, 5000, 'Stockfish result 901'),
        h.waitForTabMessage(101, (m) => m.type === 'NEURAL_READY' && m.requestId === 'scE-rst-14', 15000, 'Neural ready after restart'),
      ]);

      assert.strictEqual(sfRes.data.bestMove, 'e2e4');
      assert.strictEqual(h.registry.stockfishWorkers.length, sfBeforeCount, 'RESTART_NEURAL must NOT restart Stockfish Worker');
      assert.strictEqual(neuralReady.data.ready, true);

      // Post-restart Neural request works normally
      await h.sendFromTab(101, { type: 'ANALYZE_NEURAL', requestId: 'scE-post-14', fen: START_FEN });
      const postRes = await h.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'scE-post-14', 5000);
      assert.ok(postRes.data.bestMove && !postRes.data.aborted);
    });

    await runCase(15, 'Stockfish regression + STOP/RESTART_ENGINE never disrupts Neural', async () => {
      // CONTENT_SCRIPT_READY triggers PING_ENGINE -> ENGINE_READY cleanly
      const readyAck = await h.sendFromTab(101, { type: 'CONTENT_SCRIPT_READY' });
      assert.strictEqual(readyAck.status, 'registered');
      assert.strictEqual(readyAck.tabId, 101);
      const sfReady = await h.waitForTabMessage(101, (m) => m.type === 'ENGINE_READY', 5000, 'ENGINE_READY');
      assert.strictEqual(sfReady.type, 'ENGINE_READY');

      // Start Neural heavy search on Tab 101 while calling STOP_ENGINE & RESTART_ENGINE on Tab 202/101
      const neuralBeforeSpawns = h.registry.neuralWorkers.length;
      await h.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'iso-neural-15',
        fen: KIWIPETE_FEN,
        searchDepth: 1,
        quiescenceDepth: 2,
      });
      await h.sendFromTab(101, { type: 'STOP_ENGINE', requestId: 902 });
      const sfRstAck = await h.sendFromTab(202, { type: 'RESTART_ENGINE' });
      assert.strictEqual(sfRstAck.status, 'restart_forwarded');

      const neuralRes = await h.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'iso-neural-15',
        10000,
        'iso-neural-15'
      );
      assert.strictEqual(neuralRes.data.aborted, false, 'STOP_ENGINE/RESTART_ENGINE must never cancel Neural');
      assert.strictEqual(h.registry.neuralWorkers.length, neuralBeforeSpawns, 'RESTART_ENGINE must never respawn Neural Worker');

      // Wait for Stockfish to finish restarting and verify it analyzes normally
      await waitFor(() => h.registry.stockfishWorkers.length >= 2, 5000, 'restarted Stockfish worker');
      await sleep(30);
      await h.sendFromTab(202, { type: 'ANALYZE_FEN', requestId: 903, fen: START_FEN, depth: 14 });
      const sfAfter = await h.waitForTabMessage(202, (m) => m.type === 'ENGINE_RESULT' && m.data?.requestId === 903, 5000);
      assert.strictEqual(sfAfter.data.bestMove, 'e2e4');
    });

    // #18 Malformed request handling
    await runCase(18, 'Malformed request handling', async () => {
      const offCountBefore = h.registry.backgroundToOffscreenMsgs.length;

      // Missing/empty/non-string FEN
      for (const badReq of [
        { type: 'ANALYZE_NEURAL', requestId: 'mal-1' },
        { type: 'ANALYZE_NEURAL', requestId: 'mal-2', fen: '' },
        { type: 'ANALYZE_NEURAL', requestId: 'mal-3', fen: '   ' },
        { type: 'ANALYZE_NEURAL', requestId: 'mal-4', fen: 42 },
        { type: 'ANALYZE_NEURAL', requestId: 'mal-5', fen: START_FEN, searchDepth: 0 },
        { type: 'ANALYZE_NEURAL', requestId: 'mal-6', fen: START_FEN, quiescenceDepth: -1 },
        { type: 'ANALYZE_NEURAL', requestId: 'mal-7', fen: START_FEN, nodeLimit: 'bad' },
        { type: 'ANALYZE_NEURAL', requestId: 'mal-8', fen: START_FEN, historyKeys: [123] },
        { type: 'INIT_NEURAL', requestId: 'mal-9', force: 'yes' },
        { type: 'RESTART_NEURAL', requestId: 'mal-10', hard: 'no' },
        { type: 'STOP_NEURAL', requestId: 'mal-11', targetRequestId: { bad: true } },
      ]) {
        const res = await h.sendFromTab(101, badReq);
        assert.strictEqual(res.status, 'rejected', `Expected rejected for ${badReq.requestId}`);
        assert.strictEqual(res.code, 'INVALID_REQUEST');
      }

      // Invalid sender.tab.id (-1, undefined)
      const invTab1 = await h.sendRawToBackground(
        { type: 'PING_NEURAL', requestId: 'mal-tab-neg' },
        { id: EXT_ID, tab: { id: -1 } }
      );
      assert.strictEqual(invTab1.response.status, 'rejected');
      assert.strictEqual(invTab1.response.code, 'INVALID_TAB_ID');

      const invTab2 = await h.sendRawToBackground(
        { type: 'ANALYZE_NEURAL', fen: START_FEN, requestId: 'mal-tab-obj' },
        { id: EXT_ID, tab: {} }
      );
      assert.strictEqual(invTab2.response.status, 'rejected');
      assert.strictEqual(invTab2.response.code, 'INVALID_TAB_ID');

      // Non-object / null message does not throw
      const nullRes = await h.sendRawToBackground(null, { id: EXT_ID, tab: { id: 101 } });
      assert.strictEqual(nullRes.handled, false);

      assert.strictEqual(h.registry.backgroundToOffscreenMsgs.length, offCountBefore, 'No malformed msg may reach offscreen');
    });

    // #19 Duplicate response protection
    await runCase(19, 'Duplicate response protection', async () => {
      const beforeCount = h.getTabMessages(101, 'NEURAL_RESULT').filter((m) => m.requestId === 'dup-19').length;
      assert.strictEqual(beforeCount, 0);

      const samplePayload = {
        type: 'NEURAL_RESULT',
        tabId: 101,
        requestId: 'dup-19',
        source: 'chessio-neural',
        data: { requestId: 'dup-19', tabId: 101, bestMove: 'g1f3', evaluationCp: 25, aborted: false },
      };

      h.injectFromOffscreen(samplePayload);
      h.injectFromOffscreen(samplePayload);

      const delivered = h.getTabMessages(101, 'NEURAL_RESULT').filter((m) => m.requestId === 'dup-19');
      assert.strictEqual(delivered.length, 1, `Expected 1 NEURAL_RESULT delivery, got ${delivered.length}`);

      // Same protection for duplicate NEURAL_ERROR on same requestId
      const errPayload = {
        type: 'NEURAL_ERROR',
        tabId: 101,
        requestId: 'dup-err-19',
        source: 'chessio-neural',
        data: { requestId: 'dup-err-19', tabId: 101, code: 'SEARCH_FAILED', error: 'Boom', message: 'Boom' },
      };
      h.injectFromOffscreen(errPayload);
      h.injectFromOffscreen(errPayload);
      const deliveredErrs = h.getTabMessages(101, 'NEURAL_ERROR').filter((m) => m.requestId === 'dup-err-19');
      assert.strictEqual(deliveredErrs.length, 1);
    });

    // #20 No message routing loops (neither from background nor web spoofing response types)
    await runCase(20, 'No message routing loops', async () => {
      const offCountBefore = h.registry.backgroundToOffscreenMsgs.length;
      const tabCountBefore = h.registry.allDeliveredTabMsgs.length;

      // Simulate inbound Neural request arriving with !sender.tab (as if looped from runtime broadcast)
      for (const reqType of ['PING_NEURAL', 'INIT_NEURAL', 'ANALYZE_NEURAL', 'STOP_NEURAL', 'RESTART_NEURAL']) {
        const res = await h.sendRawToBackground(
          { type: reqType, tabId: 101, requestId: 'loop-check', fen: START_FEN },
          { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` }
        );
        assert.strictEqual(res.handled, false, `Loop guard must return false without forwarding ${reqType}`);
      }

      // Untrusted web URL without sender.tab explicitly rejected
      const webNoTab = await h.sendRawToBackground(
        { type: 'ANALYZE_NEURAL', tabId: 101, requestId: 'web-no-tab', fen: START_FEN },
        { url: 'https://www.chess.com/play' }
      );
      assert.strictEqual(webNoTab.response?.status, 'rejected');
      assert.strictEqual(webNoTab.response?.code, 'UNAUTHORIZED_SENDER');

      // Content script trying to spoof NEURAL_RESULT / ENGINE_RESULT is ignored
      const spoofResp = await h.sendFromTab(101, {
        type: 'NEURAL_RESULT',
        tabId: 202,
        requestId: 'spoof-resp-20',
        source: 'chessio-neural',
        data: { bestMove: 'a1a8', evaluationCp: 9999 },
      });
      assert.strictEqual(spoofResp, undefined);

      await sleep(30);
      assert.strictEqual(h.registry.backgroundToOffscreenMsgs.length, offCountBefore);
      assert.strictEqual(h.registry.allDeliveredTabMsgs.length, tabCountBefore);
    });
  } finally {
    h.destroy();
  }

  // #16 Neural initialization failure isolation + Stockfish init failure isolation
  await runCase(16, 'Neural & Stockfish init failure bidirectional isolation', async () => {
    const hFail = createMV3Harness({ quiet: true, missingModelOverride: true });
    try {
      await hFail.waitForStockfishReady();
      await hFail.sendFromTab(101, { type: 'PING_NEURAL', requestId: 'fail-init-16' });
      const errMsg = await hFail.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_ERROR' && m.requestId === 'fail-init-16',
        10000,
        'MODEL_FETCH_FAILED NEURAL_ERROR'
      );
      assert.strictEqual(errMsg.data.code, 'MODEL_FETCH_FAILED');
      assert.ok(!JSON.stringify(errMsg).includes('chrome-extension://'), 'Must sanitize extension URL on init failure');
      assert.strictEqual(hFail.getTabMessages(101, 'ENGINE_ERROR').length, 0, 'Neural init failure must NOT produce ENGINE_ERROR');

      // Verify Stockfish still completes analysis normally
      await hFail.sendFromTab(202, { type: 'ANALYZE_FEN', requestId: 1601, fen: START_FEN, depth: 12 });
      const sfOk = await hFail.waitForTabMessage(202, (m) => m.type === 'ENGINE_RESULT' && m.data?.requestId === 1601, 5000);
      assert.strictEqual(sfOk.data.bestMove, 'e2e4');
    } finally {
      hFail.destroy();
    }

    // Conversely: Stockfish init failure does not disable Neural routing
    const hSfFail = createMV3Harness({ quiet: true, stockfishFailInit: true });
    try {
      await hSfFail.sendFromTab(101, { type: 'CONTENT_SCRIPT_READY' });
      const sfErr = await hSfFail.waitForTabMessage(101, (m) => m.type === 'ENGINE_ERROR', 5000, 'ENGINE_ERROR on Stockfish fail');
      assert.strictEqual(sfErr.type, 'ENGINE_ERROR');
      assert.strictEqual(hSfFail.getTabMessages(101, 'NEURAL_ERROR').length, 0, 'Stockfish failure must NOT emit NEURAL_ERROR');

      await hSfFail.sendFromTab(101, { type: 'PING_NEURAL', requestId: 'sf-fail-neural-ok' });
      const nReady = await hSfFail.waitForTabMessage(101, (m) => m.type === 'NEURAL_READY' && m.requestId === 'sf-fail-neural-ok', 15000);
      assert.strictEqual(nReady.data.ready, true);
      await hSfFail.sendFromTab(101, { type: 'ANALYZE_NEURAL', requestId: 'sf-fail-neural-an', fen: START_FEN });
      const nRes = await hSfFail.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'sf-fail-neural-an', 5000);
      assert.ok(nRes.data.bestMove && !nRes.data.aborted);
    } finally {
      hSfFail.destroy();
    }
  });

  // #17 Offscreen creation failure handling + recovery + unreachable failure handling + SW wakeup
  await runCase(17, 'Offscreen creation & unreachable failure handling + recovery', async () => {
    const hOffFail = createMV3Harness({
      quiet: true,
      failCreateError: 'Offscreen documents disabled by test policy',
    });
    try {
      await sleep(30);
      assert.strictEqual(hOffFail.registry.offscreenAlive, false);

      const ack = await hOffFail.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'off-fail-17',
        fen: START_FEN,
      });
      assert.strictEqual(ack.status, 'offscreen_error');
      assert.strictEqual(ack.code, 'OFFSCREEN_CREATE_FAILED');
      assert.strictEqual(ack.requestId, 'off-fail-17');

      const tabErr = await hOffFail.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_ERROR' && m.requestId === 'off-fail-17',
        2000,
        'OFFSCREEN_CREATE_FAILED NEURAL_ERROR'
      );
      assert.strictEqual(tabErr.data.code, 'OFFSCREEN_CREATE_FAILED');

      // Allow offscreen creation again -> recovery succeeds seamlessly
      hOffFail.registry.failCreateError = null;
      const initAck = await hOffFail.sendFromTab(101, { type: 'PING_NEURAL', requestId: 'off-recover-17' });
      assert.strictEqual(initAck.status, 'neural_ping_forwarded');
      const readyMsg = await hOffFail.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_READY' && m.requestId === 'off-recover-17',
        15000,
        'recovered NEURAL_READY'
      );
      assert.strictEqual(readyMsg.data.ready, true);

      // Verify exhausted sendToOffscreen retries produce OFFSCREEN_UNREACHABLE error cleanly
      hOffFail.registry.failRuntimeSend = true;
      await hOffFail.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'off-unreach-17',
        fen: START_FEN,
      });
      const unreachErr = await hOffFail.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_ERROR' && m.requestId === 'off-unreach-17',
        6000,
        'OFFSCREEN_UNREACHABLE NEURAL_ERROR'
      );
      assert.strictEqual(unreachErr.data.code, 'OFFSCREEN_UNREACHABLE');
      hOffFail.registry.failRuntimeSend = false;

      // Also verify SW restart cleanup with getContexts fallback on TAB_CLOSED (without creating offscreen)
      const callsBefore = hOffFail.registry.createDocumentCalls.length;
      hOffFail.simulateServiceWorkerRestart();
      hOffFail.closeTab(202);
      await waitFor(
        () => hOffFail.registry.backgroundToOffscreenMsgs.some((m) => m.type === 'TAB_CLOSED' && m.tabId === 202),
        2000,
        'TAB_CLOSED after SW wakeup'
      );
      assert.strictEqual(hOffFail.registry.createDocumentCalls.length, callsBefore, 'TAB_CLOSED after SW restart must not recreate doc');
    } finally {
      hOffFail.destroy();
    }
  });

  // ===========================================================================
  // M11.3.3.1 Sender Authentication & State Isolation Tests (Section 6 #1-#15)
  // ===========================================================================
  const bgUrl = `chrome-extension://${EXT_ID}/background.js`;
  const validBgSender = { id: EXT_ID, url: bgUrl };

  // Pre-initialization isolation (checks #22-#30 before any Worker spawns)
  const hAuth = createMV3Harness({ quiet: true });
  try {
    await hAuth.waitForStockfishReady();
    await sleep(30);

    // #22 Content-script sender with sender.tab rejected
    await runCase(22, 'Sender auth: content-script sender with sender.tab rejected', async () => {
      const r1 = hAuth.sendDirectToOffscreen(
        { type: 'PING_NEURAL', requestId: 'auth-tab-1' },
        { id: EXT_ID, url: 'https://www.chess.com/play', tab: { id: 101 } }
      );
      // Even if content script spoofs background.js url alongside sender.tab
      const r2 = hAuth.sendDirectToOffscreen(
        { type: 'INIT_NEURAL', requestId: 'auth-tab-2', modelUrl: 'https://evil.invalid/m.bin' },
        { id: EXT_ID, url: bgUrl, tab: { id: 101 } }
      );
      assert.strictEqual(r1.handledAsync, false);
      assert.strictEqual(r1.responses.length, 0);
      assert.strictEqual(r2.handledAsync, false);
      assert.strictEqual(r2.responses.length, 0);
    });

    // #23 Extension harness page / other extension page sender rejected
    await runCase(23, 'Sender auth: extension harness & offscreen page senders rejected', async () => {
      for (const extUrl of [
        `chrome-extension://${EXT_ID}/tests/neural-runtime/harness.html`,
        `chrome-extension://${EXT_ID}/offscreen.html`,
        `chrome-extension://${EXT_ID}/popup.html`,
      ]) {
        const res = hAuth.sendDirectToOffscreen(
          { type: 'ANALYZE_NEURAL', fen: START_FEN, requestId: 'auth-ext-page' },
          { id: EXT_ID, url: extUrl }
        );
        assert.strictEqual(res.handledAsync, false);
        assert.strictEqual(res.responses.length, 0);
      }
    });

    // #24 Wrong extension ID rejected
    await runCase(24, 'Sender auth: wrong extension ID rejected', async () => {
      const res = hAuth.sendDirectToOffscreen(
        { type: 'PING_NEURAL', requestId: 'auth-wrong-id' },
        { id: 'anotherextensionid00000000000000', url: bgUrl }
      );
      assert.strictEqual(res.handledAsync, false);
      assert.strictEqual(res.responses.length, 0);
    });

    // #25 Wrong background URL rejected
    await runCase(25, 'Sender auth: wrong background URL rejected', async () => {
      for (const badUrl of [
        `chrome-extension://${EXT_ID}/background.js?spoof=1`,
        `chrome-extension://${EXT_ID}/background.html`,
        `chrome-extension://otherext/background.js`,
        'https://chess.com/background.js',
        '',
      ]) {
        const res = hAuth.sendDirectToOffscreen(
          { type: 'INIT_NEURAL', requestId: 'auth-bad-url' },
          { id: EXT_ID, url: badUrl }
        );
        assert.strictEqual(res.handledAsync, false);
        assert.strictEqual(res.responses.length, 0);
      }
    });

    // #26 Missing sender rejected
    await runCase(26, 'Sender auth: missing sender (undefined/null) rejected', async () => {
      const rUndef = hAuth.sendDirectToOffscreen({ type: 'PING_NEURAL', requestId: 'auth-undef' }, undefined);
      const rNull = hAuth.sendDirectToOffscreen({ type: 'PING_NEURAL', requestId: 'auth-null' }, null);
      assert.strictEqual(rUndef.handledAsync, false);
      assert.strictEqual(rUndef.responses.length, 0);
      assert.strictEqual(rNull.handledAsync, false);
      assert.strictEqual(rNull.responses.length, 0);
    });

    // #27 Malformed sender & empty {} rejected + unconfigured fail-closed controller
    await runCase(27, 'Sender auth: malformed/empty sender & unconfigured fail-closed check', async () => {
      for (const badSender of [
        {},
        [],
        'background.js',
        123,
        { id: EXT_ID },
        { url: bgUrl },
        { id: EXT_ID, url: bgUrl, tab: null },
        { id: EXT_ID, url: bgUrl, frameId: 0 },
      ]) {
        const res = hAuth.sendDirectToOffscreen(
          { type: 'ANALYZE_NEURAL', fen: START_FEN, requestId: 'auth-mal' },
          badSender
        );
        assert.strictEqual(res.handledAsync, false);
        assert.strictEqual(res.responses.length, 0);
      }

      // Standalone controller without chrome runtime & without expectedSenderId/Url must fail closed
      const ns = vm.runInNewContext(
        `${OFFSCREEN_NEURAL_CODE}; __chessio.neuralOffscreen`,
        {
          URL, Set, Map, Promise, DataView, ArrayBuffer,
          Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array,
          crypto: webcrypto, performance, console, setTimeout, clearTimeout,
        }
      );
      const strictCtrl = ns.createNeuralOffscreenController({ emitChromeRuntime: false });
      let strictAcked = false;
      const strictRet = strictCtrl.handleRuntimeMessage(
        { type: 'PING_NEURAL', tabId: 1 },
        validBgSender,
        () => { strictAcked = true; }
      );
      assert.strictEqual(strictRet, false);
      assert.strictEqual(strictAcked, false);
      strictCtrl.destroy();
    });

    // #29 & #30 Invalid senders caused 0 model fetches and 0 Worker spawns
    await runCase(29, 'State isolation: invalid senders cannot initialize model', async () => {
      await sleep(30);
      const st = hAuth.getNeuralControllerStatus();
      assert.strictEqual(hAuth.registry.modelFetches.length, 0, 'Invalid senders triggered model fetch');
      assert.strictEqual(st.initializing, false);
      assert.strictEqual(st.lastError, null);
      assert.strictEqual(st.ready, false);
    });

    await runCase(30, 'State isolation: invalid senders cannot spawn Worker', async () => {
      const st = hAuth.getNeuralControllerStatus();
      assert.strictEqual(hAuth.registry.neuralWorkers.length, 0, 'Invalid senders spawned Neural Worker');
      assert.strictEqual(st.workerSpawnCount, 0);
      assert.strictEqual(st.workerAlive, false);
    });

    // #21 & #35 Actual background sender accepted & valid background-forwarded requests work normally
    await runCase(21, 'Sender auth: actual verified background sender accepted', async () => {
      const directBg = hAuth.sendDirectToOffscreen(
        { type: 'PING_NEURAL', tabId: 101, requestId: 'auth-bg-ok' },
        validBgSender
      );
      assert.strictEqual(directBg.handledAsync, true);
      assert.strictEqual(directBg.responses.length, 1);
      assert.strictEqual(directBg.responses[0].source, 'chessio-neural');

      const readyMsg = await hAuth.waitForTabMessage(
        101,
        (m) => m.type === 'NEURAL_READY' && m.requestId === 'auth-bg-ok',
        15000,
        'auth-bg-ok NEURAL_READY'
      );
      assert.strictEqual(readyMsg.tabId, 101);
      assert.strictEqual(hAuth.registry.neuralWorkers.length, 1);
    });

    // #31 Invalid sender cannot submit a search
    await runCase(31, 'State isolation: invalid sender cannot submit search', async () => {
      const tab101Before = hAuth.getTabMessages(101).length;
      const rBad = hAuth.sendDirectToOffscreen(
        { type: 'ANALYZE_NEURAL', tabId: 101, requestId: 'auth-bad-an', fen: START_FEN },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/tests/neural-runtime/harness.html` }
      );
      assert.strictEqual(rBad.handledAsync, false);
      assert.strictEqual(rBad.responses.length, 0);
      await sleep(30);
      assert.strictEqual(hAuth.getTabMessages(101).length, tab101Before);
    });

    // #28, #32, #33, #34 During active + queued work: invalid senders cannot TAB_CLOSED, STOP, RESTART, or clear another tab's work
    await runCase(28, 'Sender auth: direct content-script TAB_CLOSED rejected', async () => {
      await Promise.all([
        hAuth.sendFromTab(101, {
          type: 'ANALYZE_NEURAL',
          requestId: 'iso-act-101',
          fen: KIWIPETE_FEN,
          searchDepth: 3,
          quiescenceDepth: 2,
          nodeLimit: 60000,
        }),
        hAuth.sendFromTab(202, {
          type: 'ANALYZE_NEURAL',
          requestId: 'iso-q-202',
          fen: SICILIAN_FEN,
          searchDepth: 1,
          quiescenceDepth: 2,
        }),
      ]);
      await waitFor(() => {
        const stNow = hAuth.getNeuralControllerStatus();
        return stNow && stNow.activeRequest?.tabId === 101 && stNow.queuedTabs.some((q) => q.tabId === 202);
      }, 2000, 'tab 101 active and tab 202 queued');

      const rCloseBad = hAuth.sendDirectToOffscreen(
        { type: 'TAB_CLOSED', tabId: 101 },
        { id: EXT_ID, url: 'https://www.chess.com/play', tab: { id: 999 } }
      );
      assert.strictEqual(rCloseBad.handledAsync, false);
      const st = hAuth.getNeuralControllerStatus();
      assert.ok(st.queuedTabs.some((q) => q.tabId === 202));
      assert.strictEqual(st.activeRequest?.tabId, 101);
    });

    await runCase(32, 'State isolation: invalid sender cannot cancel active search', async () => {
      const rStopBad = hAuth.sendDirectToOffscreen(
        { type: 'STOP_NEURAL', tabId: null, requestId: 'evil-stop' },
        { id: EXT_ID, url: 'https://www.chess.com/play', tab: { id: 999 } }
      );
      assert.strictEqual(rStopBad.handledAsync, false);
      assert.strictEqual(rStopBad.responses.length, 0);
    });

    await runCase(33, 'State isolation: invalid sender cannot restart Neural', async () => {
      const spawnsBefore = hAuth.getNeuralControllerStatus().workerSpawnCount;
      const rRstBad = hAuth.sendDirectToOffscreen(
        { type: 'RESTART_NEURAL', hard: true, requestId: 'evil-rst' },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html` }
      );
      assert.strictEqual(rRstBad.handledAsync, false);
      assert.strictEqual(hAuth.getNeuralControllerStatus().workerSpawnCount, spawnsBefore);
    });

    await runCase(34, 'State isolation: invalid sender cannot clear another tab work', async () => {
      const rKillOther = hAuth.sendDirectToOffscreen(
        { type: 'TAB_CLOSED', tabId: 202 },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}/tests/neural-runtime/harness.html` }
      );
      assert.strictEqual(rKillOther.handledAsync, false);
      const [res101, res202] = await Promise.all([
        hAuth.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'iso-act-101', 15000),
        hAuth.waitForTabMessage(202, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'iso-q-202', 15000),
      ]);
      assert.strictEqual(res101.data.aborted, false);
      assert.strictEqual(res202.data.aborted, false);
      assert.ok(res101.data.bestMove && res202.data.bestMove);
    });

    await runCase(35, 'State isolation: valid background-forwarded lifecycle works end-to-end', async () => {
      await hAuth.sendFromTab(101, {
        type: 'ANALYZE_NEURAL',
        requestId: 'bg-fwd-35',
        fen: START_FEN,
        searchDepth: 1,
        quiescenceDepth: 2,
      });
      const ok = await hAuth.waitForTabMessage(101, (m) => m.type === 'NEURAL_RESULT' && m.requestId === 'bg-fwd-35', 10000);
      assert.strictEqual(ok.tabId, 101);
      assert.strictEqual(ok.source, 'chessio-neural');
      assert.ok(ok.data.bestMove && !ok.data.aborted);
    });
  } finally {
    hAuth.destroy();
  }

  console.log(`\nSummary: ${passed}/${results.length} checks passed, ${failed} failed.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

runAllTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
