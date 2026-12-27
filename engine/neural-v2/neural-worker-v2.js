// =============================================================================
// engine/neural-v2/neural-worker-v2.js — Dedicated Web Worker for Neural V2-C
// =============================================================================
// Offline Dedicated Web Worker hosting Chessio's CHN2 v2 integer evaluator
// (`v2_c_l384_h64x64_eval_wdl_policy.chn2.bin`) and frozen V2-C search engine.
//
// Zero Stockfish code, zero remote fetches, zero eval/dynamic code generation,
// strict SHA-256 verification, strict `policyOrdering = false` enforcement for
// live search, and separately computed static root legal-move policy hints.
//
// Inbound:
//   INIT_NEURAL, ANALYZE_NEURAL, STOP_NEURAL, PING_NEURAL, RESTART_NEURAL,
//   NEW_GAME_NEURAL
// Outbound:
//   NEURAL_READY, NEURAL_RESULT, NEURAL_ERROR
// =============================================================================

(function (global) {
  'use strict';

  const isWorkerScope =
    typeof importScripts === 'function' &&
    typeof window === 'undefined';

  if (isWorkerScope) {
    importScripts(
      '../neural/chess-rules-compat.js',
      './chessio-nnue-v2.js',
      './search-utils.js',
      './transposition-table.js',
      './move-ordering.js',
      './search-time-manager.js',
      './neural-search-v2.js'
    );
  }

  const ns = global.__chessio || {};
  const chess = ns.chess || (typeof require === 'function' ? require('../neural/chess-rules-compat') : null);
  const neuralInferenceV2 = ns.neuralInferenceV2;
  const neuralSearchV2 = ns.neuralSearchV2 || (typeof require === 'function' ? require('./neural-search-v2') : null);

  if (!chess || !neuralInferenceV2 || !neuralSearchV2) {
    throw new Error('Neural V2-C Worker failed to load required local modules');
  }

  const APPROVED_V2C_HASH = 'de7511145bad0deb1e3e9d09e64265739b7073e46fdab6a456b22bf38b7aed2a';
  const SLICE_BUDGET_MS = 4;

  // Exact validated Track-A V2-C benchmark configuration (with policyOrdering locked false).
  const V2C_LIVE_DEFAULTS = Object.freeze({
    maxTimeMs: 50,
    maxDepth: 12,
    quiescenceDepth: 2,
    maxPly: 64,
    nodeLimit: 250000,
    multiPV: 1,
    ttSize: 65536,
    useTT: true,
    useAlphaBeta: true,
    useMoveOrdering: true,
    clearTT: false,
    exactRootAllMoves: false,
    useCheckExtensions: true,
    quietChecksInQ: 1,
    maxCheckExtensions: 2,
    policyOrdering: false,
  });

  let loadedWeights = null;
  let evaluator = null;
  let searchContext = null;
  let initError = null;
  let activeTask = null; // { requestId, fen, session, cancelled, searchConfig, rootState }
  let taskTokenSeq = 0;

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
    const message = err instanceof Error ? err.message : String(err || 'Unknown neural V2-C worker error');
    emit({
      type: 'NEURAL_ERROR',
      requestId: requestId ?? null,
      code: code || 'NEURAL_V2_ERROR',
      error: message,
      modelKey: 'v2c',
      engineSource: 'chessio-neural-v2c',
      source: 'chessio-neural-v2c',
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

  function clampInt(val, def, min, max) {
    if (val == null || val === '') return def;
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.floor(n)));
  }

  function clampNum(val, def, min, max) {
    if (val == null || val === '') return def;
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, n));
  }

  function buildReadyPayload(requestId, extra = {}) {
    const hdr = evaluator ? evaluator.header : (loadedWeights ? loadedWeights.header : null);
    return {
      type: 'NEURAL_READY',
      requestId: requestId ?? null,
      ready: Boolean(evaluator),
      modelKey: 'v2c',
      searchEngine: 'v2c',
      policyOrdering: false,
      engineSource: 'chessio-neural-v2c',
      source: 'chessio-neural-v2c',
      modelVersion: hdr ? hdr.modelVersion : null,
      modelHash: hdr ? hdr.sha256 : null,
      fileSizeBytes: hdr ? hdr.fileSizeBytes : 0,
      numFeat: hdr ? hdr.numFeatures : 20484,
      l1: hdr ? hdr.l1 : 384,
      h1: hdr ? hdr.h1 : 64,
      h2: hdr ? hdr.h2 : 64,
      globalDim: hdr ? hdr.globalDim : 26,
      policyDim: hdr ? hdr.policyDim : 48,
      denseBits: hdr ? hdr.denseBits : 8,
      magic: hdr ? hdr.magic : 'CHN2',
      version: hdr ? hdr.version : 2,
      headInfo: {
        eval: true,
        wdl: true,
        policy: Boolean(hdr && hdr.policyDim > 0),
        policyOrderingInLiveSearch: false,
      },
      ...extra,
    };
  }

  function computeStaticPolicyHints(rootState, maxHints = 5) {
    if (!evaluator || !rootState || !evaluator.header || !(evaluator.header.policyDim > 0)) {
      return [];
    }
    try {
      const legalMoves = chess.generateLegalMoves(rootState);
      if (!legalMoves || legalMoves.length === 0) return [];
      const legalSet = new Set(legalMoves.map((m) => m.uci));
      const staticOut = evaluator.evaluateState(rootState, { includePolicy: true });
      const rawPolicy = Array.isArray(staticOut && staticOut.policyMoves) ? staticOut.policyMoves : [];
      const hints = [];
      for (let i = 0; i < rawPolicy.length && hints.length < maxHints; i++) {
        const entry = rawPolicy[i];
        if (!entry || !entry.uci || !legalSet.has(entry.uci)) continue;
        const prob = Number.isFinite(entry.prob) ? Math.max(0, Math.min(1, entry.prob)) : 0;
        const logit = Number.isFinite(entry.logit) ? Math.round(entry.logit * 1000) / 1000 : 0;
        const san = chess.moveToSAN(rootState, entry.move || entry.uci, legalMoves) || entry.uci;
        hints.push({
          rank: hints.length + 1,
          uci: entry.uci,
          san,
          prob: Math.round(prob * 10000) / 10000,
          probPct: Math.round(prob * 1000) / 10,
          logit,
        });
      }
      return hints;
    } catch (_) {
      return [];
    }
  }

  function finalizeV2CResponse(rawRes, taskMeta) {
    const hdr = evaluator ? evaluator.header : (loadedWeights ? loadedWeights.header : {});
    const isTerminal = Boolean(rawRes && rawRes.terminal);
    const isAborted = Boolean(rawRes && rawRes.aborted);
    const policyHints = (!isTerminal && !isAborted && taskMeta && taskMeta.includePolicyHints !== false && taskMeta.rootState)
      ? computeStaticPolicyHints(taskMeta.rootState, taskMeta.policyTopK || 5)
      : [];

    const wdl = (rawRes && rawRes.wdl && Number.isFinite(rawRes.wdl.win) && Number.isFinite(rawRes.wdl.draw) && Number.isFinite(rawRes.wdl.loss))
      ? rawRes.wdl
      : { win: 0, draw: 1, loss: 0 };
    const evalCp = (rawRes && Number.isFinite(rawRes.evaluationCp)) ? rawRes.evaluationCp : 0;
    const staticCp = (rawRes && Number.isFinite(rawRes.staticEvalCp)) ? rawRes.staticEvalCp : evalCp;

    return {
      ...rawRes,
      engineVersion: 'v2c',
      modelKey: 'v2c',
      searchEngine: 'v2c',
      policyOrdering: false,
      engineSource: 'chessio-neural-v2c',
      source: 'chessio-neural-v2c',
      modelVersion: hdr.modelVersion || rawRes.modelVersion || 'CHN2-v2-L384-H64x64-G26-P48-i8',
      modelHash: hdr.sha256 || rawRes.modelHash || APPROVED_V2C_HASH,
      fileSizeBytes: hdr.fileSizeBytes || 8007280,
      evaluationCp: evalCp,
      staticEvalCp: staticCp,
      wdl,
      winProbability: (rawRes && Number.isFinite(rawRes.winProbability))
        ? rawRes.winProbability
        : (wdl.win + 0.5 * wdl.draw),
      searchConfig: taskMeta ? taskMeta.searchConfig : undefined,
      policyHints,
      headInfo: {
        eval: true,
        wdl: true,
        policy: Boolean(hdr && hdr.policyDim > 0),
        policyOrderingInLiveSearch: false,
      },
    };
  }

  function cancelActiveTask(reason) {
    if (!activeTask) return null;
    const task = activeTask;
    task.cancelled = true;
    activeTask = null;
    try {
      const abortedResult = task.session.abort();
      const payload = finalizeV2CResponse({
        ...abortedResult,
        aborted: true,
        abortReason: reason || 'cancelled',
      }, { ...task, includePolicyHints: false });
      emit({
        type: 'NEURAL_RESULT',
        requestId: task.requestId,
        ...payload,
      });
      return payload;
    } catch (_) {
      emit({
        type: 'NEURAL_RESULT',
        requestId: task.requestId,
        modelKey: 'v2c',
        searchEngine: 'v2c',
        policyOrdering: false,
        engineSource: 'chessio-neural-v2c',
        source: 'chessio-neural-v2c',
        modelVersion: evaluator ? evaluator.header.modelVersion : null,
        modelHash: evaluator ? evaluator.header.sha256 : null,
        fen: task.fen,
        bestMove: null,
        rankedMoves: [],
        principalVariation: [],
        policyHints: [],
        evaluationCp: 0,
        wdl: { win: 0, draw: 1, loss: 0 },
        winProbability: 0.5,
        nodes: 0,
        elapsedMs: 0,
        aborted: true,
        abortReason: reason || 'cancelled',
      });
      return null;
    }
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
          throw new Error(`Failed to fetch local CHN2 model (${resp.status} ${resp.statusText})`);
        }
        buffer = await resp.arrayBuffer();
      }
      if (!buffer) {
        throw new Error('INIT_NEURAL requires modelBuffer or local modelUrl');
      }

      const expectedHash = msg.expectedHash === null ? undefined : (msg.expectedHash || APPROVED_V2C_HASH);
      const loaded = neuralInferenceV2.loadModelV2FromBuffer(buffer, { expectedHash });
      if (!loaded || !loaded.header || loaded.header.magic !== 'CHN2') {
        throw new Error('Invalid V2-C binary format: expected CHN2 header');
      }
      loadedWeights = loaded;
      evaluator = neuralInferenceV2.createEvaluatorV2(loadedWeights);
      searchContext = neuralSearchV2.createPersistentSearchContext({
        ttSize: clampInt(msg.ttSize, V2C_LIVE_DEFAULTS.ttSize, 1024, 262144),
        modelHash: evaluator.header.sha256,
      });

      const elapsed = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 100) / 100;
      emit(buildReadyPayload(requestId, { initMs: elapsed }));
    } catch (err) {
      loadedWeights = null;
      evaluator = null;
      searchContext = null;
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
        const rawRes = task.session.finalize();
        activeTask = null;
        const payload = finalizeV2CResponse(rawRes, task);
        emit({
          type: 'NEURAL_RESULT',
          requestId: task.requestId,
          ...payload,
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
      emitError(requestId, 'NOT_INITIALIZED', initError || 'Neural V2-C model has not been initialized');
      return;
    }
    if (msg.policyOrdering === true || msg.searchEngine === 'v2c-policy') {
      emitError(requestId, 'POLICY_ORDERING_FORBIDDEN', 'Live V2-C search enforces policyOrdering = false per M11.4.5 validation');
      return;
    }
    if (!msg.fen || typeof msg.fen !== 'string') {
      emitError(requestId, 'INVALID_REQUEST', 'ANALYZE_NEURAL requires a valid fen string');
      return;
    }

    const fenCheck = chess.validateStrictFEN(msg.fen);
    if (!fenCheck.ok) {
      emitError(requestId, 'INVALID_FEN', fenCheck.error || 'Invalid FEN');
      return;
    }

    if (activeTask) {
      cancelActiveTask('superseded');
    }

    try {
      const searchConfig = Object.freeze({
        maxTimeMs: clampNum(msg.maxTimeMs, V2C_LIVE_DEFAULTS.maxTimeMs, 1, 5000),
        maxDepth: clampInt(msg.maxDepth ?? msg.searchDepth, V2C_LIVE_DEFAULTS.maxDepth, 1, 16),
        quiescenceDepth: clampInt(msg.quiescenceDepth, V2C_LIVE_DEFAULTS.quiescenceDepth, 0, 6),
        maxPly: clampInt(msg.maxPly, V2C_LIVE_DEFAULTS.maxPly, 8, 64),
        nodeLimit: clampInt(msg.nodeLimit, V2C_LIVE_DEFAULTS.nodeLimit, 1, 1000000),
        multiPV: clampInt(msg.multiPV, V2C_LIVE_DEFAULTS.multiPV, 1, 10),
        ttSize: clampInt(msg.ttSize, V2C_LIVE_DEFAULTS.ttSize, 1024, 262144),
        useTT: msg.useTT !== false,
        useAlphaBeta: msg.useAlphaBeta !== false,
        useMoveOrdering: msg.useMoveOrdering !== false,
        clearTT: Boolean(msg.clearTT),
        exactRootAllMoves: false,
        useCheckExtensions: msg.useCheckExtensions !== false,
        quietChecksInQ: clampInt(msg.quietChecksInQ, V2C_LIVE_DEFAULTS.quietChecksInQ, 0, 2),
        maxCheckExtensions: clampInt(msg.maxCheckExtensions, V2C_LIVE_DEFAULTS.maxCheckExtensions, 0, 4),
        policyOrdering: false,
      });

      if (!searchContext) {
        searchContext = neuralSearchV2.createPersistentSearchContext({
          ttSize: searchConfig.ttSize,
          modelHash: evaluator.header.sha256,
        });
      }

      let task = null;
      const taskMeta = {
        requestId,
        fen: msg.fen,
        rootState: fenCheck.state,
        includePolicyHints: msg.includePolicyHints !== false,
        policyTopK: clampInt(msg.policyTopK, 5, 1, 10),
        searchConfig,
      };

      const session = neuralSearchV2.createSearchSessionV2(evaluator, msg.fen, {
        searchContext,
        maxDepth: searchConfig.maxDepth,
        quiescenceDepth: searchConfig.quiescenceDepth,
        nodeLimit: searchConfig.nodeLimit,
        maxTimeMs: searchConfig.maxTimeMs,
        maxPly: searchConfig.maxPly,
        multiPV: searchConfig.multiPV,
        exactRootAllMoves: false,
        useTT: searchConfig.useTT,
        useAlphaBeta: searchConfig.useAlphaBeta,
        useMoveOrdering: searchConfig.useMoveOrdering,
        useCheckExtensions: searchConfig.useCheckExtensions,
        maxCheckExtensions: searchConfig.maxCheckExtensions,
        quietChecksInQ: searchConfig.quietChecksInQ,
        clearTT: searchConfig.clearTT,
        historyKeys: Array.isArray(msg.historyKeys) ? msg.historyKeys : undefined,
        shouldAbort: () => Boolean(task && task.cancelled),
      });

      if (session.isDone()) {
        const rawRes = session.finalize();
        const payload = finalizeV2CResponse(rawRes, taskMeta);
        emit({
          type: 'NEURAL_RESULT',
          requestId,
          ...payload,
        });
        return;
      }

      task = {
        ...taskMeta,
        session,
        cancelled: false,
      };
      activeTask = task;
      scheduleSlice(() => runActiveSlice(task));
    } catch (err) {
      emitError(requestId, 'SEARCH_FAILED', err);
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
      ttStats: searchContext ? searchContext.tt.getStats() : null,
      initError,
    }));
  }

  function handleNewGame(msg) {
    const requestId = msg.requestId ?? null;
    if (searchContext) {
      searchContext.newGame();
    }
    emit(buildReadyPayload(requestId, { newGameCleared: true }));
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
        ttSize: msg.ttSize,
      });
      return;
    }
    if (loadedWeights) {
      evaluator = neuralInferenceV2.createEvaluatorV2(loadedWeights);
      searchContext = neuralSearchV2.createPersistentSearchContext({
        ttSize: clampInt(msg.ttSize, V2C_LIVE_DEFAULTS.ttSize, 1024, 262144),
        modelHash: evaluator.header.sha256,
      });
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
      case 'NEW_GAME_NEURAL':
        handleNewGame(msg);
        break;
      case 'RESTART_NEURAL':
        void handleRestart(msg);
        break;
      default:
        emitError(msg.requestId ?? null, 'UNKNOWN_COMMAND', `Unknown neural V2-C command: ${msg.type}`);
        break;
    }
  }

  if (typeof global.addEventListener === 'function' && isWorkerScope) {
    global.onmessage = (ev) => handleMessage(ev.data);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      handleMessage,
      APPROVED_V2C_HASH,
      V2C_LIVE_DEFAULTS,
    };
  }
  const mod = (global.__chessio = global.__chessio || { modules: {} });
  mod.neuralWorkerV2Handler = handleMessage;
  mod.V2C_LIVE_DEFAULTS = V2C_LIVE_DEFAULTS;
})(typeof self !== 'undefined' ? self : globalThis);
