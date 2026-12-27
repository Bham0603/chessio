// =============================================================================
// offscreen-neural.js — Production Neural Offscreen Controller (M11.3.2)
// =============================================================================
// Hosts Chessio's offline Neural Mode Web Worker pipeline inside the existing
// single MV3 offscreen document (`offscreen.html`) alongside Stockfish WASM.
//
// Strict Isolation Guarantees:
//   - Lazy initialization: NEVER spawns neural Worker or fetches 5.3 MB .bin
//     until explicitly requested via PING_NEURAL or INIT_NEURAL.
//   - Separate lifecycle, request queue, requestId correlation, and watchdogs
//     from `offscreen.js` (Stockfish); ignores all non-Neural messages except
//     shared TAB_CLOSED cleanup (returning `false` so both listeners run).
//   - Per-tab bounded fair scheduler: same-tab replacement, cross-tab FIFO queue,
//     scoped STOP_NEURAL & TAB_CLOSED cancellation without cross-tab starvation.
//   - Preserves native side-to-move centipawn convention (`source: "chessio-neural"`);
//     White-positive normalization is deferred to `src/engine/neural-mode.js` (M11.3.4).
// =============================================================================

(function (global) {
  'use strict';

  const DEFAULT_MODEL_URL = 'engine/neural/chessio_nnue_256_qat_i8.bin';
  const DEFAULT_WORKER_URL = 'engine/neural/neural-worker.js';
  const BACKGROUND_SCRIPT_PATH = 'background.js';
  const APPROVED_MODEL_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';

  const V2C_MODEL_URL = 'engine/neural-v2/v2_c_l384_h64x64_eval_wdl_policy.chn2.bin';
  const V2C_WORKER_URL = 'engine/neural-v2/neural-worker-v2.js';
  const V2C_APPROVED_MODEL_HASH = 'de7511145bad0deb1e3e9d09e64265739b7073e46fdab6a456b22bf38b7aed2a';
  const V2C_MODEL_VERSION = 'CHN2-v2-L384-H64x64-G26-P48-i8';

  const MODEL_SPECS = Object.freeze({
    v1: Object.freeze({
      modelKey: 'v1',
      workerUrl: DEFAULT_WORKER_URL,
      modelUrl: DEFAULT_MODEL_URL,
      expectedHash: APPROVED_MODEL_HASH,
      modelVersion: 'CHNN-v1-L256-H32x32-i8',
      engineSource: 'chessio-neural-v1',
      searchEngine: 'v1-d1q2',
    }),
    v2c: Object.freeze({
      modelKey: 'v2c',
      workerUrl: V2C_WORKER_URL,
      modelUrl: V2C_MODEL_URL,
      expectedHash: V2C_APPROVED_MODEL_HASH,
      modelVersion: V2C_MODEL_VERSION,
      engineSource: 'chessio-neural-v2c',
      searchEngine: 'v2c',
    }),
  });

  function normalizeModelKey(raw) {
    if (typeof raw !== 'string') return null;
    const clean = raw.trim().toLowerCase();
    if (clean === 'v1' || clean === 'v2c') return clean;
    return null;
  }

  const MAX_QUEUE_SIZE = 32;
  const DEFAULT_STARTUP_TIMEOUT_MS = 20000;
  const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
  const HANDLED_RUNTIME_TYPES = new Set([
    'INIT_NEURAL',
    'ANALYZE_NEURAL',
    'STOP_NEURAL',
    'PING_NEURAL',
    'RESTART_NEURAL',
    'TAB_CLOSED',
  ]);

  function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function resolveLocalAssetUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    if (
      typeof chrome !== 'undefined' &&
      chrome.runtime &&
      typeof chrome.runtime.getURL === 'function' &&
      !rawUrl.startsWith('chrome-extension://') &&
      !rawUrl.startsWith('http://') &&
      !rawUrl.startsWith('https://')
    ) {
      return chrome.runtime.getURL(rawUrl.replace(/^\/+/, ''));
    }
    return rawUrl;
  }

  function isPermittedLocalUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
      const base = (global.location && global.location.href) ? global.location.href : 'http://127.0.0.1/';
      const parsed = new URL(rawUrl, base);

      if (parsed.protocol === 'chrome-extension:') {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
          return parsed.host === chrome.runtime.id;
        }
        return true;
      }
      if (global.location && parsed.origin === global.location.origin) {
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      }
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      ) {
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  async function sha256BufferHex(arrayBuffer) {
    if (
      typeof global.crypto !== 'undefined' &&
      global.crypto.subtle &&
      typeof global.crypto.subtle.digest === 'function'
    ) {
      const digest = await global.crypto.subtle.digest('SHA-256', arrayBuffer);
      const u8 = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < u8.length; i++) {
        hex += u8[i].toString(16).padStart(2, '0');
      }
      return hex;
    }
    return null;
  }

  function safeChromeSend(msg) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        chrome.runtime.sendMessage(msg, () => {
          void (chrome.runtime && chrome.runtime.lastError);
        });
      }
    } catch (_) { /* ignore runtime send errors when no receiver attached */ }
  }

  function makeAbortedResult(entry, abortReason) {
    return {
      type: 'NEURAL_RESULT',
      requestId: entry.requestId,
      tabId: entry.tabId ?? null,
      modelVersion: null,
      modelHash: null,
      fen: entry.fen,
      bestMove: null,
      rankedMoves: [],
      evaluationCp: null,
      staticEvalCp: null,
      winProbability: null,
      wdl: null,
      principalVariation: [],
      nodes: 0,
      elapsedMs: 0,
      queueWaitMs: Math.round((nowMs() - entry.tEnqueue) * 1000) / 1000,
      roundTripMs: Math.round((nowMs() - entry.tEnqueue) * 1000) / 1000,
      searchDepth: entry.searchDepth,
      quiescenceDepth: entry.quiescenceDepth,
      terminal: false,
      terminalReason: null,
      aborted: true,
      abortReason: abortReason || 'cancelled',
      source: 'chessio-neural',
    };
  }

  function createNeuralOffscreenController(options = {}) {
    const WorkerCtor = options.Worker || global.Worker;
    const hasCustomPaths = Boolean(options.workerUrl || options.modelUrl);
    const initialModelKey = normalizeModelKey(options.modelVersion || options.modelKey) || (
      String(options.modelUrl || options.workerUrl || '').includes('neural-v2') ? 'v2c' : 'v1'
    );
    const initialSpec = MODEL_SPECS[initialModelKey] || MODEL_SPECS.v1;
    const baseWorkerUrl = resolveLocalAssetUrl(options.workerUrl || initialSpec.workerUrl);
    const baseModelUrl = resolveLocalAssetUrl(options.modelUrl || initialSpec.modelUrl);
    const baseExpectedHash = options.expectedHash !== undefined ? options.expectedHash : initialSpec.expectedHash;
    const maxQueueSize = Math.max(1, Math.floor(Number(options.maxQueueSize ?? MAX_QUEUE_SIZE)));

    // Strict background service worker sender identity (fails closed unless Chrome runtime or explicit test config)
    const hasChromeRuntime =
      typeof chrome !== 'undefined' &&
      Boolean(chrome) &&
      Boolean(chrome.runtime) &&
      typeof chrome.runtime.id === 'string' &&
      chrome.runtime.id.length > 0 &&
      typeof chrome.runtime.getURL === 'function';

    const expectedSenderId = hasChromeRuntime
      ? chrome.runtime.id
      : (typeof options.expectedSenderId === 'string' && options.expectedSenderId.length > 0
          ? options.expectedSenderId
          : null);

    let expectedBackgroundUrl = hasChromeRuntime
      ? chrome.runtime.getURL(BACKGROUND_SCRIPT_PATH)
      : null;

    if (!expectedBackgroundUrl && expectedSenderId && typeof options.expectedBackgroundUrl === 'string') {
      const candidateBgUrl = `chrome-extension://${expectedSenderId}/${BACKGROUND_SCRIPT_PATH}`;
      if (options.expectedBackgroundUrl === candidateBgUrl) {
        expectedBackgroundUrl = options.expectedBackgroundUrl;
      }
    }

    function isTrustedBackgroundSender(sender) {
      if (!expectedSenderId || !expectedBackgroundUrl) return false;
      if (!sender || typeof sender !== 'object' || Array.isArray(sender)) return false;
      if (sender.tab !== undefined || sender.frameId !== undefined) return false;
      if (typeof sender.id !== 'string' || sender.id !== expectedSenderId) return false;
      if (typeof sender.url !== 'string' || sender.url !== expectedBackgroundUrl) return false;
      return true;
    }

    let worker = null;
    let workerSpawnCount = 0;
    let ready = false;
    let initializing = null;
    let initEpoch = 0;
    let lastReadyInfo = null;
    let lastError = null;
    let activeModelKey = initialModelKey;
    let activeWorkerUrl = baseWorkerUrl;
    let activeModelUrl = baseModelUrl;
    let activeExpectedHash = baseExpectedHash;
    let retainedBuffer = null; // Used only if initialized from raw buffer with no URL
    let seq = 0;

    // Control request waiters (INIT_NEURAL / PING_NEURAL / RESTART_NEURAL / STOP_NEURAL)
    const controlPending = new Map();

    // Bounded per-tab search scheduling state (isolated from Stockfish)
    let activeSearch = null; // { requestId, tabId, fen, ..., tEnqueue, tDispatched, timer, stopSent, closedTab, resolve, reject }
    let waitingQueue = [];   // Bounded FIFO across distinct tabs; max 1 queued entry per tabId

    // Optional external telemetry listeners (used by harness in addition to chrome.runtime dispatch)
    const eventListeners = new Set();

    function nextRequestId(prefix = 'nr') {
      seq += 1;
      return `${prefix}-${Date.now()}-${seq}`;
    }

    function emitRuntime(msg) {
      for (const fn of eventListeners) {
        try { fn(msg); } catch (_) {}
      }
      if (options.emitChromeRuntime !== false) {
        safeChromeSend(msg);
      }
    }

    function emitReady(tabId, requestId, payload) {
      emitRuntime({
        type: 'NEURAL_READY',
        tabId: tabId ?? null,
        requestId: requestId ?? payload.requestId ?? null,
        source: 'chessio-neural',
        data: payload,
      });
    }

    function emitResult(tabId, payload) {
      emitRuntime({
        type: 'NEURAL_RESULT',
        tabId: tabId ?? null,
        requestId: payload.requestId ?? null,
        source: 'chessio-neural',
        data: payload,
      });
    }

    function emitError(tabId, requestId, code, message) {
      const errStr = message instanceof Error ? message.message : String(message || 'Unknown neural error');
      emitRuntime({
        type: 'NEURAL_ERROR',
        tabId: tabId ?? null,
        requestId: requestId ?? null,
        source: 'chessio-neural',
        data: {
          requestId: requestId ?? null,
          tabId: tabId ?? null,
          code: code || 'NEURAL_ERROR',
          error: errStr,
          message: errStr,
          source: 'chessio-neural',
        },
      });
    }

    function cleanupWorker() {
      if (worker) {
        try { worker.terminate(); } catch (_) {}
        worker = null;
      }
      ready = false;
    }

    function failControlPending(reason, code = 'WORKER_RESET') {
      for (const [reqId, entry] of controlPending.entries()) {
        if (entry.timer) clearTimeout(entry.timer);
        const err = new Error(reason);
        err.code = code;
        err.requestId = reqId;
        entry.reject(err);
      }
      controlPending.clear();
    }

    function failSearchState(reason, code = 'WORKER_RESET') {
      if (activeSearch) {
        const cur = activeSearch;
        activeSearch = null;
        if (cur.timer) clearTimeout(cur.timer);
        if (cur.reject) {
          const err = new Error(reason);
          err.code = code;
          err.requestId = cur.requestId;
          cur.reject(err);
        }
        if (!cur.closedTab) {
          emitError(cur.tabId, cur.requestId, code, reason);
        }
      }
      while (waitingQueue.length > 0) {
        const queued = waitingQueue.shift();
        if (queued.reject) {
          const err = new Error(reason);
          err.code = code;
          err.requestId = queued.requestId;
          queued.reject(err);
        }
        if (!queued.closedTab) {
          emitError(queued.tabId, queued.requestId, code, reason);
        }
      }
    }

    function drainNextSearch() {
      if (!worker || !ready || activeSearch || waitingQueue.length === 0) return;
      const next = waitingQueue.shift();
      dispatchActiveSearch(next);
    }

    function dispatchActiveSearch(entry) {
      if (!worker || !ready) {
        const err = new Error(lastError || 'Neural Worker is not ready');
        err.code = 'NOT_INITIALIZED';
        err.requestId = entry.requestId;
        if (!entry.closedTab) emitError(entry.tabId, entry.requestId, err.code, err.message);
        if (entry.reject) entry.reject(err);
        return;
      }

      entry.tDispatched = nowMs();
      entry.queueWaitMs = Math.round((entry.tDispatched - entry.tEnqueue) * 1000) / 1000;
      const timeoutMs = entry.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

      entry.timer = timeoutMs > 0
        ? setTimeout(() => {
            if (activeSearch !== entry) return;
            activeSearch = null;
            const err = new Error(`Neural request timeout after ${timeoutMs}ms`);
            err.code = 'REQUEST_TIMEOUT';
            err.requestId = entry.requestId;
            try {
              worker.postMessage({
                type: 'STOP_NEURAL',
                requestId: nextRequestId('timeout-stop'),
                targetRequestId: entry.requestId,
              });
            } catch (_) {}
            if (!entry.closedTab) {
              emitError(entry.tabId, entry.requestId, 'REQUEST_TIMEOUT', err.message);
            }
            if (entry.reject) entry.reject(err);
            drainNextSearch();
          }, timeoutMs)
        : null;

      activeSearch = entry;
      try {
        const msgPayload = {
          type: 'ANALYZE_NEURAL',
          requestId: entry.requestId,
          fen: entry.fen,
          searchDepth: entry.searchDepth,
          quiescenceDepth: entry.quiescenceDepth,
          multiPV: entry.multiPV,
          nodeLimit: entry.nodeLimit,
          exactRootRanking: entry.exactRootRanking,
          useAlphaBeta: entry.useAlphaBeta,
          historyKeys: entry.historyKeys,
          policyOrdering: false,
        };
        if (activeModelKey === 'v2c') {
          msgPayload.maxDepth = entry.maxDepth ?? 12;
          msgPayload.maxTimeMs = entry.maxTimeMs ?? 50;
          msgPayload.maxPly = entry.maxPly ?? 64;
          msgPayload.useTT = entry.useTT !== false;
          msgPayload.useMoveOrdering = entry.useMoveOrdering !== false;
          msgPayload.clearTT = Boolean(entry.clearTT);
          msgPayload.useCheckExtensions = entry.useCheckExtensions !== false;
          msgPayload.quietChecksInQ = entry.quietChecksInQ ?? 1;
          msgPayload.maxCheckExtensions = entry.maxCheckExtensions ?? 2;
          msgPayload.includePolicyHints = entry.includePolicyHints !== false;
          if (entry.policyTopK !== undefined) msgPayload.policyTopK = entry.policyTopK;
        }
        worker.postMessage(msgPayload);
      } catch (err) {
        if (entry.timer) clearTimeout(entry.timer);
        if (activeSearch === entry) activeSearch = null;
        const msg = err instanceof Error ? err.message : String(err);
        if (!entry.closedTab) emitError(entry.tabId, entry.requestId, 'DISPATCH_FAILED', msg);
        if (entry.reject) entry.reject(err);
        drainNextSearch();
      }
    }

    function handleWorkerMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      const reqId = msg.requestId;

      if (msg.type === 'NEURAL_READY') {
        ready = msg.ready !== false;
        if (ready && !msg.pong && !msg.stopped) {
          lastReadyInfo = msg;
          lastError = null;
        }
        if (reqId && controlPending.has(reqId)) {
          const ctrl = controlPending.get(reqId);
          controlPending.delete(reqId);
          if (ctrl.timer) clearTimeout(ctrl.timer);
          const roundTripMs = Math.round((nowMs() - ctrl.tStart) * 1000) / 1000;
          ctrl.resolve({ ...msg, roundTripMs });
        }
        return;
      }

      if (msg.type === 'NEURAL_RESULT') {
        if (activeSearch && reqId === activeSearch.requestId) {
          const done = activeSearch;
          activeSearch = null;
          if (done.timer) clearTimeout(done.timer);

          const finishedAt = nowMs();
          const roundTripMs = Math.round((finishedAt - done.tEnqueue) * 1000) / 1000;
          const activeSpec = MODEL_SPECS[activeModelKey] || MODEL_SPECS.v1;
          const payload = {
            ...msg,
            tabId: done.tabId ?? null,
            queueWaitMs: done.queueWaitMs ?? 0,
            roundTripMs,
            modelKey: activeModelKey,
            engineSource: msg.engineSource || activeSpec.engineSource,
            policyOrdering: false,
            source: 'chessio-neural',
          };

          if (!done.closedTab) {
            emitResult(done.tabId, payload);
          }
          if (done.resolve) done.resolve(payload);
          drainNextSearch();
          return;
        }
        return;
      }

      if (msg.type === 'NEURAL_ERROR') {
        lastError = msg.error || 'Unknown neural worker error';
        if (msg.code === 'INIT_FAILED') {
          ready = false;
        }

        if (reqId && controlPending.has(reqId)) {
          const ctrl = controlPending.get(reqId);
          controlPending.delete(reqId);
          if (ctrl.timer) clearTimeout(ctrl.timer);
          const err = new Error(lastError);
          err.code = msg.code || 'NEURAL_ERROR';
          err.requestId = reqId;
          ctrl.reject(err);
          return;
        }

        if (activeSearch && (!reqId || reqId === activeSearch.requestId)) {
          const failed = activeSearch;
          activeSearch = null;
          if (failed.timer) clearTimeout(failed.timer);
          const err = new Error(lastError);
          err.code = msg.code || 'NEURAL_ERROR';
          err.requestId = failed.requestId;
          if (!failed.closedTab) {
            emitError(failed.tabId, failed.requestId, err.code, lastError);
          }
          if (failed.reject) failed.reject(err);
          drainNextSearch();
          return;
        }
      }
    }

    function spawnWorker() {
      if (worker) return worker;
      if (typeof WorkerCtor !== 'function') {
        throw new Error('Web Workers are unavailable in this runtime');
      }
      if (!isPermittedLocalUrl(activeWorkerUrl)) {
        throw new Error(`Refusing non-local neural worker URL: ${activeWorkerUrl}`);
      }
      const t0 = nowMs();
      const w = new WorkerCtor(activeWorkerUrl);
      workerSpawnCount += 1;
      w.__createdMs = Math.round((nowMs() - t0) * 1000) / 1000;

      w.onmessage = (ev) => handleWorkerMessage(ev && ev.data);
      w.onerror = (ev) => {
        const msg = (ev && ev.message) || 'Neural worker crashed unexpectedly';
        lastError = msg;
        cleanupWorker();
        failControlPending(msg, 'WORKER_CRASHED');
        failSearchState(msg, 'WORKER_CRASHED');
      };
      w.onmessageerror = () => {
        const msg = 'Neural worker structured-clone message error';
        lastError = msg;
        failControlPending(msg, 'WORKER_MESSAGE_ERROR');
        failSearchState(msg, 'WORKER_MESSAGE_ERROR');
      };

      worker = w;
      return worker;
    }

    function sendControl(payload, transferList = [], timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS, onTimeout = null) {
      const w = spawnWorker();
      const requestId = payload.requestId || nextRequestId(payload.type.toLowerCase());
      const message = { ...payload, requestId };

      return new Promise((resolve, reject) => {
        const timer = timeoutMs > 0
          ? setTimeout(() => {
              if (!controlPending.has(requestId)) return;
              controlPending.delete(requestId);
              if (typeof onTimeout === 'function') {
                try { onTimeout(); } catch (_) {}
              }
              const err = new Error(`Neural control timeout after ${timeoutMs}ms (${message.type})`);
              err.code = message.type === 'INIT_NEURAL' ? 'INIT_TIMEOUT' : 'TIMEOUT';
              err.requestId = requestId;
              reject(err);
            }, timeoutMs)
          : null;

        controlPending.set(requestId, {
          resolve,
          reject,
          timer,
          type: message.type,
          tStart: nowMs(),
        });

        try {
          if (transferList && transferList.length > 0) {
            w.postMessage(message, transferList);
          } else {
            w.postMessage(message);
          }
        } catch (err) {
          controlPending.delete(requestId);
          if (timer) clearTimeout(timer);
          reject(err);
        }
      });
    }

    async function init(initOpts = {}) {
      const requestedTabId = initOpts.tabId ?? null;
      const requestedId = initOpts.requestId || nextRequestId('init');
      const requestedKey = normalizeModelKey(initOpts.modelVersion || initOpts.modelKey);
      const targetKey = requestedKey || activeModelKey;
      const targetSpec = MODEL_SPECS[targetKey] || MODEL_SPECS.v1;
      const switchingModel = Boolean(requestedKey && requestedKey !== activeModelKey);
      const force = Boolean(initOpts.force) || switchingModel;

      // Avoid spawning duplicate Workers when already ready for the same config
      if (ready && worker && !force && !initOpts.modelBuffer && !initOpts.modelUrl) {
        const cachedReady = {
          ...lastReadyInfo,
          requestId: requestedId,
          tabId: requestedTabId,
          ready: true,
          cachedReady: true,
          modelKey: activeModelKey,
          engineSource: (MODEL_SPECS[activeModelKey] || MODEL_SPECS.v1).engineSource,
          policyOrdering: false,
          workerStartupMs: worker.__createdMs || 0,
          totalInitMs: lastReadyInfo?.totalInitMs || 0,
          source: 'chessio-neural',
        };
        if (initOpts.emitEvent !== false) {
          emitReady(requestedTabId, requestedId, cachedReady);
        }
        return cachedReady;
      }

      if (initializing && !force) {
        const res = await initializing;
        if (initOpts.emitEvent !== false) {
          emitReady(requestedTabId, requestedId, { ...res, requestId: requestedId, tabId: requestedTabId });
        }
        return { ...res, requestId: requestedId, tabId: requestedTabId };
      }

      if (switchingModel) {
        failControlPending('Neural model switched', 'MODEL_SWITCHED');
        failSearchState('Neural model switched', 'MODEL_SWITCHED');
        cleanupWorker();
        activeModelKey = targetKey;
        activeWorkerUrl = resolveLocalAssetUrl((hasCustomPaths && !requestedKey) ? baseWorkerUrl : targetSpec.workerUrl);
        activeModelUrl = resolveLocalAssetUrl(initOpts.modelUrl || targetSpec.modelUrl);
        activeExpectedHash = initOpts.expectedHash !== undefined ? initOpts.expectedHash : targetSpec.expectedHash;
        lastReadyInfo = null;
        lastError = null;
        retainedBuffer = null;
      } else if (force) {
        failControlPending('Neural worker reinitializing', 'WORKER_RESTARTED');
        failSearchState('Neural worker reinitializing', 'WORKER_RESTARTED');
        cleanupWorker();
        lastReadyInfo = null;
        lastError = null;
        if (!hasCustomPaths) {
          activeWorkerUrl = resolveLocalAssetUrl(targetSpec.workerUrl);
          if (initOpts.modelUrl !== undefined || !activeModelUrl) {
            activeModelUrl = resolveLocalAssetUrl(initOpts.modelUrl || targetSpec.modelUrl);
          }
          if (initOpts.expectedHash !== undefined || activeExpectedHash == null) {
            activeExpectedHash = initOpts.expectedHash !== undefined ? initOpts.expectedHash : targetSpec.expectedHash;
          }
        }
      } else if (!worker && requestedKey && !hasCustomPaths) {
        activeModelKey = targetKey;
        activeWorkerUrl = resolveLocalAssetUrl(targetSpec.workerUrl);
        activeModelUrl = resolveLocalAssetUrl(initOpts.modelUrl || targetSpec.modelUrl);
        activeExpectedHash = initOpts.expectedHash !== undefined ? initOpts.expectedHash : targetSpec.expectedHash;
      }

      const myEpoch = ++initEpoch;

      const runInit = async () => {
        const tInitStart = nowMs();
        const expectedHash = initOpts.expectedHash !== undefined ? initOpts.expectedHash : activeExpectedHash;
        activeExpectedHash = expectedHash;
        ready = false;
        lastError = null;

        let bufferToTransfer = null;

        if (initOpts.modelBuffer) {
          const view = initOpts.modelBuffer instanceof ArrayBuffer
            ? initOpts.modelBuffer
            : initOpts.modelBuffer.buffer.slice(
                initOpts.modelBuffer.byteOffset,
                initOpts.modelBuffer.byteOffset + initOpts.modelBuffer.byteLength
              );
          if (!initOpts.modelUrl) {
            retainedBuffer = view.slice(0);
            activeModelUrl = null;
          }
          bufferToTransfer = view;
        } else {
          const url = resolveLocalAssetUrl(initOpts.modelUrl || activeModelUrl || defaultModelUrl);
          if (!isPermittedLocalUrl(url)) {
            throw Object.assign(new Error(`Blocked non-local model URL: ${url}`), { code: 'INIT_FAILED' });
          }
          activeModelUrl = url;
          retainedBuffer = null;

          const fetcher = options.fetch || global.fetch;
          if (typeof fetcher !== 'function') {
            throw Object.assign(new Error('No fetch() implementation available for local CHNN binary'), { code: 'INIT_FAILED' });
          }
          let resp;
          try {
            resp = await fetcher(url, { cache: 'no-store' });
          } catch (fetchErr) {
            throw Object.assign(
              new Error(`Failed to load CHNN binary from ${url}: ${fetchErr?.message || fetchErr}`),
              { code: 'MODEL_FETCH_FAILED' }
            );
          }
          if (!resp.ok) {
            throw Object.assign(
              new Error(`Missing or unreadable CHNN binary (${resp.status} ${resp.statusText})`),
              { code: 'MODEL_FETCH_FAILED' }
            );
          }
          bufferToTransfer = await resp.arrayBuffer();
        }

        // Validate SHA-256 hash prior to zero-copy transfer when subtle crypto is available
        if (expectedHash && bufferToTransfer) {
          const fastHex = await sha256BufferHex(bufferToTransfer);
          if (fastHex && fastHex.toLowerCase() !== String(expectedHash).toLowerCase()) {
            throw Object.assign(
              new Error(`CHNN model SHA-256 mismatch: expected ${expectedHash}, got ${fastHex}`),
              { code: 'INIT_FAILED' }
            );
          }
        }

        const w = spawnWorker();
        const readyResp = await sendControl(
          {
            type: 'INIT_NEURAL',
            requestId: requestedId,
            modelBuffer: bufferToTransfer,
            expectedHash: expectedHash || undefined,
          },
          [bufferToTransfer],
          initOpts.timeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
          () => {
            cleanupWorker();
          }
        );

        const totalInitMs = Math.round((nowMs() - tInitStart) * 1000) / 1000;
        const enriched = {
          ...readyResp,
          tabId: requestedTabId,
          modelKey: activeModelKey,
          engineSource: readyResp.engineSource || targetSpec.engineSource,
          searchEngine: readyResp.searchEngine || targetSpec.searchEngine,
          policyOrdering: false,
          workerStartupMs: w.__createdMs || 0,
          totalInitMs,
          source: 'chessio-neural',
        };
        if (myEpoch === initEpoch) {
          lastReadyInfo = enriched;
        }
        return enriched;
      };

      const p = runInit()
        .then((res) => {
          if (myEpoch === initEpoch && initOpts.emitEvent !== false) {
            emitReady(requestedTabId, requestedId, res);
          }
          return res;
        })
        .catch((err) => {
          if (myEpoch === initEpoch) {
            cleanupWorker();
            lastError = err instanceof Error ? err.message : String(err);
            const code = err?.code || 'INIT_FAILED';
            if (initOpts.emitEvent !== false) {
              emitError(requestedTabId, requestedId, code, lastError);
            }
          }
          throw err;
        })
        .finally(() => {
          if (initializing === p) initializing = null;
        });

      initializing = p;
      return p;
    }

    function analyze(params = {}) {
      const requestId = params.requestId || nextRequestId('an');
      const tabId = params.tabId ?? null;

      if (params.policyOrdering === true || params.searchEngine === 'v2c-policy') {
        const msg = 'Live V2-C search enforces policyOrdering = false per M11.4.5 validation';
        emitError(tabId, requestId, 'POLICY_ORDERING_FORBIDDEN', msg);
        const err = new Error(msg);
        err.code = 'POLICY_ORDERING_FORBIDDEN';
        err.requestId = requestId;
        return Promise.reject(err);
      }

      const reqModelKey = normalizeModelKey(params.modelVersion ?? params.modelKey);
      if (reqModelKey && reqModelKey !== activeModelKey) {
        const msg = `Requested model "${reqModelKey}" does not match active loaded model "${activeModelKey}"`;
        emitError(tabId, requestId, 'MODEL_MISMATCH', msg);
        const err = new Error(msg);
        err.code = 'MODEL_MISMATCH';
        err.requestId = requestId;
        return Promise.reject(err);
      }

      if (!ready || !worker) {
        const msg = lastError || 'Neural model not initialized; call INIT_NEURAL or PING_NEURAL first';
        emitError(tabId, requestId, 'NOT_INITIALIZED', msg);
        const err = new Error(msg);
        err.code = 'NOT_INITIALIZED';
        err.requestId = requestId;
        return Promise.reject(err);
      }

      if (!params.fen || typeof params.fen !== 'string') {
        const msg = 'ANALYZE_NEURAL requires a valid fen string';
        emitError(tabId, requestId, 'INVALID_REQUEST', msg);
        const err = new Error(msg);
        err.code = 'INVALID_REQUEST';
        err.requestId = requestId;
        return Promise.reject(err);
      }

      return new Promise((resolve, reject) => {
        const isV2C = activeModelKey === 'v2c';
        const entry = {
          requestId,
          tabId,
          fen: params.fen,
          searchDepth: params.searchDepth ?? (isV2C ? 12 : 1),
          maxDepth: params.maxDepth ?? (isV2C ? 12 : undefined),
          maxTimeMs: params.maxTimeMs ?? (isV2C ? 50 : undefined),
          maxPly: params.maxPly ?? (isV2C ? 64 : undefined),
          quiescenceDepth: params.quiescenceDepth ?? 2,
          multiPV: params.multiPV,
          nodeLimit: params.nodeLimit ?? (isV2C ? 250000 : 25000),
          exactRootRanking: params.exactRootRanking !== false,
          useAlphaBeta: params.useAlphaBeta !== false,
          useTT: params.useTT !== false,
          useMoveOrdering: params.useMoveOrdering !== false,
          clearTT: Boolean(params.clearTT),
          useCheckExtensions: params.useCheckExtensions !== false,
          quietChecksInQ: params.quietChecksInQ ?? 1,
          maxCheckExtensions: params.maxCheckExtensions ?? 2,
          includePolicyHints: params.includePolicyHints !== false,
          policyTopK: params.policyTopK,
          historyKeys: params.historyKeys,
          timeoutMs: params.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
          tEnqueue: nowMs(),
          tDispatched: null,
          queueWaitMs: 0,
          timer: null,
          stopSent: false,
          closedTab: false,
          resolve,
          reject,
        };

        // Check if this tab already has a queued item in waitingQueue
        const existingIdx = waitingQueue.findIndex((item) => item.tabId === tabId);
        if (existingIdx !== -1) {
          const oldQueued = waitingQueue[existingIdx];
          waitingQueue[existingIdx] = entry;
          const abortedPayload = makeAbortedResult(oldQueued, 'superseded');
          if (!oldQueued.closedTab) emitResult(oldQueued.tabId, abortedPayload);
          if (oldQueued.resolve) oldQueued.resolve(abortedPayload);

          // Also nudge active search if it belongs to THIS same tab and wasn't stopped yet
          if (activeSearch && activeSearch.tabId === tabId && !activeSearch.stopSent) {
            activeSearch.stopSent = true;
            try {
              worker.postMessage({
                type: 'STOP_NEURAL',
                requestId: nextRequestId('supersede-stop'),
                targetRequestId: activeSearch.requestId,
              });
            } catch (_) {}
          }
          return;
        }

        // Fast path: Worker completely idle
        if (!activeSearch && waitingQueue.length === 0) {
          dispatchActiveSearch(entry);
          return;
        }

        // Bounded queue enforcement for new distinct tabs
        if (waitingQueue.length >= maxQueueSize) {
          const msg = `Neural scheduler queue full (max=${maxQueueSize})`;
          emitError(tabId, requestId, 'QUEUE_FULL', msg);
          const err = new Error(msg);
          err.code = 'QUEUE_FULL';
          err.requestId = requestId;
          reject(err);
          return;
        }

        waitingQueue.push(entry);

        // Same tab active: preempt immediately; DIFFERENT tab active: preserve active tab & wait in fair FIFO
        if (activeSearch && activeSearch.tabId === tabId && !activeSearch.stopSent) {
          activeSearch.stopSent = true;
          try {
            worker.postMessage({
              type: 'STOP_NEURAL',
              requestId: nextRequestId('supersede-stop'),
              targetRequestId: activeSearch.requestId,
            });
          } catch (_) {}
        }
      });
    }

    async function stop(stopOpts = {}) {
      // Support both stop('req-id') and stop({ tabId, targetRequestId, requestId })
      const opts = (stopOpts && typeof stopOpts === 'object')
        ? stopOpts
        : { targetRequestId: stopOpts || null };
      const reqTab = opts.tabId ?? null;
      const targetId = opts.targetRequestId || null;
      const requestId = opts.requestId || nextRequestId('stop');

      let stoppedQueued = 0;
      const kept = [];
      for (const item of waitingQueue) {
        const matches = targetId ? item.requestId === targetId : item.tabId === reqTab;
        if (matches) {
          stoppedQueued++;
          const abortedPayload = makeAbortedResult(item, 'stopped');
          if (!item.closedTab) emitResult(item.tabId, abortedPayload);
          if (item.resolve) item.resolve(abortedPayload);
        } else {
          kept.push(item);
        }
      }
      waitingQueue = kept;

      let stoppedActive = false;
      if (worker && activeSearch) {
        const activeMatches = targetId
          ? activeSearch.requestId === targetId
          : (reqTab === null || activeSearch.tabId === reqTab);
        if (activeMatches) {
          stoppedActive = true;
          if (!activeSearch.stopSent) {
            activeSearch.stopSent = true;
            try {
              await sendControl(
                {
                  type: 'STOP_NEURAL',
                  requestId,
                  targetRequestId: activeSearch.requestId,
                },
                [],
                opts.timeoutMs ?? 3000
              );
            } catch (_) { /* ignore stop control timeout if worker already transitioning */ }
          }
        }
      }

      const out = {
        type: 'NEURAL_READY',
        requestId,
        tabId: reqTab,
        stopped: true,
        stoppedQueued,
        stoppedActive,
        ready,
        source: 'chessio-neural',
      };
      return out;
    }

    function handleTabClosed(closedTabId) {
      if (closedTabId === undefined || closedTabId === null) return { clearedQueued: 0, stoppedActive: false };

      let clearedQueued = 0;
      const surviving = [];
      for (const item of waitingQueue) {
        if (item.tabId === closedTabId) {
          clearedQueued++;
          item.closedTab = true;
          const abortedPayload = makeAbortedResult(item, 'tab_closed');
          if (item.resolve) item.resolve(abortedPayload);
        } else {
          surviving.push(item);
        }
      }
      waitingQueue = surviving;

      let stoppedActive = false;
      if (activeSearch && activeSearch.tabId === closedTabId) {
        stoppedActive = true;
        activeSearch.closedTab = true;
        if (worker && !activeSearch.stopSent) {
          activeSearch.stopSent = true;
          try {
            worker.postMessage({
              type: 'STOP_NEURAL',
              requestId: nextRequestId('tab-closed-stop'),
              targetRequestId: activeSearch.requestId,
            });
          } catch (_) {}
        }
      }

      return { clearedQueued, stoppedActive };
    }

    async function ping(pingOpts = {}) {
      const opts = (pingOpts && typeof pingOpts === 'object') ? pingOpts : {};
      const requestId = opts.requestId || nextRequestId('ping');
      const tabId = opts.tabId ?? null;
      const requestedKey = normalizeModelKey(opts.modelVersion ?? opts.modelKey);
      const needsModelSwitch = Boolean(requestedKey && requestedKey !== activeModelKey);

      if ((!worker || !ready || needsModelSwitch) && (opts.initIfIdle || needsModelSwitch)) {
        try {
          const readyRes = await init({
            tabId,
            requestId,
            modelVersion: requestedKey || undefined,
            emitEvent: opts.emitEvent,
          });
          return { ...readyRes, pong: true, workerAlive: Boolean(worker) };
        } catch (err) {
          return {
            type: 'NEURAL_READY',
            pong: true,
            ready: false,
            workerAlive: Boolean(worker),
            modelKey: activeModelKey,
            tabId,
            requestId,
            initError: err?.message || String(err),
            source: 'chessio-neural',
          };
        }
      }

      if (!worker) {
        const res = {
          type: 'NEURAL_READY',
          pong: true,
          ready: false,
          workerAlive: false,
          modelKey: activeModelKey,
          tabId,
          requestId,
          initError: lastError,
          source: 'chessio-neural',
        };
        if (opts.emitEvent) emitReady(tabId, requestId, res);
        return res;
      }

      try {
        const resp = await sendControl(
          { type: 'PING_NEURAL', requestId },
          [],
          opts.timeoutMs ?? 3000
        );
        const activeSpec = MODEL_SPECS[activeModelKey] || MODEL_SPECS.v1;
        const enriched = {
          ...resp,
          pong: true,
          workerAlive: true,
          tabId,
          modelKey: activeModelKey,
          engineSource: resp.engineSource || activeSpec.engineSource,
          queueLength: waitingQueue.length,
          source: 'chessio-neural',
        };
        if (opts.emitEvent) emitReady(tabId, requestId, enriched);
        return enriched;
      } catch (err) {
        const errCode = (err && err.code) || 'NEURAL_ERROR';
        const errMsg = (err && err.message) || 'Neural ping failed';
        lastError = errMsg;
        if (opts.emitEvent) emitError(tabId, requestId, errCode, errMsg);
        return {
          type: 'NEURAL_READY',
          pong: false,
          ready: false,
          workerAlive: Boolean(worker),
          modelKey: activeModelKey,
          tabId,
          requestId,
          initError: errMsg,
          source: 'chessio-neural',
        };
      }
    }

    async function restart(restartOpts = {}) {
      const requestId = restartOpts.requestId || nextRequestId('restart');
      const tabId = restartOpts.tabId ?? null;
      const hard = restartOpts.hard !== false;
      const requestedKey = normalizeModelKey(restartOpts.modelVersion ?? restartOpts.modelKey);
      const needsModelSwitch = Boolean(requestedKey && requestedKey !== activeModelKey);

      if (hard || needsModelSwitch) {
        cleanupWorker();
        failControlPending('Neural worker restarted', 'WORKER_RESTARTED');
        failSearchState('Neural worker restarted', 'WORKER_RESTARTED');
      }

      if (!worker || needsModelSwitch || restartOpts.modelBuffer || restartOpts.modelUrl) {
        return init({
          force: true,
          requestId,
          tabId,
          modelVersion: requestedKey || undefined,
          emitEvent: restartOpts.emitEvent,
          modelBuffer: restartOpts.modelBuffer || (!needsModelSwitch ? retainedBuffer : null) || undefined,
          modelUrl: restartOpts.modelUrl || (!needsModelSwitch ? activeModelUrl : undefined),
          expectedHash: restartOpts.expectedHash !== undefined
            ? restartOpts.expectedHash
            : (!needsModelSwitch ? activeExpectedHash : undefined),
          timeoutMs: restartOpts.timeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
        });
      }

      const softResp = await sendControl(
        { type: 'RESTART_NEURAL', requestId },
        [],
        restartOpts.timeoutMs ?? 10000
      );
      const activeSpec = MODEL_SPECS[activeModelKey] || MODEL_SPECS.v1;
      const out = {
        ...softResp,
        tabId,
        modelKey: activeModelKey,
        engineSource: softResp.engineSource || activeSpec.engineSource,
        restarted: true,
        source: 'chessio-neural',
      };
      if (restartOpts.emitEvent !== false) {
        emitReady(tabId, requestId, out);
      }
      return out;
    }

    function destroy() {
      cleanupWorker();
      failControlPending('Neural offscreen controller destroyed', 'DESTROYED');
      failSearchState('Neural offscreen controller destroyed', 'DESTROYED');
      retainedBuffer = null;
      eventListeners.clear();
    }

    function onEvent(fn) {
      if (typeof fn !== 'function') return () => {};
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    }

    function getStatus() {
      return {
        workerAlive: Boolean(worker),
        workerSpawnCount,
        ready,
        initializing: Boolean(initializing),
        activeRequest: activeSearch
          ? { requestId: activeSearch.requestId, tabId: activeSearch.tabId, fen: activeSearch.fen }
          : null,
        queueLength: waitingQueue.length,
        queuedTabs: waitingQueue.map((q) => ({ tabId: q.tabId, requestId: q.requestId })),
        lastReadyInfo,
        lastError,
        activeModelKey,
        activeWorkerUrl,
        activeModelUrl,
        approvedModelHash: activeExpectedHash,
        source: 'chessio-neural',
      };
    }

    /**
     * Coexistence listener for the shared chrome.runtime offscreen document.
     * Enforces strict MV3 background service worker sender authentication:
     * rejects direct content-script, extension-page, spoofed, and missing senders
     * (`return false`) before any model fetch, Worker spawn, or queue mutation.
     * Ignores Stockfish and unknown messages (`return false`).
     * Handles background-originated TAB_CLOSED non-exclusively (`return false`).
     */
    function handleRuntimeMessage(message, sender, sendResponse) {
      if (!message || typeof message.type !== 'string' || !HANDLED_RUNTIME_TYPES.has(message.type)) {
        return false;
      }
      if (!isTrustedBackgroundSender(sender)) {
        return false;
      }

      if (message.type === 'TAB_CLOSED') {
        const cleanupSummary = handleTabClosed(message.tabId);
        if (typeof sendResponse === 'function') {
          sendResponse({ status: 'tab_closed', source: 'chessio-neural', ...cleanupSummary });
        }
        return false; // Crucial: Stockfish `offscreen.js` must also receive TAB_CLOSED
      }

      const tabId = message.tabId ?? null;
      const requestId = message.requestId || null;

      if (message.type === 'PING_NEURAL') {
        const reqKey = normalizeModelKey(message.modelVersion ?? message.modelKey);
        const switchNeeded = Boolean(reqKey && reqKey !== activeModelKey);
        // Lazy initialization triggered ONLY upon PING_NEURAL / INIT_NEURAL
        if ((!ready && !initializing && !lastError) || switchNeeded) {
          void ping({
            tabId,
            requestId,
            modelVersion: reqKey || undefined,
            initIfIdle: true,
            emitEvent: true,
          }).catch(() => {});
        } else if (ready) {
          void ping({ tabId, requestId, initIfIdle: false, emitEvent: true }).catch(() => {});
        } else if (lastError) {
          emitError(tabId, requestId, 'INIT_FAILED', lastError);
        }
        sendResponse({
          ready: ready && !switchNeeded,
          initializing: Boolean(initializing) || switchNeeded,
          modelKey: reqKey || activeModelKey,
          source: 'chessio-neural',
        });
        return true;
      }

      if (message.type === 'INIT_NEURAL') {
        const reqKey = normalizeModelKey(message.modelVersion ?? message.modelKey);
        void init({
          tabId,
          requestId,
          modelVersion: reqKey || undefined,
          force: Boolean(message.force),
          modelUrl: message.modelUrl,
          modelBuffer: message.modelBuffer,
          expectedHash: message.expectedHash,
          emitEvent: true,
        }).catch(() => {});
        sendResponse({ status: 'neural_initializing', ready, requestId, tabId, modelKey: reqKey || activeModelKey });
        return true;
      }

      if (message.type === 'ANALYZE_NEURAL') {
        const reqKey = normalizeModelKey(message.modelVersion ?? message.modelKey);
        void analyze({
          tabId,
          requestId,
          modelVersion: reqKey || undefined,
          fen: message.fen,
          searchDepth: message.searchDepth,
          maxDepth: message.maxDepth,
          maxTimeMs: message.maxTimeMs,
          maxPly: message.maxPly,
          quiescenceDepth: message.quiescenceDepth,
          multiPV: message.multiPV,
          nodeLimit: message.nodeLimit,
          exactRootRanking: message.exactRootRanking,
          useAlphaBeta: message.useAlphaBeta,
          useTT: message.useTT,
          useMoveOrdering: message.useMoveOrdering,
          clearTT: message.clearTT,
          useCheckExtensions: message.useCheckExtensions,
          quietChecksInQ: message.quietChecksInQ,
          maxCheckExtensions: message.maxCheckExtensions,
          includePolicyHints: message.includePolicyHints,
          policyTopK: message.policyTopK,
          policyOrdering: message.policyOrdering,
          searchEngine: message.searchEngine,
          historyKeys: message.historyKeys,
          timeoutMs: message.timeoutMs,
        }).catch(() => {});
        sendResponse({ status: 'neural_analysis_started', requestId, tabId, modelKey: reqKey || activeModelKey });
        return true;
      }

      if (message.type === 'STOP_NEURAL') {
        void stop({
          tabId,
          targetRequestId: message.targetRequestId,
          requestId,
        }).catch(() => {});
        sendResponse({ status: 'neural_stopped', requestId, tabId });
        return true;
      }

      if (message.type === 'RESTART_NEURAL') {
        const reqKey = normalizeModelKey(message.modelVersion ?? message.modelKey);
        void restart({
          tabId,
          requestId,
          modelVersion: reqKey || undefined,
          hard: message.hard !== false,
          modelUrl: message.modelUrl,
          modelBuffer: message.modelBuffer,
          expectedHash: message.expectedHash,
          emitEvent: true,
        }).catch(() => {});
        sendResponse({ status: 'neural_restarting', requestId, tabId, modelKey: reqKey || activeModelKey });
        return true;
      }

      return false;
    }

    function attachChromeRuntimeListener() {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) {
        return null;
      }
      chrome.runtime.onMessage.addListener(handleRuntimeMessage);
      return handleRuntimeMessage;
    }

    return {
      init,
      analyze,
      stop,
      ping,
      restart,
      handleTabClosed,
      handleRuntimeMessage,
      attachChromeRuntimeListener,
      onEvent,
      destroy,
      getStatus,
      isReady: () => ready,
      isInitializing: () => Boolean(initializing),
    };
  }

  const api = {
    DEFAULT_MODEL_URL,
    DEFAULT_WORKER_URL,
    V2C_MODEL_URL,
    V2C_WORKER_URL,
    V2C_APPROVED_MODEL_HASH,
    V2C_MODEL_VERSION,
    MODEL_SPECS,
    BACKGROUND_SCRIPT_PATH,
    APPROVED_MODEL_HASH,
    MAX_QUEUE_SIZE,
    HANDLED_RUNTIME_TYPES: Array.from(HANDLED_RUNTIME_TYPES),
    createNeuralOffscreenController,
    isPermittedLocalUrl,
    resolveLocalAssetUrl,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralOffscreen = api;

  // Auto-attach passive Chrome runtime listener ONLY when loaded in extension offscreen page
  // (Lazy: waits cleanly for PING_NEURAL or INIT_NEURAL; never spawns Worker on load)
  if (
    typeof chrome !== 'undefined' &&
    chrome.runtime &&
    chrome.runtime.onMessage &&
    typeof window !== 'undefined' &&
    window.location &&
    window.location.protocol === 'chrome-extension:' &&
    window.location.pathname.endsWith('/offscreen.html')
  ) {
    const controller = createNeuralOffscreenController();
    ns.neuralController = controller;
    controller.attachChromeRuntimeListener();
    console.log('[Chessio] Neural offscreen controller registered (lazy).');
  }
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
