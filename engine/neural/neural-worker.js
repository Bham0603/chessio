// =============================================================================
// engine/neural/neural-worker.js — Dedicated Web Worker for Neural Inference
// =============================================================================
// Offline Dedicated Web Worker hosting Chessio's CHNN v1 integer evaluator and
// bounded quiescence search. Zero Stockfish code, zero remote fetches, zero
// eval/dynamic code generation, and strict requestId correlation.
//
// Inbound:
//   INIT_NEURAL, ANALYZE_NEURAL, STOP_NEURAL, PING_NEURAL, RESTART_NEURAL
// Outbound:
//   NEURAL_READY, NEURAL_RESULT, NEURAL_ERROR
// =============================================================================

(function (global) {
  'use strict';

  const isWorkerScope =
    typeof importScripts === 'function' &&
    typeof window === 'undefined';

  if (isWorkerScope) {
    importScripts('./chess-rules-compat.js', './neural-inference.js', './quiescence-search.js');
  }

  const ns = global.__chessio || {};
  const neuralInference = ns.neuralInference || (typeof require === 'function' ? require('./neural-inference') : null);
  const neuralSearch = ns.neuralSearch || (typeof require === 'function' ? require('./quiescence-search') : null);

  if (!neuralInference || !neuralSearch) {
    throw new Error('Neural Worker failed to initialize local modules');
  }

  const SLICE_BUDGET_MS = 4;

  let loadedWeights = null;
  let evaluator = null;
  let initError = null;
  let activeTask = null; // { requestId, fen, session, cancelled }
  let taskTokenSeq = 0;

  // MessageChannel provides fast (~0.05ms) macrotask yields inside Workers without 4ms setTimeout clamping
  const schedulerChannel = (isWorkerScope && typeof MessageChannel !== 'undefined') ? new MessageChannel() : null;
  const scheduledCallbacks = new Map();

  function scheduleSlice(fn) {
    if (schedulerChannel) {
      const token = ++taskTokenSeq;
      scheduledCallbacks.set(token, fn);
      schedulerChannel.port2.postMessage(token);
      return token;
    }
    if (typeof setImmediate === 'function') {
      return setImmediate(fn);
    }
    return setTimeout(fn, 0);
  }

  if (schedulerChannel) {
    schedulerChannel.port1.onmessage = (ev) => {
      const token = ev.data;
      const fn = scheduledCallbacks.get(token);
      if (fn) {
        scheduledCallbacks.delete(token);
        fn();
      }
    };
  }

  function emit(msg) {
    if (typeof global.postMessage === 'function') {
      global.postMessage(msg);
    }
  }

  function emitError(requestId, code, err) {
    const message = err instanceof Error ? err.message : String(err || 'Unknown neural worker error');
    emit({
      type: 'NEURAL_ERROR',
      requestId: requestId ?? null,
      code: code || 'NEURAL_ERROR',
      error: message,
      source: 'chessio-neural',
    });
  }

  function isLocalAssetUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
      const base = (global.location && global.location.href) ? global.location.href : 'http://127.0.0.1/';
      const parsed = new URL(rawUrl, base);
      if (parsed.protocol === 'chrome-extension:') return true;
      if (global.location && parsed.origin === global.location.origin) return true;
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

  function cancelActiveTask(reason) {
    if (!activeTask) return;
    const task = activeTask;
    task.cancelled = true;
    activeTask = null;
    try {
      const res = task.session.abort();
      emit({
        type: 'NEURAL_RESULT',
        requestId: task.requestId,
        ...res,
        aborted: true,
        abortReason: reason || 'cancelled',
        source: 'chessio-neural',
      });
    } catch (err) {
      emitError(task.requestId, 'ABORT_FAILED', err);
    }
  }

  function buildReadyPayload(requestId, extra = {}) {
    const hdr = evaluator ? evaluator.header : {};
    return {
      type: 'NEURAL_READY',
      requestId: requestId ?? null,
      ready: Boolean(evaluator),
      modelVersion: hdr.modelVersion || null,
      modelHash: hdr.modelHash || null,
      fileSizeBytes: hdr.fileSizeBytes || 0,
      numFeat: hdr.numFeat || 0,
      l1: hdr.l1 || 0,
      h1: hdr.h1 || 0,
      h2: hdr.h2 || 0,
      denseBits: hdr.denseBits || 0,
      source: 'chessio-neural',
      ...extra,
    };
  }

  async function handleInit(msg) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const requestId = msg.requestId ?? null;
    cancelActiveTask('reinit');
    initError = null;

    try {
      let buffer = msg.modelBuffer || null;
      if (!buffer && msg.modelUrl) {
        if (!isLocalAssetUrl(msg.modelUrl)) {
          throw new Error(`Blocked non-local model URL: ${msg.modelUrl}`);
        }
        const resp = await fetch(msg.modelUrl, { cache: 'no-store' });
        if (!resp.ok) {
          throw new Error(`Failed to fetch local CHNN model (${resp.status} ${resp.statusText})`);
        }
        buffer = await resp.arrayBuffer();
      }
      if (!buffer) {
        throw new Error('INIT_NEURAL requires modelBuffer or local modelUrl');
      }

      const loaded = neuralInference.loadModelFromBuffer(buffer, {
        expectedHash: msg.expectedHash || undefined,
      });
      loadedWeights = loaded;
      evaluator = neuralInference.createEvaluator(loadedWeights);

      const elapsed = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 100) / 100;
      emit(buildReadyPayload(requestId, { initMs: elapsed }));
    } catch (err) {
      loadedWeights = null;
      evaluator = null;
      initError = err instanceof Error ? err.message : String(err);
      emitError(requestId, 'INIT_FAILED', err);
    }
  }

  function runActiveSlice(task) {
    if (!activeTask || activeTask !== task || task.cancelled) return;
    try {
      const done = task.session.step(SLICE_BUDGET_MS);
      if (task.cancelled || activeTask !== task) return;

      if (done) {
        const res = task.session.finalize();
        activeTask = null;
        emit({
          type: 'NEURAL_RESULT',
          requestId: task.requestId,
          ...res,
          source: 'chessio-neural',
        });
      } else {
        scheduleSlice(() => runActiveSlice(task));
      }
    } catch (err) {
      if (activeTask === task) activeTask = null;
      emitError(task.requestId, 'SEARCH_FAILED', err);
    }
  }

  function handleAnalyze(msg) {
    const requestId = msg.requestId ?? null;
    if (!evaluator) {
      emitError(requestId, 'NOT_INITIALIZED', initError || 'Neural model has not been initialized');
      return;
    }
    if (!msg.fen || typeof msg.fen !== 'string') {
      emitError(requestId, 'INVALID_REQUEST', 'ANALYZE_NEURAL requires a valid fen string');
      return;
    }

    // Cancel any in-flight search cleanly before launching new search
    if (activeTask) {
      cancelActiveTask('superseded');
    }

    try {
      let task = null;
      const session = neuralSearch.createSearchSession(evaluator, msg.fen, {
        searchDepth: msg.searchDepth ?? 1,
        quiescenceDepth: msg.quiescenceDepth ?? 2,
        nodeLimit: msg.nodeLimit ?? 25000,
        multiPV: msg.multiPV,
        exactRootRanking: msg.exactRootRanking !== false,
        useAlphaBeta: msg.useAlphaBeta !== false,
        historyKeys: msg.historyKeys,
        shouldAbort: () => Boolean(task && task.cancelled),
      });

      if (session.isDone()) {
        // Immediate terminal position (checkmate, stalemate, draw)
        const res = session.finalize();
        emit({
          type: 'NEURAL_RESULT',
          requestId,
          ...res,
          source: 'chessio-neural',
        });
        return;
      }

      task = {
        requestId,
        fen: msg.fen,
        session,
        cancelled: false,
      };
      activeTask = task;

      // Schedule slice asynchronously so immediate back-to-back STOP_NEURAL can preempt cleanly
      scheduleSlice(() => runActiveSlice(task));
    } catch (err) {
      emitError(requestId, 'INVALID_FEN', err);
    }
  }

  function handleStop(msg) {
    const requestId = msg.requestId ?? null;
    const targetId = msg.targetRequestId ?? null;
    let stoppedId = null;
    if (activeTask && (!targetId || activeTask.requestId === targetId)) {
      stoppedId = activeTask.requestId;
      cancelActiveTask('stopped');
    }
    if (requestId != null && requestId !== stoppedId) {
      emit(buildReadyPayload(requestId, { stopped: true, targetRequestId: stoppedId }));
    }
  }

  function handlePing(msg) {
    const requestId = msg.requestId ?? null;
    emit(buildReadyPayload(requestId, {
      pong: true,
      busy: Boolean(activeTask),
      activeRequestId: activeTask ? activeTask.requestId : null,
      initError,
    }));
  }

  async function handleRestart(msg) {
    const requestId = msg.requestId ?? null;
    cancelActiveTask('restarted');
    if (msg.modelBuffer || msg.modelUrl) {
      await handleInit({
        type: 'INIT_NEURAL',
        requestId,
        modelBuffer: msg.modelBuffer,
        modelUrl: msg.modelUrl,
        expectedHash: msg.expectedHash,
      });
      return;
    }
    if (loadedWeights) {
      evaluator = neuralInference.createEvaluator(loadedWeights);
      emit(buildReadyPayload(requestId, { restarted: true }));
    } else {
      emitError(requestId, 'NOT_INITIALIZED', 'No model loaded to restart; provide modelBuffer or modelUrl');
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      emitError(null, 'MALFORMED_MESSAGE', 'Message must be an object');
      return;
    }

    switch (msg.type) {
      case 'INIT_NEURAL':
        void handleInit(msg);
        break;
      case 'ANALYZE_NEURAL':
        handleAnalyze(msg);
        break;
      case 'STOP_NEURAL':
        handleStop(msg);
        break;
      case 'PING_NEURAL':
        handlePing(msg);
        break;
      case 'RESTART_NEURAL':
        void handleRestart(msg);
        break;
      default:
        emitError(msg.requestId ?? null, 'UNKNOWN_COMMAND', `Unknown neural command: ${msg.type}`);
        break;
    }
  }

  if (typeof global.addEventListener === 'function' && isWorkerScope) {
    global.onmessage = (ev) => handleMessage(ev.data);
  }

  // Also expose handler for Node/harness testing without duplicating protocol logic
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { handleMessage };
  }
  const mod = (global.__chessio = global.__chessio || { modules: {} });
  mod.neuralWorkerHandler = handleMessage;
})(typeof self !== 'undefined' ? self : globalThis);
